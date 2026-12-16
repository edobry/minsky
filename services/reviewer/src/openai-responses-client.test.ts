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
import { SubscriptionUsageLimitError } from "./subscription-limit-error";
import { callOpenAIWithClient } from "./providers";
import { timingTokenFields } from "./token-cost";

const MODEL = "gpt-6.3-astra";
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
          error: { code: "subscription_sharing_usage_limit_exceeded", message: "limit" },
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
                response: { error: { code: "subscription_sharing_usage_limit_exceeded" } },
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
    expect(store.writes).toHaveLength(0);
  });

  test("with no sign-in on file, it says how to sign in", async () => {
    const source = createSubscriptionTokenSource({ read: () => null, write: () => {} });
    await expect(source.getAccessToken()).rejects.toThrow(/openai-subscription\.ts login/);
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
