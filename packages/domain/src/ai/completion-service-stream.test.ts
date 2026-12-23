/**
 * How `stream()` ends (mt#5736).
 *
 * AI SDK v4 reports a provider failure as an error event, ends `textStream` normally, and settles
 * its final-text promise only if some step completed. A failure before the first step therefore
 * left the consumer waiting forever. An error inside an accepted stream does complete a step, so
 * that one ended with an empty final response instead.
 *
 * Every test runs the real SDK, because the defect is in how the SDK settles, which a hand-written
 * `streamText` fake would have to assume. HTTP cases use a disposable loopback server. Stream
 * shapes a server cannot produce on demand use the SDK's own mock model through the `deps` seam.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { RetryError, jsonSchema, streamText, type LanguageModelV1StreamPart } from "ai";
import { MockLanguageModelV1 } from "ai/test";
import { DefaultAICompletionService, type AICompletionServiceDeps } from "./completion-service";
import { EnhancedAICompletionService } from "./enhanced-completion-service";
import { IntelligentRetryService } from "./intelligent-retry-service";
import {
  AICompletionError,
  type AICompletionRequest,
  type AICompletionResponse,
  type AICompletionService,
} from "./types";

/** Short on purpose: a stream that never settles must fail here, not at the suite's limit. */
const SETTLE_LIMIT_MS = 2_000;
/** The SDK waits 2 s before its first retry and offers no way to shorten that. */
const RETRY_LIMIT_MS = 8_000;

const PROVIDER = "morph";
const PROMPT = "synthetic-prompt-marker";
const PROVIDER_BODY = "synthetic-provider-body-marker";
const request: AICompletionRequest = { provider: PROVIDER, prompt: PROMPT };

let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => {
  server?.stop(true);
  server = undefined;
});

/** Answer each request with the next response, repeating the last one. */
function serve(...responses: Array<() => Response>) {
  const seen = { requests: 0 };
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      const respond = responses[Math.min(seen.requests, responses.length - 1)];
      seen.requests++;
      return respond?.() ?? new Response(null, { status: 500 });
    },
  });
  return seen;
}

const failWith = (status: number) => () =>
  Response.json({ error: { message: PROVIDER_BODY, type: "invalid" } }, { status });

/** A chat-completions event stream carrying `deltas`, then a normal finish. */
const streamDeltas =
  (...deltas: string[]) =>
  () => {
    const events = [
      ...deltas.map((content) => ({
        choices: [{ index: 0, delta: { role: "assistant", content } }],
      })),
      {
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 2 },
      },
    ].map((event) => `data: ${JSON.stringify({ id: "1", created: 1, model: "m", ...event })}\n\n`);
    return new Response(`${events.join("")}data: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  };

function makeService(deps: Partial<AICompletionServiceDeps> = {}) {
  const diagnostics: Array<{ message: string; fields: unknown }> = [];
  const service = new DefaultAICompletionService(
    {
      getConfig: () => ({
        ai: {
          providers: {
            [PROVIDER]: {
              apiKey: "synthetic-key",
              baseUrl: `http://127.0.0.1:${server?.port ?? 0}/v1`,
            },
          },
        },
      }),
    },
    {
      logger: {
        debug() {},
        warn() {},
        systemDebug() {},
        error: (message: string, fields?: unknown) => void diagnostics.push({ message, fields }),
      },
      ...deps,
    }
  );
  return { service, diagnostics };
}

/** The real SDK over a mock model whose successive steps are given by `steps`. */
function sdkWith(...steps: Array<() => ReadableStream<LanguageModelV1StreamPart>>) {
  const calls = { count: 0 };
  const model = new MockLanguageModelV1({
    doStream: async () => {
      const step = steps[calls.count];
      calls.count++;
      if (!step) throw new Error("unexpected model call");
      return { stream: step(), rawCall: { rawPrompt: null, rawSettings: {} } };
    },
  });
  const deps: Partial<AICompletionServiceDeps> = {
    streamText: (options) => streamText({ ...options, model }),
  };
  return { calls, deps };
}

const partsOf =
  (...parts: LanguageModelV1StreamPart[]) =>
  () =>
    new ReadableStream<LanguageModelV1StreamPart>({
      start(controller) {
        for (const part of parts) controller.enqueue(part);
        controller.close();
      },
    });

const text = (textDelta: string): LanguageModelV1StreamPart => ({ type: "text-delta", textDelta });
const finish = (
  finishReason: "stop" | "tool-calls" | "error" = "stop"
): LanguageModelV1StreamPart => ({
  type: "finish",
  finishReason,
  usage: { promptTokens: 3, completionTokens: 2 },
});
const toolCall: LanguageModelV1StreamPart = {
  type: "tool-call",
  toolCallType: "function",
  toolCallId: "call-1",
  toolName: "lookup",
  args: "{}",
};
const lookupTool = (execute: () => Promise<unknown>) => ({
  name: "lookup",
  description: "Look something up",
  parameters: jsonSchema({ type: "object", properties: {} }),
  execute,
});

/** Drain a stream, keeping what arrived before any rejection. */
async function consume(service: AICompletionService, overrides: Partial<AICompletionRequest> = {}) {
  const deltas: string[] = [];
  const finals: Array<{ content: string; finishReason: string }> = [];
  let failure: unknown;
  try {
    for await (const item of service.stream({ ...request, ...overrides })) {
      if (item.metadata?.final) {
        finals.push({ content: item.content, finishReason: item.finishReason });
      } else {
        deltas.push(item.content);
      }
    }
  } catch (error) {
    failure = error;
  }
  return { deltas, finals, failure };
}

const originalErrorOf = (failure: unknown) =>
  failure instanceof AICompletionError ? failure.details?.originalError : undefined;

describe("stream() when the provider fails before any text", () => {
  const wrappers: Array<[string, (base: DefaultAICompletionService) => AICompletionService]> = [
    ["DefaultAICompletionService", (base) => base],
    [
      "EnhancedAICompletionService",
      (base) => new EnhancedAICompletionService(base, new IntelligentRetryService()),
    ],
  ];

  for (const [name, wrap] of wrappers) {
    it(
      `${name} rejects once with a typed error and yields nothing`,
      async () => {
        const seen = serve(failWith(400));
        const iterator = wrap(makeService().service).stream(request)[Symbol.asyncIterator]();

        const failure = await iterator.next().catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(AICompletionError);
        expect(originalErrorOf(failure)).toMatchObject({ statusCode: 400 });
        expect(await iterator.next()).toEqual({ done: true, value: undefined });
        expect(seen.requests).toBe(1);
      },
      SETTLE_LIMIT_MS
    );
  }

  it(
    "reports the failure once, without the request or the provider's response",
    async () => {
      serve(failWith(400));
      const { service, diagnostics } = makeService();

      await consume(service);

      expect(diagnostics).toEqual([
        {
          message: "AI streaming completion failed",
          fields: { provider: PROVIDER, category: "client", statusCode: 400 },
        },
      ]);
    },
    SETTLE_LIMIT_MS
  );

  it(
    "rejects once when an accepted stream carries only an error",
    async () => {
      const event = JSON.stringify({ error: { message: PROVIDER_BODY, type: "invalid" } });
      serve(
        () =>
          new Response(`data: ${event}\n\ndata: [DONE]\n\n`, {
            headers: { "content-type": "text/event-stream" },
          })
      );
      const { service, diagnostics } = makeService();

      const { deltas, finals, failure } = await consume(service);

      expect(failure).toBeInstanceOf(AICompletionError);
      expect(originalErrorOf(failure)).toMatchObject({ message: PROVIDER_BODY });
      expect([deltas, finals]).toEqual([[], []]);
      expect(diagnostics.map(({ fields }) => fields)).toEqual([
        { provider: PROVIDER, category: "unknown" },
      ]);
    },
    SETTLE_LIMIT_MS
  );

  it(
    "rejects an aborted request without retrying it",
    async () => {
      const abort = new DOMException("aborted", "AbortError");
      const { calls, deps } = sdkWith(() => {
        throw abort;
      });
      const { service, diagnostics } = makeService(deps);

      const { deltas, finals, failure } = await consume(service);

      expect(originalErrorOf(failure) === abort).toBe(true);
      expect([deltas, finals]).toEqual([[], []]);
      expect(calls.count).toBe(1);
      expect(diagnostics).toHaveLength(1);
    },
    SETTLE_LIMIT_MS
  );
});

describe("stream() retries", () => {
  it(
    "recovers from a transient failure without reporting it",
    async () => {
      const seen = serve(failWith(503), streamDeltas("Hello"));
      const { service, diagnostics } = makeService();

      const { deltas, finals, failure } = await consume(service);

      expect(failure).toBeUndefined();
      expect(deltas).toEqual(["Hello"]);
      expect(finals).toEqual([{ content: "Hello", finishReason: "stop" }]);
      expect(seen.requests).toBe(2);
      expect(diagnostics).toEqual([]);
    },
    RETRY_LIMIT_MS
  );

  it(
    "rejects once when the retries run out",
    async () => {
      const seen = serve(failWith(503));
      const { service, diagnostics } = makeService({
        streamText: (options) => streamText({ ...options, maxRetries: 1 }),
      });

      const { deltas, finals, failure } = await consume(service);

      expect(RetryError.isInstance(originalErrorOf(failure))).toBe(true);
      expect([deltas, finals]).toEqual([[], []]);
      expect(seen.requests).toBe(2);
      expect(diagnostics.map(({ fields }) => fields)).toEqual([
        { provider: PROVIDER, category: "server", statusCode: 503 },
      ]);
    },
    RETRY_LIMIT_MS
  );
});

describe("stream() once a step is under way", () => {
  it(
    "yields the deltas, then one final response with its metadata",
    async () => {
      serve(streamDeltas("Hel", "lo"));
      const { service, diagnostics } = makeService();

      const items: AICompletionResponse[] = [];
      for await (const item of service.stream(request)) items.push(item);

      expect(items.map(({ content }) => content)).toEqual(["Hel", "lo", "Hello"]);
      expect(items.at(-1)).toMatchObject({
        finishReason: "stop",
        usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
        metadata: { streaming: false, final: true },
      });
      expect(diagnostics).toEqual([]);
    },
    SETTLE_LIMIT_MS
  );

  it(
    "carries on after a failed tool call, because its step still completes",
    async () => {
      const { deps } = sdkWith(partsOf(text("Checking."), toolCall, finish("tool-calls")));
      const { service, diagnostics } = makeService(deps);

      const { deltas, finals, failure } = await consume(service, {
        maxSteps: 2,
        tools: [lookupTool(() => Promise.reject(new Error(PROVIDER_BODY)))],
      });

      expect(failure).toBeUndefined();
      expect(deltas).toEqual(["Checking."]);
      expect(finals).toEqual([{ content: "Checking.", finishReason: "tool-calls" }]);
      expect(diagnostics.map(({ fields }) => fields)).toEqual([
        { provider: PROVIDER, category: "unknown" },
      ]);
    },
    SETTLE_LIMIT_MS
  );

  // Without text, only the kind of error separates these from a provider failure.
  for (const [name, tools] of [
    ["fails", [lookupTool(() => Promise.reject(new Error(PROVIDER_BODY)))]],
    ["does not exist", [{ ...lookupTool(async () => "found"), name: "other" }]],
  ] as const) {
    it(
      `carries on without any text when the called tool ${name}`,
      async () => {
        const { deps } = sdkWith(partsOf(toolCall, finish("tool-calls")));
        const { service, diagnostics } = makeService(deps);

        const { deltas, finals, failure } = await consume(service, { tools: [...tools] });

        expect(failure).toBeUndefined();
        expect(deltas).toEqual([]);
        expect(finals).toEqual([{ content: "", finishReason: "tool-calls" }]);
        expect(diagnostics).toHaveLength(1);
      },
      SETTLE_LIMIT_MS
    );
  }

  it(
    "carries on when text follows a provider's error event",
    async () => {
      const { deps } = sdkWith(
        partsOf({ type: "error", error: new Error(PROVIDER_BODY) }, text("Recovered"), finish())
      );
      const { service, diagnostics } = makeService(deps);

      const { deltas, finals, failure } = await consume(service);

      expect(failure).toBeUndefined();
      expect(deltas).toEqual(["Recovered"]);
      expect(finals).toEqual([{ content: "Recovered", finishReason: "stop" }]);
      expect(diagnostics).toHaveLength(1);
    },
    SETTLE_LIMIT_MS
  );

  it(
    "keeps partial text when an error event is followed by a completed step",
    async () => {
      const { deps } = sdkWith(
        partsOf(
          text("Partial"),
          { type: "error", error: new Error(PROVIDER_BODY) },
          finish("error")
        )
      );
      const { service, diagnostics } = makeService(deps);

      const { deltas, finals, failure } = await consume(service);

      expect(failure).toBeUndefined();
      expect(deltas).toEqual(["Partial"]);
      expect(finals).toEqual([{ content: "Partial", finishReason: "error" }]);
      expect(diagnostics).toHaveLength(1);
    },
    SETTLE_LIMIT_MS
  );

  it(
    "rejects once when the stream breaks after some text",
    async () => {
      const broken = new Error(PROVIDER_BODY);
      const { deps } = sdkWith(() => {
        const parts = [text("Partial")];
        return new ReadableStream<LanguageModelV1StreamPart>({
          pull(controller) {
            const part = parts.shift();
            if (part) controller.enqueue(part);
            else controller.error(broken);
          },
        });
      });
      const { service, diagnostics } = makeService(deps);

      const { finals, failure } = await consume(service);

      expect(originalErrorOf(failure) === broken).toBe(true);
      expect(finals).toEqual([]);
      expect(diagnostics.map(({ fields }) => fields)).toEqual([
        { provider: PROVIDER, category: "unknown" },
      ]);
    },
    SETTLE_LIMIT_MS
  );

  it(
    "rejects once when a later step fails",
    async () => {
      const laterFailure = Object.assign(new Error(PROVIDER_BODY), { statusCode: 400 });
      const { calls, deps } = sdkWith(
        partsOf(text("Checking."), toolCall, finish("tool-calls")),
        () => {
          throw laterFailure;
        }
      );
      const { service, diagnostics } = makeService(deps);

      const { deltas, finals, failure } = await consume(service, {
        maxSteps: 2,
        tools: [lookupTool(async () => "found")],
      });

      expect(calls.count).toBe(2);
      expect(deltas).toEqual(["Checking."]);
      expect(finals).toEqual([]);
      expect(originalErrorOf(failure) === laterFailure).toBe(true);
      expect(diagnostics.map(({ fields }) => fields)).toEqual([
        { provider: PROVIDER, category: "client", statusCode: 400 },
      ]);
    },
    SETTLE_LIMIT_MS
  );

  it(
    "ends quietly when the consumer stops reading",
    async () => {
      // The model never finishes, so only the consumer can end this stream.
      const { deps } = sdkWith(
        () => new ReadableStream({ start: (controller) => controller.enqueue(text("Partial")) })
      );
      const { service, diagnostics } = makeService(deps);

      const received: string[] = [];
      for await (const item of service.stream(request)) {
        received.push(item.content);
        break;
      }

      expect(received).toEqual(["Partial"]);
      expect(diagnostics).toEqual([]);
    },
    SETTLE_LIMIT_MS
  );
});
