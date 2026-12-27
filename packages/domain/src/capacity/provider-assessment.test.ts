/**
 * Unit tests for the on-demand provider assessment (mt#5511).
 *
 * Every dependency — caller trust, environment, Claude version probe, collector
 * and clock — is injected, so these run with no filesystem, subprocess or network.
 */
import { describe, expect, test } from "bun:test";
import { CLAUDE_USAGE_SOURCE } from "./claude-source";
import { CODEX_SESSION_LOG_SOURCE } from "./codex-source";
import type { CapacityCollectRequest, CapacitySnapshot } from "./collector";
import {
  ASSESSMENT_HORIZON_MS,
  assessProviderCapacity,
  parseClaudeVersion,
  type AssessmentDeps,
  type CallerTrust,
} from "./provider-assessment";
import { answerOf, type CachedReading } from "./snapshot-cache";
import type { Provider } from "./types";

const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const SECOND = 1_000;
const HOUR = 60 * 60 * SECOND;
const WEEK_MINUTES = 10_080;
const SESSION_MINUTES = 300;
const SESSION_UUID = "0193a3b4-5c6d-7e8f-9a0b-1c2d3e4f5a6b";
const CLAUDE_VERSION = "2.1.353";
const OPENAI_REF = "oa-0123456789abcdef0123456789abcdef";
const ANTHROPIC_REF = "an-fedcba9876543210fedcba9876543210";
const RAW_IDENTITY = "user-raw-account-id-42";

const LOCAL_CODEX: CallerTrust = { kind: "local", env: { CODEX_THREAD_ID: SESSION_UUID } };
const LOCAL_PLAIN: CallerTrust = { kind: "local", env: {} };
const IDENTITY_CONFLICT = "identity-conflict" as const;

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

function collected(provider: Provider, readings: readonly CachedReading[]): CapacitySnapshot {
  return {
    kind: "collected",
    provider,
    accountRef: provider === "openai" ? OPENAI_REF : ANTHROPIC_REF,
    readings,
    accountState: { latestAnswer: answerOf(readings), boundaries: {} },
  };
}

interface Harness {
  readonly deps: AssessmentDeps;
  readonly requests: CapacityCollectRequest[];
  versionProbes: number;
}

function harness(
  options: {
    caller?: CallerTrust;
    snapshot?: CapacitySnapshot | Error;
    claudeVersion?: string | null | Error;
    now?: number;
  } = {}
): Harness {
  const requests: CapacityCollectRequest[] = [];
  const h: Harness = {
    requests,
    versionProbes: 0,
    deps: {
      caller: options.caller ?? LOCAL_CODEX,
      claudeVersion: async () => {
        h.versionProbes += 1;
        const v = options.claudeVersion === undefined ? CLAUDE_VERSION : options.claudeVersion;
        if (v instanceof Error) throw v;
        return v;
      },
      collect: async (request) => {
        requests.push(request);
        const s = options.snapshot ?? collected(request.provider, [reading(request.provider)]);
        if (s instanceof Error) throw s;
        return s;
      },
      now: () => options.now ?? T0 + 30 * SECOND,
    },
  };
  return h;
}

/** Every string anywhere in the result, keys included. */
function allStrings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(allStrings);
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).flatMap(([k, v]) => [k, ...allStrings(v)]);
  }
  return [];
}

function expectNoIdentity(result: unknown): void {
  const text = JSON.stringify(result);
  for (const secret of [OPENAI_REF, ANTHROPIC_REF, SESSION_UUID, RAW_IDENTITY]) {
    expect(text).not.toContain(secret);
  }
  expect(allStrings(result)).not.toContain("accountRef");
  expect(allStrings(result)).not.toContain("fingerprint");
}

describe("assessProviderCapacity — trust and identity", () => {
  test("an untrusted caller is refused before any probe or collection", async () => {
    const h = harness({ caller: { kind: "untrusted" } });
    for (const provider of ["openai", "anthropic"] as const) {
      const result = await assessProviderCapacity({ provider }, h.deps);
      expect(result).toMatchObject({ kind: "unknown", provider, reason: "untrusted-caller" });
    }
    expect(h.requests).toEqual([]);
    expect(h.versionProbes).toBe(0);
  });

  test("Codex identity comes only from the trusted environment", async () => {
    const h = harness();
    await assessProviderCapacity({ provider: "openai" }, h.deps);
    expect(h.requests).toEqual([{ provider: "openai", sessionId: SESSION_UUID }]);
  });

  test("CODEX_SESSION_ID is accepted when CODEX_THREAD_ID is absent", async () => {
    const h = harness({ caller: { kind: "local", env: { CODEX_SESSION_ID: SESSION_UUID } } });
    await assessProviderCapacity({ provider: "openai" }, h.deps);
    expect(h.requests).toEqual([{ provider: "openai", sessionId: SESSION_UUID }]);
  });

  test("no Codex session in the environment is unknown identity, with no collection", async () => {
    const h = harness({ caller: LOCAL_PLAIN });
    const result = await assessProviderCapacity({ provider: "openai" }, h.deps);
    expect(result).toMatchObject({ kind: "unknown", reason: "identity-unavailable" });
    expect(h.requests).toEqual([]);
  });

  test("Claude is addressed by the probed version", async () => {
    const h = harness({ caller: LOCAL_PLAIN });
    await assessProviderCapacity({ provider: "anthropic" }, h.deps);
    expect(h.requests).toEqual([{ provider: "anthropic", claudeVersion: CLAUDE_VERSION }]);
  });

  test("a missing or failing Claude version probe is unknown identity", async () => {
    for (const claudeVersion of [null, new Error(`/Users/${RAW_IDENTITY}/bin/claude`)]) {
      const h = harness({ caller: LOCAL_PLAIN, claudeVersion });
      const result = await assessProviderCapacity({ provider: "anthropic" }, h.deps);
      expect(result).toMatchObject({ kind: "unknown", reason: "identity-unavailable" });
      expect(h.requests).toEqual([]);
      expectNoIdentity(result);
    }
  });

  test("collector identity failures pass through as unknown reasons", async () => {
    const h = harness({
      snapshot: { kind: "unknown", provider: "openai", reason: IDENTITY_CONFLICT },
    });
    const result = await assessProviderCapacity({ provider: "openai" }, h.deps);
    expect(result).toMatchObject({ kind: "unknown", reason: IDENTITY_CONFLICT });
    if (result.kind !== "unknown") throw new Error("expected unknown");
    expect(result.explanation.length).toBeGreaterThan(0);
  });

  test("a collector that throws is unknown and leaks no error text", async () => {
    const h = harness({ snapshot: new Error(`EACCES /Users/${RAW_IDENTITY}/.codex`) });
    const result = await assessProviderCapacity({ provider: "openai" }, h.deps);
    expect(result).toMatchObject({ kind: "unknown", reason: "collector-failed" });
    expectNoIdentity(result);
    expect(JSON.stringify(result)).not.toContain("EACCES");
  });
});

describe("assessProviderCapacity — request validation", () => {
  test("malformed estimate keys and values are rejected before collection", async () => {
    const bad: Record<string, number>[] = [
      { "all/abc": 5 },
      { "../etc/10080": 5 },
      { "all/10080": -1 },
      { "all/10080": Number.NaN },
    ];
    for (const estimates of bad) {
      const h = harness();
      const result = await assessProviderCapacity({ provider: "openai", estimates }, h.deps);
      expect(result).toMatchObject({ kind: "unknown", reason: "invalid-request" });
      expect(h.requests).toEqual([]);
    }
  });

  test("a malformed model name is rejected", async () => {
    const h = harness();
    const result = await assessProviderCapacity(
      { provider: "anthropic", model: "opus; rm -rf" },
      h.deps
    );
    expect(result).toMatchObject({ kind: "unknown", reason: "invalid-request" });
  });
});

describe("assessProviderCapacity — assessment", () => {
  test("Codex with a usable estimate fits and reports sanitized observations", async () => {
    const h = harness();
    const result = await assessProviderCapacity(
      { provider: "openai", estimates: { "none/10080": 10 } },
      h.deps
    );
    if (result.kind !== "assessment") throw new Error(`expected assessment: ${result.reason}`);
    expect(result.provider).toBe("openai");
    expect(result.collection).toEqual({ status: "collected" });
    expect(result.horizon).toEqual({ ms: ASSESSMENT_HORIZON_MS, provisional: true });
    expect(result.scenario.fit).toEqual({ kind: "fits" });
    expect(result.action.kind).toBe("proceed");
    expect(result.observations).toHaveLength(1);
    const [obs] = result.observations;
    expect(obs?.allowance).toEqual({ limitId: "codex", scope: "none", durationMinutes: 10_080 });
    expect(obs?.freshness).toBe("fresh");
    expect(obs?.usedPercent).toBe(20);
    expect(result.scenario.limiting?.allowance).toEqual({
      limitId: "codex",
      scope: "none",
      durationMinutes: 10_080,
    });
    expectNoIdentity(result);
  });

  test("absent demand is explicit, not a guess", async () => {
    const h = harness();
    const result = await assessProviderCapacity({ provider: "openai" }, h.deps);
    if (result.kind !== "assessment") throw new Error("expected assessment");
    expect(result.scenario.fit).toEqual({ kind: "unknown", reasons: ["missing-demand"] });
    expect(result.action.kind).toBe("estimate-demand");
  });

  test("partial demand across Claude allowances stays unknown and names the gap", async () => {
    const h = harness({
      caller: LOCAL_PLAIN,
      snapshot: collected("anthropic", [
        reading("anthropic"),
        reading("anthropic", { durationMinutes: SESSION_MINUTES, usedPercent: 50 }),
      ]),
    });
    const result = await assessProviderCapacity(
      { provider: "anthropic", estimates: { "all/10080": 5 } },
      h.deps
    );
    if (result.kind !== "assessment") throw new Error("expected assessment");
    expect(result.scenario.fit).toEqual({ kind: "unknown", reasons: ["missing-demand"] });
    expect(result.scenario.limiting?.status).toBe("conditional");
  });

  test("model scope applies only when the model is named", async () => {
    const snapshot = collected("anthropic", [
      reading("anthropic"),
      reading("anthropic", { scope: "model:opus", usedPercent: 90 }),
    ]);
    const estimates = { "all/10080": 5, "model:opus/10080": 5 };
    const unnamed = await assessProviderCapacity(
      { provider: "anthropic", estimates },
      harness({ caller: LOCAL_PLAIN, snapshot }).deps
    );
    if (unnamed.kind !== "assessment") throw new Error("expected assessment");
    expect(unnamed.scenario.fit).toEqual({ kind: "unknown", reasons: ["unknown-model-scope"] });

    const named = await assessProviderCapacity(
      { provider: "anthropic", model: "Opus", estimates },
      harness({ caller: LOCAL_PLAIN, snapshot }).deps
    );
    if (named.kind !== "assessment") throw new Error("expected assessment");
    expect(named.scenario.fit).toEqual({ kind: "fits" });
    expect(named.scenario.limiting?.allowance.scope).toBe("model:opus");
  });

  test("stale evidence past the provisional horizon asks for a refresh", async () => {
    const h = harness({ now: T0 + ASSESSMENT_HORIZON_MS + SECOND });
    const result = await assessProviderCapacity(
      { provider: "openai", estimates: { "none/10080": 10 } },
      h.deps
    );
    if (result.kind !== "assessment") throw new Error("expected assessment");
    expect(result.observations[0]?.freshness).toBe("stale");
    expect(result.scenario.fit).toEqual({ kind: "unknown", reasons: ["stale-evidence"] });
    expect(result.action.kind).toBe("refresh-evidence");
  });

  test("an offline collection keeps its failure beside the cached evidence", async () => {
    const readings = [reading("openai")];
    const h = harness({
      snapshot: {
        kind: "cached",
        provider: "openai",
        accountRef: OPENAI_REF,
        failure: "unavailable",
        readings,
        accountState: { latestAnswer: answerOf(readings), boundaries: {} },
      },
    });
    const result = await assessProviderCapacity(
      { provider: "openai", estimates: { "none/10080": 10 } },
      h.deps
    );
    if (result.kind !== "assessment") throw new Error("expected assessment");
    expect(result.collection).toEqual({ status: "cached", failure: "unavailable" });
    expect(result.observations[0]?.usedPercent).toBe(20);
    expectNoIdentity(result);
  });

  test("conflicting fresh sources make fit unknown", async () => {
    const h = harness({
      caller: LOCAL_PLAIN,
      snapshot: collected("anthropic", [
        reading("anthropic", { usedPercent: 10 }),
        reading("anthropic", { source: "claude-other", usedPercent: 95 }),
      ]),
    });
    const result = await assessProviderCapacity(
      { provider: "anthropic", estimates: { "all/10080": 20 } },
      h.deps
    );
    if (result.kind !== "assessment") throw new Error("expected assessment");
    expect(result.scenario.fit.kind).toBe("unknown");
  });

  test("no cached readings is unknown with the collector's reason", async () => {
    const h = harness({ snapshot: { kind: "unknown", provider: "openai", reason: "no-reading" } });
    const result = await assessProviderCapacity({ provider: "openai" }, h.deps);
    expect(result).toMatchObject({ kind: "unknown", reason: "no-reading" });
  });

  test("repeated reads with the same inputs give the same answer", async () => {
    const h = harness();
    const request = { provider: "openai" as const, estimates: { "none/10080": 10 } };
    const first = await assessProviderCapacity(request, h.deps);
    const second = await assessProviderCapacity(request, h.deps);
    expect(second).toEqual(first);
    expect(h.requests).toHaveLength(2);
  });

  test("assessment time is read after collection, so fresh receipts are not future evidence", async () => {
    let clock = T0 - SECOND;
    const h = harness();
    const deps: AssessmentDeps = {
      ...h.deps,
      now: () => clock,
      collect: async (request) => {
        clock = T0 + SECOND;
        return collected(request.provider, [reading(request.provider)]);
      },
    };
    const result = await assessProviderCapacity(
      { provider: "openai", estimates: { "none/10080": 1 } },
      deps
    );
    if (result.kind !== "assessment") throw new Error("expected assessment");
    expect(result.assessedAt).toBe(T0 + SECOND);
    expect(result.scenario.fit).toEqual({ kind: "fits" });
  });
});

describe("parseClaudeVersion", () => {
  test("extracts a bare semantic version from the CLI's own output", () => {
    expect(parseClaudeVersion("2.1.353 (Claude Code)\n")).toBe("2.1.353");
    expect(parseClaudeVersion("2.1.353")).toBe("2.1.353");
  });

  test("rejects anything that is not a leading version", () => {
    expect(parseClaudeVersion("")).toBeNull();
    expect(parseClaudeVersion("claude 2.1.353")).toBeNull();
    expect(parseClaudeVersion("error: not logged in")).toBeNull();
  });
});

describe("assessProviderCapacity — availability, model aliases and session conflicts", () => {
  const cachedSnapshot = (failure: "unavailable" | "interrupted" | "timeout"): CapacitySnapshot => {
    const readings = [reading("openai")];
    return {
      kind: "cached",
      provider: "openai",
      accountRef: OPENAI_REF,
      failure,
      readings,
      accountState: { latestAnswer: answerOf(readings), boundaries: {} },
    };
  };

  test("a cached offline collection marks observations offline and lowers confidence", async () => {
    const request = { provider: "openai" as const, estimates: { "none/10080": 10 } };
    const answered = await assessProviderCapacity(request, harness().deps);
    const offline = await assessProviderCapacity(
      request,
      harness({ snapshot: cachedSnapshot("unavailable") }).deps
    );
    if (answered.kind !== "assessment" || offline.kind !== "assessment") {
      throw new Error("expected assessments");
    }
    expect(answered.confidence).toBe("high");
    expect(offline.observations[0]?.freshness).toBe("fresh");
    expect(offline.observations[0]?.availability).toBe("offline");
    expect(offline.confidence).toBe("medium");
  });

  test("a timeout reads as offline and an interrupted read as interrupted", async () => {
    const cases = [
      ["timeout", "offline"],
      ["interrupted", "interrupted"],
    ] as const;
    for (const [failure, availability] of cases) {
      const result = await assessProviderCapacity(
        { provider: "openai" },
        harness({ snapshot: cachedSnapshot(failure) }).deps
      );
      if (result.kind !== "assessment") throw new Error("expected assessment");
      expect(result.observations[0]?.availability).toBe(availability);
    }
  });

  test("an unrecognized model alias leaves every model-scoped allowance uncertain", async () => {
    const snapshot = collected("anthropic", [
      reading("anthropic"),
      reading("anthropic", { scope: "model:fable", usedPercent: 99 }),
    ]);
    const estimates = { "all/10080": 5, "model:fable/10080": 5 };
    for (const model of ["claude-fable-5", "fable-preview", "gpt-5"]) {
      const result = await assessProviderCapacity(
        { provider: "anthropic", model, estimates },
        harness({ caller: LOCAL_PLAIN, snapshot }).deps
      );
      if (result.kind !== "assessment") throw new Error("expected assessment");
      const fable = result.observations.find((o) => o.allowance.scope === "model:fable");
      expect(fable?.applicability).toBe("uncertain");
      expect(result.scenario.fit).toEqual({ kind: "unknown", reasons: ["unknown-model-scope"] });
    }
  });

  test("conflicting Codex session variables are refused without collection", async () => {
    const other = "0193a3b4-5c6d-7e8f-9a0b-000000000000";
    const h = harness({
      caller: { kind: "local", env: { CODEX_THREAD_ID: SESSION_UUID, CODEX_SESSION_ID: other } },
    });
    const result = await assessProviderCapacity({ provider: "openai" }, h.deps);
    expect(result).toMatchObject({ kind: "unknown", reason: IDENTITY_CONFLICT });
    expect(h.requests).toEqual([]);
  });

  test("agreeing Codex session variables are accepted", async () => {
    const env = { CODEX_THREAD_ID: SESSION_UUID, CODEX_SESSION_ID: SESSION_UUID };
    const h = harness({ caller: { kind: "local", env } });
    await assessProviderCapacity({ provider: "openai" }, h.deps);
    expect(h.requests).toEqual([{ provider: "openai", sessionId: SESSION_UUID }]);
  });
});

describe("assessProviderCapacity — observed plan evidence (mt#5623)", () => {
  const assessWith = async (readings: CachedReading[], provider: Provider = "openai") => {
    const h = harness({ snapshot: collected(provider, readings) });
    return assessProviderCapacity({ provider }, h.deps);
  };
  const planOf = (result: Awaited<ReturnType<typeof assessWith>>) =>
    result.kind === "assessment" ? (result as { plan?: unknown }).plan : "unknown-result";

  test("reports the most recent known plan with when it was observed", async () => {
    const result = await assessWith([
      reading("openai", { planType: "prolite", observedAt: T0 - HOUR }),
      reading("openai", { planType: "pro", durationMinutes: SESSION_MINUTES, resetAt: null }),
    ]);
    expect(planOf(result)).toEqual({ observed: "pro", observedAt: T0 });
  });

  test("absent evidence adds no key, so legacy results keep their shape", async () => {
    const result = await assessWith([reading("openai")]);
    expect(result.kind).toBe("assessment");
    expect("plan" in result).toBe(false);
  });

  test("contradicting plans at the latest instant are not reported", async () => {
    const result = await assessWith([
      reading("openai", { planType: "plus" }),
      reading("openai", { planType: "pro", durationMinutes: SESSION_MINUTES, resetAt: null }),
    ]);
    expect(planOf(result)).toBeUndefined();
  });

  test("another provider's readings never carry a plan", async () => {
    const result = await assessWith([reading("anthropic")], "anthropic");
    expect(planOf(result)).toBeUndefined();
  });
});

describe("signed-in Codex app server", () => {
  const quota = {
    accountId: SESSION_UUID,
    ordinaryUsageAllowed: true,
    rateLimits: {
      limitId: "codex",
      planType: "promax",
      primary: {
        usedPercent: 23,
        windowDurationMins: WEEK_MINUTES,
        resetsAt: (T0 + HOUR) / SECOND,
      },
      secondary: {
        usedPercent: 50,
        windowDurationMins: SESSION_MINUTES,
        resetsAt: (T0 + HOUR) / SECOND,
      },
      credits: { balance: RAW_IDENTITY },
    },
    rateLimitResetCredits: { availableCount: 2 },
  };

  function assess(result: unknown, caller = LOCAL_PLAIN) {
    const { deps } = harness({ caller });
    return assessProviderCapacity(
      { provider: "openai" },
      {
        ...deps,
        codexClient: {
          read: async () => result,
          readMeta: async () =>
            JSON.stringify({
              type: "session_meta",
              payload: { id: SESSION_UUID, account_scoped: true, creator_account_id: SESSION_UUID },
            }),
          deadlineMs: SECOND,
        },
      }
    );
  }

  test("a plain local caller sees both live windows, renewal and reset count without private fields", async () => {
    const result = await assess(quota);
    expect(result).toMatchObject({
      kind: "assessment",
      plan: { observed: "promax" },
      freshness: { nextCheck: { kind: "on-demand" } },
      availableResetCredits: 2,
    });
    if (result.kind !== "assessment") throw new Error("Expected assessment");
    expect(result.observations).toHaveLength(2);
    expect(result.observations).toContainEqual(
      expect.objectContaining({
        source: "codex-app-server",
        usedPercent: 23,
        resetAt: T0 + HOUR,
      })
    );
    expect(JSON.stringify(result)).not.toContain(SESSION_UUID);
    expect(JSON.stringify(result)).not.toContain(RAW_IDENTITY);
  });

  test("an absent client leaves capacity unknown without disclosing its diagnostic", async () => {
    const { deps } = harness({ caller: LOCAL_PLAIN });
    const result = await assessProviderCapacity(
      { provider: "openai" },
      {
        ...deps,
        codexClient: {
          read: async () => {
            throw new Error(RAW_IDENTITY);
          },
          readMeta: async () => "",
          deadlineMs: SECOND,
        },
      }
    );
    expect(result).toMatchObject({ kind: "unknown", reason: "unavailable" });
    expect(JSON.stringify(result)).not.toContain(RAW_IDENTITY);
  });

  test("a conversation must match the signed-in account", async () => {
    expect((await assess(quota, LOCAL_CODEX)).kind).toBe("assessment");
    expect(
      await assess({ ...quota, accountId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" }, LOCAL_CODEX)
    ).toMatchObject({ kind: "unknown", reason: IDENTITY_CONFLICT });
  });

  test("unreadable identity, denied usage and a partial window cannot supply capacity", async () => {
    for (const invalid of [
      { ...quota, accountId: null },
      { ...quota, ordinaryUsageAllowed: false },
      { ...quota, rateLimits: { ...quota.rateLimits, secondary: { usedPercent: 1 } } },
      { ...quota, rateLimits: { ...quota.rateLimits, limitId: RAW_IDENTITY } },
    ])
      expect((await assess(invalid)).kind).toBe("unknown");
  });
});
