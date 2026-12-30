import { expect, test } from "bun:test";
import type { ResetNoticeState } from "./codex-reset-notice";
import { assessResetCycle } from "./reset-cycle";
import { parseResetJournal, projectResetOutlook, supervisorOutlook } from "./reset-journal";
import { currentResetOffer } from "./reset-trigger";
import { codexRunout } from "./reset-meters";

const hour = 3_600_000;
const now = Date.parse("2026-12-26T02:00:00Z");
const key = "a".repeat(64);
const end = now + 6 * hour;
const weekly = {
  durationMinutes: 10080,
  observedAt: now,
  resetAt: now + 48 * hour,
  usedPercent: 80,
  limitId: "codex",
  scope: "none",
  receivedAt: now,
  planType: "pro",
};
const short = { ...weekly, durationMinutes: 300, resetAt: now + 4 * hour, usedPercent: 20 };
function notice(deadline = end, bound: "by" | "at" | undefined = "by"): ResetNoticeState {
  return {
    source: "codex-resets.com",
    scope: "public-codex",
    confidence: "single-source",
    corroboratedUntil: now + 60_000,
    corroboration: "agreed",
    health: "ok",
    reason: null,
    cursor: now - 1000,
    lastSuccessAt: now,
    checkedAt: now,
    nextCheckAt: now + 60_000,
    notice: {
      id: "27",
      kind: "promise",
      sourceUrl: "https://x.com/thsottiaux/status/27",
      announcedAt: now - 2 * hour,
      firstSeenAt: now - hour,
      updatedAt: now - hour,
      status: "scheduled",
      deadline,
      bound,
      zone: "PT",
      supersededBy: null,
    },
    archive: [],
    failures: 0,
  };
}

function sample({
  deadline = end,
  direct = [weekly],
  passive = direct,
  change = 4,
  bound = "by",
  elapsed = hour,
  shortChange = 2,
}: {
  deadline?: number;
  direct?: (typeof weekly)[];
  passive?: (typeof weekly)[];
  change?: number;
  bound?: "by" | "at";
  elapsed?: number;
  shortChange?: number;
} = {}) {
  const offer = currentResetOffer(notice(deadline, bound), now);
  const rows = [
    ...passive,
    ...direct.map((w) => ({
      ...w,
      observedAt: now - elapsed,
      receivedAt: now - elapsed,
      usedPercent: w.usedPercent - (w.durationMinutes === 300 ? shortChange : change),
    })),
  ];
  const saved = parseResetJournal(
    assessResetCycle(
      {
        now,
        binding: key,
        prior: null,
        offer,
        host: null,
        rows,
        policy: { supervisorOnly: true, enabled: true, until: deadline },
        work: null,
        meter: {
          direct,
          passive,
          matched: true,
          plan: "pro",
          localPlan: "pro",
          availableResetCredits: 0,
        },
        applied: null,
      },
      () => ({ status: "pending", reason: "Awaiting account evidence" })
    )
  );
  const advice = supervisorOutlook(saved, key, direct, now, offer, rows, "pro", 0);
  return { saved, offer, direct, passive, rows, advice };
}

test("one measured week leaves an hour of interruption and buys 25 hours only conditionally", () => {
  const { saved, advice } = sample();
  expect(saved.decision.outlook).toMatchObject({ recommended: "reduced", recentPointsPerHour: 4 });
  expect(advice).toMatchObject({
    ...saved.decision.outlook,
    bound: "by",
    paceBasis: {
      observedAt: now,
      usedPercent: 80,
      resetAt: weekly.resetAt,
      durationMinutes: 10080,
      measuredFrom: now - hour,
      lowPointsPerHour: 3,
      highPointsPerHour: 5,
      expiresAt: now + 60_000,
    },
    conditionalCoverage: {
      assumption: "one-full-codex-week",
      deadline: end,
      bound: "by",
      expiresAt: now + 60_000,
      windows: [
        { durationMinutes: 10080, observedAt: now, usedPercent: 80, resetAt: weekly.resetAt },
      ],
      before: { startAt: now, endAt: now + 5 * hour, durationMinutes: 10080, endCause: "runs-out" },
      after: { startAt: end, endAt: end + 25 * hour, durationMinutes: 10080, endCause: "runs-out" },
    },
  });
  expect(parseResetJournal(saved).decision.outlook).not.toHaveProperty("paceBasis");
});

test("the verified meaning is copied from the current post, including a correction at the same time", () => {
  for (const bound of ["by", "at"] as const) {
    expect(currentResetOffer(notice(end, bound), now)).toMatchObject({
      bound,
      updatedAt: now - hour,
    });
  }
  const legacy = notice();
  if (!legacy.notice) throw Error("missing notice");
  delete legacy.notice.bound;
  expect(currentResetOffer(legacy, now)).not.toHaveProperty("bound");
});

test("the five-hour window remains binding on both sides, including exactly at the announcement", () => {
  const direct = [weekly, short];
  const four = now + 4 * hour;
  for (const deadline of [four - 1, four, four + 1, end]) {
    const { advice } = sample({ direct, passive: [...direct].reverse(), deadline, bound: "at" });
    const coverage = advice?.conditionalCoverage;
    const after =
      deadline < four
        ? { startAt: deadline, endAt: four, endCause: "reassess" as const, durationMinutes: 300 }
        : null;
    expect(coverage?.after).toEqual(after);
    expect(coverage?.before?.endAt).toBe(Math.min(deadline, four));
    if (!after) expect(coverage?.unavailableReason).toBe("short-limit");
    expect(coverage?.bound).toBe("at");
  }
  const depleted = { ...short, usedPercent: 100 };
  expect(sample({ direct: [weekly, depleted] }).advice?.conditionalCoverage).toMatchObject({
    before: null,
    after: null,
    unavailableReason: "short-limit",
  });
  const fast = { ...short, usedPercent: 90 };
  expect(
    sample({ direct: [fast, weekly], deadline: now + hour, shortChange: 5 }).advice
      ?.conditionalCoverage?.after
  ).toEqual({
    startAt: now + hour,
    endAt: now + 2 * hour,
    durationMinutes: 300,
    endCause: "runs-out",
  });
});

test("an empty week has no first span and a replacement is capped at seven days", () => {
  const empty = { ...weekly, usedPercent: 100 };
  const next = sample({ direct: [empty] }).advice?.conditionalCoverage;
  expect(next?.before).toBeNull();
  expect(next?.after?.endAt).toBe(end + 25 * hour);
  const slow = sample({ change: 0.5 }).advice;
  expect(slow?.conditionalCoverage?.after).toEqual({
    startAt: end,
    endAt: end + 168 * hour,
    endCause: "reassess",
    durationMinutes: 10080,
  });
  expect(sample({ change: 0 }).advice?.conditionalCoverage).toMatchObject({
    before: null,
    after: null,
    unavailableReason: "unknown-pace",
  });
  expect(sample({ elapsed: hour / 2 - 1 }).advice).not.toHaveProperty("paceBasis");
  expect(sample({ deadline: weekly.resetAt + 1 }).advice).not.toHaveProperty("conditionalCoverage");
  const tied = sample({ deadline: weekly.resetAt, change: 0.25 }).advice?.conditionalCoverage;
  expect(tied?.before?.endAt).toBe(weekly.resetAt);
  expect(tied?.after?.startAt).toBe(weekly.resetAt);
  expect(tied?.after?.endAt).toBe(weekly.resetAt + 168 * hour);
});

test("the passive run-out, down to one millisecond, controls the gap, not the direct estimate", () => {
  const passive = [{ ...weekly, observedAt: now - 2000, receivedAt: now - 2000 }];
  const { rows } = sample({ passive });
  const ordinary = codexRunout(passive, rows, now)?.windows[0]?.runsOutAt;
  if (!ordinary) throw Error("missing ordinary endpoint");
  expect(ordinary).not.toBe(now + 5 * hour);
  for (const delta of [-1, 0, 1]) {
    const deadline = ordinary + delta;
    const { advice, saved, offer, rows: history } = sample({ passive, deadline });
    const same = projectResetOutlook(saved, key, passive, now, offer, {
      viewer: "cockpit",
      history,
    });
    if (!advice) throw Error("missing signed-in advice");
    expect(same).toEqual(advice);
    expect(advice?.paceBasis).toMatchObject({
      observedAt: now,
      lowPointsPerHour: 3,
      highPointsPerHour: 5,
    });
    expect(advice?.conditionalCoverage?.windows[0]?.observedAt).toBe(now - 2000);
    expect(advice?.conditionalCoverage?.before).toMatchObject({
      endAt: Math.min(deadline, ordinary),
      endCause: delta > 0 ? "runs-out" : "assumed-reset",
    });
    expect(advice?.conditionalCoverage?.after?.endAt).toBe(deadline + 25 * hour);
  }
});

test("a stale, held, corrected or differently bound decision cannot lend a rate to a new offer", () => {
  const { saved, offer, rows, direct } = sample();
  if (!offer) throw Error("missing offer");
  const view = (record = saved, post = offer) =>
    supervisorOutlook(record, key, direct, now, post, rows, "pro");
  const outlook = saved.decision.outlook;
  for (const patch of [
    { applied: "hold" as const },
    { applied: "reduced" as const, appliedMinutesPerHour: 0 },
    { recentPointsPerHour: 3 },
    { targetPointsPerHour: 1 },
    { confirmation: "unknown" as const },
  ]) {
    const changed = {
      ...saved,
      decision: { ...saved.decision, outlook: { ...outlook, ...patch } },
    };
    expect(view(changed)?.conditionalCoverage).toBeUndefined();
  }
  expect(view(saved, { ...offer, bound: undefined })?.conditionalCoverage).toBeUndefined();
  const revised = {
    ...offer,
    verifiedUntil: now + 5_000,
    checkedAt: now + 1,
    updatedAt: now + 1,
    bound: "at" as const,
  };
  expect(
    supervisorOutlook(saved, key, direct, now + 2, revised, rows, "pro")?.bound
  ).toBeUndefined();
  expect(view(saved, { ...offer, status: "cancelled" })).toBeUndefined();
  expect(view(saved, { ...offer, verifiedUntil: now })).toBeUndefined();
  expect(view({ ...saved, binding: "b".repeat(64) })).toBeUndefined();
  expect(view(saved, { ...offer, id: "310" })).toBeUndefined();
  expect(supervisorOutlook(saved, key, direct, now, offer, rows, "plus")).toBeUndefined();
  expect(
    supervisorOutlook(saved, key, direct, outlook.expiresAt, offer, rows, "pro")
  ).toBeUndefined();
  const replaced = direct.map((w) => ({ ...w, resetAt: w.resetAt + 1 }));
  expect(supervisorOutlook(saved, key, replaced, now, offer, rows, "pro")).toBeUndefined();
  expect(view(saved, { ...offer, verifiedUntil: now + 7 })?.conditionalCoverage?.expiresAt).toBe(
    now + 7
  );
  expect(
    supervisorOutlook(saved, key, direct, now, offer, rows, "pro", 1)?.conditionalCoverage
  ).toBeUndefined();
});

test("no dropped, changed, stale or contradicted shorter window and no replacement plan", () => {
  const { saved, direct, rows, offer } = sample({ direct: [weekly, short] });
  const view = (history: typeof rows | null, shown = direct, at = now) =>
    supervisorOutlook(saved, key, shown, at, offer, history, "pro")?.conditionalCoverage;
  expect(view(null)).toBeUndefined();
  expect(view(rows, [weekly])).toBeUndefined();
  expect(view(rows, [weekly, { ...short, usedPercent: 21 }])).toBeUndefined();
  expect(view(rows, [weekly, weekly])).toBeUndefined();
  const missing = rows.filter((r) => r.durationMinutes !== 300);
  expect(view(missing)).toBeUndefined();
  const oldWeek = { ...weekly, observedAt: now + 1, receivedAt: now + 1 };
  expect(view([...rows, oldWeek], direct, now + 1)).toBeUndefined();
  for (const change of [
    { resetAt: short.resetAt + 1 },
    { usedPercent: 21 },
    { planType: "plus" },
  ]) {
    expect(view(rows.map((r) => (r === short ? { ...r, ...change } : r)))).toBeUndefined();
  }
  const contradiction = {
    ...short,
    usedPercent: 100,
    observedAt: now - 2 * hour,
    receivedAt: now - 2 * hour,
  };
  expect(view([contradiction, ...rows])?.after).toBeNull();
  expect(view(rows.filter((r) => r.durationMinutes !== 300 || r.observedAt === now))).toMatchObject(
    { before: null, after: null, unavailableReason: "unknown-pace" }
  );
  const removed = rows.filter((r) => r.observedAt < now);
  const fresh = direct.map((r) => ({ ...r, observedAt: now + 1, receivedAt: now + 1 }));
  expect(view([...removed, ...fresh], fresh, now + 1)).toBeUndefined();
});

test("an elapsed projected endpoint is no proof the week actually emptied", () => {
  const direct = [{ ...weekly, usedPercent: 99 }];
  const { saved, offer, rows, advice } = sample({ direct, change: 90, elapsed: hour / 2 });
  const until = now + 20_000;
  expect(advice?.conditionalCoverage?.before?.endAt).toBe(until);
  const check = (at: number) => supervisorOutlook(saved, key, direct, at, offer, rows, "pro");
  expect(check(until - 1)?.conditionalCoverage?.before?.endAt).toBe(until);
  expect(check(until)?.conditionalCoverage).toMatchObject({
    before: null,
    after: null,
    unavailableReason: "elapsed-estimate",
  });
  expect(check(until)?.recentPointsPerHour).toBe(180);
  expect(check(until)?.paceBasis?.usedPercent).toBe(99);
});

test("an unchanged balance after a new active period means the old measured interval is unsupported", () => {
  const { saved, offer, direct, rows } = sample();
  const changed = rows.map((r) => (r.observedAt === now ? r : { ...r, resetAt: r.resetAt + hour }));
  expect(
    supervisorOutlook(saved, key, direct, now, offer, changed, "pro")?.paceBasis
  ).toBeUndefined();
  const unrelated = rows.map((r) => (r.observedAt === now ? r : { ...r, planType: "plus" }));
  expect(
    supervisorOutlook(saved, key, direct, now, offer, unrelated, "pro")?.paceBasis
  ).toBeUndefined();
  const broken = {
    ...saved,
    reportConflicts: [
      { durationMinutes: 10080, observedAt: now, usedPercent: 100, resetAt: weekly.resetAt },
    ],
  };
  expect(
    supervisorOutlook(broken, key, direct, now, offer, rows, "pro")?.conditionalCoverage
  ).toBeUndefined();
});
