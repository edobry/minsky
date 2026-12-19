import { describe, test, expect } from "bun:test";
import { createAnthropic } from "@ai-sdk/anthropic";
import { normalizeAnthropicBaseURL } from "./normalize-anthropic-base-url";
import { buildAnthropicProviderSettings } from "./provider-model-factory";

describe("normalizeAnthropicBaseURL", () => {
  test("appends /v1 to an empty path", () => {
    expect(normalizeAnthropicBaseURL("https://api.anthropic.com")).toBe(
      "https://api.anthropic.com/v1"
    );
  });

  test("appends /v1 to a bare slash path", () => {
    expect(normalizeAnthropicBaseURL("https://api.anthropic.com/")).toBe(
      "https://api.anthropic.com/v1"
    );
  });

  test("leaves a URL already ending in /v1 unchanged", () => {
    expect(normalizeAnthropicBaseURL("https://api.anthropic.com/v1")).toBe(
      "https://api.anthropic.com/v1"
    );
  });

  test("trims a trailing slash from a path-bearing URL", () => {
    expect(normalizeAnthropicBaseURL("https://api.anthropic.com/v1/")).toBe(
      "https://api.anthropic.com/v1"
    );
  });

  test("leaves a path-bearing gateway URL unchanged", () => {
    expect(normalizeAnthropicBaseURL("https://gateway.example/anthropic")).toBe(
      "https://gateway.example/anthropic"
    );
  });

  test("keeps undefined as undefined", () => {
    expect(normalizeAnthropicBaseURL(undefined)).toBeUndefined();
  });

  test("returns an unparseable string unchanged", () => {
    expect(normalizeAnthropicBaseURL("not a url")).toBe("not a url");
  });
});

describe("anthropic provider request URL", () => {
  test("baseURL without /v1 yields a request URL ending in /v1/messages", async () => {
    const requested: string[] = [];
    const fakeFetch = (async (input: RequestInfo | URL) => {
      requested.push(String(input));
      return new Response("{}", { status: 500 });
    }) as unknown as typeof fetch;

    const settings = buildAnthropicProviderSettings({
      provider: "anthropic",
      supportedCapabilities: [],
      apiKey: "test-key",
      baseURL: "https://api.anthropic.com",
    });
    const provider = createAnthropic({ ...settings, fetch: fakeFetch });
    const model = provider("claude-sonnet-5");

    try {
      await model.doGenerate({
        inputFormat: "prompt",
        mode: { type: "regular" },
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      });
    } catch {
      // The fake fetch answers 500; only the requested URL matters here.
    }

    expect(requested.length).toBe(1);
    expect(requested[0]).toBe("https://api.anthropic.com/v1/messages");
  });
});
