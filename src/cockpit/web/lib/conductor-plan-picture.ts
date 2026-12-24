/**
 * What the picture of the week draws, worked out from the read before anything is drawn: the
 * measured line, the plan's course, the band this pace leads to, at most three labels and the
 * day marks. Also where the labels go, so that none is cut off or covers another.
 *
 * Time runs from the week's start to its renewal, height from 0 to 100% used.
 */
import type { PaceRead } from "./conductor-plan";
import {
  isOld,
  lastResetUse,
  planEndPercent,
  readLevel,
  resetPending,
  scenarioOf,
  todayLimit,
  verdictPoint,
} from "./conductor-plan-facts";
import {
  about,
  isMidnight,
  midOf,
  moment,
  pct,
  spanShort,
  type Clock,
} from "./conductor-plan-format";

export type Pt = readonly [at: number, percent: number];
export type PictureLabel = { at: number; percent: number; lines: [string, string] };
export type Picture =
  | { state: "none"; reason: string }
  | {
      state: "drawn";
      from: number;
      to: number;
      now: number;
      /** The reading is old: the measured line is subdued and no pace is drawn. */
      old: boolean;
      measured: Pt[];
      plan: Pt[] | null;
      band: { fast: Pt[]; slow: Pt[] } | null;
      /** The share kept for the principal lies above this percent; null when the plan keeps none. */
      keptAbove: number | null;
      labels: PictureLabel[];
      midnights: number[];
    };
type Drawn = Extract<Picture, { state: "drawn" }>;

const HOUR = 3_600_000;
const HALF_HOUR = HOUR / 2;
const WEEK = 7 * 24 * HOUR;
const MAX_LABELS = 3;

/** The height of a line at a time. Where the line falls or steps, the value after it. */
export function valueAt(line: readonly Pt[], at: number): number | null {
  const index = lastAtOrBefore(line, at);
  const here = line[index];
  if (!here) return null;
  const next = line[index + 1];
  if (!next || next[0] === here[0]) return here[1];
  return here[1] + ((next[1] - here[1]) * (at - here[0])) / (next[0] - here[0]);
}

/** The index of the last point at or before a time; -1 when there is none. */
function lastAtOrBefore(line: readonly Pt[], at: number): number {
  let index = -1;
  for (const [position, [time]] of line.entries()) if (time <= at) index = position;
  return index;
}

/** The readings, with each used reset drawn as a fall at its own time. */
function measuredLine(read: PaceRead, from: number, to: number): Pt[] {
  const points: Pt[] = (
    read.series.find((item) => item.level === "shared-week")?.points ?? []
  ).filter(([time]) => time >= from && time <= to);
  for (const event of read.events) {
    if (event.type !== "reset-use" || event.at < from || event.at > to) continue;
    points.splice(
      lastAtOrBefore(points, event.at) + 1,
      0,
      [event.at, event.sharedBefore],
      [event.at, event.sharedAfter]
    );
  }
  return points;
}

/** The plan's course: each day's limit as a step, and a planned reset as a fall. */
function planLine(read: PaceRead, from: number, to: number): Pt[] | null {
  const { course, reset } = read;
  const [firstDay] = course.state === "stated" ? course.days : [];
  if (course.state !== "stated" || !firstDay) return null;
  const points: Pt[] = [];
  if (course.startPercent.known) points.push([course.startsAt, course.startPercent.value]);
  const resetAt = course.resetPlannedAt.known ? course.resetPlannedAt.value : null;
  const afterReset =
    reset.state !== "none" && reset.sharedPercentAfter.known
      ? reset.sharedPercentAfter.value
      : (lastResetUse(read)?.sharedAfter ?? null);
  let start = course.startsAt;
  let previous = course.startPercent.known ? course.startPercent.value : firstDay.limitPercent;
  for (const day of course.days) {
    if (resetAt !== null && afterReset !== null && resetAt >= start && resetAt < day.endsAt) {
      points.push([resetAt, previous], [resetAt, afterReset], [day.endsAt, day.limitPercent]);
    } else {
      points.push([start, day.limitPercent], [day.endsAt, day.limitPercent]);
    }
    previous = day.limitPercent;
    start = day.endsAt;
  }
  if (start < to) points.push([to, previous]);
  return points.filter(([time]) => time >= from && time <= to);
}

/** Where this pace leads, between the fast and the slow pace measured. */
function bandOf(read: PaceRead, to: number): Drawn["band"] {
  const shared = readLevel(read, "shared-week");
  if (isOld(read) || !shared) return null;
  const { verdict, reset } = read;
  const start: Pt = [shared.readAt, shared.usedPercent];
  const scenario = scenarioOf(read);
  if (verdict.value === "paused-by-five-hour-window") {
    const flat: Pt = [verdict.until, shared.usedPercent];
    const limit = todayLimit(read);
    const reached = scenario.todayLimit;
    return reached.state === "at" && limit !== null
      ? {
          fast: [start, flat, [reached.earliest, limit]],
          slow: [start, flat, [reached.latest, limit]],
        }
      : { fast: [start, flat], slow: [start, flat] };
  }
  const empty = scenario.empty;
  if (empty.state === "at") {
    const after =
      reset.state !== "none" && resetPending(read) && reset.sharedPercentAfter.known
        ? reset.sharedPercentAfter.value
        : null;
    const due = reset.state === "now" ? { earliest: shared.readAt, latest: shared.readAt } : null;
    const fallAt =
      reset.state !== "none" && reset.moment.when.state === "at" ? reset.moment.when : due;
    if (after !== null && fallAt) {
      const paces = read.forecast.inputs.paces.flatMap((pace) =>
        pace.known ? [pace.perHour] : []
      );
      const rise = (at: number, perHour: number) =>
        Math.min(100, shared.usedPercent + (perHour * (at - shared.readAt)) / HOUR);
      const before = (at: number, perHour: number): Pt => [
        at,
        rise(at, paces.length ? perHour : 0),
      ];
      return {
        fast: [
          start,
          before(fallAt.earliest, Math.max(...paces)),
          [fallAt.earliest, after],
          [empty.earliest, 100],
        ],
        slow: [
          start,
          before(fallAt.latest, Math.min(...paces)),
          [fallAt.latest, after],
          [empty.latest, 100],
        ],
      };
    }
    // An open range has no slow end before the renewal, so only the fast edge is drawn.
    return {
      fast: [start, [empty.earliest, 100]],
      slow: empty.open ? [start] : [start, [empty.latest, 100]],
    };
  }
  const planEnd = planEndPercent(read);
  if (!read.behindPlan.known || planEnd === null) return null;
  const { leastPoints, mostPoints } = read.behindPlan.value;
  return { fast: [start, [to, planEnd - leastPoints]], slow: [start, [to, planEnd - mostPoints]] };
}

function labelsOf(read: PaceRead, clock: Clock, band: Drawn["band"]): PictureLabel[] {
  const labels: PictureLabel[] = [];
  const point = verdictPoint(read);
  const shared = readLevel(read, "shared-week");
  const used = shared?.usedPercent ?? 0;
  const scenario = scenarioOf(read);
  const weekEnds = scenario.empty;
  const weekLabel = (): PictureLabel | null =>
    weekEnds.state === "at" && !weekEnds.open
      ? {
          at: midOf(weekEnds),
          percent: 100,
          lines: ["week used up", about(midOf(weekEnds), clock)],
        }
      : null;
  if (point?.kind === "last-reading") {
    const lines: [string, string] = [
      "last reading",
      `${moment(point.at, clock)}, ${pct(point.percent)}`,
    ];
    labels.push({ at: point.at, percent: point.percent, lines });
  } else if (point?.kind === "paused-until") {
    labels.push({
      at: point.at,
      percent: used,
      lines: ["paused", `to ${moment(point.at, clock)}`],
    });
  } else if (point?.kind === "renews-with") {
    const lines: [string, string] = [`about ${point.percent}% used`, "when it renews"];
    labels.push({ at: point.at, percent: point.percent, lines });
  } else if (point?.kind === "runs-out") {
    const when = point.wide ? spanShort(point.range, clock) : about(point.at, clock);
    const names = { "fable-week": "Fable runs out", "five-hour": "5-hour window full" } as const;
    labels.push(
      point.level === "shared-week"
        ? { at: point.at, percent: 100, lines: ["week used up", when] }
        : { at: point.at, percent: used, lines: [names[point.level], when] }
    );
  }
  const usedReset = lastResetUse(read);
  const { reset } = read;
  // The fall of a reset still to come is in the band; it is labelled unless the verdict's own
  // point already stands at it (Fable running out is the moment for the reset).
  const fallDrawn = (band?.fast.length ?? 0) > 2 && reset.state !== "none" && resetPending(read);
  if (usedReset) {
    const lines: [string, string] = ["reset used", moment(usedReset.at, clock)];
    labels.push({ at: usedReset.at, percent: usedReset.sharedAfter, lines });
  } else if (fallDrawn && reset.sharedPercentAfter.known && point?.kind === "runs-out") {
    const after = reset.sharedPercentAfter.value;
    const when = reset.moment.when;
    if (reset.state === "now" && shared) {
      labels.push({
        at: shared.readAt,
        percent: after,
        lines: ["after the reset", `${pct(after)} used`],
      });
    } else if (when.state === "at" && point.level === "shared-week") {
      labels.push({ at: midOf(when), percent: after, lines: ["reset", about(midOf(when), clock)] });
    }
  }
  if (point?.kind === "paused-until") {
    const reached = scenario.todayLimit;
    const limit = todayLimit(read);
    if (reached.state === "at" && limit !== null) {
      const at = midOf(reached);
      labels.push({ at, percent: limit, lines: ["today's limit", about(at, clock)] });
    }
  } else if (point?.kind === "runs-out" && point.level !== "shared-week") {
    const week = weekLabel();
    if (week) labels.push(week);
  }
  return labels.slice(0, MAX_LABELS);
}

/** Calendar midnights where the reader is, between the week's start and its renewal. */
function midnightsBetween(from: number, to: number, clock: Clock): number[] {
  const marks: number[] = [];
  for (let at = Math.ceil(from / HALF_HOUR) * HALF_HOUR; at <= to; at += HALF_HOUR) {
    if (isMidnight(at, clock)) marks.push(at);
  }
  return marks;
}

export function pictureOf(read: PaceRead, clock: Clock): Picture {
  const shared = readLevel(read, "shared-week");
  const renewal = read.forecast.inputs.renewsAt;
  const to = shared?.renewsAt ?? (renewal.known ? renewal.value : null);
  if (to === null) return { state: "none", reason: renewal.known ? "no-readings" : renewal.reason };
  const from = to - WEEK;
  const band = bandOf(read, to);
  const { plan } = read;
  const kept =
    plan.state === "active" && plan.reservePoints.known && plan.reservePoints.value > 0
      ? 100 - plan.reservePoints.value
      : null;
  return {
    state: "drawn",
    from,
    to,
    now: clock.now,
    old: isOld(read),
    measured: measuredLine(read, from, to),
    plan: planLine(read, from, to),
    band,
    keptAbove: kept,
    labels: labelsOf(read, clock, band),
    midnights: midnightsBetween(from, to, clock),
  };
}

export type Frame = {
  width: number;
  height: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
};
const NARROW = 520;
export const frameFor = (width: number): Frame => ({
  width,
  height: width < NARROW ? 240 : 320,
  left: 38,
  right: 12,
  top: 22,
  bottom: 28,
});
export const xOf = (frame: Frame, picture: Drawn, at: number) =>
  frame.left +
  ((at - picture.from) / (picture.to - picture.from)) * (frame.width - frame.left - frame.right);
export const yOf = (frame: Frame, percent: number) =>
  frame.top + ((100 - percent) / 100) * (frame.height - frame.top - frame.bottom);

export type LabelBox = {
  label: PictureLabel;
  left: number;
  top: number;
  width: number;
  height: number;
  /** Which end of the text sits at the point's side. */
  anchor: "start" | "end";
};
/** Wider than a letter of the label's type is on average, so the box holds the text. */
const LETTER = 7;
const BOX_HEIGHT = 32;
const GAP = 8;
const STEP = 36;

/** Puts each label beside its point: below or above, right or left, wherever it is whole and free. */
export function placeLabels(picture: Drawn, frame: Frame): LabelBox[] {
  const placed: LabelBox[] = [];
  const floor = frame.height - frame.bottom;
  for (const label of picture.labels) {
    const x = xOf(frame, picture, label.at);
    const y = yOf(frame, label.percent);
    const width = Math.max(...label.lines.map((text) => text.length)) * LETTER + 4;
    const candidates: LabelBox[] = [];
    for (let ring = 0; ring * STEP < frame.height; ring++) {
      for (const top of [y + GAP + ring * STEP, y - GAP - BOX_HEIGHT - ring * STEP]) {
        candidates.push(
          { label, left: x + GAP, top, width, height: BOX_HEIGHT, anchor: "start" },
          { label, left: x - GAP - width, top, width, height: BOX_HEIGHT, anchor: "end" }
        );
      }
    }
    const whole = (box: LabelBox) =>
      box.left >= 0 &&
      box.left + width <= frame.width &&
      box.top >= 0 &&
      box.top + BOX_HEIGHT <= floor;
    const free = (box: LabelBox) =>
      placed.every(
        (other) =>
          box.left + width <= other.left ||
          other.left + other.width <= box.left ||
          box.top + BOX_HEIGHT <= other.top ||
          other.top + other.height <= box.top
      );
    const [fallback] = candidates;
    const chosen = candidates.find((box) => whole(box) && free(box)) ?? fallback;
    if (chosen) placed.push(chosen);
  }
  return placed;
}
