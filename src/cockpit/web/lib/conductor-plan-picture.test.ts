import { describe, expect, test } from "bun:test";
import { frameFor, pictureOf, placeLabels, valueAt, type Picture } from "./conductor-plan-picture";
import { planView } from "./conductor-plan-words";
import { clockTime, pictureTime } from "./conductor-plan-format";
import { at } from "./conductor-plan.fixtures";
import { fixtures, type FixtureName } from "./conductor-plan.states.fixtures";

const UTC = "UTC";
const NAMES = Object.keys(fixtures) as FixtureName[];
type Drawn = Extract<Picture, { state: "drawn" }>;
const drawn = (name: FixtureName, timeZone = UTC): Drawn => {
  const { now, read } = fixtures[name];
  const picture = pictureOf(read, { now, timeZone });
  if (picture.state !== "drawn") throw new Error(`${name} is not drawn`);
  return picture;
};
const falls = (line: readonly (readonly [number, number])[]) =>
  line.flatMap(([x, y], index) => {
    const next = line[index + 1];
    return next && next[0] === x && next[1] < y ? [[x, y, next[1]] as const] : [];
  });

describe("the picture of the week", () => {
  test("runs from the week's start to its renewal, with marks at calendar midnights", () => {
    const picture = drawn("tonight");
    expect([picture.from, picture.to]).toEqual([at(0, 2), at(7, 2)]);
    expect(picture.midnights).toEqual([1, 2, 3, 4, 5, 6, 7].map((day) => at(day, 0)));
    // Midnight where the reader is, not the week's renewal hour and not UTC midnight.
    expect(drawn("tonight", "America/New_York").midnights[0]).toBe(at(0, 5));
  });

  test("the measured line ends at the last reading", () => {
    const { now } = fixtures.tonight;
    expect(drawn("tonight").measured.at(-1)).toEqual([now, 61]);
  });

  test("a planned reset is a fall in the plan and in the band", () => {
    const picture = drawn("tonight");
    expect(falls(picture.plan ?? [])).toEqual([[at(2, 0, 30), 64, 15]]);
    expect(falls(picture.band?.fast ?? [])).toHaveLength(1);
    expect(falls(picture.band?.slow ?? [])).toHaveLength(1);
    // Updating test expectation: a forecast time is now said as the range the read gave, not "about" its middle.
    expect(picture.labels.map((label) => label.lines)).toEqual([
      ["Fable runs out", "Thu 12:10 AM to 12:30 AM"],
      // Updating test expectation: a forecast time is now said as the range the read gave, not "about" its middle.
      ["week used up", "Thu 11:30 AM to 1 PM"],
    ]);
  });

  test("a used reset is a fall in the measured line, with a label", () => {
    const picture = drawn("after");
    expect(falls(picture.measured)).toEqual([[at(2, 0, 24), 64, 18]]);
    // Updating test expectation: a forecast time is now said as the range the read gave, not "about" its middle.
    expect(picture.labels).toEqual([
      { at: at(2, 12, 30), percent: 100, lines: ["week used up", "11:55 AM to 1 PM"] },
      { at: at(2, 0, 24), percent: 18, lines: ["reset used", "12:24 AM"] },
    ]);
  });

  test("behind plan, the band ends at the renewal between the least and the most used", () => {
    const picture = drawn("behind");
    expect(picture.band?.fast.at(-1)).toEqual([at(7, 2), 72]);
    expect(picture.band?.slow.at(-1)).toEqual([at(7, 2), 60]);
    expect(picture.labels).toEqual([
      { at: at(7, 2), percent: 66, lines: ["about 66% used", "when it renews"] },
    ]);
  });

  test("the kept share is drawn only when the plan keeps one", () => {
    expect(drawn("behind").keptAbove).toBe(85);
    expect(drawn("tonight").keptAbove).toBeNull();
    expect(drawn("noplan").keptAbove).toBeNull();
  });

  test("an old reading has no band, and its last reading is labelled", () => {
    const picture = drawn("stale");
    expect(picture.band).toBeNull();
    expect(picture.old).toBe(true);
    expect(picture.labels).toEqual([
      { at: at(2, 10, 5), percent: 33, lines: ["last reading", "10:05 AM, 33%"] },
    ]);
  });

  test("the pause and today's limit are labelled while paused", () => {
    expect(drawn("paused").labels).toEqual([
      { at: at(2, 16, 10), percent: 39, lines: ["paused", "to 4:10 PM"] },
      // Updating test expectation: a forecast time is now said as the range the read gave, not "about" its middle.
      { at: at(2, 23, 0), percent: 45, lines: ["today's limit", "10:30 PM to 11:30 PM"] },
    ]);
  });

  test("with no plan there is no plan line, and the new week is the one drawn", () => {
    const picture = drawn("noplan");
    expect(picture.plan).toBeNull();
    expect([picture.from, picture.to]).toEqual([at(7, 2), at(14, 2)]);
    expect(picture.labels[0]?.lines).toEqual(["week used up", "Sat 5 AM to Mon 9 PM"]);
  });

  test("without a renewal time there is no picture, and the reason is given", () => {
    const { now, read } = fixtures.stale;
    const unknown = { level: "shared-week", state: "unknown", reason: "no-readings" } as const;
    const inputs = { ...read.forecast.inputs, renewsAt: { known: false, reason: "no-readings" } };
    const picture = pictureOf(
      {
        ...read,
        levels: [unknown, ...read.levels.slice(1)],
        forecast: { ...read.forecast, inputs: inputs as typeof read.forecast.inputs },
      },
      { now, timeZone: UTC }
    );
    expect(picture).toEqual({ state: "none", reason: "no-readings" });
  });

  test.each(NAMES)("%s has at most three labels, each with its weekday unless today", (name) => {
    const { now } = fixtures[name];
    const picture = drawn(name);
    expect(picture.labels.length).toBeLessThanOrEqual(3);
    const DAY = 86_400_000;
    const sameDay = (ms: number) => Math.floor(ms / DAY) === Math.floor(now / DAY);
    for (const label of picture.labels) {
      const dated = /\d (AM|PM)/.test(label.lines[1]);
      if (dated && !sameDay(label.at))
        expect(label.lines[1]).toMatch(/Mon|Tue|Wed|Thu|Fri|Sat|Sun/);
      if (sameDay(label.at)) expect(label.lines[1]).not.toMatch(/Mon|Tue|Wed|Thu|Fri|Sat|Sun/);
    }
  });
});

describe("text and picture agree", () => {
  test.each(NAMES)("%s: the limit for today is the plan's course value for today", (name) => {
    const { now, read } = fixtures[name];
    const view = planView({ state: "read", read }, { now, timeZone: UTC });
    const pace = view.rows.find((row) => row.label === "Pace")?.line.detail ?? "";
    const written = /limit for today (\d+(?:\.\d+)?)%/.exec(pace)?.[1];
    const hasShare = read.today.state === "known" && read.today.sharePoints.known;
    expect(written !== undefined).toBe(hasShare);
    if (written === undefined) return;
    const picture = drawn(name);
    expect(Number(written)).toBe(valueAt(picture.plan ?? [], now) ?? Number.NaN);
  });

  test.each(NAMES)("%s: the time in the verdict is a labelled point", (name) => {
    const { now, read } = fixtures[name];
    const clock = { now, timeZone: UTC };
    const view = planView({ state: "read", read }, clock);
    const picture = drawn(name);
    expect(view.point).not.toBeNull();
    if (!view.point) return;
    const label = picture.labels.find((item) => item.at === view.point?.at);
    expect(label).toBeDefined();
    if (view.point.kind === "renews-with") {
      const share = `about ${view.point.percent}%`;
      expect(view.verdict).toContain(share);
      expect(label?.lines[0]).toContain(share);
      return;
    }
    if (view.point.kind !== "runs-out") {
      const time = clockTime(view.point.at, clock);
      expect(`${view.verdict} ${view.sub}`).toContain(time);
      expect(label?.lines.join(" ")).toContain(time);
      return;
    }
    // Updating test expectation: text and picture now both say the range, not its middle.
    const { range } = view.point;
    const said = `${view.verdict} ${view.sub}`;
    expect(said).toContain(clockTime(range.earliest, clock));
    expect(said).toContain(clockTime(range.latest, clock));
    expect(label?.lines[1]).toBe(pictureTime(range, clock));
  });
});

describe("label placement", () => {
  test("a near-empty week on a phone keeps the run-out range clear of the percentage scale", () => {
    const picture = drawn("behind");
    const frame = frameFor(358);
    const range = {
      at: picture.now + 80 * 60_000,
      percent: 100,
      lines: ["week used up", "11:20 AM to 11:30 AM"] as [string, string],
    };
    const [placed] = placeLabels({ ...picture, labels: [range] }, frame);
    expect(placed?.left).toBeGreaterThanOrEqual(frame.left);
    expect(placed?.top).toBeGreaterThanOrEqual(frame.top);
  });

  test.each(NAMES.flatMap((name) => [320, 390, 620].map((width) => [name, width] as const)))(
    "%s at %i px: no label is cut off or covers another",
    (name, width) => {
      const picture = drawn(name);
      const frame = frameFor(width);
      const boxes = placeLabels(picture, frame);
      expect(boxes).toHaveLength(picture.labels.length);
      for (const box of boxes) {
        // The percentage scale occupies the left gutter, even within the SVG bounds.
        expect(box.left).toBeGreaterThanOrEqual(frame.left);
        expect(box.left + box.width).toBeLessThanOrEqual(frame.width);
        expect(box.top).toBeGreaterThanOrEqual(frame.top);
        expect(box.top + box.height).toBeLessThanOrEqual(frame.height);
      }
      for (const [index, a] of boxes.entries()) {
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
