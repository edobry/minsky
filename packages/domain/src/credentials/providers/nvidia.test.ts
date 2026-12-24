import { afterEach, describe, expect, it, mock } from "bun:test";

import { listCredentialProviders } from "./index";
import { createNvidiaProvider, NVIDIA_CHECK_MODELS } from "./nvidia";

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});

/** Answer each request by address; returns the requests made. */
function stubFetch(answer: (url: string, model: string) => Response): string[] {
  const sent: string[] = [];
  globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const model = init?.body ? (JSON.parse(String(init.body)) as { model: string }).model : "";
    sent.push(url);
    return answer(url, model);
  }) as unknown as typeof fetch;
  return sent;
}

const provider = createNvidiaProvider({ readBaseURL: () => undefined });
const CHAT = "https://integrate.api.nvidia.com/v1/chat/completions";
const accepted = () => Response.json({ choices: [{}] });

describe("nvidiaProvider", () => {
  it("is listed with a name, the key page and guidance", () => {
    const listed = listCredentialProviders().find((p) => p.id === "nvidia");
    expect(listed).toMatchObject({
      displayName: "NVIDIA",
      acquireUrl: "https://build.nvidia.com/settings/api-keys",
      configPath: "ai.providers.nvidia.apiKey",
    });
    expect(listed?.scopeGuidance).toContain("nvapi-");
  });

  it("accepts a key that the chat request accepts", async () => {
    const sent = stubFetch(accepted);
    expect(await provider.validate("made-up-key")).toMatchObject({ ok: true });
    expect(sent).toEqual([CHAT]);
  });

  it.each([401, 403])("reports %d as a refused key", async (status) => {
    stubFetch(() => new Response("", { status }));
    expect(await provider.validate("made-up-key")).toMatchObject({
      ok: false,
      unauthorized: true,
    });
  });

  it("is not made valid by the public model list answering 200", async () => {
    stubFetch((url) =>
      url.endsWith("/models") ? Response.json({ data: [] }) : new Response("", { status: 403 })
    );
    expect((await provider.validate("made-up-key")).ok).toBe(false);
  });

  it("moves to the next model when one is gone", async () => {
    stubFetch((_url, model) =>
      model === NVIDIA_CHECK_MODELS[0] ? new Response("", { status: 410 }) : accepted()
    );
    expect((await provider.validate("made-up-key")).ok).toBe(true);
  });

  it.each([404, 410])("does not call the key bad when every model is %d", async (status) => {
    stubFetch(() => new Response("", { status }));
    const result = await provider.validate("made-up-key");
    expect(result.ok).toBe(false);
    expect(result.unauthorized).toBeUndefined();
    expect(result.detail).toContain("the key was not checked");
  });

  it("does not call the key bad on a network failure", async () => {
    stubFetch(() => {
      throw new Error("ECONNREFUSED");
    });
    const result = await provider.validate("made-up-key");
    expect(result.detail).toContain("network error");
    expect(result.unauthorized).toBeUndefined();
  });
});
