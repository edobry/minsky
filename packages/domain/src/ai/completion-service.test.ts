/**
 * Regression tests for mt#2733: completion-service must not send a
 * fabricated/pass-through `temperature` to the Vercel AI SDK.
 *
 * `generateObject` used to fabricate `request.temperature || 0.3` (which
 * clobbers an explicit `temperature: 0`); `complete`/`stream` passed
 * `temperature: request.temperature` even when the caller never set it,
 * which the AI SDK forwards downstream. Models that reject `temperature`
 * entirely (e.g. claude-sonnet-5, "temperature is deprecated for this
 * model") fail on any of these paths.
 *
 * The fix: include `temperature` in the object passed to `generateText` /
 * `streamText` / `generateObject` ONLY when the caller explicitly provided
 * one (conditional spread), never fabricated, never passed through as
 * `undefined`.
 *
 * These tests inject fake `generateText` / `generateObject` / `streamText`
 * implementations through `DefaultAICompletionService`'s constructor `deps`
 * parameter (mt#3622) and assert on the literal call-argument object
 * completion-service.ts builds. This is deliberately NOT testing the AI
 * SDK's own internal normalization (Vercel AI SDK v4's `prepareCallSettings`
 * defaults an unset temperature to `0` before it reaches a provider's
 * `doGenerate` — a separate, upstream SDK behavior outside this file's
 * control) — it tests only what this codebase is responsible for: not
 * fabricating or forwarding an unset temperature into the call it makes.
 *
 * Prior to mt#3622 this suite used `spyOn` on the "ai" module's own export
 * object (`import * as aiModule from "ai"`), relying on Bun's ESM
 * live-binding semantics to make the spy visible to completion-service.ts's
 * named imports of the same functions. The constructor-injected `deps` seam
 * removes that dependency entirely: the fakes below are passed directly, so
 * there is no live-binding trick to reason about and no module-registry
 * mutation to restore between tests.
 */

import { describe, it, expect, mock } from "bun:test";
import { clock, pass } from "@minsky/shared/test-support/fake-clock";
import {
  APICallError,
  TypeValidationError,
  simulateReadableStream,
  streamText,
  type LanguageModelV1StreamPart,
} from "ai";
import { MockLanguageModelV1 } from "ai/test";
import { z } from "zod";
import { InternalUsageMeter, type InternalUsageEvent } from "@minsky/domain/ai/internal-usage";
import { DefaultAICompletionService, type AICompletionServiceDeps } from "./completion-service";
import type { AnyConfigService } from "./config-service";
import { AICompletionError } from "./types";
import { getAIErrorLogContext, transformError } from "./completion-transforms";
import { EnhancedAICompletionService } from "./enhanced-completion-service";
import { IntelligentRetryService } from "./intelligent-retry-service";
import { NetworkError, RateLimitError, ServerError } from "./enhanced-error-types";

/** Minimal config service satisfying AnyConfigService's `getConfig()` shape. */
const fakeConfigService: AnyConfigService = {
  getConfig: () => ({
    ai: {
      providers: {
        anthropic: {
          apiKey: "test-anthropic-key",
        },
      },
    },
  }),
};

function makeService(deps: Partial<AICompletionServiceDeps>): DefaultAICompletionService {
  return new DefaultAICompletionService(fakeConfigService, deps);
}

// A rejected provider request can carry the entire prompt and a credential in its response.
describe("provider failure diagnostics", () => {
  const provider = "anthropic";
  const request = { provider, model: "custom-model", prompt: "edit" };
  const statusCode = 400;

  it("keeps the HTTP status through transformation without serializing the cause", () => {
    const cause = Object.assign(new Error(request.prompt), { statusCode, headers: request });
    const wrapped = transformError(cause, provider, request.model);

    expect(getAIErrorLogContext(wrapped, provider)).toEqual({
      provider,
      category: "client",
      statusCode,
    });
  });

  it("rejects arbitrary identifiers and invalid status values without stringifying errors", () => {
    for (const invalid of ["400", NaN, 401.5, 399, 600, request]) {
      const error = { name: request.prompt, statusCode: invalid, toString: () => request.prompt };
      expect(getAIErrorLogContext(error, request.model)).toEqual({
        provider: "unknown",
        category: "unknown",
      });
    }
  });

  it("does not invoke error accessors while reporting a failure", () => {
    let reads = 0;
    const error = Object.defineProperty(new Error(), "statusCode", {
      get() {
        reads++;
        throw new Error("unreadable");
      },
    });
    expect(getAIErrorLogContext(error)).toEqual({ provider: "unknown", category: "unknown" });
    expect(reads).toBe(0);
  });

  for (const [failure, category] of [
    [new RateLimitError("limited", provider, 0, 0, 1), "rate-limit"],
    [new ServerError("unavailable", provider, 503), "server"],
    [new NetworkError("disconnected", provider), "network"],
  ] as const) {
    it(`retries a ${category} failure and rethrows the same final error`, async () => {
      let attempts = 0;
      class UnavailableService extends DefaultAICompletionService {
        override async complete(): Promise<never> {
          attempts++;
          throw failure;
        }
      }
      const retry = new IntelligentRetryService({ maxRetries: 1, baseDelay: 0, jitterMaxMs: 0 });
      const service = new EnhancedAICompletionService(
        new UnavailableService(fakeConfigService),
        retry
      );

      const rejection = await service.complete(request).catch((error: unknown) => error);

      expect(attempts).toBe(2);
      expect(rejection === failure).toBe(true);
      expect(getAIErrorLogContext(failure, provider)).toEqual({
        provider,
        category,
        ...(failure instanceof ServerError ? { statusCode: 503 } : {}),
      });
    });
  }

  it("reports an SDK stream error event without passing its payload to the sink", async () => {
    const events: unknown[] = [];
    // The real SDK, so that an error event is followed by a completed step as it is in production.
    const model = new MockLanguageModelV1({
      doStream: async () => ({
        stream: simulateReadableStream<LanguageModelV1StreamPart>({
          chunks: [
            { type: "text-delta", textDelta: "ok" },
            { type: "error", error: { statusCode, request } },
            {
              type: "finish",
              finishReason: "error",
              usage: { promptTokens: 1, completionTokens: 1 },
            },
          ],
        }),
        rawCall: { rawPrompt: null, rawSettings: {} },
      }),
    });
    const service = makeService({
      logger: {
        debug() {},
        warn() {},
        systemDebug() {},
        error: (_, fields) => events.push(fields),
      },
      streamText: (options) => streamText({ ...options, model }),
    });
    const pieces: string[] = [];
    for await (const item of service.stream(request)) pieces.push(item.content);

    expect(events).toEqual([{ provider, category: "client", statusCode }]);
    expect(pieces).toEqual(["ok", "ok"]);
  });

  for (const operation of ["complete", "stream", "generateObject"] as const) {
    it(`keeps only safe metadata when ${operation} rejects a request`, async () => {
      const failure = Object.assign(new Error("Bad request"), {
        statusCode,
        requestBodyValues: request,
        responseHeaders: { authorization: request.prompt },
        responseBody: request.prompt,
        cause: new Error(request.prompt),
      });
      const events: unknown[] = [];
      const capture = (_message: string, fields?: unknown) => events.push(fields);
      const systemEvents: unknown[] = [];
      function reject(): never {
        throw failure;
      }
      const service = makeService({
        logger: {
          debug: capture,
          error: capture,
          warn: capture,
          systemDebug: (message, fields) => {
            systemEvents.push(fields);
            capture(message, fields);
          },
        },
        generateText: reject,
        generateObject: reject,
        streamText: reject,
      });

      const run = async () => {
        if (operation === "complete") return service.complete(request);
        if (operation === "stream") return service.stream(request)[Symbol.asyncIterator]().next();
        return service.generateObject({
          ...request,
          schema: z.object({ value: z.string() }),
          messages: [{ role: "user", content: request.prompt }],
        });
      };
      const rejection = await run().catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(AICompletionError);
      expect((rejection as AICompletionError).details?.originalError === failure).toBe(true);
      expect(events).toHaveLength(2);
      expect(events[0]).not.toHaveProperty("model");
      expect(events[1]).toEqual({ provider, category: "client", statusCode });
      // Ordinary debug events are dropped when stderr is an interactive terminal.
      expect(systemEvents).toEqual(operation === "complete" ? [events[1]] : []);
    });
  }
});

function fakeGenerateText() {
  return mock(async () => ({
    text: "ok",
    usage: {},
    toolCalls: undefined,
    steps: undefined,
    finishReason: "stop",
    experimental_providerMetadata: undefined,
  })) as unknown as AICompletionServiceDeps["generateText"] & {
    mock: { calls: unknown[][] };
  };
}

function fakeGenerateObject(returnedObject: unknown) {
  return mock(async () => ({
    object: returnedObject,
  })) as unknown as AICompletionServiceDeps["generateObject"] & {
    mock: { calls: unknown[][] };
  };
}

describe("structured usage", () => {
  const secret = "sensitive-prompt-and-result";
  const request = {
    provider: "anthropic",
    model: "claude-sonnet-5",
    operation: "rule-suggestion" as const,
    messages: [{ role: "user", content: secret }],
    schema: z.object({ value: z.string() }),
  };

  it("keeps the parsed object and separates missing usage from reported zero", async () => {
    const events: InternalUsageEvent[] = [];
    const usageMeter = new InternalUsageMeter(
      (event) => events.push(event),
      () => 123
    );
    const object = { value: secret };
    const generateObject = (async () => ({
      object,
      usage: { promptTokens: 3, completionTokens: 0 },
      providerMetadata: {
        anthropic: { cacheReadInputTokens: 8, cacheCreationInputTokens: 2, extra: secret },
      },
    })) as unknown as AICompletionServiceDeps["generateObject"];
    const withUsage = makeService({ usageMeter, generateObject });
    const withoutUsage = makeService({ usageMeter, generateObject: fakeGenerateObject(object) });

    expect(await withUsage.generateObject(request)).toEqual(object);
    expect(await withoutUsage.generateObject(request)).toEqual(object);

    expect(events).toMatchObject([
      {
        operation: request.operation,
        provider: request.provider,
        model: request.model,
        successful: true,
        retry: false,
        inputTokens: 3,
        outputTokens: 0,
        cacheReadTokens: 8,
        cacheWriteTokens: 2,
      },
      { successful: true, retry: false, inputTokens: null, outputTokens: null },
    ]);
    expect(JSON.stringify(events)).not.toContain(secret);
  });

  it("counts each SDK attempt once, including a retry before a successful parse", async () => {
    const events: InternalUsageEvent[] = [];
    let calls = 0;
    const model = new MockLanguageModelV1({
      modelId: "gpt-4o",
      defaultObjectGenerationMode: "json",
      doGenerate: async () => {
        if (++calls === 1) {
          throw new APICallError({
            message: secret,
            url: "https://example.invalid",
            requestBodyValues: { secret },
            statusCode: 503,
            isRetryable: true,
          });
        }
        return {
          text: JSON.stringify({ value: secret }),
          finishReason: "stop",
          rawCall: { rawPrompt: secret, rawSettings: {} },
          usage: { promptTokens: 11, completionTokens: 2 },
          providerMetadata: { openai: { cachedPromptTokens: 7 } },
        };
      },
    });
    const service = makeService({
      usageMeter: new InternalUsageMeter(
        (event) => events.push(event),
        () => 123
      ),
      resolveModel: async () => ({ provider: "openai", model, route: "loopback-api" }),
    });

    clock.useFakeTimers();
    try {
      const result = service.generateObject({ ...request, provider: undefined, model: undefined });
      await pass(3_000, { stepMs: 100 });
      expect(await result).toEqual({ value: secret });
    } finally {
      clock.useRealTimers();
    }
    expect(calls).toBe(2);
    expect(events).toMatchObject([
      {
        provider: "openai",
        route: "loopback-api",
        model: "gpt-4o",
        successful: false,
        retry: false,
        inputTokens: null,
      },
      { successful: true, retry: true, inputTokens: 11, outputTokens: 2, cacheReadTokens: 7 },
    ]);
    expect(JSON.stringify(events)).not.toContain(secret);
  });

  it("records a failed SDK parse with the usage already returned by the model", async () => {
    const events: InternalUsageEvent[] = [];
    const model = new MockLanguageModelV1({
      modelId: request.model,
      defaultObjectGenerationMode: "json",
      doGenerate: async () => ({
        text: secret,
        finishReason: "stop",
        rawCall: { rawPrompt: secret, rawSettings: {} },
        usage: { promptTokens: 13, completionTokens: 4 },
        providerMetadata: { anthropic: { cacheReadInputTokens: 0 } },
      }),
    });
    const service = makeService({
      resolveModel: async () => ({ provider: request.provider, model, route: "default-api" }),
      usageMeter: new InternalUsageMeter(
        (event) => events.push(event),
        () => 123
      ),
    });

    await expect(service.generateObject(request)).rejects.toBeInstanceOf(AICompletionError);

    expect(events).toMatchObject([
      { successful: false, retry: false, inputTokens: 13, outputTokens: 4, cacheReadTokens: 0 },
    ]);
    expect(JSON.stringify(events)).not.toContain(secret);
  });

  it("retains known counts when validation rejects the returned object", async () => {
    const events: InternalUsageEvent[] = [];
    const generateObject = (async () => ({
      object: { value: 123 },
      usage: { promptTokens: 7, completionTokens: 1 },
    })) as unknown as AICompletionServiceDeps["generateObject"];
    const service = makeService({
      usageMeter: new InternalUsageMeter(
        (event) => events.push(event),
        () => 123
      ),
      generateObject,
    });

    await expect(service.generateObject(request)).rejects.toBeInstanceOf(AICompletionError);
    expect(events).toMatchObject([{ successful: false, inputTokens: 7, outputTokens: 1 }]);
  });
});

function fakeStreamText() {
  return mock(() => ({
    textStream: (async function* () {
      yield "ok";
    })(),
    text: Promise.resolve("ok"),
    usage: Promise.resolve({}),
    toolCalls: Promise.resolve(undefined),
    finishReason: Promise.resolve("stop"),
  })) as unknown as AICompletionServiceDeps["streamText"] & {
    mock: { calls: unknown[][] };
  };
}

describe("DefaultAICompletionService — temperature handling (mt#2733)", () => {
  describe("complete() -> generateText", () => {
    it("omits temperature from the generateText call when the caller did not set one", async () => {
      const generateText = fakeGenerateText();
      const service = makeService({ generateText });

      await service.complete({
        provider: "anthropic",
        model: "claude-sonnet-5",
        prompt: "hi",
      });

      expect(generateText).toHaveBeenCalledTimes(1);
      const callArgs = generateText.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(Object.prototype.hasOwnProperty.call(callArgs, "temperature")).toBe(false);
    });

    it("passes an explicit temperature: 0 through unchanged", async () => {
      const generateText = fakeGenerateText();
      const service = makeService({ generateText });

      await service.complete({
        provider: "anthropic",
        model: "claude-sonnet-5",
        prompt: "hi",
        temperature: 0,
      });

      expect(generateText).toHaveBeenCalledTimes(1);
      const callArgs = generateText.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(callArgs.temperature).toBe(0);
    });

    it("passes an explicit non-zero temperature through unchanged", async () => {
      const generateText = fakeGenerateText();
      const service = makeService({ generateText });

      await service.complete({
        provider: "anthropic",
        model: "claude-sonnet-5",
        prompt: "hi",
        temperature: 0.7,
      });

      const callArgs = generateText.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(callArgs.temperature).toBe(0.7);
    });
  });

  describe("generateObject()", () => {
    const schema = z.object({ ok: z.boolean() });

    it("omits temperature from the generateObject call when the caller did not set one (no 0.3 fabrication)", async () => {
      const generateObject = fakeGenerateObject({ ok: true });
      const service = makeService({ generateObject });

      await service.generateObject({
        provider: "anthropic",
        model: "claude-sonnet-5",
        messages: [{ role: "user", content: "hi" }],
        schema,
      });

      expect(generateObject).toHaveBeenCalledTimes(1);
      const callArgs = generateObject.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(Object.prototype.hasOwnProperty.call(callArgs, "temperature")).toBe(false);
    });

    it("passes an explicit temperature: 0 through unchanged (not clobbered to 0.3)", async () => {
      const generateObject = fakeGenerateObject({ ok: true });
      const service = makeService({ generateObject });

      await service.generateObject({
        provider: "anthropic",
        model: "claude-sonnet-5",
        messages: [{ role: "user", content: "hi" }],
        schema,
        temperature: 0,
      });

      const callArgs = generateObject.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(callArgs.temperature).toBe(0);
    });

    it("passes an explicit non-zero temperature through unchanged", async () => {
      const generateObject = fakeGenerateObject({ ok: true });
      const service = makeService({ generateObject });

      await service.generateObject({
        provider: "anthropic",
        model: "claude-sonnet-5",
        messages: [{ role: "user", content: "hi" }],
        schema,
        temperature: 0.5,
      });

      const callArgs = generateObject.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(callArgs.temperature).toBe(0.5);
    });
  });

  describe("stream() -> streamText", () => {
    it("omits temperature from the streamText call when the caller did not set one", async () => {
      const streamText = fakeStreamText();
      const service = makeService({ streamText });

      const iterator = service.stream({
        provider: "anthropic",
        model: "claude-sonnet-5",
        prompt: "hi",
      });
      // Drain the async generator so streamText is actually invoked.
      for await (const _chunk of iterator) {
        // no-op — just draining
      }

      expect(streamText).toHaveBeenCalledTimes(1);
      const callArgs = streamText.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(Object.prototype.hasOwnProperty.call(callArgs, "temperature")).toBe(false);
    });
  });
});

/**
 * The forwarding contract (mt#4314).
 *
 * Scoped to the CONTRACT rather than to `maxTokens`, deliberately. The defect was not that
 * one field was mistyped — it was that each of the three methods hand-assembles its own call
 * options and nothing asserted a declared request field reaches the SDK. Two of the three
 * forwarded `maxTokens`; `generateObject` did not, so two production callers' caps
 * (`unasked-direction-analyzer` at 2000, `authorship-judge` at 500) had never once been
 * applied. It typechecked, and there is no caller-visible signal of the actual value, so the
 * only way to learn it was to read this file.
 *
 * Pinning `maxTokens` alone would leave the same shape in place for the next field, so these
 * assert per-method that what the caller declares arrives — and that an UNSET field is
 * omitted rather than forwarded as `undefined`, which is mt#2733's separate lesson.
 */
describe("DefaultAICompletionService — request-field forwarding contract (mt#4314)", () => {
  const schema = z.object({ ok: z.boolean() });

  it("complete() forwards the caller's call settings to generateText", async () => {
    const generateText = fakeGenerateText();
    const service = makeService({ generateText });

    await service.complete({
      provider: "anthropic",
      model: "claude-sonnet-5",
      prompt: "hi",
      temperature: 0.5,
      maxTokens: 1234,
    });

    const callArgs = generateText.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(callArgs.temperature).toBe(0.5);
    expect(callArgs.maxTokens).toBe(1234);
  });

  it("stream() forwards the caller's call settings to streamText", async () => {
    const streamText = fakeStreamText();
    const service = makeService({ streamText });

    const iterator = service.stream({
      provider: "anthropic",
      model: "claude-sonnet-5",
      prompt: "hi",
      temperature: 0.5,
      maxTokens: 1234,
    });
    for await (const _chunk of iterator) {
      // no-op — just draining so streamText is actually invoked
    }

    const callArgs = streamText.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(callArgs.temperature).toBe(0.5);
    expect(callArgs.maxTokens).toBe(1234);
  });

  it("generateObject() forwards the caller's call settings — the field that was dropped", async () => {
    const generateObject = fakeGenerateObject({ ok: true });
    const service = makeService({ generateObject });

    await service.generateObject({
      provider: "anthropic",
      model: "claude-sonnet-5",
      messages: [{ role: "user", content: "hi" }],
      schema,
      temperature: 0.5,
      maxTokens: 1234,
    });

    const callArgs = generateObject.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(callArgs.temperature).toBe(0.5);
    expect(callArgs.maxTokens).toBe(1234);
  });

  it("generateObject() forwards mode when the caller sets one", async () => {
    // mt#4317 added `mode` to select the structured-output strategy. It reaches the provider
    // only through this spread, and NO production caller currently sets it — so nothing else
    // in the codebase would notice if the forwarding silently stopped working. Same shape as
    // the `maxTokens` defect this file already pins (PR #3200 R3).
    const generateObject = fakeGenerateObject({ ok: true });
    const service = makeService({ generateObject });

    await service.generateObject({
      provider: "anthropic",
      model: "claude-sonnet-5",
      messages: [{ role: "user", content: "hi" }],
      schema,
      mode: "tool",
    });

    const callArgs = generateObject.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(callArgs.mode).toBe("tool");
  });

  it("generateObject() omits mode when the caller did not set one, so the SDK still picks", async () => {
    // The mt#2733 half again: forwarding `mode: undefined` would hand the SDK an explicit
    // value where it expects absence, which is how a default silently stops being a default.
    const generateObject = fakeGenerateObject({ ok: true });
    const service = makeService({ generateObject });

    await service.generateObject({
      provider: "anthropic",
      model: "claude-sonnet-5",
      messages: [{ role: "user", content: "hi" }],
      schema,
    });

    const callArgs = generateObject.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(callArgs, "mode")).toBe(false);
  });

  it("generateObject() omits maxTokens when the caller did not set one", async () => {
    // The mt#2733 half: absent means absent, not `undefined` handed to the SDK.
    const generateObject = fakeGenerateObject({ ok: true });
    const service = makeService({ generateObject });

    await service.generateObject({
      provider: "anthropic",
      model: "claude-sonnet-5",
      messages: [{ role: "user", content: "hi" }],
      schema,
    });

    const callArgs = generateObject.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(callArgs, "maxTokens")).toBe(false);
  });

  it("complete() omits maxTokens when the caller did not set one", async () => {
    // PR #3156 R1: this path SET the key unconditionally, so an unset cap arrived as
    // `maxTokens: undefined`. Fixing the omission on one method and leaving its siblings
    // is the class-not-instance miss the reviewer caught.
    const generateText = fakeGenerateText();
    const service = makeService({ generateText });

    await service.complete({ provider: "anthropic", model: "claude-sonnet-5", prompt: "hi" });

    const callArgs = generateText.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(callArgs, "maxTokens")).toBe(false);
  });

  it("stream() omits maxTokens when the caller did not set one", async () => {
    const streamText = fakeStreamText();
    const service = makeService({ streamText });

    for await (const _chunk of service.stream({
      provider: "anthropic",
      model: "claude-sonnet-5",
      prompt: "hi",
    })) {
      // draining
    }

    const callArgs = streamText.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(callArgs, "maxTokens")).toBe(false);
  });

  it("all three methods agree on omitting an unset maxTokens", async () => {
    // The contract stated once over all three, so the next method cannot diverge quietly
    // in EITHER direction — forwarding a set value, and omitting an unset one.
    const generateText = fakeGenerateText();
    const generateObject = fakeGenerateObject({ ok: true });
    const streamText = fakeStreamText();
    const service = makeService({ generateText, generateObject, streamText });

    await service.complete({ provider: "anthropic", model: "m", prompt: "hi" });
    await service.generateObject({
      provider: "anthropic",
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      schema,
    });
    for await (const _chunk of service.stream({
      provider: "anthropic",
      model: "m",
      prompt: "hi",
    })) {
      // draining
    }

    const hasKey = [
      generateText.mock.calls[0]?.[0],
      generateObject.mock.calls[0]?.[0],
      streamText.mock.calls[0]?.[0],
    ].map((args) => Object.prototype.hasOwnProperty.call(args as object, "maxTokens"));

    expect(hasKey).toEqual([false, false, false]);
  });

  it("every method that accepts maxTokens actually forwards it", async () => {
    // The contract stated once, over all three, so adding a fourth method without
    // forwarding is a failing test rather than a silent drop.
    const generateText = fakeGenerateText();
    const generateObject = fakeGenerateObject({ ok: true });
    const streamText = fakeStreamText();
    const service = makeService({ generateText, generateObject, streamText });

    await service.complete({ provider: "anthropic", model: "m", prompt: "hi", maxTokens: 77 });
    await service.generateObject({
      provider: "anthropic",
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      schema,
      maxTokens: 77,
    });
    for await (const _chunk of service.stream({
      provider: "anthropic",
      model: "m",
      prompt: "hi",
      maxTokens: 77,
    })) {
      // draining
    }

    const forwarded = [
      generateText.mock.calls[0]?.[0],
      generateObject.mock.calls[0]?.[0],
      streamText.mock.calls[0]?.[0],
    ].map((args) => (args as Record<string, unknown>).maxTokens);

    expect(forwarded).toEqual([77, 77, 77]);
  });
});

// Values the SDK can reject with that are not `Error` instances (mt#5780).
describe("transforming a value that is not an Error", () => {
  const marker = "synthetic-provider-text";

  for (const [label, value] of [
    ["a plain object with no recognised fields", { note: marker, detail: marker, hint: marker }],
    ["a string", marker],
    ["undefined", undefined],
  ] as const) {
    it(`names no provider text for ${label}`, () => {
      const wrapped = transformError(value, "morph", "m") as AICompletionError;

      expect(wrapped.message).toBe(
        "AI completion failed: the provider returned an error with no recognised type or code"
      );
      expect(wrapped.code).toBe("COMPLETION_ERROR");
      // Kept for callers, as for any other rejection.
      expect(wrapped.details?.originalError === value).toBe(true);
    });
  }

  it("keeps the status, the known type and the existing log fields", () => {
    const wrapped = transformError(
      { type: "server_error", statusCode: 503, message: marker },
      "morph",
      "m"
    );

    expect(wrapped.message).toBe("AI completion failed: provider error (server_error, HTTP 503)");
    expect(getAIErrorLogContext(wrapped, "morph")).toMatchObject({ statusCode: 503 });
  });

  it("keeps the mapping a string already had, without the string", () => {
    const wrapped = transformError(`rate limit ${marker}`, "morph", "m") as AICompletionError;

    expect(wrapped.code).toBe("RATE_LIMIT_ERROR");
    expect(wrapped.message.split(marker).length - 1).toBe(0);
  });

  it("does not let the text quoted from an unreadable event choose the mapping", () => {
    const unreadable = new TypeValidationError({
      value: { detail: "API key rate limit" },
      cause: new Error("schema mismatch"),
    });

    const wrapped = transformError(unreadable, "morph", "m") as AICompletionError;

    expect(wrapped.code).toBe("COMPLETION_ERROR");
  });

  it("reads a numeric code in the HTTP error range as the status", () => {
    expect(transformError({ code: 429, message: marker }, "morph", "m").message).toBe(
      "AI completion failed: provider error (HTTP 429)"
    );
  });
});
