import { describe, expect, test } from "bun:test";
import { originalRequest, replayFile } from "./demand-records";
import { demandReport } from "./demand-report";
import { buildRecommendation } from "./recommendation";
import { exampleDemandReplay } from "./demand-report-fixtures";

const HOUR = 3_600_000;
const MINUTE = 60_000;
const FIRST_HELD_OUT = 7;
const LOWER_READING = 10;

function waitReading(
  data: ReturnType<typeof exampleDemandReplay>,
  at: number,
  usedPercent: number,
  observedAt = at
) {
  const last = data.decisions.at(-1);
  if (!last) throw new Error("missing pinned decision");
  const wait = {
    id: "wait-reading",
    at,
    workload: last.workload,
    pin: last.pin,
    options: last.options.map((option) => ({
      ...option,
      windows: option.windows.map((w) => ({
        ...w,
        usedPercent,
        observedAt,
        expiresAt: at + MINUTE,
      })),
    })),
    observed: { kind: "wait" },
  };
  // Put the added decision first so chronological replay cannot rely on input order.
  const result = demandReport({ ...data, decisions: [wait, ...data.decisions] });
  if (result.kind !== "reported") throw new Error("missing report");
  return result;
}

describe("offline demand report", () => {
  test("replays an aged reading with the original worker count and reset preference", () => {
    const example = exampleDemandReplay();
    const original = example.decisions[FIRST_HELD_OUT];
    const option = original?.options[1];
    const window = option?.windows[0];
    if (!original || !option || !window) throw new Error("missing replay input");
    const { account, model } = option;
    const key = `${window.scope}/${window.durationMinutes}`;
    const decision = {
      ...original,
      workers: 2,
      at: original.at + 8 * MINUTE,
      lastReading: { maxAgeMs: HOUR, unknownPacePerHour: 1 },
      resetBacked: [{ account, model }],
      demand: { [key]: { kind: "range", low: 4, high: 4, basis: "manual" } },
      observed: { kind: "wait" },
    };
    const file = { now: example.now, rows: [], decisions: [decision] };

    const report = demandReport(file);

    if (report.kind !== "reported") throw new Error("aged aggregate rejected");
    expect(report.choices).toMatchObject({ replayed: 1, explicit: 2, invalid: 0 });
    expect(report.observed.waits).toBe(1);
    const row = replayFile.parse(file).decisions[0];
    const request = row && originalRequest(row);
    if (!request) throw new Error("missing replay request");
    const ranked = buildRecommendation(request);
    const one = buildRecommendation({ ...request, workers: 1 });
    if (ranked.kind !== "recommendation" || one.kind !== "recommendation")
      throw new Error("missing ranking");
    // At 18 points per hour, eight minutes add 2.4 points to the 90% reading.
    expect(ranked.workload.workers).toBe(2);
    expect(ranked.options[0]?.windows[0]).toMatchObject({
      plannedUsedPercent: 92.4,
      projectedPercent: { low: 100.4, high: 100.4 },
      verdict: "exceeds",
      lastReading: { used: true, ageMs: 8 * MINUTE, paceKnown: true },
    });
    expect(one.options[0]).toMatchObject({ account, model, resetBacked: true });
  });

  test("a drop from full during a wait cuts off earlier estimates at the wait", () => {
    const data = exampleDemandReplay();
    // The last run finished at 100% at 09:11. The 10:00 wait has no worker bracket.
    const result = waitReading(data, data.now - HOUR, LOWER_READING);

    expect(result.observed.waits).toBe(1);
    expect(result.choices).toMatchObject({ estimated: 3, abstained: 1 });
    expect(result.forecasts.paired.baseline.pairedSamples).toBe(3);
  });

  test("a dip during an earlier wait breaks both ranking and numerical forecasts", () => {
    const data = exampleDemandReplay();
    const firstTest = data.decisions[FIRST_HELD_OUT];
    if (!firstTest) throw new Error("missing first test decision");

    const result = waitReading(data, firstTest.at - MINUTE, LOWER_READING);

    expect(result.choices).toMatchObject({ estimated: 0, abstained: 3 });
    expect(result.forecasts.methods.model.answered).toBe(0);
    expect(result.forecasts.methods.baseline.answered).toBe(0);
    expect(result.forecasts.methods.tokenWeighted.answered).toBe(0);
  });

  test("an agreeing decision reading preserves a shared instant and a conflict breaks it", () => {
    const data = exampleDemandReplay();
    const firstTest = data.rows[FIRST_HELD_OUT]?.outcome.before;
    if (!firstTest) throw new Error("missing held-out opening");

    const agreed = waitReading(data, firstTest.observedAt, firstTest.usedPercent);
    const disputed = waitReading(data, firstTest.observedAt, firstTest.usedPercent - 1);

    expect(agreed.choices.estimated).toBe(4);
    expect(agreed.forecasts.methods.model.answered).toBe(3);
    expect(disputed.choices.estimated).toBe(0);
    expect(disputed.forecasts.methods.model.answered).toBe(0);
  });

  test("a later decision cannot retroactively dispute a reading for earlier predictions", () => {
    const data = exampleDemandReplay();
    const last = data.decisions.at(-1);
    if (!last) throw new Error("missing last decision");

    const result = waitReading(data, last.at + 1, LOWER_READING, last.at);

    expect(result.choices).toMatchObject({ estimated: 3, abstained: 1 });
    expect(result.forecasts.methods.model.answered).toBe(3);
  });

  test("a disputed later close cannot remove an earlier ranking or move the holdout", () => {
    const data = exampleDemandReplay();
    const training = data.rows[FIRST_HELD_OUT - 2];
    if (!training) throw new Error("missing training row");
    const { outcome } = training;
    // The conflicting close spans the test jobs, so their measurements can no longer
    // be scored. All three ranking decisions predate the dispute.
    for (const outcomeId of [outcome.outcomeId, "new-receipt"]) {
      const late = {
        ...training,
        outcome: {
          ...outcome,
          outcomeId,
          after: { ...outcome.after, observedAt: data.now - MINUTE },
        },
      };

      for (const rows of [
        [late, ...data.rows],
        [...data.rows, late],
      ]) {
        const result = demandReport({ ...data, rows });

        if (result.kind !== "reported") throw new Error("missing report");
        expect(result.meter.rejected["conflicting-duplicate"]).toBe(2);
        expect(result.choices).toMatchObject({ replayed: 3, estimated: 3, abstained: 0 });
        expect(result.observed).toMatchObject({ ran: 0, unknown: 3 });
        expect(result.forecasts.test).toBe(0);
      }
    }
  });

  test("a later dispute preserves the independent opening that already limited the holdout", () => {
    const data = exampleDemandReplay();
    const training = data.rows[FIRST_HELD_OUT - 2];
    const overlapping = data.rows[FIRST_HELD_OUT];
    if (!training || !overlapping) throw new Error("missing bracket");
    const opensAt = overlapping.outcome.startedAt + MINUTE;
    const closesAt = data.now - MINUTE;

    // The first seven jobs can be split before the result arrives. The open
    // measurement spans the last three and could already have affected all three.
    for (const identity of [{ outcomeId: "another-receipt" }, { workUnit: "another-unit" }, {}]) {
      const receipt = {
        ...training,
        outcome: {
          ...training.outcome,
          ...identity,
          before: { ...overlapping.outcome.before, observedAt: opensAt },
          startedAt: opensAt + MINUTE,
          endedAt: closesAt - MINUTE,
          after: { ...overlapping.outcome.after, observedAt: closesAt },
        },
      };
      for (const rows of [
        [receipt, ...data.rows],
        [...data.rows, receipt],
      ]) {
        const before = demandReport({ ...data, rows, now: closesAt - 1 });
        const after = demandReport({ ...data, rows, now: closesAt });
        if (before.kind !== "reported" || after.kind !== "reported") {
          throw new Error("missing replay");
        }
        expect(before.meter.rejected["tracked-overlap"]).toBe(3);
        expect(before.forecasts).toMatchObject({ train: 4, test: 3 });
        expect(before.choices.replayed).toBe(6);
        // The dispute disqualifies the original test result. It cannot add jobs,
        // move decisions into training or change which earlier choices had estimates.
        expect(after.choices.replayed).toBe(before.choices.replayed);
        expect(after.choices.estimated).toBe(before.choices.estimated);
        expect(after.choices.abstained).toBe(before.choices.abstained);
        expect(after.forecasts).toMatchObject({ train: 4, test: 2 });
      }
    }
  });

  test("work after a disputed interval can still enter the holdout", () => {
    const data = exampleDemandReplay();
    const training = data.rows[FIRST_HELD_OUT - 2];
    const overlapping = data.rows[FIRST_HELD_OUT];
    if (!training || !overlapping) throw new Error("missing bracket");
    // This independent opening affected exactly one interval and had already
    // closed by the time the final two jobs started.
    const receipt = {
      ...overlapping,
      outcome: {
        ...overlapping.outcome,
        workUnit: training.outcome.workUnit,
        outcomeId: "reused-unit",
        after: {
          ...overlapping.outcome.after,
          observedAt: overlapping.outcome.after.observedAt + 1,
        },
      },
    };

    const result = demandReport({ ...data, rows: [...data.rows, receipt] });

    if (result.kind !== "reported") throw new Error("missing replay");
    expect(result.choices.replayed).toBe(4);
    expect(result.forecasts).toMatchObject({ train: 5, test: 3 });

    // A second disputed receipt for this opening spans the next two jobs.
    // It can disqualify both measurements, but cannot move the original split.
    const last = data.rows.at(-1);
    if (!last) throw new Error("missing final bracket");
    const cutoff = last.outcome.after.observedAt;
    const repeat = {
      ...receipt,
      outcome: {
        ...receipt.outcome,
        outcomeId: "repeat-unit",
        endedAt: cutoff + 1,
        after: { ...last.outcome.after, observedAt: cutoff + 2 },
      },
    };
    const batch = [...data.rows, receipt, repeat];
    for (const rows of [batch, [...batch].reverse()]) {
      const before = demandReport({ ...data, rows, now: cutoff });
      const after = demandReport({ ...data, rows, now: cutoff + 2 });
      if (before.kind !== "reported" || after.kind !== "reported") {
        throw new Error("missing replay");
      }
      expect(before.choices.replayed).toBe(4);
      expect(after.choices.replayed).toBe(before.choices.replayed);
      expect(before.forecasts).toMatchObject({ train: 5, test: 3 });
      expect(after.forecasts).toMatchObject({ train: 5, test: 1 });
    }
  });

  test("a new opening cannot retroactively erase a completed training job", () => {
    const data = exampleDemandReplay();
    const training = data.rows[FIRST_HELD_OUT - 2];
    if (!training) throw new Error("missing training row");
    const { outcome } = training;
    const at = data.now - HOUR;
    for (const identity of [
      {},
      { workUnit: "different-job" },
      { outcomeId: "different-receipt" },
    ]) {
      const disputed = {
        ...training,
        outcome: {
          ...outcome,
          ...identity,
          before: { ...outcome.before, observedAt: at },
          startedAt: at + MINUTE,
          endedAt: at + 10 * MINUTE,
          after: { ...outcome.after, observedAt: at + 11 * MINUTE },
        },
      };
      for (const rows of [
        [disputed, ...data.rows],
        [...data.rows, disputed],
      ]) {
        const result = demandReport({ ...data, rows });
        if (result.kind !== "reported") throw new Error("missing report");
        expect(result.meter.eligible).toBe(9);
        expect(result.choices).toMatchObject({ replayed: 3, estimated: 3, abstained: 0 });
        expect(result.forecasts).toMatchObject({
          train: 6,
          test: 3,
          methods: { model: { answered: 3 }, tokenWeighted: { answered: 3 } },
        });
      }
    }
  });

  test("a disputed second allowance only affects forecasts made after the dispute", () => {
    const data = exampleDemandReplay();
    const training = data.rows[FIRST_HELD_OUT - 2];
    const first = data.decisions[FIRST_HELD_OUT];
    if (!training || !first) throw new Error("missing replay rows");
    const outcome = { ...training.outcome, outcomeId: "second-meter", scope: "other" };
    const second = { ...training, outcome };
    // The second meter disputes the end of the third Sonnet job after the first
    // Sonnet forecast. Only its later forecast should lose that job and its receipt.
    function run(endedAt: number) {
      const disputed = {
        ...second,
        outcome: { ...outcome, endedAt, after: { ...outcome.after, observedAt: endedAt } },
      };
      const result = demandReport({ ...data, rows: [...data.rows, second, disputed] });
      if (result.kind !== "reported") throw new Error("missing report");
      return result;
    }

    const result = run(first.at + MINUTE);

    expect(result.meter.eligible).toBe(9);
    expect(result.choices).toMatchObject({ replayed: 4, estimated: 4, abstained: 1 });
    expect(result.forecasts).toMatchObject({
      eligible: 9,
      train: 5,
      test: 4,
      embargoed: 0,
      methods: {
        model: { answered: 3, abstained: 1 },
        baseline: { answered: 3, abstained: 1 },
        tokenWeighted: { answered: 3, abstained: 1 },
      },
    });
    // Only evidence strictly before the forecast counts.
    expect(run(first.at).forecasts.methods).toEqual(result.forecasts.methods);
    expect(run(first.at - 1).forecasts.methods.model.answered).toBe(2);
  });

  test("an earlier held-out job cannot supply missing support to a later prediction", () => {
    const data = exampleDemandReplay();
    const rows = data.rows.map((row, i) =>
      i === 1 ? { ...row, outcome: { ...row.outcome, size: "s" } } : row
    );

    const result = demandReport({ ...data, rows });

    if (result.kind !== "reported") throw new Error("missing report");
    expect(result.choices).toMatchObject({ estimated: 1, abstained: 2 });
    expect(result.forecasts.methods.model).toMatchObject({ answered: 1, abstained: 2 });
    expect(result.forecasts.methods.tokenWeighted).toMatchObject({ answered: 1, abstained: 2 });
  });

  test("distinguishes the decision made from the alternatives that could have been taken", () => {
    const example = exampleDemandReplay();
    const report = demandReport(example);
    expect(report.kind).toBe("reported");
    if (report.kind !== "reported") throw new Error("example rejected");
    expect(report.meter.eligible).toBe(10);
    expect(report.forecasts.test).toBe(3);
    expect(report.forecasts.paired.baseline.pairedSamples).toBe(3);
    expect(report.choices.replayed).toBe(3);
    expect(report.choices.changedOrder).toBeGreaterThan(0);
    expect(report.choices.explicit).toBe(2);
    expect(report.observed).toMatchObject({
      ran: 3,
      accepted: 2,
      retried: 1,
      intervened: 1,
      exhausted: 1,
      counterfactual: "unknown",
    });
    const printed = JSON.stringify(report);
    expect(printed).not.toContain("example-private");
    expect(printed).not.toContain("claude-");
  });

  test("reports zero evidence without awarding a winner for unsupported forecasts", () => {
    const example = exampleDemandReplay();
    const report = demandReport({
      ...example,
      rows: example.rows.map((row) => ({ ...row, complete: false })),
    });
    if (report.kind !== "reported") throw new Error("example rejected");
    expect(report.meter.eligible).toBe(0);
    expect(report.choices).toMatchObject({ provided: 10, replayed: 10, unattributed: 10 });
    expect(report.observed.unknown).toBe(10);
    expect(report.observed.ran).toBe(0);
    expect(report.forecasts.kind).toBe("insufficient-data");
    expect(report.forecasts.winner).toBeNull();
  });

  test("counts all waits and unknown outcomes even when no meter opens", () => {
    const data = exampleDemandReplay();
    const first = data.decisions[0];
    const second = data.decisions[1];
    if (!first || !second) throw new Error("missing example");
    const decisions = [
      { ...first, observed: { kind: "wait" } },
      { ...second, observed: { kind: "unknown" } },
      ...data.decisions.slice(2, 4),
    ];

    const report = demandReport({ ...data, rows: [], decisions });

    if (report.kind !== "reported") throw new Error("missing report");
    expect(report.cohort).toEqual({ replayed: 4, measured: 0, waits: 1, unknown: 3 });
    expect(report.choices).toMatchObject({ provided: 4, replayed: 4, unattributed: 2 });
    expect(report.observed).toMatchObject({ ran: 0, waits: 1, unknown: 3, acceptanceKnown: 0 });
    expect(report.forecasts.test).toBe(0);
    expect(report.forecasts.winner).toBeNull();
  });

  test("a wait between measured jobs stays in the cohort even before the test period", () => {
    const data = exampleDemandReplay();
    const decisions = data.decisions
      .slice(0, 4)
      .map((d, i) => (i === 1 || i === 2 ? { ...d, observed: { kind: "wait" } } : d));
    const rows = data.rows.filter((_, i) => i === 0 || i === 3);

    const report = demandReport({ ...data, rows, decisions });

    if (report.kind !== "reported") throw new Error("missing report");
    expect(report.cohort).toEqual({ replayed: 4, measured: 2, waits: 2, unknown: 0 });
    expect(report.choices.replayed).toBe(1);
    expect(report.observed).toMatchObject({ ran: 1, waits: 0, unknown: 0 });
    expect(report.forecasts.test).toBe(1);
  });

  test("a future copy of a decision cannot disqualify the original observation", () => {
    const data = exampleDemandReplay();
    const last = data.decisions.at(-1);
    if (!last) throw new Error("missing last decision");
    const future = { ...last, at: data.now + 1 };

    const report = demandReport({ ...data, decisions: [...data.decisions, future] });

    if (report.kind !== "reported") throw new Error("missing report");
    expect(report.choices.invalid).toBe(1);
    expect(report.observed.ran).toBe(3);
    expect(report.forecasts.methods.model.answered).toBe(3);
  });

  test("counts only receipts available by the report time while retaining the token plan", () => {
    const example = exampleDemandReplay();
    const latest = example.decisions.at(-1);
    if (!latest) throw new Error("missing example");
    const run = (knownAt: number) =>
      demandReport({
        ...example,
        decisions: [
          ...example.decisions.slice(0, -1),
          { ...latest, tokenReceipt: { ...latest.tokenReceipt, knownAt } },
        ],
      });

    const early = run(example.now + 1);
    const current = run(example.now);

    if (early.kind !== "reported" || current.kind !== "reported") throw new Error("missing report");
    expect(early.forecasts.tokenEvidence).toMatchObject({
      heldOutReceipts: 2,
      prospectivePlans: 3,
    });
    expect(current.forecasts.tokenEvidence.heldOutReceipts).toBe(3);
    expect(early.forecasts.methods).toEqual(current.forecasts.methods);
  });

  test("a wait is observed separately, no acceptance is inferred for an alternative", () => {
    const data = exampleDemandReplay();
    const latest = data.decisions.at(-1);
    if (!latest) throw new Error("missing example");
    const wait = { ...latest, id: "wait-at-end", observed: { kind: "wait" } };
    const result = demandReport({ ...data, decisions: [...data.decisions, wait] });
    if (result.kind !== "reported") throw new Error("missing report");
    expect(result.observed).toMatchObject({
      ran: 3,
      waits: 1,
      acceptanceKnown: 3,
      retryKnown: 3,
      interventionKnown: 3,
    });
    expect(result.choices.replayed).toBe(4);
    expect(result.forecasts.independentIntervals).toBe(3);
  });

  test("a reused observed choice cannot duplicate credit or its token plan", () => {
    const data = exampleDemandReplay();
    const latest = data.decisions.at(-1);
    if (!latest) throw new Error("missing example");
    const result = demandReport({
      ...data,
      decisions: [...data.decisions, { ...latest, id: "second-observer" }],
    });
    if (result.kind !== "reported") throw new Error("missing report");
    expect(result.choices.invalid).toBe(2);
    expect(result.observed.ran).toBe(2);
    expect(result.forecasts.paired.baseline.pairedSamples).toBe(2);
  });

  test("a promotion breaks the model history for both ranking and forecast scoring", () => {
    const data = exampleDemandReplay();
    const rows = data.rows.map((r, i) => (i === 6 ? { ...r, promotion: true } : r));
    const result = demandReport({ ...data, rows });
    if (result.kind !== "reported") throw new Error("missing report");
    expect(result.meter.rejected.promotion).toBe(1);
    expect(result.choices.estimated).toBe(0);
    expect(result.forecasts.paired.baseline.pairedSamples).toBe(0);
    expect(result.forecasts.methods.model.answered).toBe(0);
  });

  test("excludes a later reading and does not attribute a different model's work", () => {
    const data = exampleDemandReplay();
    const decisions = data.decisions.map((d, i) =>
      i === 7
        ? { ...d, at: d.at - 1 }
        : i === 8
          ? { ...d, observed: { ...d.observed, model: "claude-other" } }
          : d
    );
    const result = demandReport({ ...data, decisions });
    if (result.kind !== "reported") throw new Error("missing report");
    expect(result.choices.invalid).toBe(1);
    expect(result.choices.unattributed).toBe(1);
    expect(result.observed.ran).toBe(1);
    expect(result.observed.unknown).toBe(1);
  });

  test("does not echo unrecognised input", () => {
    expect(demandReport({ ...exampleDemandReplay(), privateNote: "do not echo" })).toEqual({
      kind: "rejected",
      reason: "invalid-aggregates",
    });
  });
});
