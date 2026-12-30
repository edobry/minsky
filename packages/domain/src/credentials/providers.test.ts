/**
 * Provider tests (mt#1426).
 *
 * Verifies each provider correctly classifies the four common outcomes:
 *   - 401 (auth failure)
 *   - 403 (scope gap, for github.test only)
 *   - 200 with payload (success)
 *   - network error
 *
 * Uses a global fetch stub. Tests do NOT hit real APIs — the URL matched
 * against is the canonical URL each provider declares.
 */
import { describe, it, expect, afterEach, mock } from "bun:test";
import { supabaseProvider } from "./providers/supabase";
import { githubProvider } from "./providers/github";
import { anthropicProvider } from "./providers/anthropic";
import { tailscaleProvider } from "./providers/tailscale";
import { getCredentialProvider } from "./providers";
import { createModelListProvider } from "./providers/model-list-provider";
import { openaiSpec } from "./providers/openai";
import { cohereSpec } from "./providers/cohere";
import { mistralSpec } from "./providers/mistral";

const MODEL_LIST_PROVIDERS = { openai: openaiSpec, cohere: cohereSpec, mistral: mistralSpec };

type FetchHandler = (url: string, init?: RequestInit) => Response | Promise<Response>;

function installFetchStub(handler: FetchHandler): { restore: () => void } {
  const original = globalThis.fetch;
  globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    return handler(url, init);
  }) as unknown as typeof fetch;
  return {
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function statusResponse(status: number, statusText = ""): Response {
  return new Response("", { status, statusText });
}

describe("the providers for OpenAI, Cohere and Mistral (mt#6390)", () => {
  let stub: { restore: () => void } | null = null;
  afterEach(() => {
    stub?.restore();
    stub = null;
  });

  const CASES = [
    ["openai", "https://api.openai.com/v1/models", { data: [{}, {}] }],
    ["cohere", "https://api.cohere.com/v1/models", { models: [{}, {}] }],
    ["mistral", "https://api.mistral.ai/v1/models", { data: [{}, {}] }],
  ] as const;

  it.each(CASES)("%s: lists models with a bearer header", async (id, url, body) => {
    const sent: Array<[string, string | null]> = [];
    stub = installFetchStub((address, init) => {
      sent.push([address, new Headers(init?.headers).get("authorization")]);
      return jsonResponse(body);
    });

    const provider = createModelListProvider(MODEL_LIST_PROVIDERS[id], {
      readBaseURL: () => undefined,
    });
    const result = await provider.validate("made-up-key");

    expect(result).toMatchObject({ ok: true, detail: "2 models accessible" });
    expect(sent).toEqual([[url, "Bearer made-up-key"]]);
  });

  const IDS: Array<keyof typeof MODEL_LIST_PROVIDERS> = ["openai", "cohere", "mistral"];

  it.each(IDS)("%s: a configured address gets the key, not the vendor", async (id) => {
    const sent: string[] = [];
    stub = installFetchStub((address) => {
      sent.push(address);
      return jsonResponse({ data: [], models: [] });
    });
    const provider = createModelListProvider(MODEL_LIST_PROVIDERS[id], {
      readBaseURL: () => "https://proxy.example.test/v1/",
    });

    await provider.validate("made-up-key");

    expect(sent).toEqual(["https://proxy.example.test/v1/models"]);
  });

  it("cohere: a configured /v2 address lists models under /v1", () => {
    expect(MODEL_LIST_PROVIDERS.cohere.modelsURL("https://proxy.example.test/v2")).toBe(
      "https://proxy.example.test/v1/models"
    );
  });

  it.each(IDS)("%s: is stored under its own setting, file setting included", (id) => {
    const provider = getCredentialProvider(id);
    expect(provider?.configPath).toBe(`ai.providers.${id}.apiKey`);
    expect(provider?.otherKeySettings).toContain(`ai.providers.${id}.apiKeyFile`);
  });
});

describe("supabaseProvider", () => {
  let stub: { restore: () => void } | null = null;
  afterEach(() => {
    stub?.restore();
    stub = null;
  });

  it("validates a token by listing projects and reports the count", async () => {
    stub = installFetchStub(() => jsonResponse([{ id: "p1" }, { id: "p2" }]));
    const result = await supabaseProvider.validate("sbp_test");
    expect(result.ok).toBe(true);
    expect(result.detail).toContain("2 projects visible");
  });

  it("treats 401 as unauthorized", async () => {
    stub = installFetchStub(() => statusResponse(401, "Unauthorized"));
    const result = await supabaseProvider.validate("sbp_bad");
    expect(result.ok).toBe(false);
    expect(result.unauthorized).toBe(true);
  });

  it("treats 403 as forbidden", async () => {
    stub = installFetchStub(() => statusResponse(403, "Forbidden"));
    const result = await supabaseProvider.validate("sbp_limited");
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("Management API permissions");
  });

  it("reports network errors", async () => {
    stub = installFetchStub(() => {
      throw new Error("ECONNREFUSED");
    });
    const result = await supabaseProvider.validate("sbp_x");
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("network error");
  });
});

describe("githubProvider", () => {
  let stub: { restore: () => void } | null = null;
  afterEach(() => {
    stub?.restore();
    stub = null;
  });

  it("validate confirms identity via /user", async () => {
    stub = installFetchStub(() => jsonResponse({ login: "octocat" }));
    const result = await githubProvider.validate("ghp_x");
    expect(result.ok).toBe(true);
    expect(result.detail).toContain("@octocat");
  });

  it("validate 401 returns unauthorized", async () => {
    stub = installFetchStub(() => statusResponse(401, "Unauthorized"));
    const result = await githubProvider.validate("ghp_bad");
    expect(result.ok).toBe(false);
    expect(result.unauthorized).toBe(true);
  });

  it("test reports scope-gap on 403 from /user/repos", async () => {
    let call = 0;
    stub = installFetchStub((url) => {
      call += 1;
      if (url.includes("/user/repos")) {
        return statusResponse(403, "Forbidden");
      }
      return jsonResponse({ login: "octocat" });
    });
    const result = await githubProvider.test("ghp_scoped");
    expect(call).toBe(2);
    expect(result.ok).toBe(true);
    expect(result.scopeGap).toBe(true);
    expect(result.detail).toContain("repo");
  });

  it("test reports success when both /user and /user/repos succeed", async () => {
    stub = installFetchStub((url) => {
      if (url.includes("/user/repos")) return jsonResponse([{ name: "demo" }]);
      return jsonResponse({ login: "octocat" });
    });
    const result = await githubProvider.test("ghp_full");
    expect(result.ok).toBe(true);
    expect(result.scopeGap).toBeFalsy();
    expect(result.detail).toContain("scope present");
  });
});

describe("anthropicProvider", () => {
  let stub: { restore: () => void } | null = null;
  afterEach(() => {
    stub?.restore();
    stub = null;
  });

  it("validates by listing models", async () => {
    stub = installFetchStub(() =>
      jsonResponse({
        data: [
          { id: "claude-opus-4-7" },
          { id: "claude-sonnet-4-6" },
          { id: "claude-haiku-4-5-20251001" },
        ],
      })
    );
    const result = await anthropicProvider.validate("sk-ant-x");
    expect(result.ok).toBe(true);
    expect(result.detail).toContain("3 models accessible");
  });

  it("treats 401 as unauthorized", async () => {
    stub = installFetchStub(() => statusResponse(401, "Unauthorized"));
    const result = await anthropicProvider.validate("sk-ant-bad");
    expect(result.ok).toBe(false);
    expect(result.unauthorized).toBe(true);
  });

  it("uses x-api-key header (not Bearer)", async () => {
    const captured: { headers: Record<string, string> | null } = { headers: null };
    stub = installFetchStub((_url, init) => {
      const headers = init?.headers as Record<string, string> | undefined;
      captured.headers = headers ?? null;
      return jsonResponse({ data: [] });
    });
    await anthropicProvider.validate("sk-ant-x");
    expect(captured.headers).not.toBeNull();
    const headers = captured.headers ?? {};
    expect(headers["x-api-key"]).toBe("sk-ant-x");
    expect(headers["anthropic-version"]).toBeDefined();
  });
});

describe("tailscaleProvider", () => {
  const SECRET = "tskey-client-kMadeUpCNTRL-InventedForThisTestOnly";
  let stub: { restore: () => void } | null = null;
  afterEach(() => {
    stub?.restore();
    stub = null;
  });

  it("is registered for tailscale.oauthClientSecret", () => {
    expect(getCredentialProvider("tailscale")).toBe(tailscaleProvider);
    expect(tailscaleProvider.configPath).toBe("tailscale.oauthClientSecret");
  });

  it("accepts a client secret that gives an access token, and shows neither", async () => {
    const urls: string[] = [];
    stub = installFetchStub((url) => {
      urls.push(url);
      return jsonResponse({ access_token: "tskey-api-made-up", scope: "auth_keys" });
    });

    const result = await tailscaleProvider.validate(SECRET);

    expect(result.ok).toBe(true);
    expect(result.scopeGap).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain("tskey");
    // The secret travels in the body: an address ends up in logs along the way.
    expect(urls).toEqual(["https://api.tailscale.com/api/v2/oauth/token"]);
  });

  const withScope = (scope?: string) =>
    installFetchStub(() => jsonResponse({ access_token: "made-up", scope }));

  it("names the missing scope, and extra ones, as a warning", async () => {
    stub = withScope("devices:core:read");
    const missing = await tailscaleProvider.test(SECRET);
    expect(missing).toMatchObject({ ok: true, scopeGap: true });
    expect(missing.detail).toContain("lacks the auth_keys scope");
    expect(missing.detail).toContain("devices:core:read");
    stub.restore();

    stub = withScope("auth_keys devices:core dns");
    const extra = await tailscaleProvider.test(SECRET);
    expect(extra).toMatchObject({ ok: true, scopeGap: true });
    expect(extra.detail).toContain("devices:core, dns");
    expect(extra.detail).not.toContain("lacks");
    stub.restore();

    stub = withScope("all");
    expect((await tailscaleProvider.test(SECRET)).detail).toContain("more than auth_keys: all");
  });

  it("does not repeat a scope that has another form than a scope name", async () => {
    stub = withScope(`auth_keys ${SECRET}`);

    const result = await tailscaleProvider.test(SECRET);

    expect(result.scopeGap).toBe(true);
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("says when Tailscale named no scopes", async () => {
    stub = withScope(undefined);

    const result = await tailscaleProvider.test(SECRET);

    expect(result.ok).toBe(true);
    expect(result.detail).toContain("did not name its scopes");
  });

  it("refuses an invalid secret and a reply without a token", async () => {
    stub = installFetchStub(() => statusResponse(401));
    expect(await tailscaleProvider.validate(SECRET)).toMatchObject({
      ok: false,
      unauthorized: true,
    });
    stub.restore();

    stub = installFetchStub(() => jsonResponse({}));
    expect((await tailscaleProvider.validate(SECRET)).ok).toBe(false);
  });
});
