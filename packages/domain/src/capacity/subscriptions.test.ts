import { sessionEvidence, recoverSession } from "./subscriptions";
import { deriveSessionRef, prepareQuota } from "./history-store";

import { describe, expect, test } from "bun:test";
import { verifyClaudeAccount, verifyCodexAccount } from "./subscriptions";
import { ACCOUNT_REF_KEY_BYTES, deriveAccountRef } from "./snapshot-cache";

const nativeId = "aabbccdd-0000-4444-8333-000000000001";
const sessionId = "aaaaaaaa-0000-4444-8333-000000000002";
const key = new Uint8Array(ACCOUNT_REF_KEY_BYTES);
function meta(overrides: object = {}) {
  return JSON.stringify({
    type: "session_meta",
    payload: { id: sessionId, account_scoped: true, creator_account_id: nativeId, ...overrides },
  });
}
const config = (id: unknown, cached: unknown = id) => ({
  accountUuid: id,
  usageCache: { accountUuid: cached, unrelated: "sensitive" },
});

describe("subscription enrollment", () => {
  test("derives the sampler aliases from independent provider evidence", () => {
    const codex = verifyCodexAccount(meta(), sessionId, key);
    const claude = verifyClaudeAccount(config(nativeId), key);
    expect(JSON.stringify([codex, claude])).not.toContain(nativeId);
    expect(codex).toMatchObject({
      provider: "openai",
      accountRef: deriveAccountRef("openai", nativeId, key),
    });
    expect(claude).toMatchObject({
      provider: "anthropic",
      accountRef: deriveAccountRef("anthropic", nativeId, key),
    });
  });
  test("requires an account-scoped session with an exact id and a matching Claude cache", () => {
    expect(() => verifyCodexAccount(meta({ account_scoped: false }), sessionId, key)).toThrow();
    expect(() => verifyCodexAccount(meta({ id: nativeId }), sessionId, key)).toThrow();
    expect(() => verifyClaudeAccount(config(nativeId, sessionId), key)).toThrow();
    expect(() => verifyClaudeAccount(config(nativeId, null), key)).toThrow();
  });
  test("rejects arbitrary text even if the inputs agree", () => {
    for (const value of ["secret", "a".repeat(36), `${nativeId}\n`, null, false]) {
      expect(() =>
        verifyCodexAccount(meta({ creator_account_id: value }), sessionId, key)
      ).toThrow();
      expect(() => verifyClaudeAccount(config(value), key)).toThrow();
    }
  });
});

describe("native quota migration", () => {
  const ref = deriveSessionRef(sessionId, key);
  const alias = deriveAccountRef("openai", nativeId, key);
  test("uses exact scoped session and account evidence only", () => {
    const proofs = sessionEvidence([meta(), meta(), meta({ account_scoped: false }), "{}"], key);
    expect(recoverSession(proofs, ref, alias)).toBe(sessionId);
    expect(recoverSession(proofs, null, alias)).toBeNull();
    expect(() => recoverSession(proofs, ref, deriveAccountRef("openai", sessionId, key))).toThrow(
      "unverified-session"
    );
    expect(() => recoverSession(proofs, deriveSessionRef(nativeId, key), alias)).toThrow(
      "unverified-session"
    );
  });
  test("rejects conflicting account evidence for the same session", () => {
    expect(() => sessionEvidence([meta(), meta({ creator_account_id: sessionId })], key)).toThrow(
      "ambiguous-session"
    );
  });
  test("deduplicates canonical native UUIDs without a key", () => {
    const row = {
      provider: "openai",
      accountRef: nativeId,
      sessionRef: sessionId,
      source: "codex-session-log",
      scope: "none",
      limitId: "codex",
      durationMinutes: 300,
      observedAt: 100,
      receivedAt: null,
      usedPercent: 5,
      resetAt: null,
      epoch: null,
      share: null,
    } as const;
    expect(
      prepareQuota([
        row,
        { ...row, accountRef: nativeId.toUpperCase(), sessionRef: sessionId.toUpperCase() },
      ])
    ).toHaveLength(1);
    expect(() => prepareQuota([row, { ...row, accountRef: sessionId }])).toThrow(
      "Conflicting quota attribution"
    );
  });
});

test("native quota migration accepts imported metadata beyond the live collector limit", () => {
  const extended = meta({ instructions: "x".repeat(70_000) });
  const proofs = sessionEvidence([extended], key);
  expect(
    recoverSession(
      proofs,
      deriveSessionRef(sessionId, key),
      deriveAccountRef("openai", nativeId, key)
    )
  ).toBe(sessionId);
});
