import { describe, expect, test } from "bun:test";
import { checkPaceRead, type PaceRead } from "./conductor-plan";
import { frameFor, pictureOf, placeLabels } from "./conductor-plan-picture";
import { planView, type PlanView } from "./conductor-plan-words";
import { fixtureParts as p } from "./conductor-plan.fixtures";
import { rangeFixtures, type RangeName } from "./conductor-plan.ranges.fixtures";
import { fixtures } from "./conductor-plan.states.fixtures";

const { at } = p;
const UTC = "UTC";
const NAMES = Object.keys(rangeFixtures) as RangeName[];
const viewRead = (read: PaceRead, now: number): PlanView =>
  planView({ state: "read", read }, { now, timeZone: UTC });
const viewOf = (name: RangeName) => viewRead(rangeFixtures[name].read, rangeFixtures[name].now);
const labelsOf = (name: RangeName) => {
  const { now, read } = rangeFixtures[name];
  const picture = pictureOf(read, { now, timeZone: UTC });
  if (picture.state !== "drawn") throw new Error("no picture");
  return picture.labels.map((label) => label.lines);
};
const row = (view: PlanView, label: string) => {
  const found = view.rows.find((item) => item.label === label);
  if (!found) throw new Error(`no ${label} row`);
  return [found.line.text, found.line.detail].filter(Boolean).join(" ");
};
const level = (view: PlanView, name: string) =>
  view.levels.find((item) => item.name === name)?.text ?? "";
const everything = (view: PlanView) =>
  [view.verdict, view.sub, ...view.levels.map((item) => item.text)].join(" ");
/** The fixture with one level's time of running out replaced. */
const withEnd = (name: RangeName, id: string, emptyAt: ReturnType<typeof p.range>) => {
  const { read } = rangeFixtures[name];
  const levels = read.levels.map((item) =>
    item.level === id && item.state === "read" ? { ...item, emptyAt } : item
  );
  return { ...read, levels };
};

test.each(NAMES)("%s passes the checking function as it stands", (name) => {
  expect(checkPaceRead(rangeFixtures[name].read).state).toBe("read");
});

describe("the two weeks' ranges overlap", () => {
  const view = viewOf("ranges-overlap");
  test("the verdict and the level lines say ranges, never a middle", () => {
    expect(view.verdict).toBe("On plan. Fable runs out today between 4:30 AM and 9:53 AM.");
    expect(level(view, "Fable's week")).toContain("empty between 4:30 AM and 9:53 AM");
    expect(level(view, "Shared week")).toContain("used up between 4:49 AM and 8:35 AM");
    expect(everything(view)).not.toMatch(/about \d{1,2}:\d\d/);
  });
  test("no order is claimed, and what follows the shared week's end is said", () => {
    expect(everything(view)).not.toContain("runs out first");
    expect(view.sub).not.toContain("only other models");
    // Was "That is planned." before the gap to the plan's time was said in overlaps.
    expect(view.sub).toBe(
      "The plan sets that for 12:30 AM; at this pace it comes 4 h to 9 h 23 min later. The week is used up today between 4:49 AM and 8:35 AM: both run out in these times, and which comes first can't be told. After the week is used up, nothing can work until it renews Tuesday at 2:00 AM."
    );
  });
  test("the picture's labels say the same ranges", () => {
    expect(labelsOf("ranges-overlap")).toEqual([
      ["Fable runs out", "4:30 AM to 9:53 AM"],
      ["week used up", "4:49 AM to 8:35 AM"],
    ]);
  });
  test("the same holds when the read names the shared week first", () => {
    const { now, read } = rangeFixtures["ranges-overlap"];
    const other = viewRead({ ...read, endsFirst: { known: true, value: "shared-week" } }, now);
    expect(everything(other)).not.toContain("runs out first");
    expect(other.sub).toContain(
      "Fable runs out today between 4:30 AM and 9:53 AM: both run out in these times"
    );
  });
});

describe("the two weeks' ranges stand apart", () => {
  const view = viewOf("ranges-apart");
  test("the order is said, with ranges", () => {
    expect(view.verdict).toBe("On plan. Fable runs out today between 4:30 AM and 6:10 AM.");
    expect(level(view, "Fable's week")).toContain(
      "runs out first: empty between 4:30 AM and 6:10 AM"
    );
    // The plan aims at Fable's week by 12:30 AM, before the whole range: the sentence was "That is
    // planned." and now says how much later.
    expect(view.sub).toBe(
      "The plan sets that for 12:30 AM; at this pace it comes 4 h to 5 h 40 min later. After that only other models can work. The week is used up today between 8:05 AM and 11:35 AM; after that nothing can work until it renews Tuesday at 2:00 AM."
    );
  });
  test("a week whose own time is not known is given no place in an order", () => {
    const { now, read } = rangeFixtures["ranges-apart"];
    const unknown = p.notKnown("too-few-readings");
    const scenario = p.scenario(unknown);
    const measured = { ...read.forecast.measured, withoutReset: scenario, withReset: scenario };
    const changed = viewRead(
      {
        ...withEnd("ranges-apart", "shared-week", unknown as ReturnType<typeof p.range>),
        forecast: { ...read.forecast, measured },
      },
      now
    );
    expect(everything(changed)).not.toContain("runs out first");
    expect(changed.sub).not.toContain("only other models");
  });
});

test("a range within one shown minute stays one time", () => {
  const { now } = rangeFixtures["ranges-apart"];
  const one = p.range(at(2, 4, 32), at(2, 4, 32) + 20_000);
  expect(viewRead(withEnd("ranges-apart", "fable-week", one), now).verdict).toBe(
    "On plan. Fable runs out today about 4:32 AM."
  );
});

describe("a used reset the reset block does not mention", () => {
  const USE =
    "A reset was used Tuesday at 9:00 AM: shared week from 72% to 9% used, Fable's week from 88% to 2% used.";
  test("the Reset row keeps the read's reason and names the use", () => {
    expect(row(viewOf("used-reset-none"), "Reset")).toBe(`No reset: no reset recorded. ${USE}`);
  });
  test("the picture labels the same time", () => {
    expect(labelsOf("used-reset-none")).toContainEqual(["reset used", "Tue 9:00 AM"]);
  });
  test("a reset still to use names the use too", () => {
    const { now, read } = rangeFixtures["used-reset-none"];
    const { reset } = fixtures.behind.read;
    const text = row(viewRead({ ...read, reset }, now), "Reset");
    expect(text).toContain("1 left");
    expect(text).toContain(USE);
  });
  test("a use before the week drawn is not named", () => {
    const { now, read } = rangeFixtures["used-reset-none"];
    const events = read.events.map((event) => ({ ...event, at: at(-3, 5) }));
    expect(row(viewRead({ ...read, events }, now), "Reset")).toBe("No reset: no reset recorded.");
  });
});

describe("what the plan aims at", () => {
  const view = (name: "behind" | "tonight") => viewRead(fixtures[name].read, fixtures[name].now);
  test("each target has its level, percent and time", () => {
    expect(row(view("behind"), "Plan")).toContain(
      "Aims at: the shared week 85% used by Sun 12:00 AM."
    );
    expect(row(view("tonight"), "Plan")).toContain(
      "Aims at: Fable's week 100% used by Thu 12:30 AM; the shared week 100% used by Thu 12:00 PM."
    );
  });
  test("a plan without targets says nothing there", () => {
    expect(row(viewOf("no-targets"), "Plan")).not.toContain("Aims at");
  });
});

describe("a day from noon to noon", () => {
  test("above the share: what is left, with no comparison and nothing called used up", () => {
    const text = row(viewOf("noon-day-over"), "Pace");
    expect(text).toContain(
      "7.5% of the week left for the day that ends Fri 12:00 PM: limit for that day 45%, now 34%."
    );
    expect(text).not.toContain("today");
    expect(text).not.toContain("used up");
    expect(text).not.toContain("12.4");
    expect(text).not.toContain("12%");
  });
  test("above the share with what is left unknown: unknown, with its reason", () => {
    const { now, read } = rangeFixtures["noon-day-over"];
    if (read.today.state !== "known") throw new Error("fixture");
    const leftPoints = { known: false as const, reason: "too-few-readings" };
    const changed = viewRead({ ...read, today: { ...read.today, leftPoints } }, now);
    expect(row(changed, "Pace")).toContain(
      "Left for the day that ends Fri 12:00 PM: unknown: too few readings yet."
    );
  });
  test("at or below the share: used and share, both with their unit", () => {
    const text = row(viewOf("noon-day-under"), "Pace");
    expect(text).toContain(
      "5% of the week used, of a share of 12% of the week for the day that ends Fri 12:00 PM: limit for that day 45%, now 34%. At this pace part of that share stays unused."
    );
    expect(text).not.toContain("today");
  });
});

describe("labels with ranges stay whole and apart", () => {
  test.each(NAMES.flatMap((name) => [288, 358, 620].map((width) => [name, width] as const)))(
    "%s at %i px",
    (name, width) => {
      const { now, read } = rangeFixtures[name];
      const picture = pictureOf(read, { now, timeZone: UTC });
      if (picture.state !== "drawn") throw new Error("no picture");
      const boxes = placeLabels(picture, frameFor(width));
      for (const [index, a] of boxes.entries()) {
        expect(a.left).toBeGreaterThanOrEqual(0);
        expect(a.left + a.width).toBeLessThanOrEqual(width);
        for (const b of boxes.slice(index + 1)) {
          const apart =
            a.left + a.width <= b.left ||
            b.left + b.width <= a.left ||
            a.top + a.height <= b.top ||
            b.top + b.height <= a.top;
          expect(apart).toBe(true);
        }
      }
    }
  );
});
