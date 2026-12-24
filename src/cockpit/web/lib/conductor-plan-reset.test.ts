/**
 * The reset as the read gives it since its contract of 2026-12-24: a count and a time of use that
 * can be unknown when the stored readings cannot be read, a moment that is "reached" when the
 * reset is due, a forecast that can be unknown beside it, and the level a rule waits for.
 * Each reading is one of the states' invented fixtures with the reset changed.
 */
import { describe, expect, test } from "bun:test";
import { DOES_NOT_APPLY } from "@minsky/domain/capacity/pace-read-types";
import type { PaceRead, When } from "./conductor-plan";
import { isGap } from "./conductor-plan-format";
import { pictureOf } from "./conductor-plan-picture";
import { planView } from "./conductor-plan-words";
import { fixtures, type FixtureName } from "./conductor-plan.states.fixtures";

const UTC = "UTC";
const NO_READINGS = { known: false as const, reason: "readings-unknown" };
const CANT_READ = "the stored readings can't be read";
type Reset = Exclude<PaceRead["reset"], { state: "none" }>;

function resetRow(name: FixtureName, change: (reset: Reset, read: PaceRead) => Partial<PaceRead>) {
  const { now, read } = fixtures[name];
  if (read.reset.state === "none") throw new Error("the fixture has no reset");
  const changed = { ...read, ...change(read.reset, read) };
  const clock = { now, timeZone: UTC };
  const view = planView({ state: "read", read: changed }, clock);
  const row = view.rows.find((item) => item.label === "Reset");
  if (!row) throw new Error("no Reset row");
  return { line: row.line, view, picture: pictureOf(changed, clock) };
}

describe("a reset whose count and time of use the read could not give", () => {
  const unknownCount = (reset: Reset) => ({
    reset: { ...reset, left: NO_READINGS, lastUsedAt: NO_READINGS, leftIsMinimum: false },
  });
  test("a used reset: how many are left and when it was used are unknown, with the reason", () => {
    const { text } = resetRow("after", unknownCount).line;
    expect(text).toContain(`Left: unknown: ${CANT_READ}.`);
    expect(text).toContain(`Used; when is unknown: ${CANT_READ}.`);
    expect(text).not.toMatch(/None left|\b0 left|at least/i);
  });
  test("a reset still to use: the count is unknown and the rest of the row stands", () => {
    const { text } = resetRow("behind", unknownCount).line;
    expect(text).toBe(
      `Left: unknown: ${CANT_READ}. Valid until Mar 9. Not yet: wait until the shared week is 85% used; at this pace that does not come before the week renews.`
    );
  });
  test("a reset never used has no time of use, and that is not called unknown", () => {
    expect(resetRow("behind", () => ({})).line.text).not.toContain("when is unknown");
  });
});

describe("a reset whose record was withdrawn after it was used", () => {
  const WITHDRAWN = { known: false as const, reason: DOES_NOT_APPLY.recordWithdrawn };
  const withdrawn = (reset: Reset) => ({
    reset: {
      ...reset,
      validUntil: WITHDRAWN,
      givesBackNow: WITHDRAWN,
      sharedPercentAfter: WITHDRAWN,
    },
  });
  test("the row says none is left and when it was used, and names no validity", () => {
    const { line } = resetRow("after", withdrawn);
    expect(line.text).toMatch(/^None left\. Used .+\.$/);
    // The same words as for any used reset: the withdrawn record adds no sentence of its own.
    expect(line.text).toBe(resetRow("after", () => ({})).line.text);
    expect(`${line.text} ${line.detail ?? ""}`).not.toMatch(/valid until|unknown/i);
  });
});

describe("the reasons that are an answer and not a gap", () => {
  test("every reason the read says does not apply is written without 'unknown'", () => {
    for (const reason of Object.values(DOES_NOT_APPLY)) expect(isGap(reason)).toBe(false);
    expect(isGap("readings-unknown")).toBe(true);
  });
});

describe("a reset that is due", () => {
  const reached: When = { state: "reached" };
  const noForecast: When = { state: "unknown", reason: "weeks-renew-at-different-times" };
  const due = (reset: Reset, read: PaceRead): Partial<PaceRead> => {
    const moment = { ...reset.moment, when: reached };
    const unknown = { todayLimit: noForecast, newWorkStops: noForecast, empty: noForecast };
    return {
      reset: { ...reset, state: "now", moment },
      forecast: {
        ...read.forecast,
        measured: { ...read.forecast.measured, withReset: unknown, resetMoment: moment },
      },
    };
  };
  test("the row says now, the You line says to use it, with the forecast unknown beside it", () => {
    const { line, view, picture } = resetRow("resetnow", due);
    expect(line.text).toContain("Now.");
    expect(view.you.text).toBe("Use the reset now.");
    expect(picture.state).toBe("drawn");
  });
});

describe("the reasons and levels the read names", () => {
  test("weeks that renew at different times are said in words", () => {
    const { text } = resetRow("behind", (reset) => ({
      reset: {
        ...reset,
        moment: {
          ...reset.moment,
          when: { state: "unknown", reason: "weeks-renew-at-different-times" },
        },
      },
    })).line;
    expect(text).toContain(
      "when that comes is unknown: the shared week and Fable's week renew at different times."
    );
  });
  test("the rule on the shared week names the level it waits for, whoever set it", () => {
    const { text } = resetRow("behind", (reset) => ({
      reset: { ...reset, moment: { ...reset.moment, ruleLevelPercent: 95 } },
    })).line;
    expect(text).toContain("wait until the shared week is 95% used");
  });
});
