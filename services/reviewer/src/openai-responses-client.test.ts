import { describe, expect, test } from "bun:test";
import {
  createResponsesChatClient,
  foldResponsesStream,
  parseSseEvents,
  toResponsesRequest,
  type ResponsesStreamEvent,
} from "./openai-responses-client";
import {
  createSubscriptionTokenSource,
  sharedSubscriptionTokenSource,
  OPENAI_SUBSCRIPTION_TOKEN_URL,
  type SubscriptionTokenState,
  type SubscriptionTokenStore,
} from "./openai-subscription-auth";
import { retryDelayMs } from "./openai-retry-policy";
import { SubscriptionTokenError, SubscriptionUsageLimitError } from "./subscription-limit-error";
import { callOpenAIWithClient } from "./providers";
import { timingTokenFields } from "./token-cost";

const MODEL = "gpt-6.3-astra";
const LIMIT_EXCEEDED_CODE = "subscription_sharing_usage_limit_exceeded";
const CONCLUDE = "conclude_review";
const APPROVE_ARGS = '{"verdict":"approve"}';
const CONCLUDE_ARGS = JSON.stringify({ event: "APPROVE", summary: "No blocking issues." });
const ITEM_DONE = "response.output_item.done";
const COMPLETED = "response.completed";

function sse(events: ResponsesStreamEvent[]): string {
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

function functionCallStream(name: string, args: string): ResponsesStreamEvent[] {
  return [
    { type: "response.created" },
    {
      type: ITEM_DONE,
      item: { type: "function_call", call_id: "call_1", name, arguments: args },
    },
    {
      type: COMPLETED,
      response: {
        id: "resp_1",
        usage: {
          input_tokens: 60,
          output_tokens: 29,
          total_tokens: 89,
          input_tokens_details: { cached_tokens: 12 },
          output_tokens_details: { reasoning_tokens: 7 },
        },
      },
    },
  ];
}

function memoryStore(initial: SubscriptionTokenState): SubscriptionTokenStore & {
  writes: SubscriptionTokenState[];
} {
  let state = initial;
  const writes: SubscriptionTokenState[] = [];
  return {
    writes,
    read: () => state,
    write(next) {
      state = next;
      writes.push(next);
    },
  };
}

describe("toResponsesRequest", () => {
  test("maps a tool-loop conversation and drops what the route rejects", () => {
    const body = toResponsesRequest({
      model: MODEL,
      max_completion_tokens: 32768,
      prompt_cache_retention: "24h",
      prompt_cache_key: "reviewer:abc",
      reasoning_effort: "low",
      messages: [
        { role: "system", content: "You review PRs." },
        { role: "user", content: "Review this." },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "call_9", type: "function", function: { name: "read_file", arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: "call_9", content: "file body" },
      ],
      tools: [
        {
          type: "function",
          function: { name: CONCLUDE, description: "d", parameters: { type: "object" } },
        },
      ],
      tool_choice: { type: "function", function: { name: CONCLUDE } },
    });

    expect(body.store).toBe(false);
    expect(body.stream).toBe(true);
    expect(body.instructions).toBe("You review PRs.");
    expect(body.input).toEqual([
      { role: "user", content: "Review this." },
      { type: "function_call", call_id: "call_9", name: "read_file", arguments: "{}" },
      { type: "function_call_output", call_id: "call_9", output: "file body" },
    ]);
    // Top-level function tool, pinned by bare name: the only pinning form the route accepts.
    expect(body.tools).toEqual([
      { type: "function", name: CONCLUDE, description: "d", parameters: { type: "object" } },
    ]);
    expect(body.tool_choice).toEqual({ type: "function", name: CONCLUDE });
    expect(body.reasoning).toEqual({ effort: "low" });
    expect(body.prompt_cache_key).toBe("reviewer:abc");
    const keys = Object.keys(body);
    expect(keys).not.toContain("max_completion_tokens");
    expect(keys).not.toContain("max_output_tokens");
    expect(keys).not.toContain("prompt_cache_retention");
    expect(keys).not.toContain("temperature");
    expect(keys).not.toContain("metadata");
  });

  test("passes a string tool_choice through and omits tools when none are given", () => {
    const body = toResponsesRequest({
      model: MODEL,
      messages: [{ role: "user", content: "hi" }],
      tool_choice: "auto",
    });
    expect(body.tool_choice).toBe("auto");
    expect(body.tools).toBeUndefined();
    expect(body.instructions).toBeUndefined();
  });
});

describe("foldResponsesStream", () => {
  test("folds a function call and usage into a ChatCompletion", () => {
    const completion = foldResponsesStream(
      parseSseEvents(sse(functionCallStream(CONCLUDE, APPROVE_ARGS))),
      MODEL
    );
    const choice = completion.choices[0];
    expect(choice?.finish_reason).toBe("tool_calls");
    expect(choice?.message.content).toBeNull();
    expect(choice?.message.tool_calls).toEqual([
      {
        id: "call_1",
        type: "function",
        function: { name: CONCLUDE, arguments: APPROVE_ARGS },
      },
    ]);
    expect(completion.usage?.prompt_tokens).toBe(60);
    expect(completion.usage?.completion_tokens).toBe(29);
    expect(completion.usage?.prompt_tokens_details?.cached_tokens).toBe(12);
    expect(completion.usage?.completion_tokens_details?.reasoning_tokens).toBe(7);
  });

  test("folds output text", () => {
    const completion = foldResponsesStream(
      [
        {
          type: ITEM_DONE,
          item: { type: "message", content: [{ type: "output_text", text: "LGTM" }] },
        },
        { type: COMPLETED, response: { id: "r" } },
      ],
      MODEL
    );
    expect(completion.choices[0]?.message.content).toBe("LGTM");
    expect(completion.choices[0]?.finish_reason).toBe("stop");
  });

  test("a usage-limit failure is the distinct limit error", () => {
    const events: ResponsesStreamEvent[] = [
      {
        type: "response.failed",
        response: {
          error: { code: LIMIT_EXCEEDED_CODE, message: "limit" },
        },
      },
    ];
    expect(() => foldResponsesStream(events, MODEL)).toThrow(SubscriptionUsageLimitError);
  });

  test("any other failure, and a stream with no terminal event, throw a plain error", () => {
    const failed: ResponsesStreamEvent[] = [
      { type: "response.failed", response: { error: { code: "server_error", message: "x" } } },
    ];
    expect(() => foldResponsesStream(failed, MODEL)).toThrow(/server_error/);
    expect(() => foldResponsesStream(failed, MODEL)).not.toThrow(SubscriptionUsageLimitError);
    expect(() => foldResponsesStream([{ type: "response.created" }], MODEL)).toThrow(
      /without a terminal event/
    );
  });
});

describe("createResponsesChatClient", () => {
  const tokens = {
    getAccessToken: async () => "token-a",
    forceRefresh: async () => "token-b",
  };

  test("a pinned tool_choice is sent in the form the route accepts", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const client = createResponsesChatClient(tokens, async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(sse(functionCallStream(CONCLUDE, CONCLUDE_ARGS)), { status: 200 });
    });

    const completion = await client.chat.completions.create({
      model: MODEL,
      messages: [{ role: "user", content: "conclude" }],
      tools: [{ type: "function", function: { name: CONCLUDE, parameters: {} } }],
      tool_choice: { type: "function", function: { name: CONCLUDE } },
    });

    expect(requests[0]?.["tool_choice"]).toEqual({ type: "function", name: CONCLUDE });
    expect(completion.choices[0]?.message.tool_calls?.[0]?.function.name).toBe(CONCLUDE);
  });

  // The model answers the tool round with prose and no conclusion, so the review loop
  // must reach its forced conclude pass. Only a request pinning conclude_review gets one.
  function loopFetch(requests: Array<Record<string, unknown>>, onPinnedConclude: () => Response) {
    return async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requests.push(body);
      const choice = body["tool_choice"] as { name?: string } | string | undefined;
      if (typeof choice === "object" && choice?.name === CONCLUDE) return onPinnedConclude();
      return new Response(
        sse([
          {
            type: ITEM_DONE,
            item: { type: "message", content: [{ type: "output_text", text: "Prose only." }] },
          },
          { type: COMPLETED, response: { id: "r", usage: { input_tokens: 5, output_tokens: 2 } } },
        ]),
        { status: 200 }
      );
    };
  }

  const loopTools = { readFile: async () => null, listDirectory: async () => null };

  test("the review loop's forced conclude pass works over the client", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const client = createResponsesChatClient(
      tokens,
      loopFetch(
        requests,
        () => new Response(sse(functionCallStream(CONCLUDE, CONCLUDE_ARGS)), { status: 200 })
      )
    );

    const output = await callOpenAIWithClient(client, MODEL, "system", "user", loopTools);

    const pinned = requests.filter(
      (body) => (body["tool_choice"] as { name?: string } | undefined)?.name === CONCLUDE
    );
    expect(pinned).toHaveLength(1);
    expect(output.toolCalls.find((call) => call.name === CONCLUDE)?.args).toEqual(
      JSON.parse(CONCLUDE_ARGS)
    );
  });

  test("plan exhaustion during a forced pass fails the review instead of posting a partial one", async () => {
    const client = createResponsesChatClient(
      tokens,
      loopFetch(
        [],
        () =>
          new Response(
            sse([
              {
                type: "response.failed",
                response: { error: { code: LIMIT_EXCEEDED_CODE } },
              },
            ]),
            { status: 200 }
          )
      )
    );
    await expect(
      callOpenAIWithClient(client, MODEL, "system", "user", loopTools)
    ).rejects.toBeInstanceOf(SubscriptionUsageLimitError);
  });

  test("the no-tools review path works end to end over the client", async () => {
    const client = createResponsesChatClient(
      tokens,
      async () =>
        new Response(
          sse([
            {
              type: ITEM_DONE,
              item: { type: "message", content: [{ type: "output_text", text: "Looks fine." }] },
            },
            {
              type: COMPLETED,
              response: {
                id: "r",
                usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 },
              },
            },
          ]),
          { status: 200 }
        )
    );
    const output = await callOpenAIWithClient(client, MODEL, "system", "user");
    expect(output.text).toBe("Looks fine.");
    expect(output.usage?.promptTokens).toBe(10);
  });

  test("a 401 forces one refresh and one retry", async () => {
    const seen: string[] = [];
    const client = createResponsesChatClient(tokens, async (_url, init) => {
      const auth = (init?.headers as Record<string, string>)["authorization"] ?? "";
      seen.push(auth);
      return auth.endsWith("token-a")
        ? new Response("{}", { status: 401 })
        : new Response(sse(functionCallStream(CONCLUDE, "{}")), { status: 200 });
    });
    await client.chat.completions.create({
      model: MODEL,
      messages: [{ role: "user", content: "x" }],
    });
    expect(seen).toEqual(["Bearer token-a", "Bearer token-b"]);
  });

  test("a 401 that a refresh does not cure is a refused sign-in", async () => {
    const client = createResponsesChatClient(
      tokens,
      async () => new Response("{}", { status: 401 })
    );
    const call = client.chat.completions.create({
      model: MODEL,
      messages: [{ role: "user", content: "x" }],
    });
    await expect(call).rejects.toBeInstanceOf(SubscriptionTokenError);
    await expect(call).rejects.toThrow("HTTP 401");
  });

  test("a usage-limit HTTP error body is the distinct limit error", async () => {
    const client = createResponsesChatClient(
      tokens,
      async () =>
        new Response(
          JSON.stringify({ error: { code: "subscription_sharing_usage_unavailable" } }),
          { status: 429 }
        )
    );
    await expect(
      client.chat.completions.create({ model: MODEL, messages: [{ role: "user", content: "x" }] })
    ).rejects.toBeInstanceOf(SubscriptionUsageLimitError);
  });
});

describe("createResponsesChatClient retries", () => {
  const tokens = {
    getAccessToken: async () => "token-a",
    forceRefresh: async () => "token-b",
  };
  const REQUEST = { model: MODEL, messages: [{ role: "user" as const, content: "x" }] };
  const okResponse = () =>
    new Response(sse(functionCallStream(CONCLUDE, CONCLUDE_ARGS)), { status: 200 });

  /** A client whose transport plays `steps` in order, recording waits and retry notices. */
  function scripted(steps: Array<() => Response | Promise<Response>>, maxRetries?: number) {
    const waits: number[] = [];
    const notices: Array<{ retry: number; status: number | null }> = [];
    let calls = 0;
    const client = createResponsesChatClient(
      tokens,
      async () => {
        const step = steps[Math.min(calls, steps.length - 1)];
        calls += 1;
        if (!step) throw new Error("no scripted step");
        return step();
      },
      {
        maxRetries,
        random: () => 0,
        sleep: async (ms) => {
          waits.push(ms);
        },
        onRetry: ({ retry, status }) => notices.push({ retry, status }),
      }
    );
    return { client, waits, notices, calls: () => calls };
  }

  test("an overloaded stream discards partial output without a transport retry", async () => {
    const error = { code: "server_is_overloaded", message: "provider detail" };
    const partial = functionCallStream(CONCLUDE, CONCLUDE_ARGS).slice(0, -1);
    for (const terminal of [
      { type: "error", ...error },
      { type: "response.failed", response: { error } },
    ]) {
      const run = scripted([() => new Response(sse([...partial, terminal])), okResponse]);
      await expect(run.client.chat.completions.create(REQUEST)).rejects.toThrow(error.code);
      expect(run.calls()).toBe(1);
      expect(run.waits).toEqual([]);
      expect(run.notices).toEqual([]);
    }
  });

  test("a server error is retried and the review call succeeds", async () => {
    const run = scripted([() => new Response("upstream", { status: 503 }), okResponse]);
    const completion = await run.client.chat.completions.create(REQUEST);
    expect(completion.choices[0]?.message.tool_calls?.[0]?.function.name).toBe(CONCLUDE);
    expect(run.calls()).toBe(2);
    expect(run.waits).toEqual([500]);
    expect(run.notices).toEqual([{ retry: 1, status: 503 }]);
  });

  test("a rate limit is retried after the wait the server asks for", async () => {
    const run = scripted([
      () => new Response("slow down", { status: 429, headers: { "retry-after": "2" } }),
      okResponse,
    ]);
    await run.client.chat.completions.create(REQUEST);
    expect(run.calls()).toBe(2);
    expect(run.waits).toEqual([2000]);
  });

  test("a request that yields no response is retried", async () => {
    const run = scripted([
      () => {
        throw new TypeError("socket hang up");
      },
      okResponse,
    ]);
    await run.client.chat.completions.create(REQUEST);
    expect(run.calls()).toBe(2);
    expect(run.notices).toEqual([{ retry: 1, status: null }]);
  });

  test("a connection dropped while the body streams is retried", async () => {
    const broken = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new TypeError("terminated"));
          },
        }),
        { status: 200 }
      );
    const run = scripted([broken, okResponse]);
    await run.client.chat.completions.create(REQUEST);
    expect(run.calls()).toBe(2);
  });

  test("it gives up after the retry budget, with backoff doubling", async () => {
    const run = scripted([() => new Response("still down", { status: 500 })]);
    await expect(run.client.chat.completions.create(REQUEST)).rejects.toThrow("HTTP 500");
    expect(run.calls()).toBe(3);
    expect(run.waits).toEqual([500, 1000]);
  });

  test("a plan usage limit is not retried", async () => {
    const run = scripted([
      () => new Response(JSON.stringify({ error: { code: LIMIT_EXCEEDED_CODE } }), { status: 429 }),
    ]);
    await expect(run.client.chat.completions.create(REQUEST)).rejects.toBeInstanceOf(
      SubscriptionUsageLimitError
    );
    expect(run.calls()).toBe(1);
  });

  test("a client error is not retried", async () => {
    const run = scripted([() => new Response("bad request", { status: 400 })]);
    await expect(run.client.chat.completions.create(REQUEST)).rejects.toThrow("HTTP 400");
    expect(run.calls()).toBe(1);
  });

  test("the server's explicit do-not-retry answer is obeyed", async () => {
    const run = scripted([
      () => new Response("no", { status: 500, headers: { "x-should-retry": "false" } }),
    ]);
    await expect(run.client.chat.completions.create(REQUEST)).rejects.toThrow("HTTP 500");
    expect(run.calls()).toBe(1);
  });

  test("an aborted call is not retried", async () => {
    const controller = new AbortController();
    const run = scripted([
      () => {
        controller.abort();
        throw Object.assign(new Error("aborted"), { name: "AbortError" });
      },
    ]);
    await expect(
      run.client.chat.completions.create(REQUEST, { signal: controller.signal })
    ).rejects.toThrow("aborted");
    expect(run.calls()).toBe(1);
    expect(run.waits).toEqual([]);
  });

  test("a 401 refresh does not use up a retry", async () => {
    let calls = 0;
    const client = createResponsesChatClient(
      tokens,
      async () => {
        calls += 1;
        if (calls === 1) return new Response("{}", { status: 401 });
        if (calls === 2) return new Response("down", { status: 502 });
        return okResponse();
      },
      { maxRetries: 1, sleep: async () => {}, random: () => 0 }
    );
    await client.chat.completions.create(REQUEST);
    expect(calls).toBe(3);
  });
});

describe("retryDelayMs", () => {
  test("backoff doubles from half a second and caps at eight", () => {
    const none = () => 0;
    expect([0, 1, 2, 3, 4, 5].map((i) => retryDelayMs(i, undefined, none))).toEqual([
      500, 1000, 2000, 4000, 8000, 8000,
    ]);
  });

  test("jitter shortens the wait by at most a quarter", () => {
    expect(retryDelayMs(0, undefined, () => 1)).toBe(375);
  });

  test("a requested wait of a minute or more falls back to backoff", () => {
    const headers = new Headers({ "retry-after": "120" });
    expect(retryDelayMs(0, headers, () => 0)).toBe(500);
  });

  test("retry-after-ms wins over retry-after", () => {
    const headers = new Headers({ "retry-after-ms": "250", "retry-after": "9" });
    expect(retryDelayMs(0, headers, () => 0)).toBe(250);
  });
});

describe("createSubscriptionTokenSource", () => {
  const NOW = 1_800_000_000_000;

  test("returns the stored token while it is fresh, without a network call", async () => {
    const store = memoryStore({
      hostId: "h",
      clientId: "c",
      accessToken: "fresh",
      refreshToken: "r1",
      expiresAtMs: NOW + 600_000,
    });
    let calls = 0;
    const source = createSubscriptionTokenSource(
      store,
      async () => {
        calls++;
        return new Response("{}", { status: 500 });
      },
      () => NOW
    );
    expect(await source.getAccessToken()).toBe("fresh");
    expect(calls).toBe(0);
  });

  test("an expired token is refreshed once for concurrent callers, and the rotation is saved", async () => {
    const store = memoryStore({
      hostId: "h",
      clientId: "c",
      accessToken: "old",
      refreshToken: "r1",
      expiresAtMs: NOW - 1,
    });
    const bodies: string[] = [];
    const source = createSubscriptionTokenSource(
      store,
      async (url, init) => {
        expect(url).toBe(OPENAI_SUBSCRIPTION_TOKEN_URL);
        bodies.push(String(init?.body));
        return new Response(
          JSON.stringify({ access_token: "new", refresh_token: "r2", expires_in: 3600 }),
          { status: 200 }
        );
      },
      () => NOW
    );

    const [first, second] = await Promise.all([source.getAccessToken(), source.getAccessToken()]);

    expect(first).toBe("new");
    expect(second).toBe("new");
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("refresh_token=r1");
    expect(store.writes).toHaveLength(1);
    expect(store.writes[0]?.refreshToken).toBe("r2");
    expect(store.writes[0]?.expiresAtMs).toBe(NOW + 3_600_000);
    // A later call uses the saved token; the spent refresh token is never sent again.
    expect(await source.getAccessToken()).toBe("new");
    expect(bodies).toHaveLength(1);
  });

  test("a failed refresh surfaces and leaves the stored tokens untouched", async () => {
    const store = memoryStore({
      hostId: "h",
      clientId: "c",
      accessToken: "old",
      refreshToken: "r1",
      expiresAtMs: NOW - 1,
    });
    const source = createSubscriptionTokenSource(
      store,
      async () => new Response('{"error":"invalid_grant"}', { status: 400 }),
      () => NOW
    );
    await expect(source.getAccessToken()).rejects.toThrow(/invalid_grant/);
    await expect(source.getAccessToken()).rejects.toBeInstanceOf(SubscriptionTokenError);
    expect(store.writes).toHaveLength(0);
  });

  for (const invalid of [
    { scope: "openid" },
    { scope: null },
    { access_token: "" },
    { refresh_token: null },
    { expires_in: 0 },
    { expires_in: "3600" },
    { id_token: 42 },
  ]) {
    test(`exclusive plan rejects malformed renewal ${JSON.stringify(invalid)} before use`, async () => {
      const store = memoryStore({
        hostId: "h",
        clientId: "client",
        accessToken: "expired",
        refreshToken: "r1",
        scope: "chatgpt.tokens.use.direct",
        expiresAtMs: NOW - 1,
      });
      let reject = true;
      const source = createSubscriptionTokenSource(
        { ...store, exclusivePlan: true },
        async () =>
          Response.json({
            access_token: "new",
            refresh_token: "r2",
            expires_in: 3600,
            ...(reject ? invalid : {}),
          }),
        () => NOW
      );
      await expect(source.getAccessToken()).rejects.toThrow(/renewal/);
      expect(store.writes).toHaveLength(0);
      reject = false;
      expect(await source.getAccessToken()).toBe("new");
      expect(store.writes).toHaveLength(1);
      expect(store.writes[0]?.scope).toBe("chatgpt.tokens.use.direct");
    });
  }

  test("with no sign-in on file, it says how to sign in", async () => {
    const source = createSubscriptionTokenSource({ read: () => null, write: () => {} });
    await expect(source.getAccessToken()).rejects.toThrow(/openai-subscription\.ts login/);
    await expect(source.getAccessToken()).rejects.toBeInstanceOf(SubscriptionTokenError);
  });
});

describe("sharedSubscriptionTokenSource", () => {
  test("returns one source per token file, so concurrent reviews share a refresh", () => {
    const a = sharedSubscriptionTokenSource("/nonexistent/a.json");
    expect(sharedSubscriptionTokenSource("/nonexistent/a.json")).toBe(a);
    expect(sharedSubscriptionTokenSource("/nonexistent/b.json")).not.toBe(a);
  });
});

describe("subscription cost", () => {
  test("a subscription run records tokens and a null cost even for a priced model", () => {
    const usage = { promptTokens: 1000, completionTokens: 100, cachedTokens: 0 };
    expect(timingTokenFields({ model: "gpt-5", usage }).costUsd).not.toBeNull();
    const fields = timingTokenFields({ model: "gpt-5", usage, subscriptionBilled: true });
    expect(fields.costUsd).toBeNull();
    expect(fields.inputTokens).toBe(1000);
  });
});

describe("createResponsesChatClient cache affinity", () => {
  const tokens = {
    getAccessToken: async () => "token-a",
    forceRefresh: async () => "token-a",
  };
  const SESSION = "session-under-test";
  const TURN_STATE = "turn-state-token";
  const TURN_STATE_HEADER = "x-codex-turn-state";

  interface Sent {
    headers: Record<string, string>;
    cacheKey: unknown;
  }

  function recordingClient(
    responseHeaders: Record<string, string>,
    onFirstResponse?: (info: { turnStateReceived: boolean }) => void
  ) {
    const sent: Sent[] = [];
    const client = createResponsesChatClient(
      tokens,
      async (_url, init) => {
        sent.push({
          headers: { ...(init?.headers as Record<string, string>) },
          cacheKey: JSON.parse(String(init?.body)).prompt_cache_key,
        });
        return new Response(sse(functionCallStream(CONCLUDE, "{}")), {
          status: 200,
          headers: responseHeaders,
        });
      },
      { sessionId: SESSION, onFirstResponse }
    );
    const round = () =>
      client.chat.completions.create({
        model: MODEL,
        messages: [{ role: "user", content: "x" }],
        prompt_cache_key: "reviewer:shared",
      });
    return { sent, round };
  }

  test("every request carries the client's session id as header and cache key", async () => {
    const { sent, round } = recordingClient({});
    await round();
    await round();
    expect(sent.map((s) => s.headers["session-id"])).toEqual([SESSION, SESSION]);
    expect(sent.map((s) => s.cacheKey)).toEqual([SESSION, SESSION]);
  });

  test("a turn-state token from the first response is replayed on later requests", async () => {
    const seen: boolean[] = [];
    const { sent, round } = recordingClient({ [TURN_STATE_HEADER]: TURN_STATE }, (info) =>
      seen.push(info.turnStateReceived)
    );
    await round();
    await round();
    await round();
    expect(sent.map((s) => s.headers[TURN_STATE_HEADER])).toEqual([
      undefined,
      TURN_STATE,
      TURN_STATE,
    ]);
    expect(seen).toEqual([true]);
  });

  test("without a turn-state token, none is sent and the callback says so", async () => {
    const seen: boolean[] = [];
    const { sent, round } = recordingClient({}, (info) => seen.push(info.turnStateReceived));
    await round();
    await round();
    expect(sent.every((s) => !(TURN_STATE_HEADER in s.headers))).toBe(true);
    expect(seen).toEqual([false]);
  });

  test("a token first sent on a later response is captured, and the first token is kept", async () => {
    const replies: Record<string, string>[] = [
      {},
      { [TURN_STATE_HEADER]: TURN_STATE },
      { [TURN_STATE_HEADER]: "a-different-token" },
      {},
    ];
    const sentTokens: (string | undefined)[] = [];
    const seen: boolean[] = [];
    const client = createResponsesChatClient(
      tokens,
      async (_url, init) => {
        sentTokens.push((init?.headers as Record<string, string>)[TURN_STATE_HEADER]);
        return new Response(sse(functionCallStream(CONCLUDE, "{}")), {
          status: 200,
          headers: replies[sentTokens.length - 1] ?? {},
        });
      },
      { sessionId: SESSION, onFirstResponse: (info) => seen.push(info.turnStateReceived) }
    );
    for (let i = 0; i < 4; i += 1) {
      await client.chat.completions.create({
        model: MODEL,
        messages: [{ role: "user", content: "x" }],
      });
    }
    expect(sentTokens).toEqual([undefined, undefined, TURN_STATE, TURN_STATE]);
    expect(seen).toEqual([false]);
  });

  test("two clients get different session ids by default", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const client = createResponsesChatClient(tokens, async (_url, init) => {
        ids.push((init?.headers as Record<string, string>)["session-id"] ?? "");
        return new Response(sse(functionCallStream(CONCLUDE, "{}")), { status: 200 });
      });
      await client.chat.completions.create({
        model: MODEL,
        messages: [{ role: "user", content: "x" }],
      });
    }
    expect(ids[0]).not.toBe("");
    expect(ids[0]).not.toBe(ids[1]);
  });
});
