/**
 * Tests for live account verification (mt#5587). Every read is injected: no file, key or
 * client state is touched.
 */
import { describe, expect, test } from "bun:test";
import { verifiedIdentity } from "./subscriptions";
import { liveAccountDeps, verifyLiveAccount, type LiveAccountDeps } from "./live-account";

const NATIVE = "aabbccdd-0000-4444-8333-000000000001";
const OTHER = "aabbccdd-0000-4444-8333-000000000009";
const SESSION = "aaaaaaaa-0000-4444-8333-000000000002";

function deps(overrides: Partial<LiveAccountDeps> = {}): LiveAccountDeps {
  return {
    readClaudeConfig: async () => ({ accountUuid: NATIVE, usageCache: { accountUuid: NATIVE } }),
    readCodexMeta: async () =>
      JSON.stringify({
        type: "session_meta",
        payload: { id: SESSION, account_scoped: true, creator_account_id: NATIVE },
      }),
    deadlineMs: 1_000,
    ...overrides,
  };
}

describe("verifyLiveAccount", () => {
  test("proves a Claude account whose config names the snapshot's account", async () => {
    const proof = await verifyLiveAccount(
      { provider: "anthropic", claudeVersion: "2.1.353" },
      NATIVE,
      deps()
    );
    expect(proof?.provider).toBe("anthropic");
    // The exact verifier-issued object, not a copy: eligibility accepts only that.
    expect(verifiedIdentity(proof)).toEqual({
      provider: "anthropic",
      accountRef: proof?.accountRef as string,
    });
  });

  test("proves a Codex account from its session header", async () => {
    const proof = await verifyLiveAccount(
      { provider: "openai", sessionId: SESSION },
      NATIVE,
      deps()
    );
    expect(proof?.provider).toBe("openai");
  });

  test("the snapshot's casing does not matter, its account does", async () => {
    const request = { provider: "anthropic", claudeVersion: "2.1.353" } as const;
    expect(await verifyLiveAccount(request, NATIVE.toUpperCase(), deps())).not.toBeNull();
    expect(await verifyLiveAccount(request, OTHER, deps())).toBeNull();
  });

  test("needs no reference key: a retired or missing legacy key changes nothing", async () => {
    const stateDir = "/nonexistent/minsky/conductor";
    expect("readKey" in liveAccountDeps({ stateDir })).toBe(false);
    const proof = await verifyLiveAccount(
      { provider: "anthropic", claudeVersion: "2.1.353" },
      NATIVE,
      deps()
    );
    expect(proof).not.toBeNull();
    expect(JSON.stringify(proof)).not.toContain(NATIVE);
  });

  test("a failing read or a foreign cache yields no proof", async () => {
    const request = { provider: "anthropic", claudeVersion: "2.1.353" } as const;
    const boom = async () => {
      throw new Error("/Users/someone/.claude.json is unreadable");
    };
    expect(await verifyLiveAccount(request, NATIVE, deps({ readClaudeConfig: boom }))).toBeNull();
    const foreign = deps({
      readClaudeConfig: async () => ({ accountUuid: NATIVE, usageCache: { accountUuid: OTHER } }),
    });
    expect(await verifyLiveAccount(request, NATIVE, foreign)).toBeNull();
  });
});
