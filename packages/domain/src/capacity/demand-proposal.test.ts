import { describe, expect, test } from "bun:test";
import {
  bindSubscription,
  buildProposalReport,
  currentPlanPeriod,
  proposeDemandAdvice,
  type BindableAssessment,
  type HistoryReading,
  type ProposalInput,
} from "./demand-proposal";
import type { PlanType } from "./plan-evidence";

const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 1);
const NOW = T0 + 10 * 24 * H;
const RESET = T0 + 14 * 24 * H;
const WEEK = 10_080;
const NO_PLAN_EVIDENCE = "no-plan-evidence";

const reading = (o: Partial<HistoryReading> & { observedAt: number }): HistoryReading => ({
  subscription: "sub-a",
  limitId: "claude",
  scope: "shared",
  durationMinutes: WEEK,
  receivedAt: o.observedAt,
  usedPercent: 10,
  resetAt: RESET,
  planType: "pro",
  ...o,
});

const assessment = (o: Partial<BindableAssessment> = {}): BindableAssessment => ({
  kind: "assessment",
  provider: "anthropic",
  assessedAt: NOW,
  observations: [
    {
      allowance: { limitId: "claude", scope: "shared", durationMinutes: WEEK },
      observedAt: NOW - 60_000,
      usedPercent: 40,
      resetAt: RESET,
      headroomPercent: 60,
    },
  ],
  plan: { observed: "pro", observedAt: NOW - 60_000 },
  ...o,
});

// The sampler row the live reading came from.
const live = reading({ observedAt: NOW - 60_000, usedPercent: 40 });

const input = (o: Partial<ProposalInput> = {}): ProposalInput => ({
  provider: "anthropic",
  workload: { model: "claude-opus", kind: "implementation", size: "m" },
  ...o,
});

/** Isolated interval i with bracketing readings 5 minutes either side. */
function job(i: number, pointsDelta: number, base = 10, shiftMs = 0) {
  const startedAt = T0 + (i + 1) * 6 * H + shiftMs;
  const endedAt = startedAt + H;
  return {
    interval: {
      workUnit: `job${i}`,
      provider: "anthropic",
      model: "claude-opus",
      kind: "implementation",
      size: "m",
      startedAt,
      endedAt,
      isolation: "exclusive",
    },
    rows: [
      reading({ observedAt: startedAt - 5 * 60_000, usedPercent: base }),
      reading({ observedAt: endedAt + 5 * 60_000, usedPercent: base + pointsDelta }),
    ],
  };
}

describe("bindSubscription", () => {
  test("binds when the live reading appears under exactly one subscription", () => {
    const other = reading({ subscription: "sub-b", observedAt: NOW - 60_000, usedPercent: 12 });
    expect(bindSubscription(assessment(), [live, other])).toEqual({
      kind: "bound",
      subscription: "sub-a",
    });
  });

  test("no matching reading stays unverified", () => {
    const stale = reading({ observedAt: NOW - 120_000, usedPercent: 40 });
    expect(bindSubscription(assessment(), [stale])).toEqual({
      kind: "unbound",
      reason: "no-matching-reading",
    });
  });

  test("the same reading under two subscriptions is ambiguous", () => {
    const twin = reading({ subscription: "sub-b", observedAt: NOW - 60_000, usedPercent: 40 });
    expect(bindSubscription(assessment(), [live, twin])).toEqual({
      kind: "unbound",
      reason: "ambiguous-subscription",
    });
  });

  test("no history is unverified", () => {
    expect(bindSubscription(assessment(), [])).toEqual({
      kind: "unbound",
      reason: "no-history",
    });
  });
});

describe("currentPlanPeriod", () => {
  const period = (rows: HistoryReading[], observed?: PlanType) =>
    currentPlanPeriod(rows, "sub-a", NOW, observed);

  test("period starts at the first observation of the latest contiguous run", () => {
    const rows = [
      reading({ observedAt: T0, planType: "plus" }),
      reading({ observedAt: T0 + 2 * H, planType: "pro" }),
      reading({ observedAt: T0 + 3 * H, planType: "pro", scope: "model:opus" }),
    ];
    expect(period(rows, "pro")).toEqual({
      kind: "known",
      plan: "pro",
      since: T0 + 2 * H,
      epoch: `pro:${T0 + 2 * H}`,
    });
  });

  test("A-B-A yields a different epoch for the second A", () => {
    const aba = [
      reading({ observedAt: T0, planType: "pro" }),
      reading({ observedAt: T0 + H, planType: "plus" }),
      reading({ observedAt: T0 + 2 * H, planType: "pro" }),
    ];
    const first = period([aba[0] as HistoryReading], "pro");
    const second = period(aba, "pro");
    expect(first).toMatchObject({ kind: "known", epoch: `pro:${T0}` });
    expect(second).toMatchObject({ kind: "known", epoch: `pro:${T0 + 2 * H}` });
  });

  test("a plan change under an unchanged reset time still starts a new period", () => {
    const rows = [
      reading({ observedAt: T0, planType: "plus", resetAt: RESET }),
      reading({ observedAt: T0 + H, planType: "pro", resetAt: RESET }),
    ];
    expect(period(rows, "pro")).toMatchObject({ kind: "known", since: T0 + H });
  });

  test("evidence after now is ignored", () => {
    const rows = [
      reading({ observedAt: T0, planType: "pro" }),
      reading({ observedAt: NOW + H, planType: "team" }),
    ];
    expect(period(rows, "pro")).toMatchObject({ kind: "known", plan: "pro", since: T0 });
  });

  test("no plan evidence is unknown", () => {
    expect(period([reading({ observedAt: T0, planType: null })], undefined)).toEqual({
      kind: "unknown",
      reason: NO_PLAN_EVIDENCE,
    });
  });

  test("two plans at one instant is ambiguous", () => {
    const rows = [
      reading({ observedAt: T0, planType: "pro" }),
      reading({ observedAt: T0, planType: "plus", scope: "model:opus" }),
    ];
    expect(period(rows, "pro")).toEqual({ kind: "unknown", reason: "ambiguous-plan" });
  });

  test("the live client contradicting the retained history is unknown", () => {
    const rows = [reading({ observedAt: T0, planType: "plus" })];
    expect(period(rows, "pro")).toEqual({ kind: "unknown", reason: "plan-conflict" });
  });

  test("another subscription's plan evidence is not used", () => {
    const rows = [reading({ observedAt: T0, planType: "team", subscription: "sub-b" })];
    expect(period(rows, undefined)).toEqual({ kind: "unknown", reason: NO_PLAN_EVIDENCE });
  });
});

describe("buildProposalReport", () => {
  const history = (...jobs: ReturnType<typeof job>[]) => [
    reading({ observedAt: T0, planType: "pro", usedPercent: 0 }),
    live,
    ...jobs.flatMap((j) => j.rows),
  ];

  test("cold start abstains with a reason, current plan and headroom", () => {
    const report = buildProposalReport(assessment(), history(), input(), NOW);
    expect(report.subscription).toEqual({ status: "verified" });
    expect(report.plan).toMatchObject({ status: "known", plan: "pro" });
    expect(report.allowances).toHaveLength(1);
    expect(report.allowances[0]).toMatchObject({
      headroomPercent: 60,
      estimate: { kind: "abstain", reason: "no-data" },
    });
    expect(report.estimates).toEqual({ "shared/10080": null });
    expect(report.explanation).toContain("no completed");
  });

  test("three isolated jobs in the current plan period produce a measured estimate", () => {
    const jobs = [job(0, 2), job(1, 4), job(2, 3)];
    const report = buildProposalReport(
      assessment(),
      history(...jobs),
      input({ intervals: jobs.map((j) => j.interval) }),
      NOW
    );
    expect(report.screening.eligible).toBe(3);
    expect(report.allowances[0]?.estimate).toMatchObject({
      kind: "estimate",
      basis: "measured",
      low: 2,
      median: 3,
      high: 4,
      support: 3,
    });
    expect(report.estimates).toEqual({ "shared/10080": 4 });
  });

  test("points come from bracketing readings, never from user-entered points", () => {
    const j = job(0, 5);
    const withPoints = { ...j.interval, points: 99 };
    const report = buildProposalReport(
      assessment(),
      history(j),
      input({ intervals: [withPoints] }),
      NOW
    );
    expect(report.screening.invalidIntervals).toBe(1);
    expect(report.screening.eligible).toBe(0);
  });

  test("an interval without the exclusive-use attestation is not eligible", () => {
    const j = job(0, 5);
    const { isolation: _drop, ...bare } = j.interval;
    const report = buildProposalReport(assessment(), history(j), input({ intervals: [bare] }), NOW);
    expect(report.screening.eligible).toBe(0);
    expect(report.screening.rejected["unknown-overlap"]).toBe(1);
  });

  test("overlapping attested intervals exclude each other", () => {
    const a = job(0, 2);
    // Starts 30 minutes into a, so each one's measured bracket contains the other's work.
    const b = job(0, 3, 12, 30 * 60_000);
    const report = buildProposalReport(
      assessment(),
      history(a, b),
      input({ intervals: [a.interval, { ...b.interval, workUnit: "jobB" }] }),
      NOW
    );
    expect(report.screening.eligible).toBe(0);
    expect(report.screening.rejected["tracked-overlap"]).toBe(2);
  });

  test("a reset between the bracketing readings is excluded", () => {
    const j = job(0, 5);
    const rows = [
      reading({ observedAt: T0, planType: "pro" }),
      live,
      j.rows[0] as HistoryReading,
      { ...(j.rows[1] as HistoryReading), resetAt: RESET + 7 * 24 * H, usedPercent: 1 },
    ];
    const report = buildProposalReport(assessment(), rows, input({ intervals: [j.interval] }), NOW);
    expect(report.screening.eligible).toBe(0);
    expect(report.screening.rejected["window-reset"]).toBe(1);
  });

  test("a stale bracketing reading is excluded", () => {
    const j = job(0, 5);
    const stale = reading({
      observedAt: j.interval.startedAt - 3 * H,
      usedPercent: 10,
    });
    const rows = [
      reading({ observedAt: T0, planType: "pro" }),
      live,
      stale,
      j.rows[1] as HistoryReading,
    ];
    const report = buildProposalReport(assessment(), rows, input({ intervals: [j.interval] }), NOW);
    expect(report.screening.rejected["stale-measurement"]).toBe(1);
  });

  test("a bracket spanning a plan change is excluded and later epochs are separate", () => {
    const j = job(0, 5);
    const rows = [
      reading({ observedAt: T0, planType: "plus" }),
      reading({ observedAt: j.interval.startedAt - 60_000, planType: "pro", usedPercent: 10 }),
      reading({ observedAt: j.interval.endedAt + 60_000, planType: "pro", usedPercent: 15 }),
      live,
    ];
    const report = buildProposalReport(assessment(), rows, input({ intervals: [j.interval] }), NOW);
    // Both readings sit in the pro period; one eligible outcome, below minimum support.
    expect(report.screening.eligible).toBe(1);
    expect(report.allowances[0]?.estimate).toMatchObject({
      kind: "abstain",
      reason: "sparse-support",
    });
    const before = reading({ observedAt: j.interval.startedAt - 60_000, planType: "plus" });
    const spanning = buildProposalReport(
      assessment(),
      [
        reading({ observedAt: T0, planType: "plus" }),
        before,
        reading({ observedAt: j.interval.endedAt + 60_000, planType: "pro", usedPercent: 15 }),
        live,
      ],
      input({ intervals: [j.interval] }),
      NOW
    );
    expect(spanning.screening.rejected["plan-change"]).toBe(1);
  });

  test("history from an earlier same-plan period is not reused after A-B-A", () => {
    const early = job(0, 3);
    const rows = [
      reading({ observedAt: T0, planType: "pro", usedPercent: 0 }),
      ...early.rows,
      reading({ observedAt: early.interval.endedAt + H, planType: "plus" }),
      reading({ observedAt: early.interval.endedAt + 2 * H, planType: "pro" }),
      live,
    ];
    const jobs = [early, job(1, 3), job(2, 3)];
    const report = buildProposalReport(
      assessment(),
      [...rows, ...jobs.slice(1).flatMap((j) => j.rows)],
      input({ intervals: jobs.map((j) => j.interval) }),
      NOW
    );
    expect(report.allowances[0]?.estimate.kind).toBe("abstain");
  });

  test("another subscription's readings are never used", () => {
    const j = job(0, 5);
    const foreign = j.rows.map((r) => ({ ...r, subscription: "sub-b" }));
    const report = buildProposalReport(
      assessment(),
      [reading({ observedAt: T0, planType: "pro" }), live, ...foreign],
      input({ intervals: [j.interval] }),
      NOW
    );
    // The only bracket left is built from the bound subscription's own distant readings.
    expect(report.screening.eligible).toBe(0);
    expect(report.screening.rejected["stale-measurement"]).toBe(1);
  });

  test("future evidence is excluded and counted", () => {
    const report = buildProposalReport(
      assessment(),
      [
        reading({ observedAt: T0, planType: "pro" }),
        live,
        reading({ observedAt: NOW + H, usedPercent: 50 }),
      ],
      input(),
      NOW
    );
    expect(report.screening.futureReadingsExcluded).toBe(1);
  });

  test("an unverified subscription reports unknown and derives nothing", () => {
    const j = job(0, 5);
    const report = buildProposalReport(
      assessment(),
      [reading({ observedAt: T0, planType: "pro" }), ...j.rows],
      input({ intervals: [j.interval] }),
      NOW
    );
    expect(report.subscription).toMatchObject({ status: "unverified" });
    expect(report.allowances[0]?.estimate).toMatchObject({
      kind: "abstain",
      reason: "subscription-unverified",
    });
    expect(report.estimates).toEqual({ "shared/10080": null });
  });

  test("an unknown plan reports unknown and does not forecast", () => {
    const report = buildProposalReport(
      assessment({ plan: undefined }),
      [reading({ observedAt: T0, planType: null }), { ...live, planType: null }],
      input(),
      NOW
    );
    expect(report.plan).toMatchObject({ status: "unknown", reason: NO_PLAN_EVIDENCE });
    expect(report.allowances[0]?.estimate).toMatchObject({
      kind: "abstain",
      reason: "plan-unknown",
    });
  });

  test("a manual estimate for the stratum wins over inference", () => {
    const jobs = [job(0, 2), job(1, 4), job(2, 3)];
    const report = buildProposalReport(
      assessment(),
      history(...jobs),
      input({
        intervals: jobs.map((j) => j.interval),
        manual: [
          {
            estimateId: "m1",
            model: "claude-opus",
            limitId: "claude",
            scope: "shared",
            durationMinutes: WEEK,
            kind: "implementation",
            size: "m",
            pointsLow: 7,
            pointsHigh: 9,
            declaredAt: NOW - H,
          },
        ],
      }),
      NOW
    );
    expect(report.allowances[0]?.estimate).toMatchObject({ basis: "manual", high: 9 });
    expect(report.estimates).toEqual({ "shared/10080": 9 });
  });

  test("an explicit estimates map is preserved even when nothing else is verified", () => {
    const report = buildProposalReport(
      assessment(),
      [],
      input({ estimates: { "shared/10080": 6 } }),
      NOW
    );
    expect(report.estimates).toEqual({ "shared/10080": 6 });
    expect(report.allowances[0]?.estimate).toMatchObject({ basis: "manual", high: 6 });
  });

  test("the report carries no subscription or account identifier", () => {
    const report = buildProposalReport(assessment(), [live], input(), NOW);
    const text = JSON.stringify(report);
    expect(text).not.toContain("sub-a");
  });
});

describe("proposeDemandAdvice", () => {
  const base = { provider: "anthropic" } as const;

  test("re-assesses with derived estimates so the fit uses them", async () => {
    const jobs = [job(0, 2), job(1, 4), job(2, 3)];
    const seen: unknown[] = [];
    const result = await proposeDemandAdvice(input({ intervals: jobs.map((j) => j.interval) }), {
      now: () => NOW,
      assess: async (estimates) => {
        seen.push(estimates);
        return {
          ...assessment(),
          scenario: { fit: estimates ? "fits" : "unknown", limiting: null, forecast: null },
        };
      },
      history: async () => [
        reading({ observedAt: T0, planType: "pro", usedPercent: 0 }),
        live,
        ...jobs.flatMap((j) => j.rows),
      ],
    });
    expect(seen).toEqual([undefined, { "shared/10080": 4 }]);
    expect(result).toMatchObject({ kind: "proposal", assessment: { fit: "fits" } });
  });

  test("an untrusted or unknown assessment is passed through as unknown", async () => {
    const result = await proposeDemandAdvice(input(), {
      now: () => NOW,
      assess: async () => ({ kind: "unknown", reason: "untrusted-caller", explanation: "x" }),
      history: async () => [],
    });
    expect(result).toMatchObject({ kind: "unknown", reason: "untrusted-caller", ...base });
  });

  test("unreadable history still returns plan and headroom with an abstention", async () => {
    const result = await proposeDemandAdvice(input(), {
      now: () => NOW,
      assess: async () => assessment(),
      history: async () => {
        throw new Error("postgres://user:secret@127.0.0.1/db refused");
      },
    });
    expect(result.kind).toBe("proposal");
    const text = JSON.stringify(result);
    expect(text).not.toContain("secret");
    expect(text).toContain("history-unavailable");
    expect(text).toContain("headroomPercent");
  });
});
