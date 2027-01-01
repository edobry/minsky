import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { HOUR_MS } from "./pace-measure";
import { WEEK_MINUTES } from "./reset-use";
import type { PaceCheck } from "./service-pace";
import { comparePace, type PaceInput } from "./service-pace-cycle";
import type { PaceDirection } from "./service-pace-guide";
import { paceJournal } from "./service-pace-journal";
import type { PlanContext } from "./service-pace-review";

const rollover = Date.UTC(2026, 11, 29, 7);
const next = rollover + 7 * 24 * HOUR_MS;
const claude = {
  program: "claude",
  subject: "private-owner",
  allowance: { limitId: "claude", scope: "all", durationMinutes: WEEK_MINUTES },
} as const;
const codex = {
  program: "codex",
  subject: "other-subscription",
  allowance: { limitId: "codex", scope: "none", durationMinutes: WEEK_MINUTES },
} as const;
const recordedAt = rollover - HOUR_MS;
const original = { ...claude, revision: 9, recordedAt };
const guide: PaceDirection = {
  ...original,
  priority: ["editor"],
  mode: "pace",
  reservePoints: 5,
  stopLinePercent: 95,
  guideMs: HOUR_MS,
  tolerancePoints: 1,
  validUntil: next,
  estimate: null,
};
const premise = {
  ...claude,
  observedAt: recordedAt - 1,
  resetAt: rollover,
  stopLinePercent: 95,
  exhausted: true,
};
const priorWeek: PlanContext = {
  ...original,
  sourceRef: "original-choice",
  scope: "period",
  premises: [premise],
};

function check(
  at: number,
  used: number,
  resetAt: number,
  binding: Pick<PaceDirection, "program" | "subject" | "allowance"> = claude
): PaceCheck {
  return {
    ...binding,
    expectedBy: at + 60_000,
    holds: [],
    reading: {
      subject: binding.subject,
      observedAt: at,
      receivedAt: at,
      expiresAt: at + 60_000,
      usedPercent: used,
      resetAt,
    },
  };
}

function input(now: number, context: PlanContext = priorWeek): PaceInput {
  return {
    now,
    checks: [check(now, 0, next)],
    directions: [guide],
    contexts: [context],
    notice: null,
    duties: [],
  };
}

test("a renewed week reopens the earlier allocation once even after downtime", () => {
  const db = new Database(":memory:");
  const host = {
    now: () => rollover,
    currentIssuer: () => null,
    requestId(): string {
      throw new Error("Reviewing a plan cannot issue an instruction");
    },
  };
  try {
    const first = paceJournal(db, host).record(input(rollover), { revision: 0 });
    if (first.state !== "recorded") throw new Error("Expected a private comparison");
    expect(first.view.guides[0]?.mode).toBe("observe");
    expect(first.view.guides[0]?.priority).toEqual([]);
    expect(first.view.openedReviews).toHaveLength(1);
    const review = first.view.openedReviews[0];
    if (!review) throw new Error("Missing renewal review");
    expect(review).toMatchObject({
      reason: "renewed",
      sourceRef: priorWeek.sourceRef,
      revision: 9,
      recommendation: "review-allocation",
      options: ["replace", "retain", "end"],
    });
    const restarted = paceJournal(db, host);
    const duplicate = restarted.record(input(rollover), { revision: 1 });
    if (duplicate.state !== "unchanged") throw new Error("Duplicate comparison after restart");
    expect(duplicate.view.openedReviews).toEqual([]);
    expect(duplicate.view.pendingReviews).toEqual([review]);
    const missing = restarted.record(
      { ...input(rollover + 1), checks: [], contexts: [], directions: [] },
      { revision: 1 }
    );
    if (missing.state !== "recorded") throw new Error("Did not retain the gap");
    expect(missing.view.pendingReviews).toEqual([review]);
    expect(restarted.notices()).toEqual([]);
    expect(restarted.current()).toBeNull();
  } finally {
    db.close();
  }
});

test("a deadline can end a permission by itself but cannot establish a renewal", () => {
  const prior = comparePace({
    ...input(rollover - 1),
    checks: [check(rollover - 1, 99, rollover)],
  });
  expect(prior.guides[0]?.mode).toBe("exhausted");
  const due = comparePace({ ...input(rollover), checks: [] }, prior.snapshot);
  expect(due.guides[0]?.policy).toBeNull();
  expect(due.openedReviews).toEqual([]);
  const later = comparePace(input(rollover + 30_000), due.snapshot);
  expect(later.openedReviews.map((r) => r.reason)).toEqual(["renewed"]);
});

test("a dependent Codex estimate must be reconsidered if Claude runs out, not on an unrelated group", () => {
  const policy = {
    ...guide,
    ...codex,
    estimate: { at: rollover + HOUR_MS, resetAt: next, noticeRevision: null },
  };
  const context: PlanContext = {
    ...priorWeek,
    ...codex,
    scope: "conditional",
    premises: [{ ...premise, resetAt: next, exhausted: false }],
  };
  const gemini = {
    program: "antigravity",
    subject: "gemini-account",
    allowance: { limitId: "antigravity", scope: "gemini", durationMinutes: 300 },
  } as const;
  const sample = (now: number, used: number, other: number): PaceInput => ({
    ...input(now, context),
    directions: [policy],
    notice: { kind: "none", observedAt: now, expiresAt: now + 60_000 },
    checks: [
      check(now, 0, next, codex),
      check(now, used, next),
      check(now, other, now + HOUR_MS, gemini),
    ],
  });
  const initial = comparePace(sample(rollover, 30, 10));
  expect(initial.guides[0]?.basis).toBe("operator-estimate");
  const other = comparePace(sample(rollover + 1, 31, 100), initial.snapshot);
  expect(other.openedReviews).toEqual([]);
  const blocked = comparePace(sample(rollover + 2, 95, 100), other.snapshot);
  expect(blocked.openedReviews.map((r) => r.reason)).toEqual(["exhausted"]);
  expect(blocked.guides[0]?.policy).toBeNull();
  const receipt = blocked.pendingReviews[0];
  if (!receipt) throw new Error("Missing exhaustion review");
  const gap = comparePace(sample(rollover + 3, 96, 100), blocked.snapshot);
  expect(gap.pendingReviews).toEqual([receipt]);
  expect(gap.openedReviews).toEqual([]);
});

test("an independent hold and explicit standing pause survive a refill", () => {
  const paused = comparePace({
    ...input(rollover, { ...priorWeek, scope: "standing" }),
    directions: [{ ...guide, mode: "pause" }],
    checks: [{ ...check(rollover, 0, next), holds: ["manual"] }],
  });
  expect(paused.guides[0]?.mode).toBe("paused");
  expect(paused.guides[0]?.window.holds).toEqual(["manual"]);
  expect(paused.pendingReviews).toEqual([]);
  const legacy = comparePace({
    ...input(rollover, { ...priorWeek, scope: "legacy" }),
    checks: [{ ...check(rollover, 0, next), holds: ["manual"] }],
  });
  expect(legacy.guides[0]?.mode).toBe("held");
  expect(legacy.guides[0]?.policy).toBeNull();
  expect(legacy.pendingReviews).toHaveLength(1);
});

test("a stale allocation answer cannot apply across another week or a later instruction", () => {
  const first = comparePace(input(rollover));
  const asked = first.pendingReviews[0];
  if (!asked) throw new Error("Missing reassessment");
  const replacement = {
    ...guide,
    revision: original.revision + 1,
    recordedAt: rollover + 5,
    validUntil: next + HOUR_MS,
  };
  const second = comparePace(
    {
      ...input(next),
      checks: [check(next, 0, next + WEEK_MINUTES * 60_000)],
      directions: [replacement],
      answers: [{ review: asked, policy: replacement }],
    },
    first.snapshot
  );
  expect(second.pendingReviews[0]?.reason).toBe("renewed");
  expect(second.pendingReviews[0]).not.toEqual(asked);
  expect(second.guides[0]?.policy).toBeNull();
  const confirmed = comparePace(
    {
      ...input(rollover + 6),
      directions: [replacement],
      answers: [{ review: asked, policy: replacement }],
    },
    first.snapshot
  );
  expect(confirmed.pendingReviews).toEqual([]);
  expect(confirmed.guides[0]?.policy?.revision).toBe(replacement.revision);
});

test("a trial ends independently of weekly usage, without granting a launch", () => {
  const grok = {
    program: "grok",
    subject: "independent-trial",
    allowance: { ...claude.allowance, limitId: "grok" },
  } as const;
  const context: PlanContext = {
    ...priorWeek,
    scope: "conditional",
    premises: [{ ...premise, ...grok, exhausted: false, resetAt: next, endsAt: rollover }],
  };
  const before = comparePace({
    ...input(rollover - 5, context),
    checks: [check(rollover - 5, 50, next), check(rollover - 5, 30, next - 10, grok)],
  });
  expect(before.guides[0]?.expiresAt).toBe(rollover);
  const after = comparePace(input(rollover, context), before.snapshot);
  expect(after.openedReviews.map((r) => r.reason)).toEqual(["benefit-ended"]);
  expect(after.guides[0]?.policy).toBeNull();
  expect(comparePace(input(rollover + 1, context), after.snapshot).openedReviews).toEqual([]);
});

test("a preauthorized alternative must match the exact change, allowance and period", () => {
  const alternative = { ...guide, mode: "pause" as const };
  const context: PlanContext = {
    ...priorWeek,
    scope: "conditional",
    premises: [{ ...premise, exhausted: false, resetAt: next }],
    alternative: { reason: "exhausted", policy: alternative },
  };
  const sample = { ...input(rollover, context), checks: [check(rollover, 95, next)] };
  const paused = comparePace(sample);
  expect(paused.guides[0]?.mode).toBe("paused");
  expect(paused.pendingReviews).toEqual([]);
  expect(comparePace(sample, paused.snapshot).openedReviews).toEqual([]);
  const wrong = comparePace({
    ...sample,
    contexts: [
      { ...context, alternative: { reason: "exhausted", policy: { ...alternative, ...codex } } },
    ],
  });
  expect(wrong.guides[0]?.policy).toBeNull();
  expect(wrong.openedReviews.map((r) => r.reason)).toEqual(["exhausted"]);
  const nextWeek = comparePace(
    {
      ...input(next, context),
      checks: [check(next, 100, next + WEEK_MINUTES * 60_000)],
    },
    paused.snapshot
  );
  expect(nextWeek.openedReviews.map((r) => r.reason)).toEqual(["renewed"]);
  expect(nextWeek.guides[0]?.policy).toBeNull();
});

test("an offer expiring and a refill each invalidate a recommendation once", () => {
  const ctx: PlanContext = {
    ...priorWeek,
    scope: "conditional",
    premises: [{ ...premise, resetAt: next, endsAt: rollover + 15 }],
  };
  const one = comparePace(input(rollover, ctx));
  expect(one.openedReviews.map((r) => r.reason)).toEqual(["refilled"]);
  const same = comparePace(input(rollover + 1, ctx), one.snapshot);
  expect(same.openedReviews).toEqual([]);
  const expired = comparePace(input(rollover + 15, ctx), same.snapshot);
  expect(expired.openedReviews.map((r) => r.reason)).toEqual(["benefit-ended"]);
  expect(expired.pendingReviews).toHaveLength(1);
  expect(comparePace(input(rollover + 18, ctx), expired.snapshot).openedReviews).toEqual([]);
});

test("a stale context cannot bypass a newer direction or silently release a pause", () => {
  const active: PlanContext = {
    ...priorWeek,
    premises: [{ ...premise, exhausted: false, resetAt: next }],
  };
  for (const mode of ["pause", "pace"] as const) {
    const latest = { ...guide, revision: 11, recordedAt: rollover, mode };
    const first = comparePace({ ...input(rollover), contexts: [], directions: [latest] });
    const stale = comparePace(input(rollover + 1, active), first.snapshot);
    expect(stale.guides[0]?.mode).toBe(mode === "pause" ? "paused" : "observe");
    expect(stale.guides[0]?.policy?.revision).not.toBe(9);
    expect(stale.snapshot.lastDirections[0]?.revision).toBe(11);
  }
});

test("a change in another plan requires current evidence and cannot surface old priorities", () => {
  const context: PlanContext = {
    ...priorWeek,
    scope: "conditional",
    premises: [{ ...premise, ...codex, exhausted: false, resetAt: next, planRevision: 3 }],
  };
  const plan = {
    revision: 4,
    priority: ["old-queue"],
    validUntil: next,
    recordedAt: rollover,
    limitPercent: 95,
  };
  const current = { ...check(rollover, 10, next), plan };
  const unknown = comparePace({ ...input(rollover, context), checks: [current] });
  expect(unknown.pendingReviews).toEqual([]);
  expect(unknown.guides[0]?.policy).toBeNull();
  const changed = comparePace(
    {
      ...input(rollover, context),
      checks: [current, { ...check(rollover, 30, next, codex), plan }],
    },
    unknown.snapshot
  );
  expect(changed.openedReviews.map((r) => r.reason)).toEqual(["plan-changed"]);
  expect(changed.guides[0]?.priority).toEqual([]);
  expect(changed.guides[0]?.remaining).toBe(85);
});

test("a conditional policy cannot be justified by an early unconfirmed reset", () => {
  const old = rollover + HOUR_MS;
  const context: PlanContext = {
    ...priorWeek,
    scope: "conditional",
    premises: [{ ...premise, ...codex, resetAt: old }],
  };
  const fresh = check(rollover, 0, next, codex);
  const initial = comparePace({
    ...input(rollover, context),
    checks: [fresh, check(rollover, 0, next)],
  });
  expect(initial.guides[1]?.policy).toBeNull();
  expect(initial.pendingReviews).toEqual([]);
  const proof = {
    subject: codex.subject,
    from: recordedAt,
    to: rollover - 10,
    confirmedAt: rollover,
    durationMinutes: WEEK_MINUTES,
    previousResetAt: old,
    resetAt: next,
  };
  const confirmed = comparePace({
    ...input(rollover, context),
    checks: [{ ...fresh, replacement: proof }, check(rollover, 0, next)],
  });
  expect(confirmed.openedReviews.map((r) => r.reason)).toEqual(["renewed"]);
});

test("a later answer alone cannot restore the old allocation with a missing dependency", () => {
  const first = comparePace(input(rollover));
  const requested = first.pendingReviews[0];
  if (!requested) throw new Error("Expected a single request");
  const policy = { ...guide, revision: 10, recordedAt: rollover + 2 };
  const missing = comparePace(
    {
      ...input(rollover + 3),
      checks: [check(rollover + 3, 0, next, codex)],
      answers: [{ review: requested, policy }],
      directions: [policy],
    },
    first.snapshot
  );
  expect(missing.pendingReviews).toEqual([requested]);
  expect(missing.guides.some((g) => g.policy)).toBe(false);
});

test("a condition expires before the next tick and a late answer cannot override a newer pause", () => {
  using db = new Database(":memory:");
  let now = rollover;
  const issuer = {
    ...claude,
    serviceId: "private-service",
    tenure: "one",
    generation: 1,
    policyRevision: guide.revision,
    since: recordedAt,
    expiresAt: now + HOUR_MS,
  };
  const host = {
    now: () => now,
    currentIssuer: () => issuer,
    requestId: () => "1fa34ff8-4175-429b-9aee-14ff6c94ab79",
  };
  const journal = paceJournal(db, host);
  const context: PlanContext = {
    ...priorWeek,
    scope: "conditional",
    premises: [{ ...premise, exhausted: false, resetAt: next, endsAt: now + 10 }],
  };
  const ok = journal.record(input(now, context), { revision: 0, issuer });
  expect(ok.state).toBe("recorded");
  expect(journal.current()?.evidence.expiresAt).toBe(rollover + 10);
  now += 10;
  expect(paceJournal(db, host).current()).toBeNull();
  const expired = journal.record(input(now, context), { revision: 1, issuer });
  if (expired.state !== "recorded") throw new Error("Expected a recorded expiry");
  const review = expired.view.openedReviews[0];
  if (!review) throw new Error("Expected a single changed premise");
  expect(review.reason).toBe("benefit-ended");
  expect(journal.notices()).toHaveLength(1);
  const pause = { ...guide, mode: "pause" as const, revision: 11, recordedAt: now + 1 };
  const late = { ...guide, revision: 10, recordedAt: now };
  const paused = comparePace(
    {
      ...input(now + 2, context),
      directions: [pause],
      answers: [{ review, policy: late }],
    },
    expired.view.snapshot
  );
  expect(paused.guides[0]?.mode).toBe("paused");
  expect(paused.guides[0]?.policy?.revision).toBe(11);
  const replay = comparePace(
    {
      ...input(now + 3, context),
      directions: [late],
      answers: [{ review, policy: late }],
    },
    paused.snapshot
  );
  expect(replay.guides[0]?.mode).toBe("paused");
  expect(replay.guides[0]?.policy?.revision).toBe(11);
});
