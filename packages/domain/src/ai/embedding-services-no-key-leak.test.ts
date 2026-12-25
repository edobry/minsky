/**
 * mt#6390: no embedding service puts its key in the address of a request, or
 * the key, the address or a response's text into a result, a log line, a thrown
 * error or the health tracker.
 *
 * Every request goes through a stand-in `fetch` that sends it to a server on
 * this machine. A network failure throws an error that quotes the whole request
 * and carries the address beside the message, as the runtime's own does.
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { GeminiEmbeddingService } from "./embedding-service-gemini";
import { OpenAIEmbeddingService } from "./embedding-service-openai";
import { EmbeddingsHealthTracker } from "./embeddings-health-tracker";
import { IntelligentRetryService } from "./intelligent-retry-service";
import { ProviderInputError, RateLimitError } from "./enhanced-error-types";
import { isRequestTimeoutError, isRetryableAIError } from "./request-resilience";
import type { EmbeddingService } from "./embeddings/types";

/** No vendor issues anything of this shape. */
const MARKER = "made-up-marker-rye-loaf";

const CONSOLE_METHODS = ["log", "info", "warn", "error", "debug"] as const;

type Mode =
  | { kind: "ok" | "echo-fields" | "echo-text" | "not-json" | "key-as-code" | "stalls" }
  | { kind: "unreachable" | "timeout" };

const FAILURES: Array<[string, Mode, number]> = [
  ["a body that echoes the request", { kind: "echo-fields" }, 400],
  ["a text body that echoes the request", { kind: "echo-text" }, 400],
  ["a body that names the key as its code", { kind: "key-as-code" }, 400],
  ["a refusal", { kind: "echo-fields" }, 401],
  ["a rate limit", { kind: "echo-fields" }, 429],
  ["a server error", { kind: "echo-fields" }, 500],
  ["a success that is not JSON", { kind: "not-json" }, 200],
  ["a network failure", { kind: "unreachable" }, 0],
  ["a timeout", { kind: "timeout" }, 0],
  ["a body that stalls", { kind: "stalls" }, 200],
];

let mode: Mode = { kind: "ok" };
let status = 200;
let addresses: string[] = [];
let sentHeaders: Headers[] = [];
let logged: string[] = [];

async function answer(request: Request): Promise<Response> {
  const headers = [...request.headers].map(([name, value]) => `${name}: ${value}`).join("; ");
  const echo = `${request.url} [${headers}] ${MARKER}`;
  const init = { status, headers: { "retry-after": "0" } };
  if (mode.kind === "ok") {
    return Response.json({ embedding: { values: [1] }, data: [{ embedding: [1] }] }, init);
  }
  if (mode.kind === "echo-text" || mode.kind === "not-json") return new Response(echo, init);
  const code = mode.kind === "key-as-code" ? MARKER : echo;
  return Response.json({ error: { code, type: code, status: code, message: echo } }, init);
}

const realFetch = globalThis.fetch;
const realConsole = CONSOLE_METHODS.map((name) => [name, console[name]] as const);
const realWrites = [process.stdout, process.stderr].map((s) => [s, s.write] as const);
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: answer });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const address = String(input);
    addresses.push(address);
    sentHeaders.push(new Headers(init?.headers));
    if (mode.kind === "unreachable" || mode.kind === "timeout") {
      const quoted = JSON.stringify([...new Headers(init?.headers)]);
      const error = Object.assign(new Error(`could not send ${address} ${quoted}`), {
        path: address,
      });
      if (mode.kind === "timeout") error.name = "TimeoutError";
      throw error;
    }
    if (mode.kind === "stalls") {
      const error = new Error(`body of ${address} did not finish: ${MARKER}`);
      error.name = "TimeoutError";
      return new Response(new ReadableStream({ start: (stream) => stream.error(error) }));
    }
    const { pathname, search } = new URL(address);
    return realFetch(`http://127.0.0.1:${server.port}${pathname}${search}`, init);
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
  server.stop(true);
  EmbeddingsHealthTracker.resetForTest();
});

beforeEach(() => {
  addresses = [];
  sentHeaders = [];
});

/** A retry service of its own per call: one attempt, and no shared breaker. */
const once = () =>
  new IntelligentRetryService({ maxRetries: 0, baseDelay: 1, maxDelay: 1, jitterMaxMs: 0 });

const SERVICES: Array<[string, () => EmbeddingService, string]> = [
  ["gemini", () => new GeminiEmbeddingService(MARKER, 8, 5_000, once()), "x-goog-api-key"],
  [
    "openai",
    () => new OpenAIEmbeddingService(MARKER, "https://api.example.test/v1", "m", once(), 5_000),
    "authorization",
  ],
];

/** Run `call` with the console, both output streams and the health tracker recorded. */
async function seenBy(call: () => Promise<unknown>): Promise<{ text: string; error?: Error }> {
  logged = [];
  EmbeddingsHealthTracker.resetForTest();
  const tracker = EmbeddingsHealthTracker.getInstance();
  tracker.recordError = async (...parts: string[]) => void logged.push(parts.join(" "));
  for (const [name] of realConsole) {
    console[name] = (...parts: unknown[]) => void logged.push(parts.map(String).join(" "));
  }
  for (const [stream] of realWrites) {
    stream.write = ((chunk: unknown) => {
      logged.push(String(chunk));
      return true;
    }) as typeof stream.write;
  }
  let outcome: string;
  let error: Error | undefined;
  try {
    outcome = JSON.stringify(await call());
  } catch (caught) {
    error = caught as Error;
    // `Bun.inspect` shows every property, as a logger given the error would.
    outcome = `thrown: ${error.message} ${error.stack} ${Bun.inspect(error)}`;
  } finally {
    for (const [name, method] of realConsole) console[name] = method;
    for (const [stream, write] of realWrites) stream.write = write;
  }
  return { text: [outcome, ...logged].join("\n"), error };
}

describe.each(SERVICES)("%s embedding service", (_name, create, keyHeader) => {
  test("the key travels in a header and never in the address", async () => {
    mode = { kind: "ok" };
    status = 200;

    await create().generateEmbedding("a sentence");

    expect(addresses.filter((address) => address.includes(MARKER))).toEqual([]);
    expect(sentHeaders[0]?.get(keyHeader)).toContain(MARKER);
  });

  test("success and every failure repeat neither the key nor the address", async () => {
    const faults: string[] = [];
    for (const [label, next, code] of [["success", { kind: "ok" }, 200] as const, ...FAILURES]) {
      mode = next;
      status = code;
      addresses = [];
      const { text, error } = await seenBy(() => create().generateEmbedding("a sentence"));

      expect(addresses.length).toBeGreaterThan(0);
      expect(Boolean(error)).toBe(label !== "success");
      if (text.includes(MARKER)) faults.push(`${label}: repeats the key`);
      if (addresses.some((address) => text.includes(address.split("?")[0] as string))) {
        faults.push(`${label}: repeats the request address`);
      }
    }

    expect(faults).toEqual([]);
  });
});

/** The callers that decide what to do with a failure still can. */
describe.each(SERVICES)("%s embedding errors stay classifiable", (_name, create) => {
  const failWith = async (next: Mode, code: number) => {
    mode = next;
    status = code;
    return (await seenBy(() => create().generateEmbedding("a sentence"))).error as Error;
  };

  test("a rejected request is an input error and says its status", async () => {
    const error = await failWith({ kind: "echo-fields" }, 400);
    expect(error).toBeInstanceOf(ProviderInputError);
    expect(error.message).toContain("400 Bad Request");
  });

  test("a rate limit is retryable", async () => {
    const error = await failWith({ kind: "echo-fields" }, 429);
    expect(error).toBeInstanceOf(RateLimitError);
    expect(isRetryableAIError(error)).toBe(true);
  });

  test("a timeout, before or during the body, is a timeout", async () => {
    expect(isRequestTimeoutError(await failWith({ kind: "timeout" }, 0))).toBe(true);
    expect(isRequestTimeoutError(await failWith({ kind: "stalls" }, 200))).toBe(true);
  });
});
