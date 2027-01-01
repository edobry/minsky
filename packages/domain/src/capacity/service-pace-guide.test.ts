import { expect, test } from "bun:test";
import { evaluatePace, type PaceCheck } from "./service-pace";
import { paceGuide, guideChange, type PaceDirection, type ResetBasis } from "./service-pace-guide";
import { HOUR_MS } from "./pace-measure";
import { WEEK_MINUTES } from "./reset-use";

const now = Date.UTC(2026, 11, 29, 4);
const resetAt = now + 160 * HOUR_MS;
const end = Date.UTC(2026, 11, 30, 0);
const subject = "local-binding";
const allowance = { limitId: "codex", scope: "none", durationMinutes: WEEK_MINUTES };
const binding = { program: "codex" as const, subject, allowance };

function check(at: number, used: number, holds: string[] = []): PaceCheck {
  return {
    ...binding,
    expectedBy: at + 60_000,
    holds,
    reading: {
      subject,
      observedAt: at,
      receivedAt: at,
      expiresAt: at + 120_000,
      usedPercent: used,
      resetAt,
    },
  };
}

const direction: PaceDirection = {
  ...binding,
  revision: 4,
  recordedAt: now - 10_000,
  validUntil: now + 24 * HOUR_MS,
  mode: "pace",
  priority: ["conductor", "dependencies"],
  guideMs: 4 * HOUR_MS,
  tolerancePoints: 2,
  reservePoints: 0,
  stopLinePercent: 100,
  estimate: { at: end, resetAt, noticeRevision: "public-day-1" },
};
const day: ResetBasis = {
  kind: "day",
  revision: "public-day-1",
  date: "2026-12-29",
  observedAt: now - 10_000,
  expiresAt: now + 120_000,
};
function get(
  input: PaceCheck,
  policy: PaceDirection | null,
  notice: ResetBasis | null = day,
  at = now
) {
  const [window] = evaluatePace({ now: at, checks: [input] }).windows;
  if (!window) throw new Error("missing private window");
  return paceGuide({ now: at, window, direction: policy, notice });
}

test("a public day never supplies an hour or changes the signed amount", () => {
  const sample = check(now, 25);
  const ordinary = get(sample, { ...direction, estimate: null });
  expect(ordinary).toMatchObject({
    basis: "renewal",
    until: resetAt,
    ordinaryPerHour: 75 / 160,
    pointsPerHour: 75 / 160,
    remaining: 75,
    notice: { kind: "day", date: "2026-12-29" },
  });
  const planned = get(sample, direction);
  expect(planned).toMatchObject({
    basis: "operator-estimate",
    until: end,
    ordinaryPerHour: 75 / 160,
    pointsPerHour: 3.75,
    remaining: 75,
    mode: "paced",
    band: { min: 13, max: 17 },
    expiresAt: now + 60_000,
  });
  expect(planned.priority).toEqual(direction.priority);
  expect(guideChange(ordinary, planned)).toBe("horizon");
  const quiet = get(check(now + 10_000, 26), direction, day, now + 10_000);
  expect(quiet.pointsPerHour).not.toBe(planned.pointsPerHour);
  expect(guideChange(planned, quiet)).toBeNull();
  const fast = get(check(now + 10_000, 40), direction, day, now + 10_000);
  expect(guideChange(planned, fast)).toBe("outside-guide");
});

test("an announced time replaces an estimate only for the applicable period and only while fresh", () => {
  const sample = check(now, 25);
  const announcement: ResetBasis = {
    ...day,
    kind: "deadline",
    at: end - HOUR_MS,
    revision: "public-time-2",
  };
  const guided = get(sample, direction, announcement);
  expect(guided).toMatchObject({
    basis: "announced",
    until: end - HOUR_MS,
    remaining: 75,
    ordinaryPerHour: 75 / 160,
  });
  for (const notice of [
    { ...day, kind: "withdrawn", revision: "withdrawal" },
    { ...day, kind: "disputed", revision: "conflict" },
    { ...day, revision: "correction" },
    { ...day, observedAt: now + 1 },
    { ...day, expiresAt: now },
    { ...day, date: "2026-12-30" },
    { ...announcement, at: now },
    { ...announcement, at: resetAt + 1 },
    null,
  ] as const) {
    expect(get(sample, direction, notice)).toMatchObject({
      basis: "renewal",
      until: resetAt,
      remaining: 75,
    });
  }
  const otherWeek = {
    ...direction,
    estimate: { at: end, resetAt: resetAt + 1, noticeRevision: day.revision },
  };
  expect(get(sample, otherWeek).basis).toBe("renewal");
  const changedDay = get(sample, direction, { ...day, revision: "replaced" });
  const withdrawal = get(sample, direction, { ...day, kind: "withdrawn", revision: "withdrawn" });
  expect(guideChange(changedDay, withdrawal)).toBe("announcement");
  const unavailable = get(sample, direction, null);
  const none = get(sample, direction, { kind: "none", observedAt: now, expiresAt: now + 120_000 });
  expect(guideChange(none, unavailable)).toBe("announcement");
  expect(guideChange(unavailable, unavailable)).toBeNull();
});

test("a positive instruction supersedes only the general pause and never makes a task runnable", () => {
  const sample = check(now, 25);
  const paused = { ...direction, mode: "pause" as const };
  const resumed = { ...direction, revision: direction.revision + 1 };
  expect(get(sample, paused)).toMatchObject({ mode: "paused", pointsPerHour: 0, band: null });
  expect(get(check(now, 0), paused).mode).toBe("paused");
  const held = get(check(now, 25, ["reserved"]), resumed);
  expect(held).toMatchObject({ mode: "held", pointsPerHour: 0, band: null });
  expect(held.window.holds).toEqual(["reserved"]);
  const bounded = get(sample, { ...resumed, reservePoints: 20, stopLinePercent: 70 });
  expect(bounded).toMatchObject({ mode: "paced", remaining: 45, priority: direction.priority });
  expect(get(check(now, 75), { ...resumed, reservePoints: 30 })).toMatchObject({
    mode: "exhausted",
    pointsPerHour: 0,
  });
  for (const invalid of [
    { ...direction, subject: "changed" },
    { ...direction, recordedAt: now + 1 },
    { ...direction, validUntil: now },
    { ...direction, guideMs: 0 },
    { ...direction, mode: "typo" as PaceDirection["mode"] },
    { ...direction, stopLinePercent: 101 },
  ])
    expect(get(sample, invalid)).toMatchObject({ mode: "observe", policy: null, basis: "renewal" });
});

test("late use of a saved window, unavailable periods and another provider cannot borrow an estimate", () => {
  const sample = check(now, 20);
  const claude = { ...sample, program: "claude" as const };
  expect(get(claude, { ...direction, program: "claude" })).toMatchObject({
    basis: "renewal",
    notice: null,
  });
  if (!sample.reading) throw new Error("Expected a dated sample");
  const short = {
    ...sample,
    allowance: { ...allowance, durationMinutes: 300 },
    reading: { ...sample.reading, resetAt: now + 4 * HOUR_MS },
  };
  expect(get(short, { ...direction, allowance: short.allowance })).toMatchObject({
    basis: "renewal",
    notice: null,
  });
  const unknown = {
    ...sample,
    program: "antigravity" as const,
    reading: { ...sample.reading, resetAt: null },
  };
  expect(get(unknown, null)).toMatchObject({
    mode: "unverified",
    pointsPerHour: null,
    remaining: 80,
  });
  const live = get(sample, direction);
  const changed = paceGuide({ now: now + 65_000, window: live.window, direction, notice: day });
  expect(changed).toMatchObject({ mode: "unverified", pointsPerHour: null, remaining: null });
  expect(guideChange(live, changed)).toBe("mode");
});

test("a changing time or repeated feed success does not ask the coordinator to act", () => {
  const sample = check(now, 10);
  const active = get(sample, direction);
  const later = get(
    sample,
    direction,
    { ...day, observedAt: now + 5000, expiresAt: now + 125_000 },
    now + 5000
  );
  expect(guideChange(active, later)).toBeNull();
  const observing = get(sample, null);
  expect(guideChange(observing, get(check(now, 90), null))).toBeNull();
  expect(
    guideChange(active, get(sample, { ...direction, priority: ["urgent"], revision: 5 }))
  ).toBe("direction");
});

test("absence of an announcement is evidence in its own right and never means a stale source", () => {
  const issued = { ...direction, estimate: { at: end, resetAt, noticeRevision: null } };
  const none: ResetBasis = { kind: "none", observedAt: now, expiresAt: now + 1000 };
  const first = get(check(now, 25), issued, none);
  expect(first).toMatchObject({
    basis: "operator-estimate",
    until: end,
    ordinaryPerHour: 75 / 160,
  });
  expect(get(check(now, 25), issued, null).basis).toBe("renewal");
  expect(get(check(now, 25), issued, none, now + 1000).basis).toBe("renewal");
  expect(get(check(now, 25), issued, day).basis).toBe("renewal");
});

test("small clock corrections stay quiet while replacement obligations remain visible", () => {
  const sample = check(now, 25);
  const ordinary = { ...direction, estimate: null };
  if (!sample.reading) throw new Error("Expected reading");
  const reading = sample.reading;
  const baseline = get(sample, ordinary, null);
  const moved = (ms: number) =>
    get({ ...sample, reading: { ...reading, resetAt: resetAt + ms } }, ordinary, null);
  expect(guideChange(baseline, moved(1000))).toBeNull();
  expect(guideChange(baseline, moved(60_001))).toBe("horizon");
  const exact = {
    kind: "deadline" as const,
    at: end,
    revision: "hour",
    observedAt: now,
    expiresAt: now + 1000,
  };
  expect(
    guideChange(get(sample, ordinary, exact), get(sample, ordinary, { ...exact, at: end + 1000 }))
  ).toBe("horizon");
});

test("one hold cannot disappear behind another and ordering alone is immaterial", () => {
  const held = (holds: string[]) => get(check(now, 25, holds), direction);
  const original = held(["operator", "trial"]);
  expect(guideChange(original, held(["trial", "operator"]))).toBeNull();
  expect(guideChange(original, held(["operator"]))).toBe("restriction");
  expect(guideChange(original, held(["operator", "different"]))).toBe("restriction");
  const paused = { ...direction, mode: "pause" as const };
  expect(guideChange(get(check(now, 25, ["operator"]), paused), get(check(now, 25), paused))).toBe(
    "restriction"
  );
});

test("a direct work deadline is independent of an estimate, announcement and refill", () => {
  const issued = Date.UTC(2026, 11, 29, 19, 33, 44);
  const first = Date.UTC(2026, 11, 29, 19, 33, 50, 240);
  const later = Date.UTC(2026, 11, 29, 19, 39);
  const target = {
    ...direction,
    recordedAt: issued,
    validUntil: end,
    estimate: null,
    workingHorizon: { at: end, resetAt },
  };
  const initial = get(check(first, 86), target, null, first);
  expect(initial).toMatchObject({
    mode: "paced",
    basis: "work-deadline",
    until: end,
    remaining: 14,
    notice: null,
    ordinaryPerHour: (14 * HOUR_MS) / (resetAt - first),
  });
  expect(initial.pointsPerHour).toBeCloseTo(3.156, 3);
  const latest = get(check(later, 87), target, null, later);
  expect(latest.pointsPerHour).toBeCloseTo(13 / 4.35, 9);
  expect(guideChange(initial, latest)).toBeNull();
  const changed = {
    kind: "deadline" as const,
    at: end - HOUR_MS,
    revision: "new-public-hour",
    observedAt: later,
    expiresAt: later + 60_000,
  };
  const announced = get(check(later, 87), target, changed, later);
  expect(announced).toMatchObject({ basis: "work-deadline", until: end, notice: changed });
  expect(guideChange(latest, announced)).toBe("announcement");
  expect(get(check(end, 92), target, null, end)).toMatchObject({
    basis: "renewal",
    mode: "observe",
    remaining: 8,
    policy: null,
    band: null,
  });
  expect(get(check(later, 87, ["independent"]), target, null, later)).toMatchObject({
    mode: "held",
    pointsPerHour: 0,
    band: null,
  });
  expect(get(check(later, 87), target, null, later + 60_000)).toMatchObject({
    mode: "unverified",
    pointsPerHour: null,
  });
});

test("an unsupported or mismatched work deadline never supplies a pace policy", () => {
  const workingHorizon = { at: end, resetAt };
  const target = { ...direction, estimate: null, validUntil: end, workingHorizon };
  for (const policy of [
    { ...target, workingHorizon: { at: end, resetAt: resetAt + 1 } },
    { ...target, workingHorizon: { at: now, resetAt } },
    { ...target, workingHorizon: { at: resetAt + 1, resetAt } },
    { ...target, workingHorizon: { at: Number.NaN, resetAt } },
    { ...target, validUntil: end + 1 },
    { ...target, estimate: direction.estimate },
    { ...target, subject: "new-owner" },
  ]) {
    expect(get(check(now, 40), policy, null)).toMatchObject({ policy: null, mode: "observe" });
  }
  const short = { ...allowance, durationMinutes: 300 };
  expect(
    get({ ...check(now, 40), allowance: short }, { ...target, allowance: short }, null)
  ).toMatchObject({ basis: "renewal", policy: null });
  const other = { ...check(now, 40), program: "claude" as const };
  expect(get(other, { ...target, program: "claude" }, null)).toMatchObject({
    basis: "renewal",
    policy: null,
  });
});
