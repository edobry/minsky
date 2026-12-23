/**
 * Freshness explanation tests (mt#5583).
 *
 * Every clock, collector and refresh ledger is injected with synthetic values.
 * The cases walk the same reading through 89s, 91s, 5 minutes and 1 hour, then
 * cover an account switch and a failed provider.
 */
import { describe, expect, test } from "bun:test";
import { CLAUDE_USAGE_SOURCE } from "./claude-source";
import { CODEX_SESSION_LOG_SOURCE } from "./codex-source";
import type { CapacityCollectRequest, CapacitySnapshot } from "./collector";
import {
  assessProviderCapacity,
  type AssessmentDeps,
  type ProviderAssessment,
} from "./provider-assessment";
import type { NextCheckUnavailable, RefreshPolicyState } from "./refresh-eligibility";
import { answerOf, type CachedReading } from "./snapshot-cache";
import type { Provider } from "./types";

const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const WEEK_MINUTES = 10_080;
const SESSION_UUID = "0193a3b4-5c6d-7e8f-9a0b-1c2d3e4f5a6b";
const OPENAI_REF = "0193a3b4-0000-7e8f-9a0b-aaaaaaaaaaaa";
const ANTHROPIC_REF = "0193a3b4-0000-7e8f-9a0b-bbbbbbbbbbbb";
const OTHER_ACCOUNT = "0193a3b4-0000-7e8f-9a0b-cccccccccccc";
const ESTIMATES = { "none/10080": 10, "all/10080": 10 };

function reading(provider: Provider, overrides: Partial<CachedReading> = {}): CachedReading {
  const isOpenai = provider === "openai";
  return {
    provider,
    accountRef: isOpenai ? OPENAI_REF : ANTHROPIC_REF,
    limitId: isOpenai ? "codex" : "claude",
    scope: isOpenai ? "none" : "all",
    durationMinutes: WEEK_MINUTES,
    source: isOpenai ? CODEX_SESSION_LOG_SOURCE : CLAUDE_USAGE_SOURCE,
    usedPercent: 20,
    observedAt: T0,
    resetAt: T0 + 48 * HOUR,
    receivedAt: T0,
    share: null,
    epoch: 0,
    ...overrides,
  };
}

/** A reading whose observation time is unknown; the cache type only models dated ones. */
function undatedReading(): CachedReading {
  return { ...reading("openai"), observedAt: null } as unknown as CachedReading;
}

function collected(
  provider: Provider,
  readings: readonly CachedReading[],
  liveFetch?: { fetchedAt: number | null; workerPath: boolean }
): CapacitySnapshot {
  return {
    ...(liveFetch === undefined ? {} : { liveFetch }),
    kind: "collected",
    provider,
    accountRef: provider === "openai" ? OPENAI_REF : ANTHROPIC_REF,
    readings,
    accountState: { latestAnswer: answerOf(readings), boundaries: {} },
  };
}

function cached(
  provider: Provider,
  failure: "unavailable" | "timeout" | "interrupted"
): CapacitySnapshot {
  const readings = [reading(provider)];
  return {
    kind: "cached",
    provider,
    accountRef: provider === "openai" ? OPENAI_REF : ANTHROPIC_REF,
    failure,
    readings,
    accountState: { latestAnswer: answerOf(readings), boundaries: {} },
  };
}

function policy(overrides: Partial<RefreshPolicyState> = {}): RefreshPolicyState {
  return {
    enabled: true,
    halted: null,
    account: ANTHROPIC_REF,
    attempts: [],
    failures: 0,
    checkedAt: T0,
    observedAt: T0,
    ...overrides,
  };
}

interface Run {
  readonly deps: AssessmentDeps;
  readonly collects: CapacityCollectRequest[];
  policyReads: number;
}

function run(
  provider: Provider,
  options: {
    at: number;
    snapshot?: CapacitySnapshot | Error;
    state?: RefreshPolicyState | "unreadable" | null | Error;
    readings?: readonly CachedReading[];
  }
): Run {
  const collects: CapacityCollectRequest[] = [];
  const r: Run = {
    collects,
    policyReads: 0,
    deps: {
      caller: { kind: "local", env: { CODEX_THREAD_ID: SESSION_UUID } },
      claudeVersion: async () => "2.1.353",
      collect: async (request) => {
        collects.push(request);
        const rows = options.readings ?? [reading(provider)];
        const s =
          options.snapshot ??
          collected(
            provider,
            rows,
            provider === "anthropic"
              ? { fetchedAt: rows[0]?.observedAt ?? null, workerPath: true }
              : undefined
          );
        if (s instanceof Error) throw s;
        return s;
      },
      refreshPolicy: async () => {
        r.policyReads += 1;
        if (options.state instanceof Error) throw options.state;
        return options.state === undefined ? policy() : options.state;
      },
      now: () => options.at,
    },
  };
  return r;
}

async function assess(provider: Provider, r: Run) {
  const result = await assessProviderCapacity({ provider, estimates: ESTIMATES }, r.deps);
  if (result.kind !== "assessment") throw new Error(`expected assessment: ${result.reason}`);
  return result;
}

const first = (result: Extract<ProviderAssessment, { kind: "assessment" }>) => {
  const [allowance] = result.freshness.allowances;
  if (allowance === undefined) throw new Error("expected an allowance");
  return allowance;
};

describe("freshness at 89s, 91s, 5min and 1h", () => {
  test("89s: fresh, safe to use, age and source shown", async () => {
    const result = await assess("openai", run("openai", { at: T0 + 89 * SECOND }));
    const a = first(result);
    expect(a.source).toBe(CODEX_SESSION_LOG_SOURCE);
    expect(a.ageMs).toBe(89 * SECOND);
    expect(a.freshness).toBe("fresh");
    expect(a.safeToUse).toBe(true);
    expect(a.blockedBy).toEqual([]);
    expect(a.lastKnown).toMatchObject({ usedPercent: 20, headroomPercent: 80, ageMs: 89 * SECOND });
    expect(result.scenario.fit).toEqual({ kind: "fits" });
  });

  test("91s: stale — the balance stays visible but cannot authorize a fit", async () => {
    const result = await assess("openai", run("openai", { at: T0 + 91 * SECOND }));
    const a = first(result);
    expect(a.ageMs).toBe(91 * SECOND);
    expect(a.freshness).toBe("stale");
    expect(a.safeToUse).toBe(false);
    expect(a.blockedBy).toEqual(["stale-evidence"]);
    expect(a.lastKnown).toMatchObject({ usedPercent: 20, headroomPercent: 80, ageMs: 91 * SECOND });
    expect(result.scenario.fit).toEqual({ kind: "unknown", reasons: ["stale-evidence"] });
  });

  test("the boundary is the horizon itself: 90s is already stale", async () => {
    const at90 = await assess("openai", run("openai", { at: T0 + 90 * SECOND }));
    expect(first(at90).safeToUse).toBe(false);
    const before = await assess("openai", run("openai", { at: T0 + 90 * SECOND - 1 }));
    expect(first(before).safeToUse).toBe(true);
  });

  test("5min and 1h keep the same last known balance with a growing age", async () => {
    for (const age of [5 * MINUTE, HOUR]) {
      const a = first(await assess("openai", run("openai", { at: T0 + age })));
      expect(a.safeToUse).toBe(false);
      expect(a.lastKnown).toMatchObject({ usedPercent: 20, observedAt: T0, ageMs: age });
    }
  });

  test("Codex is read passively: no next check, no time, waiting only for new client usage", async () => {
    const result = await assess("openai", run("openai", { at: T0 + HOUR }));
    expect(result.freshness.nextCheck).toEqual({ kind: "passive" });
    expect(first(result).wait.forRefresh).toBe("passive-only");
  });

  test("Claude at 5min: a check is not eligible without activity, and the bounds are stated", async () => {
    const r = run("anthropic", { at: T0 + 5 * MINUTE });
    const result = await assess("anthropic", r);
    expect(result.freshness.nextCheck).toEqual({
      kind: "waiting",
      gate: "wait",
      earliestIfActiveAt: T0 + 10 * MINUTE,
      heartbeatAt: T0 + HOUR,
      failures: 0,
    });
    expect(first(result).wait.forRefresh).toBe("scheduled-check");
    expect(first(result).safeToUse).toBe(false);
  });

  test("Claude at 1h: the heartbeat is eligible, and reporting it triggers nothing", async () => {
    const r = run("anthropic", { at: T0 + HOUR });
    const result = await assess("anthropic", r);
    expect(result.freshness.nextCheck).toEqual({ kind: "eligible", basis: "heartbeat" });
    expect(r.collects).toHaveLength(1);
    expect(r.policyReads).toBe(1);
  });
});

describe("last known is not safe to use", () => {
  test("a stale reading and an unusable one are different states", async () => {
    const stale = first(await assess("openai", run("openai", { at: T0 + 5 * MINUTE })));
    const unknownUsage = first(
      await assess(
        "openai",
        run("openai", { at: T0 + SECOND, readings: [reading("openai", { usedPercent: null })] })
      )
    );
    expect(stale.lastKnown).not.toBeNull();
    expect(unknownUsage.lastKnown).toBeNull();
    expect(unknownUsage.blockedBy).toEqual(["unknown-usage"]);
    expect(unknownUsage.safeToUse).toBe(false);
  });

  test("an undated reading has no age and unknown freshness", async () => {
    const a = first(
      await assess("openai", run("openai", { at: T0, readings: [undatedReading()] }))
    );
    expect(a.ageMs).toBeNull();
    expect(a.blockedBy).toEqual(["unknown-freshness"]);
    expect(a.safeToUse).toBe(false);
  });

  test("evidence from after the assessment is future, with no negative age", async () => {
    const a = first(await assess("openai", run("openai", { at: T0 - SECOND })));
    expect(a.ageMs).toBeNull();
    expect(a.blockedBy).toContain("future-evidence");
    expect(a.safeToUse).toBe(false);
  });

  test("an uncertain model scope is never safe to use", async () => {
    const result = await assessProviderCapacity(
      { provider: "anthropic", estimates: { "model:opus/10080": 5 } },
      run("anthropic", {
        at: T0 + SECOND,
        readings: [reading("anthropic", { scope: "model:opus" })],
      }).deps
    );
    if (result.kind !== "assessment") throw new Error("expected assessment");
    const a = first(result);
    expect(a.freshness).toBe("fresh");
    expect(a.safeToUse).toBe(false);
    expect(a.caveats).toContain("model-scope-unknown");
  });
});

describe("collection health and waiting", () => {
  test("an offline collection keeps the cached reading and names why it is in doubt", async () => {
    const result = await assess(
      "openai",
      run("openai", { at: T0 + 30 * SECOND, snapshot: cached("openai", "unavailable") })
    );
    const a = first(result);
    expect(a.collectionHealth).toEqual({
      status: "cached",
      failure: "unavailable",
      availability: "offline",
    });
    expect(a.caveats).toContain("collection-offline");
    expect(a.safeToUse).toBe(true);
    expect(a.lastKnown?.usedPercent).toBe(20);
  });

  test("an interrupted read is distinct from an offline one", async () => {
    const a = first(
      await assess(
        "openai",
        run("openai", { at: T0 + 30 * SECOND, snapshot: cached("openai", "interrupted") })
      )
    );
    expect(a.caveats).toContain("collection-interrupted");
    expect(a.caveats).not.toContain("collection-offline");
  });

  test("an answered collection reports healthy", async () => {
    const a = first(await assess("openai", run("openai", { at: T0 + SECOND })));
    expect(a.collectionHealth).toEqual({ status: "collected", availability: "answered" });
    expect(a.caveats).toEqual([]);
  });

  test("an exhausted allowance can be waited out only until its real reset time", async () => {
    const readings = [reading("openai", { usedPercent: 100, resetAt: T0 + 2 * HOUR })];
    const a = first(await assess("openai", run("openai", { at: T0 + 30 * SECOND, readings })));
    expect(a.wait.forReset).toBe(T0 + 2 * HOUR);
    const past = first(await assess("openai", run("openai", { at: T0 + 3 * HOUR, readings })));
    expect(past.wait.forReset).toBeNull();
  });

  test("a reset time is reported only for an exhausted allowance", async () => {
    const a = first(await assess("openai", run("openai", { at: T0 + SECOND })));
    expect(a.wait.forReset).toBeNull();
  });
});

describe("account switch, unreadable ledger and one failed provider", () => {
  test("a ledger bound to another account yields no next check and no leak", async () => {
    const r = run("anthropic", {
      at: T0 + 5 * MINUTE,
      state: policy({ account: OTHER_ACCOUNT }),
    });
    const result = await assess("anthropic", r);
    expect(result.freshness.nextCheck).toEqual({ kind: "unavailable", reason: "account-mismatch" });
    expect(first(result).wait.forRefresh).toBe("none");
    for (const secret of [ANTHROPIC_REF, OTHER_ACCOUNT, OPENAI_REF, SESSION_UUID]) {
      expect(JSON.stringify(result)).not.toContain(secret);
    }
  });

  test("the last known balance belongs to the verified account, not the ledger's", async () => {
    const result = await assess(
      "anthropic",
      run("anthropic", { at: T0 + 5 * MINUTE, state: policy({ account: OTHER_ACCOUNT }) })
    );
    expect(first(result).lastKnown?.usedPercent).toBe(20);
  });

  test("no ledger, an unreadable one and a throwing reader are named, never guessed", async () => {
    const cases: Array<[RefreshPolicyState | "unreadable" | null | Error, NextCheckUnavailable]> = [
      [null, "not-enrolled"],
      ["unreadable", "state-unreadable"],
      [new Error(`EACCES /Users/${ANTHROPIC_REF}`), "state-unreadable"],
    ];
    for (const [state, reason] of cases) {
      const result = await assess("anthropic", run("anthropic", { at: T0 + 5 * MINUTE, state }));
      expect(result.freshness.nextCheck).toEqual({ kind: "unavailable", reason });
      expect(JSON.stringify(result)).not.toContain("EACCES");
    }
  });

  test("a halted refresh reports its fixed halt code and no schedule", async () => {
    const result = await assess(
      "anthropic",
      run("anthropic", { at: T0 + 5 * MINUTE, state: policy({ halted: "account-changed" }) })
    );
    expect(result.freshness.nextCheck).toEqual({
      kind: "unavailable",
      reason: "halted",
      halt: "account-changed",
    });
  });

  test("cached readings with an otherwise eligible ledger are unverified, not eligible", async () => {
    const result = await assess(
      "anthropic",
      run("anthropic", {
        at: T0 + 2 * HOUR,
        snapshot: cached("anthropic", "interrupted"),
        state: policy({ observedAt: T0 }),
      })
    );
    expect(result.freshness.nextCheck).toEqual({ kind: "unavailable", reason: "unverified-cache" });
  });

  test("cadence follows the live fetch time, not retained or filtered rows", async () => {
    const live = { fetchedAt: T0 + 2 * HOUR, workerPath: true };
    // Retained rows are newer than the live fetch (a rolled-back cache): the worker's
    // own input is the live time, so the heartbeat is eligible from it alone.
    const rolledBack = collected(
      "anthropic",
      [reading("anthropic", { observedAt: T0 + 10 * HOUR, receivedAt: T0 + 10 * HOUR })],
      { fetchedAt: T0, workerPath: true }
    );
    const eligible = await assess(
      "anthropic",
      run("anthropic", {
        at: T0 + 12 * HOUR,
        snapshot: rolledBack,
        state: policy({ observedAt: T0 }),
      })
    );
    expect(eligible.freshness.nextCheck).toEqual({ kind: "eligible", basis: "heartbeat" });
    // A model-scoped live fetch is filtered out of the observations but still paces the worker.
    const filtered = collected(
      "anthropic",
      [reading("anthropic", { observedAt: T0, receivedAt: T0 })],
      live
    );
    const waiting = await assess(
      "anthropic",
      run("anthropic", { at: T0 + 2 * HOUR + MINUTE, snapshot: filtered, state: policy() })
    );
    expect(waiting.freshness.nextCheck.kind).toBe("waiting");
  });

  test("a live fetch from another config path or without a time is unverified", async () => {
    for (const liveFetch of [
      { fetchedAt: T0, workerPath: false },
      { fetchedAt: null, workerPath: true },
      undefined,
    ]) {
      const result = await assess(
        "anthropic",
        run("anthropic", {
          at: T0 + 12 * HOUR,
          snapshot: collected("anthropic", [reading("anthropic")], liveFetch),
          state: policy({ observedAt: T0 }),
        })
      );
      expect(result.freshness.nextCheck).toEqual({
        kind: "unavailable",
        reason: "unverified-cache",
      });
    }
  });

  test("one failed provider does not change the other's explanation", async () => {
    const failing = run("anthropic", { at: T0 + 5 * MINUTE, snapshot: new Error("boom") });
    const healthy = run("openai", { at: T0 + 5 * MINUTE });
    const down = await assessProviderCapacity({ provider: "anthropic" }, failing.deps);
    expect(down).toMatchObject({ kind: "unknown", reason: "collector-failed" });
    expect("freshness" in down).toBe(false);
    expect(failing.policyReads).toBe(0);

    const alone = await assess("openai", run("openai", { at: T0 + 5 * MINUTE }));
    const beside = await assess("openai", healthy);
    expect(beside.freshness).toEqual(alone.freshness);
  });

  test("with no cached evidence a failure stays an explicit unknown", async () => {
    const r = run("anthropic", {
      at: T0 + 5 * MINUTE,
      snapshot: { kind: "unknown", provider: "anthropic", reason: "unavailable" },
    });
    const result = await assessProviderCapacity({ provider: "anthropic" }, r.deps);
    expect(result).toMatchObject({ kind: "unknown", reason: "unavailable" });
    expect(r.policyReads).toBe(0);
  });
});

describe("no extra polling", () => {
  test("one assessment is one collection and at most one ledger read", async () => {
    const claude = run("anthropic", { at: T0 + 10 * MINUTE });
    await assess("anthropic", claude);
    expect(claude.collects).toHaveLength(1);
    expect(claude.policyReads).toBe(1);
    const codex = run("openai", { at: T0 + 10 * MINUTE });
    await assess("openai", codex);
    expect(codex.collects).toHaveLength(1);
    expect(codex.policyReads).toBe(0);
  });

  test("a waiting check carries bounds only; nothing is called a run time or an ETA", async () => {
    const result = await assess("anthropic", run("anthropic", { at: T0 + 10 * MINUTE }));
    const keys = Object.keys(result.freshness.nextCheck).sort();
    expect(keys).toEqual(["earliestIfActiveAt", "failures", "gate", "heartbeatAt", "kind"]);
    expect(JSON.stringify(result)).not.toMatch(/"eta"|runAt|willRun/i);
  });

  test("repeated assessment at the same moment explains the same thing", async () => {
    const r = () => run("anthropic", { at: T0 + 10 * MINUTE });
    expect((await assess("anthropic", r())).freshness).toEqual(
      (await assess("anthropic", r())).freshness
    );
  });
});
