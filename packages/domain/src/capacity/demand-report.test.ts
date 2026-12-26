import { describe, expect, test } from "bun:test";
import { demandReport } from "./demand-report";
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
    expect(report.observed.ran).toBe(0);
    expect(report.forecasts.kind).toBe("insufficient-data");
    expect(report.forecasts.winner).toBeNull();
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
