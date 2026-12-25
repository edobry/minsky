import { describe, test, expect } from "bun:test";
import { APICallError } from "ai";
import { applyEditPattern } from "../../ai/edit-pattern-service";
import type { AICompletionServiceDeps } from "../../ai/completion-service";
import type { Configuration } from "../../configuration/schemas/index";
import { getCredentialProvider, listCredentialProviders } from "./index";
import { checkMorphKey, morphProvider, type FetchLike } from "./morph";

const FAKE_KEY = "made-up-bakery-value";

function answering(status: number, body: unknown = {}) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, headers: init.headers });
    return { status, ok: status >= 200 && status < 300, json: async () => body };
  };
  return { calls, fetchImpl };
}

/** A configuration holding `value` at a dotted path, with the Morph provider on. */
function configWithValueAt(path: string, value: string): Configuration {
  const config: Record<string, unknown> = { ai: { providers: { morph: { enabled: true } } } };
  const parts = path.split(".");
  const leaf = parts.pop() as string;
  let node = config;
  for (const part of parts) {
    node[part] ??= {};
    node = node[part] as Record<string, unknown>;
  }
  node[leaf] = value;
  return config as unknown as Configuration;
}

describe("the Morph credential provider", () => {
  test("is registered and listed", () => {
    expect(getCredentialProvider("morph")).toBe(morphProvider);
    expect(listCredentialProviders().map((p) => p.id)).toContain("morph");
  });

  test("stores the key where the edit service reads it", async () => {
    let calls = 0;
    const generateText = (async () => {
      calls += 1;
      throw new APICallError({
        message: "made-up provider text",
        url: "https://provider.invalid/v1/chat/completions",
        requestBodyValues: {},
        statusCode: 401,
        isRetryable: false,
      });
    }) as unknown as AICompletionServiceDeps["generateText"];
    const config = configWithValueAt(morphProvider.configPath, FAKE_KEY);

    // "refused", not "has no API key": the edit service found the value and sent it.
    await expect(
      applyEditPattern("one\ntwo\n", "three", undefined, { config, completion: { generateText } })
    ).rejects.toThrow("The morph provider refused");
    expect(calls).toBe(1);
  });
});

describe("checkMorphKey", () => {
  test("sends the key as a Bearer header, never in the URL", async () => {
    const { calls, fetchImpl } = answering(200, { data: [{ id: "a" }, { id: "b" }] });

    const result = await checkMorphKey(FAKE_KEY, fetchImpl);

    expect(result).toEqual({
      ok: true,
      detail: "2 models accessible",
      status: "2 models accessible",
    });
    expect(calls).toEqual([
      {
        url: "https://api.morphllm.com/v1/models",
        headers: { Authorization: `Bearer ${FAKE_KEY}` },
      },
    ]);
  });

  test("reports a 401 as unauthorized", async () => {
    const result = await checkMorphKey(FAKE_KEY, answering(401).fetchImpl);

    expect(result.ok).toBe(false);
    expect(result.unauthorized).toBe(true);
  });

  test("reports another failure by its status alone", async () => {
    const result = await checkMorphKey(FAKE_KEY, answering(500, { error: FAKE_KEY }).fetchImpl);

    expect(result).toEqual({ ok: false, detail: "HTTP 500" });
  });

  test("rejects a reply that is not a model list", async () => {
    const result = await checkMorphKey(FAKE_KEY, answering(200, { echo: FAKE_KEY }).fetchImpl);

    expect(result.ok).toBe(false);
    expect(result.detail).not.toContain(FAKE_KEY);
  });

  test.each(["Error", "TimeoutError"])("does not repeat the text of a thrown %s", async (name) => {
    const fetchImpl: FetchLike = async () => {
      throw Object.assign(new Error(`invalid header: Bearer ${FAKE_KEY}`), { name });
    };

    const result = await checkMorphKey(FAKE_KEY, fetchImpl);

    expect(result.ok).toBe(false);
    expect(result.detail).toStartWith("network error");
    expect(result.detail).not.toContain(FAKE_KEY);
  });

  test("does not repeat a JSON parse error", async () => {
    const fetchImpl: FetchLike = async () => ({
      status: 200,
      ok: true,
      json: async () => {
        throw new SyntaxError(`Unexpected token in ${FAKE_KEY}`);
      },
    });

    const result = await checkMorphKey(FAKE_KEY, fetchImpl);

    expect(result).toEqual({ ok: false, detail: "response was not valid JSON" });
  });
});
