/**
 * Tests for the on-demand capacity collector (mt#5510).
 *
 * Every dependency is injected: readers return canned local inputs, the clock
 * and deadline timer are manual, and storage is an in-memory SQLite store. The
 * collector must verify identity before anything is attributed, reuse only the
 * same account's verified state on failure, and never expose identifiers through public assessments.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  collectSample,
  markPromotionalSample,
  persistPromotionAwareSample,
  persistSample,
  sampleQuota,
  SAMPLE_WINDOW_MS,
  type Sample,
} from "./sampler";
import {
  accountBindingFor,
  foldPromotions,
  promotionChangeSchema,
  promotionalIsolator,
  type PromotionEvent,
  type PromotionMark,
} from "./promotions";
import { assessProviderCapacity } from "./provider-assessment";
import type { QuotaInput } from "./history-store";
import { assessAccount } from "./assess";
import {
  CapacitySourceError,
  MAX_META_LINE_CHARS,
  codexIdentityFromMeta,
  collectCapacityBounded,
  collectCapacitySnapshot,
  type BoundedCollectorDeps,
  type CapacitySnapshot,
  type StoreSession,
  type ClaudeConfigSubset,
  type CollectorDeps,
  type DeadlineTimers,
} from "./collector";
import { HORIZONS, MINUTE, SECOND, itemAt } from "./fixtures";
import { EMPTY_ACCOUNT_STATE, toCapacityState, type CapacitySnapshotStore } from "./snapshot-cache";
import { SqliteSnapshotStore } from "./sqlite-snapshot-store";

const SESSION_ID = "019b3a1c-0000-7000-8000-00000000abcd";
const CODEX_ACCOUNT = "11111111-1111-4111-8111-111111111111";
const OTHER_CODEX_ACCOUNT = "22222222-2222-4222-8222-222222222222";
const CLAUDE_ACCOUNT = "44444444-4444-4444-8444-444444444444";
const CLAUDE_VERSION = "2.1.353";
const EVENT_MS = Date.UTC(2026, 11, 20, 2, 0, 0);
const NOW = EVENT_MS + 5 * SECOND;
const IDENTITY_MISSING = "identity-missing";
const IDENTITY_CONFLICT = "identity-conflict";
const PROMPT_SENTINEL = "PROMPT-TEXT-SENTINEL";

const metaLine = (payload: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: "session_meta",
    payload: {
      id: SESSION_ID,
      account_scoped: true,
      creator_account_id: CODEX_ACCOUNT,
      cwd: "/private/project",
      instructions: PROMPT_SENTINEL,
      ...payload,
    },
  });

const eventLine = (observedMs = EVENT_MS, usedPercent = 8) =>
  JSON.stringify({
    type: "event_msg",
    timestamp: new Date(observedMs).toISOString(),
    payload: {
      type: "token_count",
      info: { last_token_usage: { input_tokens: 99 }, note: PROMPT_SENTINEL },
      rate_limits: {
        limit_id: "codex",
        credits: { balance: "12" },
        primary: { used_percent: usedPercent, window_minutes: 10_080, resets_at: 1_798_321_752 },
      },
    },
  });

const claudeConfig = (overrides: Partial<ClaudeConfigSubset> = {}): ClaudeConfigSubset => ({
  accountUuid: CLAUDE_ACCOUNT,
  usageCache: {
    accountUuid: CLAUDE_ACCOUNT,
    fetchedAtMs: EVENT_MS,
    emailAddress: "someone@example.invalid",
    utilization: {
      limits: [
        { kind: "session", percent: 6, resets_at: "2026-12-20T05:50:00Z", scope_key: null },
        { kind: "weekly_all", percent: 55, resets_at: "2026-12-22T07:00:00Z", scope_key: null },
      ],
    },
  },
  ...overrides,
});

const never = <T>(): Promise<T> => new Promise<T>(() => undefined);

interface Harness {
  readonly deps: CollectorDeps;
  readonly db: Database;
  fire(): void;
  setNow(ms: number): void;
}

function harness(overrides: Partial<CollectorDeps> = {}): Harness {
  const db = new Database(":memory:");
  let pending: (() => void) | null = null;
  let now = NOW;
  const timers: DeadlineTimers = {
    set: (callback) => {
      pending = callback;
      return 1;
    },
    clear: () => {
      pending = null;
    },
  };
  const deps: CollectorDeps = {
    now: () => now,
    timers,
    deadlineMs: 2_000,
    store: new SqliteSnapshotStore(db),
    codex: {
      readMetaLine: async () => metaLine(),
      readLatestRateLimitLine: async () => eventLine(),
    },
    claude: { read: async () => claudeConfig() },
    ...overrides,
  };
  return {
    deps,
    db,
    fire: () => pending?.(),
    setNow: (ms) => {
      now = ms;
    },
  };
}

const codexRequest = { provider: "openai", sessionId: SESSION_ID } as const;
const claudeRequest = { provider: "anthropic", claudeVersion: CLAUDE_VERSION } as const;

function refOf(snapshot: CapacitySnapshot): string {
  if (snapshot.kind === "unknown") throw new Error(`unknown: ${snapshot.reason}`);
  return snapshot.accountRef;
}

function dump(db: Database): string {
  return JSON.stringify(db.query("SELECT * FROM capacity_reading").all());
}

describe("codexIdentityFromMeta — line cap", () => {
  const paddedTo = (length: number) =>
    metaLine({ pad: "x".repeat(length - metaLine({ pad: "" }).length) });

  test("verifies metadata of exactly the cap and refuses one character more", () => {
    const atCap = paddedTo(MAX_META_LINE_CHARS);

    expect(atCap).toHaveLength(MAX_META_LINE_CHARS);
    expect(codexIdentityFromMeta(atCap, SESSION_ID)).toBe(CODEX_ACCOUNT);
    expect(() => codexIdentityFromMeta(paddedTo(MAX_META_LINE_CHARS + 1), SESSION_ID)).toThrow(
      IDENTITY_MISSING
    );
  });
});

describe("collectCapacitySnapshot — Codex", () => {
  test("collects a verified reading under a verified provider-scoped UUID", async () => {
    const h = harness();
    const result = await collectCapacitySnapshot(codexRequest, h.deps);
    expect(result.kind).toBe("collected");
    expect(refOf(result)).toBe(CODEX_ACCOUNT);
    if (result.kind !== "collected") return;
    expect(itemAt(result.readings, 0)).toMatchObject({
      durationMinutes: 10_080,
      usedPercent: 8,
      observedAt: EVENT_MS,
      receivedAt: NOW,
    });
    const assessment = await assessProviderCapacity(
      { provider: "openai" },
      {
        caller: { kind: "local", env: { CODEX_THREAD_ID: SESSION_ID } },
        collect: async () => result,
        claudeVersion: async () => CLAUDE_VERSION,
        now: () => NOW,
      }
    );
    expect(assessment.kind).not.toBe("unknown");
    expect(JSON.stringify(assessment)).not.toContain(CODEX_ACCOUNT);
    expect(JSON.stringify(assessment)).not.toContain(SESSION_ID);
  });

  test("reuses the same account's reading without moving its receipt time or expiry", async () => {
    const h = harness();
    const first = await collectCapacitySnapshot(codexRequest, h.deps);
    h.setNow(NOW + MINUTE);
    const second = await collectCapacitySnapshot(codexRequest, h.deps);
    expect(refOf(second)).toBe(refOf(first));
    if (second.kind !== "collected" || first.kind !== "collected") throw new Error("not collected");
    expect(second.readings).toEqual(first.readings);
    const account = { provider: "openai", accountRef: refOf(first) } as const;
    const expiry = (s: typeof first) => {
      const lookup = assessAccount(toCapacityState(s.readings), account, NOW + MINUTE, HORIZONS);
      return lookup.found ? itemAt(lookup.allowances, 0).expiresAt : null;
    };
    expect(expiry(second)).toBe(expiry(first));
    expect(expiry(first)).toBe(EVENT_MS + 90 * SECOND);
  });

  test("on failure after identity returns the same account's cached state with the failure", async () => {
    const failures = [
      {
        reader: async () => Promise.reject(new CapacitySourceError("unavailable")),
        failure: "unavailable",
      },
      { reader: async () => `${eventLine().slice(0, 40)}`, failure: "interrupted" },
      { reader: async () => JSON.stringify({ type: "event_msg" }), failure: "malformed" },
      { reader: async () => null, failure: "no-reading" },
    ] as const;
    for (const { reader, failure } of failures) {
      const h = harness();
      const collected = await collectCapacitySnapshot(codexRequest, h.deps);
      const deps = { ...h.deps, codex: { ...h.deps.codex, readLatestRateLimitLine: reader } };
      const result = await collectCapacitySnapshot(codexRequest, deps);
      expect(result).toEqual({
        kind: "cached",
        provider: "openai",
        accountRef: refOf(collected),
        failure,
        readings: collected.kind === "collected" ? collected.readings : [],
        // Added with account-state restoration: a failure returns the state stored by the last collection.
        accountState: collected.kind === "collected" ? collected.accountState : EMPTY_ACCOUNT_STATE,
      });
    }
  });

  test("a slow source times out at the deadline and falls back to cached state", async () => {
    const h = harness();
    await collectCapacitySnapshot(codexRequest, h.deps);
    const slow = {
      ...h.deps,
      codex: {
        ...h.deps.codex,
        readLatestRateLimitLine: async () => {
          h.fire();
          return never<string>();
        },
      },
    };
    const result = await collectCapacitySnapshot(codexRequest, slow);
    expect(result).toMatchObject({ kind: "cached", failure: "timeout" });
  });

  test("without prior state a failure is unknown, never another account's state", async () => {
    const h = harness();
    await collectCapacitySnapshot(codexRequest, h.deps);
    const switched = {
      ...h.deps,
      codex: {
        readMetaLine: async () => metaLine({ creator_account_id: OTHER_CODEX_ACCOUNT }),
        readLatestRateLimitLine: async () => Promise.reject(new CapacitySourceError("unavailable")),
      },
    };
    expect(await collectCapacitySnapshot(codexRequest, switched)).toEqual({
      kind: "unknown",
      provider: "openai",
      reason: "unavailable",
    });
  });

  test("an account switch writes under a separate reference", async () => {
    const h = harness();
    const first = await collectCapacitySnapshot(codexRequest, h.deps);
    const switched = {
      ...h.deps,
      codex: {
        ...h.deps.codex,
        readMetaLine: async () => metaLine({ creator_account_id: OTHER_CODEX_ACCOUNT }),
      },
    };
    const second = await collectCapacitySnapshot(codexRequest, switched);
    expect(refOf(second)).not.toBe(refOf(first));
  });

  test("refuses unbound, conflicting and malformed identity", async () => {
    const cases = [
      { meta: metaLine({ account_scoped: false }), reason: IDENTITY_MISSING },
      { meta: metaLine({ creator_account_id: undefined }), reason: IDENTITY_MISSING },
      { meta: metaLine({ creator_account_id: "" }), reason: IDENTITY_MISSING },
      {
        meta: metaLine({ id: "019b3a1c-0000-7000-8000-00000000ffff" }),
        reason: IDENTITY_CONFLICT,
      },
      { meta: JSON.stringify({ type: "response_item", payload: {} }), reason: IDENTITY_MISSING },
      { meta: '{"type":"session_meta",', reason: IDENTITY_MISSING },
    ] as const;
    for (const { meta, reason } of cases) {
      const h = harness();
      const deps = { ...h.deps, codex: { ...h.deps.codex, readMetaLine: async () => meta } };
      expect(await collectCapacitySnapshot(codexRequest, deps)).toEqual({
        kind: "unknown",
        provider: "openai",
        reason,
      });
      expect(dump(h.db)).toBe("[]");
    }
  });

  test("rejects a session id that is not a plain session UUID", async () => {
    const h = harness();
    for (const sessionId of ["../../etc/passwd", "", `${SESSION_ID}/x`]) {
      expect(
        await collectCapacitySnapshot({ provider: "openai", sessionId }, h.deps)
      ).toMatchObject({ kind: "unknown", reason: "invalid-request" });
    }
  });

  test("a slow identity read times out as unknown", async () => {
    const h = harness();
    const deps = {
      ...h.deps,
      codex: {
        ...h.deps.codex,
        readMetaLine: async () => {
          h.fire();
          return never<string>();
        },
      },
    };
    expect(await collectCapacitySnapshot(codexRequest, deps)).toMatchObject({
      kind: "unknown",
      reason: "timeout",
    });
  });

  test("concurrent collections never lose the newer reading", async () => {
    const h = harness();
    let releaseOld: (line: string) => void = () => undefined;
    const oldLine = new Promise<string>((resolve) => {
      releaseOld = resolve;
    });
    const stale = {
      ...h.deps,
      codex: { ...h.deps.codex, readLatestRateLimitLine: () => oldLine },
    };
    const fresh = {
      ...h.deps,
      codex: { ...h.deps.codex, readLatestRateLimitLine: async () => eventLine(EVENT_MS, 50) },
    };
    const pendingStale = collectCapacitySnapshot(codexRequest, stale);
    const newer = await collectCapacitySnapshot(codexRequest, fresh);
    releaseOld(eventLine(EVENT_MS - MINUTE, 10));
    const older = await pendingStale;
    if (older.kind !== "collected" || newer.kind !== "collected") throw new Error("not collected");
    expect(itemAt(older.readings, 0)).toMatchObject({ usedPercent: 50, observedAt: EVENT_MS });
  });
});

describe("collectCapacitySnapshot — Claude", () => {
  test("collects when the cache identity matches the signed-in account", async () => {
    const h = harness();
    const result = await collectCapacitySnapshot(claudeRequest, h.deps);
    expect(result.kind).toBe("collected");
    expect(refOf(result)).toBe(CLAUDE_ACCOUNT);
    if (result.kind === "collected") expect(result.readings).toHaveLength(2);
  });

  test("carries the live frame's fetch time and worker-path provenance", async () => {
    for (const claudeReadsWorkerPath of [true, undefined]) {
      const h = harness({ claudeReadsWorkerPath });
      const result = await collectCapacitySnapshot(claudeRequest, h.deps);
      if (result.kind !== "collected") throw new Error("expected collected");
      expect(result.liveFetch?.workerPath).toBe(claudeReadsWorkerPath === true);
      expect(Number.isSafeInteger(result.liveFetch?.fetchedAt)).toBe(true);
    }
  });

  test("keeps providers apart even for an identical raw identifier", async () => {
    const h = harness({
      claude: {
        read: async () => claudeConfig({ accountUuid: CODEX_ACCOUNT, usageCache: undefined }),
      },
    });
    await collectCapacitySnapshot(codexRequest, h.deps);
    expect(await collectCapacitySnapshot(claudeRequest, h.deps)).toEqual({
      kind: "unknown",
      provider: "anthropic",
      reason: "no-reading",
    });
  });

  test("refuses a conflicting, missing or unsupported identity", async () => {
    const conflicting = claudeConfig({ accountUuid: OTHER_CODEX_ACCOUNT });
    const cases = [
      { config: conflicting, version: CLAUDE_VERSION, reason: IDENTITY_CONFLICT },
      {
        config: claudeConfig({ accountUuid: undefined }),
        version: CLAUDE_VERSION,
        reason: IDENTITY_MISSING,
      },
      { config: claudeConfig(), version: "9.9.9", reason: "unsupported-version" },
    ] as const;
    for (const { config, version, reason } of cases) {
      const h = harness({ claude: { read: async () => config } });
      expect(
        await collectCapacitySnapshot({ provider: "anthropic", claudeVersion: version }, h.deps)
      ).toEqual({ kind: "unknown", provider: "anthropic", reason });
      expect(dump(h.db)).toBe("[]");
    }
  });

  test("a slow or offline config read is unknown", async () => {
    const h = harness();
    const slow = {
      ...h.deps,
      claude: { read: async () => (h.fire(), never<ClaudeConfigSubset>()) },
    };
    expect(await collectCapacitySnapshot(claudeRequest, slow)).toMatchObject({ reason: "timeout" });
    const offline = {
      ...h.deps,
      claude: { read: async () => Promise.reject(new CapacitySourceError("unavailable")) },
    };
    expect(await collectCapacitySnapshot(claudeRequest, offline)).toMatchObject({
      kind: "unknown",
      reason: "unavailable",
    });
  });
});

describe("collectCapacitySnapshot — storage and privacy", () => {
  test("stores account UUIDs without session ids, prompts, credits or emails", async () => {
    const h = harness();
    await collectCapacitySnapshot(codexRequest, h.deps);
    await collectCapacitySnapshot(claudeRequest, h.deps);
    const stored = dump(h.db);
    expect(stored).not.toBe("[]");
    expect(stored).toContain(CODEX_ACCOUNT);
    expect(stored).toContain(CLAUDE_ACCOUNT);
    for (const secret of [
      SESSION_ID,
      PROMPT_SENTINEL,
      "credits",
      "example.invalid",
      "/private/project",
    ]) {
      expect(stored).not.toContain(secret);
    }
  });

  test("collects with no key but fails closed if the store is unavailable", async () => {
    const noKey = harness();
    expect(await collectCapacitySnapshot(codexRequest, noKey.deps)).toMatchObject({
      kind: "collected",
      accountRef: CODEX_ACCOUNT,
    });
    const broken: CapacitySnapshotStore = {
      read: () => {
        throw new Error("disk I/O error");
      },
      write: () => {
        throw new Error("disk I/O error");
      },
    };
    const noStore = harness({ store: broken });
    expect(await collectCapacitySnapshot(codexRequest, noStore.deps)).toMatchObject({
      kind: "unknown",
      reason: "store-unavailable",
    });
  });
});

describe("collectCapacityBounded — one deadline over initialization and collection", () => {
  interface Tracked {
    readonly session: StoreSession;
    readonly counts: { writes: number; closes: number };
  }

  function tracked(store: CapacitySnapshotStore): Tracked {
    const counts = { writes: 0, closes: 0 };
    return {
      counts,
      session: {
        store: {
          read: (account, nowMs) => store.read(account, nowMs),
          write: (account, readings, nowMs) => {
            counts.writes++;
            return store.write(account, readings, nowMs);
          },
        },
        close: () => {
          counts.closes++;
        },
      },
    };
  }

  function boundedDeps(h: Harness, openStore: BoundedCollectorDeps["openStore"]) {
    const { store: _unused, ...rest } = h.deps;
    return { ...rest, openStore };
  }

  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  test("collects and closes the store exactly once", async () => {
    const h = harness();
    const t = tracked(h.deps.store);
    const result = await collectCapacityBounded(
      codexRequest,
      boundedDeps(h, async () => t.session)
    );
    expect(result.kind).toBe("collected");
    expect(t.counts).toEqual({ writes: 1, closes: 1 });
  });

  test("stalled initialization times out as unknown; a late store is closed, never written", async () => {
    const h = harness();
    const t = tracked(h.deps.store);
    let finishOpening: (session: StoreSession) => void = () => undefined;
    const init: { signal?: AbortSignal } = {};
    const opening = new Promise<StoreSession>((resolve) => {
      finishOpening = resolve;
    });
    const result = await collectCapacityBounded(
      codexRequest,
      boundedDeps(h, (signal) => {
        init.signal = signal;
        h.fire();
        return opening;
      })
    );
    expect(result).toEqual({ kind: "unknown", provider: "openai", reason: "timeout" });
    expect(init.signal?.aborted).toBe(true);
    finishOpening(t.session);
    await settle();
    expect(t.counts).toEqual({ writes: 0, closes: 1 });
    expect(dump(h.db)).toBe("[]");
  });

  test("failed initialization reports an unavailable store without a path", async () => {
    const h = harness();
    const result = await collectCapacityBounded(
      codexRequest,
      boundedDeps(h, async () => Promise.reject(new Error("EACCES /private/path")))
    );
    expect(result).toEqual({ kind: "unknown", provider: "openai", reason: "store-unavailable" });
    expect(result.kind).toBe("unknown");
    expect(JSON.stringify(result)).not.toContain("/private/path");
  });

  test("a reading that arrives after the deadline is never written", async () => {
    const h = harness();
    const t = tracked(h.deps.store);
    let deliver: (line: string) => void = () => undefined;
    const late = new Promise<string>((resolve) => {
      deliver = resolve;
    });
    const deps = {
      ...boundedDeps(h, async () => t.session),
      codex: {
        ...h.deps.codex,
        readLatestRateLimitLine: () => {
          h.fire();
          return late;
        },
      },
    };
    const result = await collectCapacityBounded(codexRequest, deps);
    expect(result).toMatchObject({ kind: "unknown", reason: "timeout" });
    deliver(eventLine());
    await settle();
    expect(t.counts).toEqual({ writes: 0, closes: 1 });
    expect(dump(h.db)).toBe("[]");
  });
});

describe("collectCapacitySnapshot — review round 1", () => {
  const FOREIGN_ACCOUNT = OTHER_CODEX_ACCOUNT;
  const malformedUsage = (accountUuid: unknown) =>
    claudeConfig({ usageCache: { accountUuid, utilization: "not-an-object" } });

  test("a conflicting Claude cache identity is refused even when its quota is malformed", async () => {
    const h = harness();
    await collectCapacitySnapshot(claudeRequest, h.deps);
    const withConfig = (config: ClaudeConfigSubset) => ({
      ...h.deps,
      claude: { read: async () => config },
    });
    // Same outcome as a conflicting signed-in identity, asserted by the Claude suite above.
    const conflicting = await collectCapacitySnapshot(
      claudeRequest,
      withConfig(claudeConfig({ accountUuid: FOREIGN_ACCOUNT }))
    );
    const foreign = withConfig(malformedUsage(FOREIGN_ACCOUNT));
    expect(await collectCapacitySnapshot(claudeRequest, foreign)).toEqual(conflicting);
    expect(conflicting.kind).toBe("unknown");
    const unattributed = withConfig(malformedUsage(undefined));
    expect(await collectCapacitySnapshot(claudeRequest, unattributed)).toEqual({
      kind: "unknown",
      provider: "anthropic",
      reason: IDENTITY_MISSING,
    });
  });

  test("a matching Claude identity with malformed quota still falls back to cached state", async () => {
    const h = harness();
    await collectCapacitySnapshot(claudeRequest, h.deps);
    const deps = { ...h.deps, claude: { read: async () => malformedUsage(CLAUDE_ACCOUNT) } };
    expect(await collectCapacitySnapshot(claudeRequest, deps)).toMatchObject({
      kind: "cached",
      failure: "malformed",
    });
  });

  test("a write that crosses the monotonic deadline is not committed", async () => {
    const mono = { at: 0 };
    const h = harness({ monotonicNow: () => mono.at });
    const inner = h.deps.store;
    const slowStore: CapacitySnapshotStore = {
      read: (account, nowMs) => inner.read(account, nowMs),
      readState: (account) => inner.readState?.(account) ?? EMPTY_ACCOUNT_STATE,
      write: (account, readings, nowMs, options) => {
        mono.at += h.deps.deadlineMs + 1;
        return inner.write(account, readings, nowMs, options);
      },
    };
    const result = await collectCapacitySnapshot(codexRequest, { ...h.deps, store: slowStore });
    expect(result).toEqual({ kind: "unknown", provider: "openai", reason: "timeout" });
    expect(dump(h.db)).toBe("[]");
  });

  test("an initialization that blocks past the deadline returns timeout and closes", async () => {
    const mono = { at: 0 };
    const h = harness({ monotonicNow: () => mono.at });
    let closes = 0;
    const { store, ...rest } = h.deps;
    const result = await collectCapacityBounded(codexRequest, {
      ...rest,
      openStore: async () => {
        mono.at += h.deps.deadlineMs;
        return { store, close: () => closes++ };
      },
    });
    expect(result).toEqual({ kind: "unknown", provider: "openai", reason: "timeout" });
    expect(closes).toBe(1);
    expect(dump(h.db)).toBe("[]");
  });

  test("the latest answer round-trips, so every reported window stays reported", async () => {
    const h = harness();
    await collectCapacitySnapshot(claudeRequest, h.deps);
    h.setNow(NOW + MINUTE);
    const second = await collectCapacitySnapshot(claudeRequest, h.deps);
    if (second.kind !== "collected") throw new Error(second.kind);
    expect(second.accountState.latestAnswer?.receivedAt).toBe(NOW + MINUTE);
    const lookup = assessAccount(
      toCapacityState(second.readings, second.accountState),
      second,
      NOW + MINUTE,
      HORIZONS
    );
    if (!lookup.found) throw new Error("missing account");
    expect(lookup.allowances.map((v) => v.reported)).toEqual([true, true]);
    expect(itemAt(second.readings, 0).receivedAt).toBe(NOW);
  });
});

describe("one-shot history sampling", () => {
  const codex = { provider: "openai", sessionId: SESSION_ID } as const;
  const claude = { provider: "anthropic", claudeVersion: CLAUDE_VERSION } as const;
  test("explains refused Claude evidence without leaking cache or account details", async () => {
    const { deps, db, setNow, fire } = harness();
    const usage = claudeConfig().usageCache as Record<string, unknown>;
    const cases = [
      [claudeConfig({ accountUuid: undefined }), IDENTITY_MISSING],
      [claudeConfig({ accountUuid: " " }), "identity-invalid"],
      [claudeConfig({ accountUuid: OTHER_CODEX_ACCOUNT }), IDENTITY_CONFLICT],
      [claudeConfig({ usageCache: undefined }), "no-reading"],
      [claudeConfig({ usageCache: { ...usage, accountUuid: 7 } }), "identity-invalid"],
      [
        claudeConfig({ usageCache: { ...usage, utilization: { limits: [{ kind: "new" }] } } }),
        "unknown-schema",
      ],
      [claudeConfig({ usageCache: { ...usage, fetchedAtMs: null } }), "undated"],
    ] as const;
    try {
      for (const [config, reason] of cases) {
        const result = await collectSample(claude, {
          ...deps,
          claude: { read: async () => config },
        });
        expect(result).toEqual({ kind: "skipped", reason });
      }
      const slow = collectSample(claude, { ...deps, claude: { read: never } });
      fire();
      expect(await slow).toEqual({ kind: "skipped", reason: "timeout" });
      setNow(EVENT_MS - 1);
      expect(await collectSample(claude, deps)).toEqual({
        kind: "skipped",
        reason: "observed-after-receipt",
      });
      setNow(EVENT_MS + SAMPLE_WINDOW_MS + 1);
      expect(await collectSample(claude, deps)).toEqual({ kind: "skipped", reason: "stale" });
      setNow(EVENT_MS + SAMPLE_WINDOW_MS);
      expect((await collectSample(claude, deps)).kind).toBe("ready");
    } finally {
      db.close();
    }
  });

  test("records independent writes, including unchanged evidence and recovery", async () => {
    const { deps, db } = harness();
    try {
      const a = await collectSample(claude, deps);
      const b = await collectSample(codex, deps);
      const store = {
        appendQuota: async () => {
          throw new Error(PROMPT_SENTINEL);
        },
      };
      const accepted = { appendQuota: async () => 1 };
      expect(await Promise.all([persistSample(a, store), persistSample(b, accepted)])).toEqual([
        "persistence-failed",
        "accepted",
      ]);
      expect(await persistSample(a, accepted)).toBe("accepted");
      expect(await persistSample(a, { appendQuota: async () => 0 })).toBe("unchanged");
      expect(await persistSample({ kind: "skipped", reason: "stale" }, store)).toBe("stale");
    } finally {
      db.close();
    }
  });

  test("only attributes the selected session's dated event even when a newer answer exists", async () => {
    const { deps, db } = harness();
    try {
      await collectCapacitySnapshot(codex, {
        ...deps,
        codex: { ...deps.codex, readLatestRateLimitLine: async () => eventLine(NOW, 72) },
      });
      const rows = await sampleQuota(codex, deps);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        accountRef: CODEX_ACCOUNT,
        sessionRef: SESSION_ID,
        observedAt: EVENT_MS,
        receivedAt: NOW,
        usedPercent: 8,
        epoch: null,
      });
      const outcome = await persistSample(
        { kind: "ready", rows },
        {
          appendQuota: async (observations) =>
            typeof observations === "function" ? [...observations()].length : observations.length,
        }
      );
      expect(outcome).toBe("accepted");
      expect(JSON.stringify(outcome)).not.toContain(SESSION_ID);
      expect(JSON.stringify(outcome)).not.toContain(CODEX_ACCOUNT);
      expect(JSON.stringify(rows)).not.toContain(PROMPT_SENTINEL);
    } finally {
      db.close();
    }
  });

  test("does not grant a live receipt to historical or future observations", async () => {
    const { deps, db, setNow } = harness();
    try {
      setNow(EVENT_MS + SAMPLE_WINDOW_MS + 1);
      expect(await sampleQuota(codex, deps)).toEqual([]);
      setNow(EVENT_MS - 1);
      expect(await sampleQuota(claude, deps)).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("rejects an account switch and a malformed session independently", async () => {
    const { deps, db } = harness({
      claude: { read: async () => claudeConfig({ accountUuid: OTHER_CODEX_ACCOUNT }) },
      codex: { readMetaLine: async () => metaLine(), readLatestRateLimitLine: async () => "{" },
    });
    try {
      expect(await sampleQuota(claude, deps)).toEqual([]);
      expect(await sampleQuota(codex, deps)).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("times out one source while Claude still reports a dated account observation", async () => {
    const { deps, db, fire } = harness({
      codex: { readMetaLine: never, readLatestRateLimitLine: never },
    });
    try {
      const waiting = sampleQuota(codex, deps);
      fire();
      expect(await waiting).toEqual([]);
      const rows = await sampleQuota(claude, deps);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({
        observedAt: EVENT_MS,
        receivedAt: NOW,
        sessionRef: null,
        epoch: null,
      });
    } finally {
      db.close();
    }
  });
});

describe("promotional sample marks (mt#5692)", () => {
  const boost = promotionChangeSchema.parse({
    action: "record",
    record: {
      id: "boost-1",
      provider: "anthropic",
      plan: null,
      source: "public-announcement",
      observedAt: EVENT_MS - MINUTE,
      timezone: "America/Los_Angeles",
      start: { exact: EVENT_MS - MINUTE, notBefore: null, notAfter: null },
      endsAt: EVENT_MS + 10 * MINUTE,
      terms: {
        kind: "usage-boost",
        maxFactor: 2,
        provenFactor: null,
        pools: null,
        models: null,
        surfaces: null,
        peakExceptions: "unknown",
        meterBasis: "unknown",
      },
    },
  });
  const row = (accountRef: string, observedAt: number) => ({
    provider: "anthropic" as const,
    accountRef,
    limitId: "claude",
    scope: "all",
    durationMinutes: 10_080,
    source: "claude-usage-cache",
    usedPercent: 10,
    observedAt,
    resetAt: null,
    receivedAt: observedAt,
    share: null,
    epoch: null,
    sessionRef: null,
  });
  const ready = (...rows: ReturnType<typeof row>[]) =>
    ({ kind: "ready", rows }) as unknown as Sample;
  const own = accountBindingFor("anthropic", CLAUDE_ACCOUNT);

  function fakeStore(fail = false) {
    const marks: { binding: string; marks: readonly PromotionMark[] }[] = [];
    const history: PromotionEvent[] = [{ seq: 1, appliedAt: EVENT_MS - MINUTE, change: boost }];
    return {
      marks,
      store: {
        events: async (binding: string) => {
          if (fail) throw new Error("/private/promotions.sqlite");
          return binding === own ? history : [];
        },
        mark: async (binding: string, m: readonly PromotionMark[]) => {
          marks.push({ binding, marks: m });
          return m.length;
        },
      },
    };
  }

  test("marks only this account's rows inside the boost window", async () => {
    const { store, marks } = fakeStore();
    const sample = ready(
      row(CLAUDE_ACCOUNT, EVENT_MS),
      row(CLAUDE_ACCOUNT, EVENT_MS + 11 * MINUTE),
      row("someone-else", EVENT_MS)
    );
    expect(await markPromotionalSample(sample, store)).toBe(1);
    expect(marks).toEqual([
      {
        binding: own,
        marks: [expect.objectContaining({ recordId: "boost-1", observedAt: EVENT_MS })],
      },
    ]);
  });

  test("a skipped sample marks nothing; an unreadable history is a code, not an error", async () => {
    expect(
      await markPromotionalSample({ kind: "skipped", reason: "stale" }, fakeStore().store)
    ).toBe(0);
    expect(
      await markPromotionalSample(ready(row(CLAUDE_ACCOUNT, EVENT_MS)), fakeStore(true).store)
    ).toBe("unavailable");
  });

  describe("marks are retained before the observation is published", () => {
    function historyStore() {
      const appended: unknown[] = [];
      return {
        appended,
        store: {
          appendQuota: async (rows: QuotaInput) => {
            const list = typeof rows === "function" ? [...rows()] : rows;
            appended.push(...list);
            return list.length;
          },
        },
      };
    }

    test("a failed mark withholds the boosted rows, so a later healthy calibration never admits them", async () => {
      const history = historyStore();
      const sample = ready(row(CLAUDE_ACCOUNT, EVENT_MS));
      expect(await persistPromotionAwareSample(sample, history.store, fakeStore(true).store)).toBe(
        "persistence-failed"
      );
      expect(history.appended).toEqual([]);

      // The store recovers: the next tick marks first, then publishes.
      const healthy = fakeStore();
      expect(await persistPromotionAwareSample(sample, history.store, healthy.store)).toBe(
        "accepted"
      );
      expect(history.appended).toHaveLength(1);
      const isolated = promotionalIsolator(
        new Map([[own, foldPromotions([{ seq: 1, appliedAt: EVENT_MS - MINUTE, change: boost }])]]),
        healthy.marks.flatMap(({ binding, marks }) => marks.map((m) => ({ ...m, binding })))
      );
      expect(
        isolated({
          provider: "anthropic",
          limitId: "claude",
          scope: "all",
          durationMinutes: 10_080,
          observedAt: EVENT_MS,
        })
      ).toBe(true);
    });

    test("rows outside any boost still publish, and skipped samples keep their reason", async () => {
      const history = historyStore();
      const outside = ready(row(CLAUDE_ACCOUNT, EVENT_MS + 11 * MINUTE));
      expect(await persistPromotionAwareSample(outside, history.store, fakeStore().store)).toBe(
        "accepted"
      );
      expect(
        await persistPromotionAwareSample(
          { kind: "skipped", reason: "stale" },
          history.store,
          fakeStore(true).store
        )
      ).toBe("stale");
      expect(history.appended).toHaveLength(1);
    });
  });
});
