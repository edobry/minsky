import { describe, expect, test } from "bun:test";
import { NEEDS_WORDS, RESET_WORDS, checkPaceRead } from "./conductor-plan";
import { planIsSet } from "./conductor-plan-facts";
import {
  frameFor,
  keptTextBox,
  pictureOf,
  placeLabels,
  type Picture,
} from "./conductor-plan-picture";
import { planView, type PlanView } from "./conductor-plan-words";
import { edgeFixtures, type EdgeName } from "./conductor-plan.edge.fixtures";
import { fixtureParts } from "./conductor-plan.fixtures";
import { fixtures } from "./conductor-plan.states.fixtures";

const UTC = "UTC";
const { at } = fixtureParts;
const TOO_FEW = "too few readings yet";
const RUN_OUT_UNKNOWN = `run-out unknown: ${TOO_FEW}`;
const NAMES = Object.keys(edgeFixtures) as EdgeName[];
const OPEN_RESET: EdgeName = "open-range-reset";
const PAUSED_OPEN: EdgeName = "paused-open-limit";
const viewOf = (name: EdgeName): PlanView => {
  const { now, read } = edgeFixtures[name];
  return planView({ state: "read", read }, { now, timeZone: UTC });
};
const drawn = (name: EdgeName): Extract<Picture, { state: "drawn" }> => {
  const { now, read } = edgeFixtures[name];
  const picture = pictureOf(read, { now, timeZone: UTC });
  if (picture.state !== "drawn") throw new Error("no picture");
  return picture;
};
const row = (view: PlanView, label: string) => {
  const found = view.rows.find((item) => item.label === label);
  if (!found) throw new Error(`no ${label} row`);
  return found.line;
};
const level = (view: PlanView, name: string) =>
  view.levels.find((item) => item.name === name)?.text ?? "";

test.each(NAMES)("%s passes the checking function as it stands", (name) => {
  expect(checkPaceRead(edgeFixtures[name].read).state).toBe("read");
});

describe("just after a reset: pace unknown, no 5-hour level", () => {
  const view = viewOf("after-reset");
  test("the verdict line itself says the run-out is unknown, and the next gives the reason", () => {
    expect(view.verdict).toBe("On plan. Run-out unknown.");
    expect(view.sub).toBe(`Which level runs out first is unknown: ${TOO_FEW}.`);
    expect(view.tone).toBe("calm");
  });
  test("the pace is unknown with its reason", () => {
    // Updating test expectation: the text was `Unknown: ${TOO_FEW}.` while the fixture's plan
    // carried no `pacePerHourNow`. The read sends one for every plan with a line, so the fixture
    // now does, and the plan's pace stands beside the measured pace, which is unknown here.
    expect(row(view, "Pace").text).toBe(
      `Unknown: ${TOO_FEW}. The plan's pace is 7.2% of the week an hour.`
    );
    expect(row(view, "Pace").detail).toBe(
      `The shared week is 18% used; when it is used up is unknown: ${TOO_FEW}.`
    );
  });
  test("each level says so, and the level the read does not hold is unknown too", () => {
    expect(level(view, "Shared week")).toBe(`18% used · renews Tue 2:00 AM · ${RUN_OUT_UNKNOWN}`);
    expect(level(view, "Fable's week")).toContain(RUN_OUT_UNKNOWN);
    expect(level(view, "5-hour window")).toBe("unknown: not in the read");
  });
  test("a 5-hour level the read marks unknown shows the read's reason", () => {
    const { now, read } = edgeFixtures["after-reset"];
    const levels = [
      ...read.levels,
      { level: "five-hour" as const, state: "unknown" as const, reason: "no-readings" },
    ];
    const marked = planView({ state: "read", read: { ...read, levels } }, { now, timeZone: UTC });
    expect(level(marked, "5-hour window")).toBe("unknown: no readings");
  });
  test("the picture draws what was measured and no pace", () => {
    const picture = drawn("after-reset");
    expect(picture.band).toBeNull();
    expect(picture.labels.map((label) => label.lines[0])).toEqual(["reset used"]);
  });
});

describe("a fresh level whose forecast is unknown, under a plan with a daily share", () => {
  const view = viewOf("unknown-forecast");
  test("the plan's pace still stands beside the unknown pace", () => {
    expect(row(view, "Pace").text).toBe(
      `Unknown: ${TOO_FEW}. The plan's pace is 0.6% of the week an hour.`
    );
    expect(level(view, "Shared week")).toBe(`34% used · renews Tue 2:00 AM · ${RUN_OUT_UNKNOWN}`);
  });
  test("the reset says what it could not learn: valid until, and when to use it", () => {
    expect(row(view, "Reset").text).toBe(
      `1 left, valid until unknown: not recorded. Not yet. When to use it is unknown: ${TOO_FEW}.`
    );
  });
  test("the working row says that who set it is unknown", () => {
    expect(row(view, "Working").detail).toBe(
      "Who the plan lets work; who set that is unknown: not recorded. The page does not check who is running."
    );
  });
  test("a level that does not fill before it renews is not called unknown", () => {
    const { now, read } = fixtures.paused;
    const paused = planView({ state: "read", read }, { now, timeZone: UTC });
    expect(`${paused.sub} ${paused.levels.map((item) => item.text).join(" ")}`).not.toContain(
      "unknown"
    );
  });
});

describe("a forecast with an open end", () => {
  const view = viewOf("open-range");
  const NOT_BEFORE = "not before Sat 3:00 PM";
  test("the verdict gives the earliest time as not before, never a time of its own", () => {
    expect(view.verdict).toBe("On plan. The week is used up not before Saturday at 3:00 PM.");
    // Updating test expectation: the point no longer says whether its range is wide; every closed range is said as a range.
    expect(view.point).toMatchObject({ kind: "runs-out", at: at(4, 15), open: true });
  });
  test("the next sentence says the slow pace does not get there", () => {
    expect(view.sub).toBe(
      "That is planned. At the slow pace the week renews first; if it is used up, nothing can work until it renews Tuesday at 2:00 AM."
    );
  });
  test("the pace row, the levels and the picture's label say the same", () => {
    expect(row(view, "Pace").detail).toContain(`used up ${NOT_BEFORE}.`);
    expect(level(view, "Shared week")).toContain(`runs out first: used up ${NOT_BEFORE}`);
    const label = drawn("open-range").labels.find((item) => item.at === view.point?.at);
    expect(label).toEqual({ at: at(4, 15), percent: 100, lines: ["week used up", NOT_BEFORE] });
  });
  test("nothing on the page states a middle or a latest time for it", () => {
    const all = [view.verdict, view.sub, ...view.rows.map((item) => item.line.detail ?? "")];
    expect(all.join(" ")).not.toMatch(/between .* and|about (Sun|Mon)/);
  });
});

describe("an open end while a reset is still to use", () => {
  const view = viewOf(OPEN_RESET);
  const picture = drawn(OPEN_RESET);
  const { now } = edgeFixtures[OPEN_RESET];
  test("the band has no slow edge, as the text says the slow pace does not get there", () => {
    expect(view.sub).toContain("At the slow pace the week renews first");
    expect(picture.band?.slow).toEqual([[now, 34]]);
    const fast = picture.band?.fast ?? [];
    expect(fast.map(([time]) => time)).toEqual([now, at(4, 15), at(4, 15), at(5, 20)]);
    expect(fast.at(-1)).toEqual([at(5, 20), 100]);
  });
  test("the reset is labelled at its earliest time, as the Reset row words it", () => {
    const RESET_NOT_BEFORE = "not before Sat 3:00 PM";
    expect(row(view, "Reset").text).toContain(RESET_NOT_BEFORE);
    expect(picture.labels).toEqual([
      { at: at(5, 20), percent: 100, lines: ["week used up", "not before Sun 8:00 PM"] },
      { at: at(4, 15), percent: 10.5, lines: ["reset", RESET_NOT_BEFORE] },
    ]);
  });
});

describe("paused, and today's limit has an open end", () => {
  const picture = drawn(PAUSED_OPEN);
  const { now, read } = edgeFixtures[PAUSED_OPEN];
  const until = read.verdict.value === "paused-by-five-hour-window" ? read.verdict.until : 0;
  test("the fast edge reaches the limit; the slow one ends with the pause", () => {
    expect(picture.band?.fast).toEqual([
      [now, 39],
      [until, 39],
      [at(2, 22, 30), 45],
    ]);
    expect(picture.band?.slow).toEqual([
      [now, 39],
      [until, 39],
    ]);
  });
  test("the limit is labelled at its earliest time as not before, never at a middle", () => {
    const label = picture.labels.find((item) => item.lines[0] === "today's limit");
    expect(label).toEqual({
      at: at(2, 22, 30),
      percent: 45,
      lines: ["today's limit", "not before 10:30 PM"],
    });
    expect(row(viewOf(PAUSED_OPEN), "Pace").detail).toContain(
      "today's limit is reached not before 10:30 PM."
    );
  });
  test("a closed range keeps its middle and both edges", () => {
    const closed = pictureOf(fixtures.paused.read, { now: fixtures.paused.now, timeZone: UTC });
    if (closed.state !== "drawn") throw new Error("no picture");
    expect(closed.band?.slow.at(-1)).toEqual([at(2, 23, 30), 45]);
    expect(closed.labels.find((item) => item.lines[0] === "today's limit")?.at).toBe(at(2, 23));
  });
});

describe("a reset used before the week that is drawn", () => {
  test("it is neither drawn nor labelled, and does not hide the reset still to come", () => {
    const { now, read } = edgeFixtures[OPEN_RESET];
    const earlier = {
      type: "reset-use" as const,
      at: at(-3, 5),
      attributed: true,
      clears: { known: true as const, value: "fable" as const },
      sharedBefore: 70,
      sharedAfter: 30,
      fableBefore: 100,
      fableAfter: 0,
      expectedPointsBack: { known: true as const, value: 40 },
      observedPointsBack: 40,
    };
    const withEarlier = pictureOf({ ...read, events: [earlier] }, { now, timeZone: UTC });
    expect(withEarlier).toEqual(drawn(OPEN_RESET));
  });
});

describe("a plan with a kept share that runs out", () => {
  const picture = drawn("ahead-kept-share");
  test("the run-out is labelled at 100%, where the kept share's words are", () => {
    expect(picture.keptAbove).toBe(85);
    expect(picture.labels[0]).toEqual({
      at: at(5, 12),
      percent: 100,
      // Updating test expectation: a forecast time is now said as the range the read gave, not "about" its middle.
      lines: ["week used up", "Sun 10 AM to 2 PM"],
    });
  });
  test.each([288, 320, 358, 620])("at %i px no label covers the kept share's words", (width) => {
    const frame = frameFor(width);
    const kept = keptTextBox(picture, frame);
    expect(kept).not.toBeNull();
    if (!kept) return;
    expect(kept.left).toBeGreaterThanOrEqual(frame.left);
    expect(kept.left + kept.width).toBeLessThanOrEqual(frame.width);
    const boxes = placeLabels(picture, frame);
    expect(boxes).toHaveLength(picture.labels.length);
    for (const box of boxes) {
      const apart =
        box.left + box.width <= kept.left ||
        kept.left + kept.width <= box.left ||
        box.top + box.height <= kept.top ||
        kept.top + kept.height <= box.top;
      expect(apart).toBe(true);
      expect(box.left).toBeGreaterThanOrEqual(0);
      expect(box.left + box.width).toBeLessThanOrEqual(frame.width);
    }
  });
  test("a plan that keeps no share has no such words", () => {
    const { now, read } = fixtures.tonight;
    const none = pictureOf(read, { now, timeZone: UTC });
    expect(none.state === "drawn" && keptTextBox(none, frameFor(320))).toBeNull();
  });
});

describe("Fable ends first under a plan with a daily share", () => {
  const pace = row(viewOf("fable-first-share"), "Pace").text;
  test("the row gives Fable's pace, the shared week's pace and the plan's pace", () => {
    expect(pace.startsWith("Fable: ")).toBe(true);
    expect(pace).toContain(
      "The shared week: 0.3% of the week an hour over the last hour, 0.3% an hour today."
    );
    expect(pace.endsWith("The plan's pace is 0.6% of the week an hour.")).toBe(true);
  });
});

describe("a verdict that is unknown though the readings are fresh", () => {
  const view = viewOf("unknown-not-old");
  test("it is can't tell with the reason and the time of the last reading", () => {
    expect(view.verdict).toBe("Can't tell.");
    expect(view.tone).toBe("cant-tell");
    expect(view.sub).toBe(
      "Usage can't be judged: the usage history can't be read. It was last read 11:40 PM."
    );
  });
  test("the readings are not called old", () => {
    expect(view.stamp).toEqual({ text: "Usage read 11:40 PM", old: false });
    expect(level(view, "Shared week")).not.toContain("now unknown");
    expect(row(view, "Pace").dim).toBe(false);
  });
});

describe("what the read's states mean is said in one place", () => {
  test("every state of the reset and every thing that can need the principal has its words", () => {
    expect(Object.keys(RESET_WORDS).sort()).toEqual(["missed", "not-yet", "now", "used"]);
    expect(Object.keys(NEEDS_WORDS).sort()).toEqual([
      "choose-plan",
      "plan-ended",
      "press-reset",
      "reset-looks-used",
    ]);
  });
  test("one rule says whether a plan is set, for the view and for the calculators' heading", () => {
    expect(planIsSet(fixtures.noplan.read)).toBe(false);
    expect(planIsSet(fixtures.behind.read)).toBe(true);
    for (const name of ["noplan", "behind"] as const) {
      const { now, read } = fixtures[name];
      const view = planView({ state: "read", read }, { now, timeZone: UTC });
      expect(view.planIsSet).toBe(planIsSet(read));
    }
  });
});
