import { describe, expect, test } from "bun:test";
import { calibrationRange, buildCalibrationReport, MAX_ROWS } from "./calibration-job";
import { CODEX_SESSION_LOG_SOURCE } from "./codex-source";

const cutoff = 400 * 86400000;
const row = {
  provider: "openai",
  source: CODEX_SESSION_LOG_SOURCE,
  scope: "none",
  limitId: "codex",
  accountRef: `oa_${"a".repeat(32)}`,
  sessionRef: "b".repeat(64),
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
