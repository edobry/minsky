import { describe, expect, test } from "bun:test";
import { calibrationRange, buildCalibrationReport, MAX_ROWS } from "./calibration-job";
import { projectPromotions } from "./promotion-projection";
import { CODEX_SESSION_LOG_SOURCE } from "./codex-source";

const cutoff = 400 * 86400000;
const row = {
  provider: "openai",
  source: CODEX_SESSION_LOG_SOURCE,
  scope: "none",
  limitId: "codex",
  accountRef: "11111111-1111-4111-8111-111111111111",
  sessionRef: "33333333-3333-4333-8333-333333333333",
  durationMinutes: 300,
  observedAt: cutoff,
  receivedAt: null,
  share: null,
  epoch: null,
  usedPercent: 10,
  resetAt: cutoff + 3600000,
};
async function* input(...rows: unknown[]) {
  yield rows;
}
describe("hourly calibration", () => {
  test("limits the observation period to one year", () => {
    expect(calibrationRange(cutoff)).toEqual({ fromMs: 35 * 86400000, cutoffMs: cutoff });
    expect(calibrationRange(1).fromMs).toBe(0);
    expect(() => calibrationRange(-1)).toThrow("invalid-cutoff");
  });
  test("keeps backfill retrospective and emits only aggregates", async () => {
    const report = await buildCalibrationReport(input(row), cutoff);
    expect(report).toMatchObject({
      policyVersion: "quota-v1",
      silent: true,
      rows: 1,
      groups: [{ basis: "observed", sufficientEvidence: false, abstained: 1 }],
    });
    expect(JSON.stringify(report)).not.toContain(row.accountRef);
    expect(JSON.stringify(report)).not.toContain(row.sessionRef);
  });
  test("adds silent burst evidence without changing quota-v1 metrics", async () => {
    const report = await buildCalibrationReport(input(row), cutoff);
    expect(report.bursts).toMatchObject({
      silent: true,
      activation: false,
      policyVersion: "burst-v1",
    });
    expect(JSON.stringify(report.bursts)).not.toContain(row.accountRef);
    expect(JSON.stringify(report.bursts)).not.toContain(row.sessionRef);
    const { bursts, ...legacy } = report;
    expect(bursts).toBeDefined();
    expect(legacy.groups).toMatchObject([{ basis: "observed", abstained: 1 }]);
  });
  test("fails closed on malformed rows or a truncated snapshot", async () => {
    await expect(
      buildCalibrationReport(input({ ...row, scope: "private" }), cutoff)
    ).rejects.toThrow("invalid-observation");
    async function* overflow() {
      yield new Array(MAX_ROWS + 1);
    }
    await expect(buildCalibrationReport(overflow(), cutoff)).rejects.toThrow("row-limit");
  });
});

describe("subscription history", () => {
  const subscriptionId = "11111111-2222-4444-8222-111111111111";
  const second = { ...row, accountRef: "22222222-2222-4222-8222-222222222222" };
  const first = { ...row, observedAt: cutoff - 600000 };
  test("joins account references only when both resolve to the same subscription", async () => {
    const bound = { ...first, subscriptionId };
    const report = await buildCalibrationReport(
      input(bound, { ...second, subscriptionId }),
      cutoff
    );
    expect(report.groups[0]).toMatchObject({ pending: 1, distinctWindows: 1 });
    expect(JSON.stringify(report)).not.toContain(subscriptionId);
    for (const other of [null, "55555555-2222-4444-8333-111111111111"]) {
      const isolated = await buildCalibrationReport(
        input(bound, { ...second, subscriptionId: other }),
        cutoff
      );
      expect(isolated.groups[0]).toMatchObject({ pending: 0, distinctWindows: 2 });
    }
    const legacy = await buildCalibrationReport(input(first, second), cutoff);
    expect(legacy.groups[0]).toMatchObject({ pending: 0, distinctWindows: 2 });
  });
  test("rejects malformed subscription and account data before grouping", async () => {
    for (const bad of [
      { ...row, subscriptionId: "invalid" },
      { ...row, subscriptionId, accountRef: "invalid" },
    ]) {
      await expect(buildCalibrationReport(input(bad), cutoff)).rejects.toThrow(
        "invalid-observation"
      );
    }
  });
});

describe("promotional isolation (mt#5692)", () => {
  const boosted = { ...row, observedAt: cutoff - 60_000 };
  test("only a known empty snapshot reports zero isolated rows", async () => {
    const empty = projectPromotions({ events: new Map(), marks: [] });
    const report = await buildCalibrationReport(input(row, boosted), cutoff, {
      readProjection: async () => empty,
    });
    expect(report.promotional).toEqual({ status: "applied", isolated: 0 });
    expect(report.rows).toBe(2);
  });

  test("a read failure or invalid snapshot leaves the sample intact and reports unavailable", async () => {
    const mixed = await buildCalibrationReport(input(row, boosted), cutoff);
    for (const read of [
      async () => {
        throw new Error("private-ledger-path");
      },
      async () => null,
      async () => ({ version: 1, marks: [], windows: [] }),
    ]) {
      const report = await buildCalibrationReport(input(row, boosted), cutoff, {
        readProjection: read,
      });
      expect(report).toEqual({ ...mixed, promotional: { status: "unavailable" } });
    }
  });

  test("isolated rows are left out of both calibrations and counted", async () => {
    const report = await buildCalibrationReport(input(row, boosted), cutoff, {
      isolate: (r) => r.observedAt === boosted.observedAt,
    });
    expect(report.rows).toBe(2);
    expect(report.promotional).toEqual({ status: "applied", isolated: 1 });
    const alone = await buildCalibrationReport(input(row), cutoff);
    const { promotional: _p, rows: _r, ...rest } = report;
    const { rows: _r2, ...expected } = alone;
    expect(rest).toEqual(expected);
  });
  test("an unavailable isolation is reported, never hidden", async () => {
    const report = await buildCalibrationReport(input(row), cutoff, "unavailable");
    expect(report.promotional).toEqual({ status: "unavailable" });
    expect((await buildCalibrationReport(input(row), cutoff)).promotional).toBeUndefined();
  });
});

test("the first calibration window can start and end at the epoch", () => {
  expect(calibrationRange(0)).toEqual({ fromMs: 0, cutoffMs: 0 });
});
