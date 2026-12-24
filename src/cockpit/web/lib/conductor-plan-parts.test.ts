import { describe, expect, test } from "bun:test";
import { UNREAD, checkPaceRead, type PaceRead, type ReadPart } from "./conductor-plan";
import { pictureOf } from "./conductor-plan-picture";
import { planView, type PlanView } from "./conductor-plan-words";
import { partFixtures, type PartFixtureName } from "./conductor-plan.parts.fixtures";
import { fixtures } from "./conductor-plan.states.fixtures";

const UTC = "UTC";
const NOT_KNOWN = "this page does not know this part of the read";
const UNKNOWN_LINE = `Unknown: ${NOT_KNOWN}.`;
const overTheWire = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

function readOf(name: PartFixtureName): { read: PaceRead; view: PlanView } {
  const { now, read: body } = partFixtures[name];
  const reading = checkPaceRead(overTheWire(body));
  if (reading.state !== "read") throw new Error(`${name} was not taken as a reading`);
  return { read: reading.read, view: planView(reading, { now, timeZone: UTC }) };
}
const rowOf = (view: PlanView, label: string) => {
  const found = view.rows.find((item) => item.label === label);
  if (!found) throw new Error(`no ${label} row`);
  return found.line;
};
/** What a reader sees first in each place of the view. */
const shown = (view: PlanView): Record<string, string> => ({
  verdict: view.verdict,
  You: view.you.text,
  ...Object.fromEntries(view.rows.map((item) => [item.label, item.line.text])),
  ...Object.fromEntries(view.levels.map((item) => [item.name, item.text])),
  plans: view.plans.map((item) => item.name).join(", ") || view.plansNote,
});
const whole = shown(
  planView(
    { state: "read", read: fixtures.behind.read },
    { now: fixtures.behind.now, timeZone: UTC }
  )
);

const SHARED = "Shared week";
const FABLE = "Fable's week";
const WINDOW = "5-hour window";
const VERDICT = "verdict";
const PACE = "Pace";

type Case = {
  name: PartFixtureName;
  part: ReadPart;
  /** The places whose first words change; every other place must read as in the whole reading. */
  changes: string[];
  line: (view: PlanView) => string | null;
  says: string;
};
const paceDetail = (view: PlanView) => rowOf(view, PACE).detail;
const CASES: Case[] = [
  {
    name: "unseen-plan",
    part: "plan",
    // The plan's pace stands in the Pace row, so that row loses it too.
    changes: ["Plan", PACE],
    line: (view) => rowOf(view, "Plan").text,
    says: UNKNOWN_LINE,
  },
  {
    name: "unseen-verdict",
    part: "verdict",
    changes: [VERDICT],
    line: (view) => view.sub,
    says: `The verdict can't be read: ${NOT_KNOWN}. Usage was last read 3:05 PM.`,
  },
  {
    name: "unseen-levels",
    part: "levels",
    changes: [VERDICT, PACE, SHARED, FABLE, WINDOW],
    line: (view) => view.levels.map((item) => item.text).join(" | "),
    says: Array(3).fill(`unknown: ${NOT_KNOWN}`).join(" | "),
  },
  {
    name: "unseen-level",
    part: "levels",
    changes: [FABLE],
    line: (view) => view.levels[1]?.text ?? null,
    says: `unknown: ${NOT_KNOWN}`,
  },
  {
    name: "unseen-today",
    part: "today",
    changes: [],
    line: paceDetail,
    says: `Today's share is unknown: ${NOT_KNOWN}.`,
  },
  {
    name: "unseen-course",
    part: "course",
    // Without the plan's course the page cannot say what the week renews with.
    changes: [VERDICT],
    line: (view) => rowOf(view, "Plan").detail,
    says: `The plan's course is unknown: ${NOT_KNOWN}.`,
  },
  {
    name: "unseen-forecast",
    part: "forecast",
    changes: [],
    line: paceDetail,
    says: `The forecast is unknown: ${NOT_KNOWN}.`,
  },
  {
    name: "unseen-reset",
    part: "reset",
    changes: ["Reset"],
    line: (view) => rowOf(view, "Reset").text,
    says: UNKNOWN_LINE,
  },
  {
    name: "unseen-roster",
    part: "roster",
    changes: ["Working"],
    line: (view) => rowOf(view, "Working").text,
    says: UNKNOWN_LINE,
  },
  {
    name: "unseen-needs",
    part: "needsPrincipal",
    changes: ["You"],
    line: (view) => view.you.text,
    says: `Can't tell whether anything needs you: ${NOT_KNOWN}.`,
  },
  {
    name: "unseen-plans",
    part: "recentPlans",
    changes: ["plans"],
    line: (view) => view.plansNote,
    says: UNKNOWN_LINE,
  },
  {
    name: "unseen-events",
    part: "events",
    changes: [],
    line: (view) => rowOf(view, "Reset").detail,
    says: `Some events of the week are unknown: ${NOT_KNOWN}.`,
  },
  {
    name: "unseen-ends-first",
    part: "endsFirst",
    changes: [],
    line: paceDetail,
    says: `Which level runs out first is unknown: ${NOT_KNOWN}.`,
  },
  {
    name: "unseen-behind-plan",
    part: "behindPlan",
    changes: [VERDICT],
    line: paceDetail,
    says: `What would go unused is unknown: ${NOT_KNOWN}.`,
  },
  {
    name: "unseen-series",
    part: "series",
    changes: [],
    line: paceDetail,
    says: `Some readings of the week are unknown: ${NOT_KNOWN}.`,
  },
];

describe("an answer with one part this page does not know", () => {
  test.each(CASES)("$name: that part is unknown in its own line", ({ name, part, line, says }) => {
    const { read, view } = readOf(name);
    expect(read.unread).toEqual([part]);
    expect(line(view)).toContain(says);
  });

  test.each(CASES)("$name: every other place reads as it does without it", ({ name, changes }) => {
    const places = shown(readOf(name).view);
    const kept = Object.keys(whole).filter((place) => !changes.includes(place));
    // At least two rows keep their values, whichever part it is.
    const rowsKept = kept.filter((place) => ["Plan", PACE, "Reset", "Working"].includes(place));
    expect(rowsKept.length).toBeGreaterThanOrEqual(2);
    for (const place of kept) {
      expect(`${place}: ${places[place]}`).toBe(`${place}: ${whole[place]}`);
    }
    for (const place of changes) expect(places[place]).not.toBe(whole[place]);
  });

  test.each(CASES)("$name: the picture is still worked out, and nothing throws", ({ name }) => {
    const { now } = partFixtures[name];
    expect(pictureOf(readOf(name).read, { now, timeZone: UTC }).state).toBe("drawn");
  });
});

describe("a verdict this page does not know", () => {
  const { read, view } = readOf("unseen-verdict");
  test("the verdict is can't tell, in the warning tone, and no plan is taken as missing", () => {
    expect(read.verdict).toEqual({ value: "unknown", reason: UNREAD });
    expect(view.verdict).toBe("Can't tell.");
    expect(view.tone).toBe("cant-tell");
    expect(view.planIsSet).toBe(true);
  });
  test("the readings are not called old", () => {
    expect(view.stamp).toEqual({ text: "Usage read 3:05 PM", old: false });
  });
});

describe("a level this page does not know", () => {
  test("it is unknown by its own name, and no 0 stands in for it", () => {
    const { read, view } = readOf("unseen-level");
    expect(read.levels[1]).toEqual({ level: "fable-week", state: "unknown", reason: UNREAD });
    expect(view.levels.map((item) => item.text).join(" ")).not.toMatch(/\b0%/);
  });
  test("a list that is no list makes all three unknown", () => {
    const { read } = readOf("unseen-levels");
    expect(read.levels.map((item) => item.state)).toEqual(["unknown", "unknown", "unknown"]);
  });
});

describe("parts with no unknown of their own in the read", () => {
  test("a plan this page does not know is not taken as no plan", () => {
    const { read, view } = readOf("unseen-plan");
    expect(read.plan).toEqual({ state: "unread" });
    expect(view.planIsSet).toBe(true);
    expect(rowOf(view, "Plan").text).not.toContain("None");
  });
  test("an unknown need is not shown as nothing needed, nor in the colour of a need", () => {
    const { read, view } = readOf("unseen-needs");
    expect(read.needsPrincipal).toEqual({ state: "unread" });
    expect(view.you.text).not.toContain("Nothing needs you");
    expect(view.you.need).toBe(false);
  });
  test("items that check are kept beside one that does not", () => {
    expect(readOf("unseen-series").read.series).toHaveLength(fixtures.behind.read.series.length);
    expect(readOf("unseen-events").read.events).toEqual([]);
  });
});

describe("an answer in which most parts are not known", () => {
  const { read, view } = readOf("unseen-all-but-levels");
  test("the levels still show, and the verdict is can't tell", () => {
    expect(read.unread).toHaveLength(13);
    expect(view.verdict).toBe("Can't tell.");
    expect(view.levels.map((item) => item.text)).toEqual([
      "34% used · renews Tue 2:00 AM",
      "47% used · renews Tue 2:00 AM",
      "12% used · renews 6:20 PM",
    ]);
  });
  test("each row says unknown, and none shows a number it did not read", () => {
    for (const label of ["Plan", "Reset", "Working"]) {
      expect(rowOf(view, label).text).toBe(UNKNOWN_LINE);
    }
    expect(view.plansNote).toBe(UNKNOWN_LINE);
  });
  test("parts that share a row are named in one sentence, with the reason said once", () => {
    expect(rowOf(view, PACE).detail).toBe(
      "The shared week is 34% used. Today's share, the forecast, what would go unused, which level runs out first and some readings of the week are unknown: this page does not know these parts of the read."
    );
    expect(rowOf(view, "Reset").detail).toBe(`Some events of the week are unknown: ${NOT_KNOWN}.`);
  });
});
