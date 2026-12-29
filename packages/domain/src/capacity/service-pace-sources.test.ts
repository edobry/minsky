import { paceGuide } from "./service-pace-guide";
import { antigravityPlan } from "./antigravity";
import { grokPlan } from "./grok";
import { expect, test } from "bun:test";
import { parseCodexPage } from "./codex-observation";
import { evaluatePace } from "./service-pace";
import { checksForCodex, checksForClaude, checksForSubscription } from "./service-pace-sources";
import { PACE_MAX_READING_AGE_MS, HOUR_MS } from "./pace-measure";
import { CODEX_FRESH_MS } from "./reset-meters";
import { WEEK_MINUTES, SHARED_SCOPE, FABLE_SCOPE } from "./reset-use";
import { pacePlanSchema } from "./pace-plan";
const now = Date.UTC(2026, 11, 29, 7);
const before = now - 60_000;
const after = now + 60_000;
const owner = "a".repeat(64);
const previousResetAt = now + HOUR_MS;
const nextResetAt = now + 7 * 24 * HOUR_MS;

function observation(at: number, resetAt: number, usedPercent: number) {
  return {
    kind: "observed",
    binding: owner,
    source: "codex-app-server",
    checkedAt: at,
    observedAt: at,
    plan: "promax",
    availableResetCredits: 0,
    windows: [{ durationMinutes: WEEK_MINUTES, resetAt, usedPercent }],
  };
}

test("the enrolled Codex source supplies only verified actual durations and a confirmed replacement", () => {
  const a = observation(before, previousResetAt, 98);
  const b = observation(now, nextResetAt, 0);
  const c = observation(after, nextResetAt, 0);
  function read(at: number, records: unknown[], subject = owner) {
    const page = parseCodexPage({ index: 0, prior: null, references: [], records });
    return checksForCodex({ now: at, owner: subject, page, holds: [] });
  }
  const fresh = read(before, [a]);
  expect(fresh).toHaveLength(1);
  expect(fresh[0]?.reading).toMatchObject({ usedPercent: 98, expiresAt: before + CODEX_FRESH_MS });
  expect(read(now, [a, b])[0]?.replacement).toBeUndefined();
  const verified = read(after, [a, b, c]);
  expect(verified[0]?.replacement).toMatchObject({
    from: before,
    to: now,
    confirmedAt: after,
    previousResetAt,
  });
  const prior = evaluatePace({ now: before, checks: fresh });
  const next = evaluatePace({ now: after, checks: verified, prior: prior.snapshot });
  expect(next.changes).toEqual([{ reason: "renewed", windowIndex: 0 }]);
  expect(next.windows[0]?.usedPercent).toBe(0);
  expect(read(after, [a, b, c], "b".repeat(64))).toEqual([]);
  expect(read(after + CODEX_FRESH_MS, [a, b, c])).toEqual([]);
});

test("stored Claude evidence uses its own freshness rule and respects a shared reservation", () => {
  const weekly = {
    observedAt: now,
    receivedAt: now,
    limitId: "claude",
    scope: SHARED_SCOPE,
    durationMinutes: WEEK_MINUTES,
    usedPercent: 0,
    resetAt: nextResetAt,
  };
  const plan = pacePlanSchema.parse({
    name: "owner",
    why: "reserved",
    setBy: "principal",
    chosenAt: before,
    strategy: "other",
    reservePoints: 100,
    priority: ["principal"],
  });
  const rows = checksForClaude({
    now,
    owner,
    readings: [weekly, { ...weekly, scope: FABLE_SCOPE, usedPercent: 5 }],
    plans: [{ seq: 1, recordedAt: before, plan }],
  });
  expect(rows.map((r) => r.allowance.scope).sort()).toEqual([SHARED_SCOPE, FABLE_SCOPE].sort());
  for (const check of rows) {
    expect(check.holds).toContain("reserved");
    expect(check.reading?.expiresAt).toBe(now + PACE_MAX_READING_AGE_MS + 1);
  }
  expect(checksForClaude({ now, owner: null, readings: [weekly], plans: [] })).toEqual([]);
});

const captured = {
  now,
  owner,
  subject: owner,
  observedAt: before,
  receivedAt: now,
  expectedBy: after,
  expiresAt: now + HOUR_MS,
  holds: ["direct"],
  entitlement: { kind: "included" } as const,
};

function google() {
  function quota(id: string, window: string, remaining_fraction: number, at?: number) {
    return {
      id: `${id}-${window}`,
      window,
      remaining_fraction,
      reset_time: at ? new Date(at).toISOString() : undefined,
    };
  }
  const buckets = [
    quota("gemini", "weekly", 0.75, before + 7 * 24 * HOUR_MS),
    quota("gemini", "5h", 1),
    quota("3p", "weekly", 0, before + 5 * 24 * HOUR_MS),
    quota("3p", "5h", 0.5, before + 4 * HOUR_MS),
  ];
  const payload = {
    status: "SUCCESS",
    command: { name: "usage", data: { groups: [{ buckets }] } },
  };
  return antigravityPlan(JSON.stringify(payload), true, before);
}

function grok(mode = "disabled") {
  const payload = {
    status: "ok",
    period: "weekly",
    plan: "Pro",
    usedPercent: 0,
    resetsAt: new Date(before + 7 * 24 * HOUR_MS).toISOString(),
    partialFailure: null,
    payAsYouGo: { mode },
  };
  return grokPlan(JSON.stringify(payload), before);
}

test("the two Antigravity groups retain their own limits and a missing end stays unknown", () => {
  const plan = google();
  const checks = checksForSubscription({ ...captured, plan });
  const view = evaluatePace({ now, checks });
  expect(
    view.windows.map((w) => [w.allowance.scope, w.allowance.durationMinutes, w.usedPercent])
  ).toEqual([
    ["gemini", WEEK_MINUTES, 25],
    ["gemini", 300, 0],
    ["3p", WEEK_MINUTES, 100],
    ["3p", 300, 50],
  ]);
  expect(view.windows[1]?.resetAt).toBeNull();
  expect(view.windows.every((w) => w.holds.includes("direct"))).toBe(true);
  expect(checks[0]?.holds).toContain("window-unverified");
  expect(checks[2]?.holds).not.toContain("window-unverified");
  expect(evaluatePace({ now: after, checks }).windows.every((w) => w.coverage === "missed")).toBe(
    true
  );
});

test("a successful client read alone cannot bind an owner, a trial, or permitted billing", () => {
  for (const plan of [google(), grok()]) {
    for (const subject of [null, "b".repeat(64)]) {
      const checks = checksForSubscription({ ...captured, plan, subject });
      expect(checks.length).toBeGreaterThan(0);
      expect(
        evaluatePace({ now, checks }).windows.every(
          (w) => w.coverage === "unverified" && w.usedPercent === null
        )
      ).toBe(true);
    }
    expect(checksForSubscription({ ...captured, plan, entitlement: null })[0]?.holds).toContain(
      "entitlement-unverified"
    );
  }
  const plan = grok();
  const trial = checksForSubscription({
    ...captured,
    plan,
    entitlement: { kind: "trial", end: after },
  });
  expect(trial).toHaveLength(1);
  expect(trial[0]?.reading).toMatchObject({ usedPercent: 0, expiresAt: after, observedAt: before });
  expect(evaluatePace({ now: after, checks: trial }).windows[0]?.coverage).toBe("stale");
  expect(
    checksForSubscription({ ...captured, plan, entitlement: { kind: "trial", end: now } })[0]?.holds
  ).toContain("trial-ended");
  expect(checksForSubscription({ ...captured, plan: grok("enabled") })[0]?.holds).toContain(
    "billing-unverified"
  );
  expect(checksForSubscription({ ...captured, plan: grokPlan(null, now) })[0]?.reading).toBeNull();
});

test("a partial Claude reservation limits only the shared weekly budget and cannot be enlarged by a looser direction", () => {
  const plan = pacePlanSchema.parse({
    name: "reserved",
    why: "principal",
    setBy: "principal",
    chosenAt: before,
    validUntil: after,
    strategy: "other",
    reservePoints: 20,
    stopLinePercent: 75,
    priority: ["operator"],
  });
  const weekly = {
    observedAt: now,
    receivedAt: now,
    limitId: "claude",
    scope: SHARED_SCOPE,
    durationMinutes: WEEK_MINUTES,
    usedPercent: 25,
    resetAt: nextResetAt,
  };
  const checks = checksForClaude({
    now,
    owner,
    plans: [{ seq: 2, recordedAt: before, plan }],
    readings: [weekly, { ...weekly, scope: FABLE_SCOPE }],
  });
  const [shared, fable] = evaluatePace({ now, checks }).windows;
  if (!shared || !fable) throw new Error("Expected both actual windows");
  const advice = paceGuide({ now, window: shared, notice: null, direction: null });
  expect(advice.remaining).toBe(50);
  expect(advice.expiresAt).toBe(after);
  expect(advice.priority).toEqual(["operator"]);
  expect(paceGuide({ now, window: fable, notice: null, direction: null }).remaining).toBe(75);
  const direction = {
    program: "claude" as const,
    subject: owner,
    allowance: shared.allowance,
    mode: "pace" as const,
    revision: 1,
    recordedAt: now,
    priority: ["operator"],
    validUntil: nextResetAt,
    guideMs: HOUR_MS,
    reservePoints: 0,
    stopLinePercent: 100,
    tolerancePoints: 2,
    estimate: null,
  };
  expect(paceGuide({ now, window: shared, notice: null, direction }).remaining).toBe(50);
  expect(
    paceGuide({ now, window: shared, notice: null, direction: { ...direction, reservePoints: 50 } })
      .remaining
  ).toBe(25);
  expect(paceGuide({ now: after, window: shared, notice: null, direction }).mode).not.toBe("paced");
});

test("an unknown or stale shared balance cannot free the model-specific weekly reservation", () => {
  const plan = pacePlanSchema.parse({
    name: "reserve",
    why: "principal",
    setBy: "principal",
    chosenAt: before,
    strategy: "other",
    reservePoints: 20,
  });
  const model = {
    observedAt: now,
    receivedAt: now,
    limitId: "claude",
    scope: FABLE_SCOPE,
    durationMinutes: WEEK_MINUTES,
    usedPercent: 0,
    resetAt: nextResetAt,
  };
  for (const extra of [
    [],
    [{ ...model, scope: SHARED_SCOPE, usedPercent: null }],
    [{ ...model, scope: SHARED_SCOPE, observedAt: now - PACE_MAX_READING_AGE_MS - 1 }],
    [{ ...model, scope: SHARED_SCOPE, resetAt: now }],
  ]) {
    const checks = checksForClaude({
      now,
      owner,
      plans: [{ seq: 2, recordedAt: before, plan }],
      readings: [model, ...extra],
    });
    expect(checks[0]?.holds).toContain("shared-unverified");
  }
});
