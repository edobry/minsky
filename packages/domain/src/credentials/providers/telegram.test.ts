/**
 * Telegram provider tests (mt#2419). Mirrors providers.test.ts's global-fetch
 * stub pattern. The Pulumi-backed store/isConfigured paths are exercised at
 * the resolver level only (no real pulumi subprocess in unit tests).
 */
import { describe, it, expect, afterEach, mock } from "bun:test";
import {
  readTokenFromPulumi,
  resolveInfraDir,
  storeTokenInPulumi,
  TELEGRAM_PULUMI_SECRET_KEY,
  telegramProvider,
  type PulumiConfigRun,
  type PulumiWrite,
} from "./telegram";
import { join } from "path";

/** Shared fixture bot username (extracted per no-magic-string-duplication). */
const TEST_BOT_USERNAME = "minsky_alerts_bot";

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

describe("telegramProvider.validate (getMe)", () => {
  let stub: { restore: () => void } | null = null;
  afterEach(() => {
    stub?.restore();
    stub = null;
  });

  it("200 ok:true → ok with bot identity", async () => {
    stub = installFetchStub((url) => {
      expect(url).toContain("/getMe");
      return jsonResponse({ ok: true, result: { username: TEST_BOT_USERNAME } });
    });
    const result = await telegramProvider.validate("tok");
    expect(result.ok).toBe(true);
    expect(result.detail).toContain(TEST_BOT_USERNAME);
  });

  it("401 → unauthorized", async () => {
    stub = installFetchStub(() => new Response("", { status: 401 }));
    const result = await telegramProvider.validate("bad");
    expect(result.ok).toBe(false);
    expect(result.unauthorized).toBe(true);
  });

  it("network error → ok:false with detail", async () => {
    stub = installFetchStub(() => {
      throw new Error("dns down");
    });
    const result = await telegramProvider.validate("tok");
    expect(result.ok).toBe(false);
    // Was `toContain("dns down")`: an error's text can quote the address, which
    // holds the token, so the result is now a fixed sentence (mt#6381).
    expect(result.detail).toBe("network error: request failed");
  });
});

describe("telegramProvider.test (getUpdates summary)", () => {
  let stub: { restore: () => void } | null = null;
  afterEach(() => {
    stub?.restore();
    stub = null;
  });

  it("chats visible → ok with count", async () => {
    stub = installFetchStub((url) => {
      expect(url).toContain("/getUpdates");
      return jsonResponse({
        ok: true,
        result: [
          { message: { chat: { id: 1 } } },
          { message: { chat: { id: 1 } } },
          { message: { chat: { id: 2 } } },
        ],
      });
    });
    const result = await telegramProvider.test("tok");
    expect(result.ok).toBe(true);
    expect(result.detail).toContain("2 chat(s)");
  });

  it("no chats yet → ok with scopeGap hint naming the exact bot (self-disambiguation)", async () => {
    stub = installFetchStub((url) => {
      if (url.includes("/getMe")) {
        return jsonResponse({ ok: true, result: { username: TEST_BOT_USERNAME } });
      }
      return jsonResponse({ ok: true, result: [] });
    });
    const result = await telegramProvider.test("tok");
    expect(result.ok).toBe(true);
    expect(result.scopeGap).toBe(true);
    expect(result.detail).toContain(`send @${TEST_BOT_USERNAME} one message`);
  });

  it("no chats + getMe unavailable → generic 'your bot' fallback", async () => {
    stub = installFetchStub((url) => {
      if (url.includes("/getMe")) return new Response("", { status: 500 });
      return jsonResponse({ ok: true, result: [] });
    });
    const result = await telegramProvider.test("tok");
    expect(result.ok).toBe(true);
    expect(result.scopeGap).toBe(true);
    expect(result.detail).toContain("send your bot one message");
  });

  it("409 (webhook set) → ok with scopeGap warning", async () => {
    stub = installFetchStub(() => new Response("", { status: 409 }));
    const result = await telegramProvider.test("tok");
    expect(result.ok).toBe(true);
    expect(result.scopeGap).toBe(true);
    expect(result.detail).toContain("webhook");
  });
});

describe("telegramProvider.isAvailable (environment gate)", () => {
  it("is gated on Pulumi-project resolvability (boundary: deployment-specific provider)", () => {
    // In this repo's checkout infra/Pulumi.yaml exists → available here;
    // the structural assertion is that the gate is wired at all.
    expect(typeof telegramProvider.isAvailable).toBe("function");
    expect(typeof telegramProvider.isAvailable?.()).toBe("boolean");
  });
});

describe("resolveInfraDir (hermetic — injected exists)", () => {
  it("finds infra/Pulumi.yaml walking up from a nested cwd", () => {
    const root = "/fake/repo";
    const projectFile = join(root, "infra", "Pulumi.yaml");
    const existsFn = (p: string) => p === projectFile;
    expect(resolveInfraDir(join(root, "a", "b"), existsFn)).toBe(join(root, "infra"));
    expect(resolveInfraDir(root, existsFn)).toBe(join(root, "infra"));
  });

  it("returns null when no Pulumi project exists above cwd (bounded walk)", () => {
    expect(resolveInfraDir("/fake/elsewhere/x/y", () => false)).toBeNull();
  });
});

describe("storeTokenInPulumi", () => {
  it("passes the token on standard input and repeats nothing when pulumi fails", async () => {
    const token = "made-up-marker-rye-loaf";
    const seen: { args: readonly string[]; input: string }[] = [];
    const write = (args: readonly string[], input: Buffer) => {
      seen.push({ args, input: input.toString() });
      // What a real failure could print back, which the error must not carry.
      return { status: 255, stderr: Buffer.from(`error: could not set ${token}`) };
    };

    const failure = storeTokenInPulumi(token, "/repo/infra", write);

    await expect(failure).rejects.toThrow(/^pulumi config set failed: exit 255$/);
    expect(seen[0]?.input).toBe(`${token}\n`);
    expect(seen[0]?.args.join(" ")).not.toContain(token);
  });

  it.each([
    [{ status: null, error: { code: "ENOENT" } }, "pulumi was not found on PATH"],
    [{ status: null, error: { code: "EACCES" } }, "pulumi is not executable"],
    [{ status: null, signal: "SIGTERM" }, "stopped by SIGTERM"],
  ])("names why pulumi did not run: %o", async (ended, cause) => {
    const write = () => ended as ReturnType<PulumiWrite>;

    const failure = storeTokenInPulumi("made-up-marker-rye-loaf", "/repo/infra", write);

    await expect(failure).rejects.toThrow(new Error(`pulumi config set failed: ${cause}`));
  });
});

describe("readTokenFromPulumi", () => {
  const ran = (exitCode: number, stdout: string) => ({ exitCode, stdout, stderr: "" });

  it("returns the stored token without the line end", async () => {
    const asked: unknown[] = [];
    const run: PulumiConfigRun = async (...args) => {
      asked.push(args);
      return ran(0, "tok\n");
    };
    expect(await readTokenFromPulumi("/repo/infra", run)).toBe("tok");
    expect(asked).toEqual([["/repo/infra", ["get", TELEGRAM_PULUMI_SECRET_KEY]]]);
  });

  it("is null when the value is not set or there is no Pulumi project", async () => {
    expect(await readTokenFromPulumi("/repo/infra", async () => ran(255, ""))).toBeNull();
    const never: PulumiConfigRun = () => Promise.reject(new Error("must not run"));
    expect(await readTokenFromPulumi(null, never)).toBeNull();
  });

  it("rejects when the read was cut off, which is not the same as not set", async () => {
    const cutOff: PulumiConfigRun = () =>
      Promise.reject(new Error("pulumi did not finish in time"));
    await expect(readTokenFromPulumi("/repo/infra", cutOff)).rejects.toThrow(
      "did not finish in time"
    );
  });
});
