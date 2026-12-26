import { describe, expect, test } from "bun:test";
import { decideResetPace, type ResetPaceInput, type ResetOffer } from "./reset-pace";

const MINUTE = 60_000;
const HOUR = MINUTE * 60;
const NOW = Date.parse("2026-12-26T19:00:00Z");
const ANNOUNCED = Date.parse("2026-12-25T22:49:48Z");
const DEADLINE = Date.parse("2026-12-27T00:00:00Z");
const RENEWAL = Date.parse("2027-01-01T22:48:47Z");
const FINISH = DEADLINE;
const PUBLIC = "https://x.com/thsottiaux/status/2136595292728484104";

function source(): ResetOffer {
  return {
    id: "2136595292728484104",
    sourceUrl: PUBLIC,
    announcedAt: ANNOUNCED,
    deadline: DEADLINE,
    status: "scheduled",
    verifiedUntil: NOW + 2 * MINUTE,
    checkedAt: NOW - MINUTE,
    forecast: null,
  };
}

function ready() {
  return {
    now: NOW,
    offer: source(),
    interval: { status: "pending" as const, reason: "Current period" },
    priorEnd: null,
    readings: {
      observedAt: NOW - MINUTE,
      receivedAt: NOW - MINUTE,
      renewal: RENEWAL,
      matched: true,
    },
    policy: { approved: true, enabled: true, until: DEADLINE },
    host: { light: true, heavy: false, reason: "Light work only" },
    budget: {
      jobs: 2,
      usablePoints: 3,
      feasible: false,
      targetPointsPerHour: 8,
      recentPointsPerHour: 3,
      reason: "Two reviews fit",
      validUntil: FINISH,
    },
    applied: null,
  } satisfies ResetPaceInput;
}

describe("Conductor supplemental pace", () => {
  test("limits a fresh budget to one rechecked start and reports a separate unconfirmed recommendation", () => {
    const decision = decideResetPace(ready());
    expect(decision).toMatchObject({
      version: 1,
      stage: "accelerate",
      starts: 1,
      finishBy: FINISH,
      refresh: false,
      outlook: {
        recommended: "push",
        applied: null,
        sourceUrl: PUBLIC,
        confirmation: "pending",
        status: "scheduled",
        usablePoints: 3,
        forecast: null,
        targetPointsPerHour: 8,
        recentPointsPerHour: 3,
        asOf: NOW,
        announcedAt: ANNOUNCED,
        deadline: DEADLINE,
        gains: null,
      },
    });
    expect(decision.expiresAt).toBeLessThanOrEqual(NOW + MINUTE);
    expect(decision.outlook.expiresAt).toBe(decision.expiresAt);
    expect(decision.nextCheckAt).toBe(decision.expiresAt);
  });

  test("cannot approve more work from a hint, canceled or contradictory promise, or missing worker measurements", () => {
    for (const change of [
      { offer: null },
      { offer: { ...source(), status: "uncertain" as const } },
      { offer: { ...source(), status: "cancelled" as const } },
      { offer: { ...source(), verifiedUntil: NOW } },
      { offer: { ...source(), checkedAt: NOW + 1 } },
      { offer: { ...source(), announcedAt: NOW + 1 } },
      { offer: { ...source(), sourceUrl: `${PUBLIC}/other` } },
      { offer: { ...source(), verifiedUntil: null } },
      { offer: { ...source(), status: "confirmed" as const } },
      { budget: null },
      { budget: { ...ready().budget, validUntil: NOW } },
      { readings: null },
      { readings: { ...ready().readings, receivedAt: NOW + 1 } },
      { readings: { ...ready().readings, matched: false } },
      { readings: { ...ready().readings, observedAt: NOW - HOUR } },
      { policy: { approved: true, enabled: true, until: NOW } },
      { policy: { approved: false, enabled: true, until: DEADLINE } },
      { policy: { approved: true, enabled: false, until: DEADLINE } },
    ]) {
      const decision = decideResetPace({ ...ready(), ...change });
      expect(decision.starts).toBe(0);
      expect(decision.outlook.recommended).not.toBe("push");
      expect(decision.outlook.usablePoints ?? 0).toBe(0);
      expect(decision.outlook.confirmation).not.toBe("observed");
    }
  });

  test("a public completion never claims a local refill and pressure stops extra admission only", () => {
    const reported = decideResetPace({ ...ready(), offer: { ...source(), status: "confirmed" } });
    expect(reported.stage).toBe("verify");
    expect(reported.outlook.status).toBe("uncertain");
    expect(reported.refresh).toBe(true);
    const busy = decideResetPace({
      ...ready(),
      applied: "elevated",
      host: { light: false, heavy: false, reason: "Swap usage increased." },
    });
    expect(busy).toMatchObject({
      starts: 0,
      stage: "reduce",
      outlook: { recommended: "normal", applied: "elevated", reason: "Swap usage increased." },
    });
  });

  test("uses the stated time and refreshes at the deadline without spending the next allowance", () => {
    for (const now of [DEADLINE - 99 * MINUTE, DEADLINE - 1, DEADLINE, DEADLINE + HOUR]) {
      const decision = decideResetPace({ ...ready(), now });
      expect(decision.starts).toBe(0);
      expect(decision.outlook.recommended).not.toBe("push");
      if (now >= DEADLINE) {
        expect(decision.refresh).toBe(true);
        expect(decision.outlook.status).toBe("expired");
      }
    }
  });

  test("a historical estimate cannot shorten or move the stated deadline", () => {
    // Operator wants announcement-only timing, including on replays from older planner versions.
    const legacy = {
      ...source(),
      forecast: {
        early: DEADLINE - 99 * MINUTE,
        typical: DEADLINE + MINUTE,
        late: DEADLINE + HOUR,
        samples: 4,
      },
    };
    const decision = decideResetPace({ ...ready(), offer: legacy as unknown as ResetOffer });
    expect(decision.finishBy).toBe(DEADLINE);
    expect(decision.outlook.forecast).toBeNull();
  });

  test("a late announcement alone cannot authorize the Dec 25 ramp or infer recovery", () => {
    const deadline = Date.parse("2026-12-25T21:00:00Z");
    const old = { ...source(), announcedAt: deadline - HOUR, deadline, forecast: null };
    for (const now of [deadline + 52 * MINUTE, Date.parse("2026-12-25T22:49:03Z")]) {
      const check = decideResetPace({
        ...ready(),
        now,
        offer: { ...old, checkedAt: now - 1, verifiedUntil: now + MINUTE },
      });
      expect(check).toMatchObject({ starts: 0, stage: "verify", outlook: { status: "expired" } });
    }
  });

  test("a single fall or account break stops the push, two matching observations end it, and a late old sample cannot reopen it", () => {
    for (const status of ["candidate", "credit", "conflict", "natural", "unknown"] as const) {
      const check = decideResetPace({
        ...ready(),
        interval: { status, reason: "No continuous old period." },
      });
      expect(check.starts).toBe(0);
      expect(check.outlook.confirmation).not.toBe("observed");
    }
    const premature = decideResetPace({
      ...ready(),
      interval: {
        status: "observed",
        after: NOW,
        by: NOW + MINUTE,
        earlyMs: NOW - DEADLINE,
        lateMs: NOW + MINUTE - DEADLINE,
      },
    });
    expect(premature.starts).toBe(0);
    expect(premature.outlook.reason).toContain("observation");
    expect(premature.outlook.confirmation).not.toBe("observed");
    const recovered = decideResetPace({
      ...ready(),
      interval: {
        status: "observed",
        after: NOW - 2 * MINUTE,
        by: NOW - MINUTE,
        earlyMs: NOW - 2 * MINUTE - DEADLINE,
        lateMs: NOW - MINUTE - DEADLINE,
      },
    });
    expect(recovered).toMatchObject({
      stage: "ended",
      starts: 0,
      // The old allocation ends at refill. Elevated would invite another round.
      outlook: { status: "confirmed", confirmation: "observed", recommended: "normal" },
    });
    expect(recovered.end).not.toBeNull();
    const restart = decideResetPace({ ...ready(), priorEnd: recovered.end });
    expect(restart.outlook.confirmation).toBe("observed");
    expect(restart.starts).toBe(0);
    const changed = decideResetPace({
      ...ready(),
      offer: { ...source(), id: "25", sourceUrl: "https://x.com/thsottiaux/status/25" },
      priorEnd: recovered.end,
    });
    expect(changed.outlook.confirmation).toBe("pending");
  });
  test("recommends a lower pace when the week would run out early even if the host is busy", () => {
    const measured = {
      recentPointsPerHour: 8,
      targetPointsPerHour: 3.93,
      low: 7,
      high: 9,
      from: NOW - HOUR,
      to: NOW,
      alreadyEnough: true,
      recoveredLags: 8,
    };
    for (const light of [false, true]) {
      const decision = decideResetPace({
        ...ready(),
        measured,
        host: { light, heavy: false, reason: "Low idle CPU." },
      });
      expect(decision).toMatchObject({
        starts: 0,
        outlook: {
          // A normal recommendation used to hide the decision to slow down.
          recommended: "reduced",
          recentPointsPerHour: 8,
          targetPointsPerHour: 3.93,
          usablePoints: null,
        },
      });
      if (!light) expect(decision.outlook.reason).toContain("CPU");
      expect(decision.stage).toBe("reduce");
      expect(decision.outlook.reason).toContain("before the announced reset");
      expect(decision.outlook.reason).toContain("ordinary work");
    }
    for (const low of [measured.targetPointsPerHour, measured.targetPointsPerHour - 1]) {
      const atTarget = decideResetPace({
        ...ready(),
        policy: { supervisorOnly: true, enabled: true, until: NOW + HOUR },
        measured: { ...measured, low },
      });
      expect(atTarget.stage).toBe("prepare");
      expect(atTarget.outlook.reason).not.toContain("before the announced reset");
    }
  });
  test("advises caution without claiming certainty when rounding straddles the deadline", () => {
    const policy = { supervisorOnly: true as const, enabled: true, until: DEADLINE };
    const measured = {
      low: 3,
      recentPointsPerHour: 4,
      high: 5,
      targetPointsPerHour: 3.05,
      from: NOW - HOUR,
      to: NOW,
      alreadyEnough: false,
      recoveredLags: 0,
    };
    const result = decideResetPace({ ...ready(), measured, policy });
    expect(result).toMatchObject({
      stage: "prepare",
      starts: 0,
      outlook: { recommended: "reduced", applied: null },
    });
    expect(result.outlook.reason).toContain("may run out");
    const onTrack = decideResetPace({
      ...ready(),
      policy,
      measured: { ...measured, targetPointsPerHour: 4 },
    });
    expect(onTrack).toMatchObject({ starts: 0, outlook: { recommended: "normal" } });
  });

  test("does not let an old pace estimate drive admission, or publish a comparison across a changed period", () => {
    for (const to of [NOW - 3 * MINUTE, NOW + 1]) {
      const measured = {
        recentPointsPerHour: 8,
        targetPointsPerHour: 3.93,
        low: 7,
        high: 9,
        from: NOW - HOUR,
        to,
        alreadyEnough: true,
        recoveredLags: 1,
      };
      const result = decideResetPace({ ...ready(), measured });
      expect(result.starts).toBe(0);
      expect(result.outlook.recentPointsPerHour).toBeNull();
      expect(result.outlook.targetPointsPerHour).toBeNull();
    }
  });

  test("a supervisor-only signal never starts a worker even when a batch would fit", () => {
    const policy = { supervisorOnly: true as const, until: DEADLINE, enabled: true };
    const measured = {
      recentPointsPerHour: 2,
      targetPointsPerHour: 4,
      low: 1,
      high: 3,
      from: NOW - HOUR,
      to: NOW,
      alreadyEnough: false,
      recoveredLags: 0,
    };
    const decision = decideResetPace({ ...ready(), policy, measured });
    expect(decision).toMatchObject({
      starts: 0,
      stage: "prepare",
      // A quantified option is still advice. Only the supervisor may dispatch it.
      outlook: { recommended: "elevated", applied: null, usablePoints: 3, forecast: null },
    });
    expect(decision.outlook.reason).toContain("supervisor");
    for (const budget of [
      null,
      { ...ready().budget, jobs: 0 },
      { ...ready().budget, validUntil: NOW },
    ]) {
      for (const rules of [policy, ready().policy]) {
        const unproven = decideResetPace({ ...ready(), policy: rules, measured, budget });
        expect(unproven).toMatchObject({
          starts: 0,
          outlook: { recommended: "normal", recentPointsPerHour: 2, targetPointsPerHour: 4 },
        });
        expect(unproven.outlook.reason).toContain("No extra starts");
      }
    }
    const validUntil = NOW + 1000;
    expect(
      decideResetPace({
        ...ready(),
        policy,
        measured,
        budget: { ...ready().budget, validUntil },
      })
    ).toMatchObject({ expiresAt: validUntil, starts: 0, outlook: { recommended: "elevated" } });
    const fast = { ...measured, low: 5, recentPointsPerHour: 6, high: 7, alreadyEnough: true };
    // Clear excess needs reduced advice, even when only a supervisor may act.
    expect(decideResetPace({ ...ready(), policy, measured: fast })).toMatchObject({
      stage: "reduce",
      starts: 0,
      outlook: { recommended: "reduced", applied: null },
    });
    for (const changed of [{ ...measured, high: 4 }, null]) {
      expect(decideResetPace({ ...ready(), policy, measured: changed })).toMatchObject({
        starts: 0,
        outlook: { recommended: "normal" },
      });
    }
    expect(
      decideResetPace({
        ...ready(),
        policy,
        measured,
        host: { light: false, heavy: false, reason: "CPU full." },
      })
    ).toMatchObject({ starts: 0, stage: "reduce", outlook: { recommended: "normal" } });
  });
});
