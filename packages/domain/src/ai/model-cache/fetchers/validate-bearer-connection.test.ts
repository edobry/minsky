import { describe, test, expect, afterEach } from "bun:test";
import {
  formatModelFetchDiagnostics,
  getModelFetchDiagnostics,
  validateBearerModelsEndpoint,
} from "./validate-bearer-connection";
import { ModelCacheError, ModelFetchError, type ModelFetchConfig } from "../types";

const DEFAULT_BASE_URL = "https://api.example.test/v1";
const MODELS_ENDPOINT = "/models";
const LABEL = "Example";

const realFetch = globalThis.fetch;
const realSetTimeout = globalThis.setTimeout;

interface CapturedCall {
  url: string;
  init: RequestInit | undefined;
}

describe("validateBearerModelsEndpoint", () => {
  afterEach(() => {
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realSetTimeout;
  });

  /** Stub fetch with the given response (or throw), recording each call. */
  function stubFetch(respond: () => Response | Promise<Response>): CapturedCall[] {
    const calls: CapturedCall[] = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return respond();
    }) as typeof fetch;
    return calls;
  }

  /** Record the delay of every setTimeout call while still scheduling it for real. */
  function recordTimeoutDelays(): number[] {
    const delays: number[] = [];
    globalThis.setTimeout = ((handler: () => void, delay?: number) => {
      delays.push(delay ?? 0);
      return realSetTimeout(handler, delay);
    }) as typeof setTimeout;
    return delays;
  }

  test("returns true for an ok response and sends the bearer request", async () => {
    const calls = stubFetch(() => new Response("{}", { status: 200 }));
    const config: ModelFetchConfig = { apiKey: "sk-test" };

    const result = await validateBearerModelsEndpoint(
      config,
      DEFAULT_BASE_URL,
      MODELS_ENDPOINT,
      LABEL
    );

    expect(result).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${DEFAULT_BASE_URL}${MODELS_ENDPOINT}`);
    expect(calls[0]?.init?.method).toBe("GET");
    expect(calls[0]?.init?.headers).toEqual({
      Authorization: "Bearer sk-test",
      "Content-Type": "application/json",
    });
  });

  test("prefers config.baseURL over the default", async () => {
    const calls = stubFetch(() => new Response("{}", { status: 200 }));

    await validateBearerModelsEndpoint(
      { apiKey: "k", baseURL: "https://override.test/v2" },
      DEFAULT_BASE_URL,
      MODELS_ENDPOINT,
      LABEL
    );

    expect(calls[0]?.url).toBe("https://override.test/v2/models");
  });

  test("returns false for a non-ok response", async () => {
    stubFetch(() => new Response("nope", { status: 401 }));

    const result = await validateBearerModelsEndpoint(
      { apiKey: "bad" },
      DEFAULT_BASE_URL,
      MODELS_ENDPOINT,
      LABEL
    );

    expect(result).toBe(false);
  });

  test("returns false when fetch throws", async () => {
    stubFetch(() => {
      throw new Error("network down");
    });

    const result = await validateBearerModelsEndpoint(
      { apiKey: "k" },
      DEFAULT_BASE_URL,
      MODELS_ENDPOINT,
      LABEL
    );

    expect(result).toBe(false);
  });

  test("returns false when the request is aborted by the timeout", async () => {
    globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new Error("The operation was aborted"))
        );
      })) as typeof fetch;

    const result = await validateBearerModelsEndpoint(
      { apiKey: "k", timeout: 5 },
      DEFAULT_BASE_URL,
      MODELS_ENDPOINT,
      LABEL
    );

    expect(result).toBe(false);
  });

  test("caps the abort timeout at 10s when a larger timeout is configured", async () => {
    stubFetch(() => new Response("{}", { status: 200 }));
    const delays = recordTimeoutDelays();

    await validateBearerModelsEndpoint(
      { apiKey: "k", timeout: 60000 },
      DEFAULT_BASE_URL,
      MODELS_ENDPOINT,
      LABEL
    );

    expect(delays).toContain(10000);
    expect(delays).not.toContain(60000);
  });

  test("honors a configured timeout below the cap", async () => {
    stubFetch(() => new Response("{}", { status: 200 }));
    const delays = recordTimeoutDelays();

    await validateBearerModelsEndpoint(
      { apiKey: "k", timeout: 2500 },
      DEFAULT_BASE_URL,
      MODELS_ENDPOINT,
      LABEL
    );

    expect(delays).toContain(2500);
  });

  test("caps the default 30s timeout at 10s when none is configured", async () => {
    stubFetch(() => new Response("{}", { status: 200 }));
    const delays = recordTimeoutDelays();

    await validateBearerModelsEndpoint({ apiKey: "k" }, DEFAULT_BASE_URL, MODELS_ENDPOINT, LABEL);

    expect(delays).toContain(10000);
  });
});

describe("getModelFetchDiagnostics", () => {
  const TEXT = "PROVIDERMARKER";

  test("keeps error type, known code and status", () => {
    const error = new ModelFetchError(TEXT, "openai", "API_REQUEST_FAILED", 429, { url: TEXT });

    expect(getModelFetchDiagnostics(error)).toEqual({
      errorType: "ModelFetchError",
      code: "API_REQUEST_FAILED",
      statusCode: 429,
    });
    expect(formatModelFetchDiagnostics(error)).toBe(
      "ModelFetchError API_REQUEST_FAILED (HTTP 429)"
    );
  });

  test("takes the status from a nested cause without reading its text", () => {
    const cause = Object.assign(new Error(TEXT), { statusCode: 503 });

    expect(getModelFetchDiagnostics(new TypeError(TEXT, { cause }))).toEqual({
      errorType: "TypeError",
      statusCode: 503,
    });
  });

  test("drops unrecognised names, codes and statuses", () => {
    const error = Object.assign(new Error(TEXT), { code: TEXT, statusCode: TEXT });
    error.name = TEXT;

    expect(getModelFetchDiagnostics(error)).toEqual({ errorType: "Error" });
    expect(getModelFetchDiagnostics(TEXT)).toEqual({ errorType: "unknown" });
    expect(getModelFetchDiagnostics(undefined)).toEqual({ errorType: "unknown" });
    expect(getModelFetchDiagnostics({ statusCode: 200.5 })).toEqual({ errorType: "unknown" });
  });

  test("keeps the codes of a failure to write the cache (mt#6055)", () => {
    for (const code of ["DIRECTORY_CREATE_ERROR", "METADATA_READ_ERROR"]) {
      const error = new ModelCacheError(TEXT, "openai", "refresh_provider", code);
      expect(formatModelFetchDiagnostics(error)).toBe(`ModelCacheError ${code}`);
    }
    for (const code of ["EACCES", "EPERM", "ENOSPC", "EROFS", "ENOENT"]) {
      const error = Object.assign(new Error(TEXT), { code });
      expect(getModelFetchDiagnostics(error)).toEqual({ errorType: "Error", code });
    }
  });

  test("survives an error that rejects inspection", () => {
    const hostile = new Proxy(new Error(TEXT), {
      getPrototypeOf() {
        throw new Error(TEXT);
      },
    });

    expect(getModelFetchDiagnostics(hostile)).toEqual({ errorType: "unknown" });
  });
});
