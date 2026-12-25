import { describe, expect, test } from "bun:test";
import { checkPaceRead, type PaceRead, type When } from "./conductor-plan";
import { planView } from "./conductor-plan-words";
import { fixtureParts as p } from "./conductor-plan.fixtures";
import { rangeFixtures } from "./conductor-plan.ranges.fixtures";
import { fixtures } from "./conductor-plan.states.fixtures";

const { at, RENEWS } = p;
const BEFORE = rangeFixtures["full-before-target"];
const view = (read: PaceRead, now: number) =>
  planView({ state: "read", read }, { now, timeZone: "UTC" });

/** A reading with the shared week's time of running out replaced, in the level and the forecast. */
function withWeekEnd(read: PaceRead, emptyAt: When): PaceRead {
  const levels = read.levels.map((item) =>
    item.level === "shared-week" && item.state === "read" ? { ...item, emptyAt } : item
  );
  const scenario = p.scenario(emptyAt);
  const measured = { ...read.forecast.measured, withoutReset: scenario, withReset: scenario };
  return { ...read, levels, forecast: { ...read.forecast, measured } };
}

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
    // Fable's own range is closed and after its target, so its gap is said even though the
    // other week's range is open. Was "That is planned." before the gap was said in overlaps.
    expect(view(read, now).sub).toBe(
      "The plan sets that for 12:30 AM; at this pace it comes 4 h to 9 h 23 min later. The week is used up not before today at 4:49 AM; which of the two comes first can't be told. At the slow pace the week renews first; if it is used up, nothing can work until it renews Tuesday at 2:00 AM."
    );
  });
});

describe("a run-out that the plan aims at, against the plan's time", () => {
  const AFTER = "After that nothing can work until the week renews Tuesday at 2:00 AM.";
  const NUMBERS = "83% of the week is used; the plan expects 71% by now.";
  const sentences = (intent: string) => `${intent} ${AFTER} ${NUMBERS}`;
  const subOf = (read: PaceRead) => view(read, BEFORE.now).sub;
  const PLANNED = "That is planned.";
  // Was "That is planned."; a time inside a closed range is now said (mt#6410).
  const INSIDE = "The plan sets that for 12:00 PM, inside these times.";

  test("a range wholly before the time says how much earlier", () => {
    expect(subOf(BEFORE.read)).toBe(
      sentences(
        "The plan sets that for 12:00 PM; at this pace it comes 1 h 56 min to 2 h 52 min earlier."
      )
    );
  });

  test("a range wholly after the time says how much later", () => {
    expect(subOf(rangeFixtures["full-after-target"].read)).toBe(
      sentences("The plan sets that for 12:00 PM; at this pace it comes 1 h 10 min to 2 h later.")
    );
  });

  test("a range around the time says that the time is inside it", () => {
    expect(subOf(rangeFixtures["full-around-target"].read)).toBe(sentences(INSIDE));
  });

  test("a range that ends in the minute of the time is not called earlier", () => {
    const { read } = BEFORE;
    const emptyAt = p.range(at(2, 9, 8), at(2, 12) + 20_000);
    expect(subOf(withWeekEnd(read, emptyAt))).toBe(sentences(INSIDE));
  });

  test("a target seconds before the range in the same displayed minute stays planned", () => {
    const noon = at(2, 12);
    const emptyAt = p.range(noon + 5_000, at(2, 13));
    expect(subOf(withWeekEnd(BEFORE.read, emptyAt))).toBe(sentences(PLANNED));
  });

  test("a target seconds after the range in the same displayed minute stays planned", () => {
    const { read } = BEFORE;
    if (!("targets" in read.plan)) throw new Error("fixture");
    const noon = at(2, 12);
    const targets = [{ level: "shared-week" as const, percent: 100, at: noon + 45_000 }];
    const emptyAt = p.range(at(2, 11), noon + 5_000);
    const reading = withWeekEnd({ ...read, plan: { ...read.plan, targets } }, emptyAt);
    expect(subOf(reading)).toBe(sentences(PLANNED));
  });

  test("a gap that both ends give alike is said once", () => {
    const { read } = BEFORE;
    const emptyAt = p.range(at(2, 10), at(2, 10) + 20_000);
    expect(subOf(withWeekEnd(read, emptyAt))).toContain("at this pace it comes 2 h earlier.");
  });

  test("a time on another day carries its weekday", () => {
    const { read } = BEFORE;
    if (!("targets" in read.plan)) throw new Error("fixture");
    const targets = [{ level: "shared-week" as const, percent: 100, at: at(3, 12) }];
    expect(subOf({ ...read, plan: { ...read.plan, targets } })).toStartWith(
      "The plan sets that for Fri 12:00 PM; at this pace it comes 1 d 1 h to 1 d 2 h earlier."
    );
  });

  test("an open range says only that it is planned", () => {
    expect(subOf(rangeFixtures["full-open-range"].read)).toStartWith(`${PLANNED} At the slow`);
  });

  test("a week already used up says only that it is planned", () => {
    const { read } = BEFORE;
    expect(subOf(withWeekEnd(read, { state: "reached" }))).toStartWith(`${PLANNED} `);
  });

  test("a week already used up with a reset still pending says no gap", () => {
    const { read } = BEFORE;
    // The forecast with the reset still has the week running out later; the level is at its end.
    const levels = withWeekEnd(read, { state: "reached" }).levels;
    const reset = { ...fixtures.resetnow.read.reset };
    expect(subOf({ ...read, levels, reset })).toStartWith(`${PLANNED} `);
  });

  test("with two full targets for the level, neither is compared", () => {
    const { read } = BEFORE;
    if (!("targets" in read.plan)) throw new Error("fixture");
    const targets = [2, 3].map((day) => ({
      level: "shared-week" as const,
      percent: 100,
      at: at(day, 12),
    }));
    expect(subOf({ ...read, plan: { ...read.plan, targets } })).toStartWith(`${PLANNED} `);
  });

  test("a target without a time leaves the plan unread, so no order is said", () => {
    const { read } = BEFORE;
    if (!("targets" in read.plan)) throw new Error("fixture");
    const plan = { ...read.plan, targets: [{ level: "shared-week", percent: 100 }] };
    const checked = checkPaceRead({ ...read, plan });
    if (checked.state !== "read") throw new Error("fixture");
    expect(subOf(checked.read)).toStartWith("Whether the plan sets that is unknown");
  });
});

describe("a run-out the plan aims at, when the two weeks' ranges overlap", () => {
  const BOTH = (when: string) =>
    `Fable runs out ${when}: both run out in these times, and which comes first can't be told. After the week is used up, nothing can work until it renews Tuesday at 2:00 AM.`;
  const NUMBERS = "83% of the week is used; the plan expects 71% by now.";
  const subOf = (read: PaceRead) => view(read, BEFORE.now).sub;
  const before = rangeFixtures["overlap-before-target"].read;

  test("a range wholly before the time says how much earlier, with the overlap text kept", () => {
    expect(subOf(before)).toBe(
      `The plan sets that for 12:00 PM; at this pace it comes 1 h 56 min to 2 h 52 min earlier. ${BOTH("today between 9:40 AM and 11:40 AM")} ${NUMBERS}`
    );
  });

  test("a range around the time says that the time is inside it", () => {
    // Was "That is planned."; a time inside a closed range is now said (mt#6410).
    expect(subOf(rangeFixtures["overlap-around-target"].read)).toBe(
      `The plan sets that for 12:00 PM, inside these times. ${BOTH("today between 10:40 AM and 1:20 PM")} ${NUMBERS}`
    );
  });

  test("an open range of the named level says only that it is planned", () => {
    expect(subOf(rangeFixtures["overlap-open-range"].read)).toStartWith(
      "That is planned. Fable runs out today between 9:40 AM and 11:40 AM; which of the two"
    );
  });

  test("a target on the other level only is not compared", () => {
    if (!("targets" in before.plan)) throw new Error("fixture");
    const targets = [{ level: "fable-week" as const, percent: 100, at: at(2, 12) }];
    expect(subOf({ ...before, plan: { ...before.plan, targets } })).toStartWith(
      "The plan does not set that. Fable runs out"
    );
  });
});

describe("who works, when the roster is not part of the plan", () => {
  const working = (read: PaceRead) =>
    view(read, BEFORE.now).rows.find((row) => row.label === "Working")?.line.text;

  test("with a plan in force, the line says that the plan does not say", () => {
    expect(working(BEFORE.read)).toBe("The plan does not say who works.");
  });

  test("with no plan, the line says that no plan does", () => {
    const { read } = BEFORE;
    expect(working({ ...read, plan: { state: "none" } })).toBe("No plan says who works.");
  });

  test("with an ended plan, the line says that no plan does", () => {
    const { read } = BEFORE;
    if (!("targets" in read.plan)) throw new Error("fixture");
    expect(working({ ...read, plan: { ...read.plan, state: "ended" } })).toBe(
      "No plan says who works."
    );
  });
});

describe("overlapping ranges while a reset is due", () => {
  test("that it is due is still said", () => {
    const { now, read } = rangeFixtures["ranges-overlap"];
    const reset = { ...fixtures.resetnow.read.reset };
    // The first sentence was "That is planned." before the gap was said in overlaps.
    expect(view({ ...read, reset }, now).sub).toStartWith(
      "The plan sets that for 12:30 AM; at this pace it comes 4 h to 9 h 23 min later. The reset is due now."
    );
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
