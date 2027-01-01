import { describe, test, expect } from "bun:test";
import { assessResetCycle, type ResetCycleInput } from "./reset-cycle";
import { matchResetInterval, type ResetFrame } from "./reset-interval";

const NOW = Date.parse("2026-12-26T00:40:00Z");
const FINISH = Date.parse("2026-12-27T00:00:00Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const OLD = NOW + 5 * 24 * HOUR;
const sourceId = "52";
const who = "a".repeat(64);
function fixture() {
  const reading = (ago = 0, usedPercent = 14) => ({
    planType: "promax",
    scope: "none",
    limitId: "codex",
    durationMinutes: 10080,
    usedPercent,
    resetAt: OLD,
    observedAt: NOW - ago,
    receivedAt: NOW - ago,
  });
  const local = { at: NOW, cores: 16, loadOne: 6, idle: 53, pressure: 1, swapouts: 100 };
  return {
    now: NOW,
    binding: who,
    prior: null,
    offer: {
      id: sourceId,
      sourceUrl: `https://x.com/thsottiaux/status/${sourceId}`,
      status: "scheduled",
      announcedAt: NOW - 2 * HOUR,
      deadline: FINISH,
      forecast: null,
      verifiedUntil: NOW + MIN,
      checkedAt: NOW,
    },
    host: local,
    rows: [reading(HOUR, 7), reading(MIN, 14)],
    meter: {
      matched: true,
      direct: [reading()],
      passive: [reading(MIN)],
      plan: "promax",
      localPlan: "promax",
      availableResetCredits: 0,
    },
    policy: { enabled: true, approved: true, until: FINISH },
    work: null,
    applied: null,
  } satisfies ResetCycleInput;
}
const frame = (
  at: number,
  usedPercent: number,
  resetAt = OLD
): ResetFrame & { passiveAt: number } => ({
  passiveAt: at - MIN,
  observedAt: at,
  receivedAt: at,
  usedPercent,
  resetAt,
  durationMinutes: 10080,
  accountRef: who,
  limitId: "codex",
  scope: "none",
  plan: "promax",
  availableResetCredits: 0,
});
const pending = () => ({ status: "pending" as const, reason: "Awaiting refill." });

describe("one local decision per reset check", () => {
  test("the actual pace is visible while host evidence is being collected", () => {
    const first = assessResetCycle(fixture(), pending);
    expect(first.decision).toMatchObject({
      starts: 0,
      stage: "reduce",
      // Previously normal on the first host sample, despite a clear quota deficit.
      outlook: { recentPointsPerHour: 7, recommended: "reduced" },
    });
    expect(first.decision.outlook.targetPointsPerHour).toBeCloseTo(86 / ((FINISH - NOW) / HOUR));
    expect(first.frames).toEqual([frame(NOW, 14)]);
    expect(first.host?.at).toBe(NOW);
  });
  test("an earlier short renewal ends this recommendation before the next job tick", () => {
    const input = fixture();
    const renews = NOW + 15_000;
    const meter = input.meter;
    const both = (rows: typeof meter.direct) => [
      ...rows,
      ...rows.map((row) => ({ ...row, durationMinutes: 300, resetAt: renews })),
    ];
    const result = assessResetCycle(
      { ...input, meter: { ...meter, direct: both(meter.direct), passive: both(meter.passive) } },
      pending
    );
    expect(result.decision.outlook.expiresAt).toBe(renews);
    expect(result.decision.nextCheckAt).toBe(renews);
    expect(result.frames[0]?.resetAt).toBe(OLD);
  });
  test("restart preserves the comparison anchors and enforces the independent prior interval even after a delayed old sample", () => {
    const previous = assessResetCycle(fixture(), pending);
    if (!previous.host) throw new Error("Expected the first valid host sample");
    const prior = {
      ...previous,
      host: { ...previous.host, at: NOW - MIN },
      frames: [frame(NOW - 2 * MIN, 72), frame(NOW - MIN, 0, OLD + HOUR)],
    };
    let seen: readonly ResetFrame[] = [];
    const observed = assessResetCycle({ ...fixture(), prior }, (rows) => {
      seen = rows;
      return { status: "observed", after: NOW - 2 * MIN, by: NOW - MIN, earlyMs: -5, lateMs: -4 };
    });
    expect(seen.map((r) => r.usedPercent)).toEqual([72, 0, 14]);
    expect(observed.decision.end).toEqual({ id: sourceId, by: NOW - MIN });
    expect(
      assessResetCycle({ ...fixture(), prior: observed }, pending).decision.outlook.confirmation
    ).toBe("observed");
  });
  test("an account change or unavailable confirmation cannot adopt the old authority", () => {
    const prior = assessResetCycle(fixture(), pending);
    for (const patch of [
      { binding: "b".repeat(64) },
      { meter: null },
      { meter: { ...fixture().meter, matched: false } },
    ]) {
      const result = assessResetCycle({ ...fixture(), prior, ...patch }, pending);
      expect(result.decision.starts).toBe(0);
      expect(result.decision.outlook.confirmation).not.toBe("observed");
      expect(result.decision.outlook.recentPointsPerHour).toBeNull();
    }
  });
  test("an expired or edited notice cannot inherit a previous grant", () => {
    const input = fixture();
    const prior = assessResetCycle(input, pending);
    const edit = assessResetCycle(
      { ...input, prior, offer: { ...input.offer, deadline: FINISH + MIN } },
      pending
    );
    expect(edit.decision.starts).toBe(0);
    expect(edit.decision.outlook.status).toBe("uncertain");
    expect(assessResetCycle({ ...input, prior, offer: null }, pending).decision.starts).toBe(0);
  });
  test("keeps the first new-period observation, rejects untrusted repeated input and bounds the journal", () => {
    const old = assessResetCycle(fixture(), pending);
    const frames = Array.from({ length: 120 }, (_, i) => frame(NOW - (120 - i) * MIN, 14));
    const result = assessResetCycle({ ...fixture(), prior: { ...old, frames } }, pending);
    expect(result.frames.length).toBeLessThanOrEqual(5);
    expect(result.frames.at(-1)?.observedAt).toBe(NOW);
    expect(result.frames[0]?.observedAt).toBe(NOW - 120 * MIN);
    const replay = assessResetCycle({ ...fixture(), prior: result }, pending);
    expect(replay.frames).toEqual(result.frames);
  });
});

test("a moving end and two false zeros cannot establish a week, then two matching pairs can", () => {
  const original = fixture();
  const first = Date.parse("2026-12-30T01:35:26.980Z");
  const ends = Date.parse("2027-01-06T01:56:05Z");
  const old = Date.parse("2027-01-04T23:33:53Z");
  const deadline = first + 6 * HOUR;
  const template = original.meter.direct[0];
  if (!template) throw new Error("Missing fixture balance");
  for (const paired of [false, true]) {
    let prior: ReturnType<typeof assessResetCycle> | null = null;
    for (let i = 0; i < 33; i++) {
      const now = first + i * MIN;
      const usedPercent = [6, 8, 10, 11].includes(i) || i >= 14 ? 0 : 100;
      const resetAt = usedPercent === 100 ? old : Math.min(ends, now - 21_980 + 10_080 * MIN);
      const row = { ...template, observedAt: now, receivedAt: now, usedPercent, resetAt };
      const passive = paired ? [{ ...row, observedAt: now - 1000, receivedAt: now - 1000 }] : [];
      const record: ReturnType<typeof assessResetCycle> = assessResetCycle(
        {
          ...original,
          now,
          prior,
          rows: [],
          host: { ...original.host, at: now },
          offer: {
            ...original.offer,
            announcedAt: first - HOUR,
            deadline,
            checkedAt: now,
            verifiedUntil: now + MIN,
          },
          policy: { ...original.policy, until: deadline },
          meter: { ...original.meter, direct: [row], passive },
        },
        matchResetInterval
      );
      // Agreement on the balance does not establish when or why a refill happened.
      expect(record.decision.outlook.confirmation).not.toBe("observed");
      expect(record.decision.starts).toBe(0);
      expect(record.frames.at(-1)?.observedAt ?? null).toBe(paired ? now : null);
      const period = "currentPeriod" in record ? record.currentPeriod : null;
      if (paired && i >= 22) {
        expect(period).toMatchObject({ resetAt: ends, confirmedAt: first + 22 * MIN });
      } else {
        expect(period ?? null).toBeNull();
      }
      prior = structuredClone(record);
    }
  }
});
