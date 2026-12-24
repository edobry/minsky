import { describe, expect, test } from "bun:test";
import type { PaceRead } from "./conductor-plan";
import { planView } from "./conductor-plan-words";
import { fixtureParts as p } from "./conductor-plan.fixtures";
import { rangeFixtures } from "./conductor-plan.ranges.fixtures";
import { fixtures } from "./conductor-plan.states.fixtures";

const { at, RENEWS } = p;
const view = (read: PaceRead, now: number) =>
  planView({ state: "read", read }, { now, timeZone: "UTC" });

/** The overlap fixture with the shared week's range open: the slow pace renews first. */
function openOverlap() {
  const { now, read } = rangeFixtures["ranges-overlap"];
  const open = { state: "at" as const, earliest: at(2, 4, 49), latest: RENEWS, open: true };
  const levels = read.levels.map((item) =>
    item.level === "shared-week" && item.state === "read" ? { ...item, emptyAt: open } : item
  );
  const scenario = p.scenario(open);
  const measured = { ...read.forecast.measured, withoutReset: scenario, withReset: scenario };
  return { now, read: { ...read, levels, forecast: { ...read.forecast, measured } } };
}

describe("overlapping ranges, one of them open", () => {
  test("no run-out is promised for a week that may renew first", () => {
    const { now, read } = openOverlap();
    expect(view(read, now).sub).toBe(
      "That is planned. The week is used up not before today at 4:49 AM; which of the two comes first can't be told. At the slow pace the week renews first; if it is used up, nothing can work until it renews Tuesday at 2:00 AM."
    );
  });
});

describe("overlapping ranges while a reset is due", () => {
  test("that it is due is still said", () => {
    const { now, read } = rangeFixtures["ranges-overlap"];
    const reset = { ...fixtures.resetnow.read.reset };
    expect(view({ ...read, reset }, now).sub).toStartWith("That is planned. The reset is due now.");
  });
});

test("the 5-hour window's renewal is written in the short form", () => {
  const { now, read } = fixtures.paused;
  const window = p.range(at(2, 15), at(2, 15, 30));
  const levels = read.levels.map((item) =>
    item.level === "five-hour" && item.state === "read" ? { ...item, emptyAt: window } : item
  );
  const sub = view({ ...read, verdict: p.onPlan(39, 39), levels }, now).sub;
  expect(sub).toContain("Work pauses until it renews 4:10 PM.");
});

test("above the share, nothing is said about a part of the share staying unused", () => {
  const { now, read } = rangeFixtures["noon-day-over"];
  const pace = view(read, now).rows.find((row) => row.label === "Pace")?.line.detail ?? "";
  expect(pace).toContain("7.5% of the week left");
  expect(pace).not.toContain("stays unused");
});
