/**
 * The verdict's second line about the run-out: whether it is the plan's intent and what holds
 * after it, or why the page cannot say which level runs out first. An order between the two
 * weeks is said only when their ranges allow it.
 */
import {
  RESET_WORDS,
  UNREAD,
  resetPending,
  resetUnread,
  type LevelId,
  type PaceRead,
  type WhenAt,
} from "./conductor-plan";
import {
  levelOf,
  readLevel,
  runOutForLevel,
  scenarioOf,
  type RunOutPoint,
  type VerdictPoint,
} from "./conductor-plan-facts";
import {
  duration,
  IF_NO_RESET,
  isGap,
  moment,
  momentLong,
  rangeWords,
  unknownWith,
  why,
  type Clock,
} from "./conductor-plan-format";
import { FULL, LEVEL_NAMES } from "./conductor-plan-levels";
import { overlapOf, runsOutFirst, type Overlap } from "./conductor-plan-order";

/**
 * Why the page cannot say which level runs out first, or when. Null when it can say, and when
 * the read's answer is that none runs out before it renews.
 */
export function runOutGap(read: PaceRead): string | null {
  const { endsFirst } = read;
  if (!endsFirst.known) {
    return isGap(endsFirst.reason)
      ? `Which level runs out first is ${unknownWith(endsFirst.reason)}.`
      : null;
  }
  const own = levelOf(read, endsFirst.value);
  const name = LEVEL_NAMES[endsFirst.value];
  if (own?.state === "unknown") return `${name} ends first; when is ${unknownWith(own.reason)}.`;
  return own?.state === "read" && own.emptyAt.state === "unknown"
    ? `${name} ends first; when is ${unknownWith(own.emptyAt.reason)}.`
    : null;
}

const WITH_RESET_WEEK = "With the reset, the week is used up";

/** Overlapping ranges, and what holds once the shared week is gone. */
function overlapWords(
  overlap: Overlap,
  renews: string | null,
  clock: Clock,
  forecasts: { named: RunOutPoint | null; other: RunOutPoint | null }
): string[] {
  const { other, range, open, weekOpen } = overlap;
  const namedNoReset = forecasts.named?.assumesNoReset ?? false;
  const otherNoReset = forecasts.other?.assumesNoReset ?? false;
  const condition = otherNoReset ? IF_NO_RESET : "";
  const lead = namedNoReset && forecasts.other?.usesReset ? WITH_RESET_WEEK : FULL[other].then;
  const when = `${lead} ${rangeWords(range, clock, true)}${condition}`;
  const comparison = open
    ? "; which of the two comes first can't be told."
    : ": both run out in these times, and which comes first can't be told.";
  // Only compare run-out order when both forecasts carry the same reset condition.
  const parts = [`${when}${namedNoReset === otherNoReset ? comparison : "."}`];
  if (renews) {
    parts.push(
      weekOpen
        ? `At the slow pace the week renews first; if it is used up, nothing can work until it renews ${renews}.`
        : `After the week is used up, nothing can work until it renews ${renews}.`
    );
  }
  return parts;
}

const MINUTE = 60_000;
/** A time cut to the minute it is shown as, so that a gap agrees with the times on the page. */
const shownMinute = (ms: number) => Math.floor(ms / MINUTE) * MINUTE;

/**
 * How far the whole forecast range lies before or after the time the plan in force aims to have
 * the level used up, or that the range holds that time. Null when the range is open or the plan
 * has no single full target for the level.
 */
function gapToTarget(
  plan: PaceRead["plan"],
  level: LevelId,
  range: WhenAt,
  clock: Clock
): string | null {
  if (plan.state !== "active" || range.open) return null;
  const [target, second] = plan.targets.filter(
    (item) => item.level === level && item.percent >= 100
  );
  // With two full targets the page cannot tell which one the run-out answers.
  if (!target || second) return null;
  const aim = shownMinute(target.at);
  const earliest = shownMinute(range.earliest);
  const latest = shownMinute(range.latest);
  let gaps: [shortest: number, longest: number];
  let order: "earlier" | "later";
  if (latest < aim) [gaps, order] = [[aim - latest, aim - earliest], "earlier"];
  else if (earliest > aim) [gaps, order] = [[earliest - aim, latest - aim], "later"];
  else {
    // A target can round to an endpoint's minute while lying outside the actual range.
    return target.at >= range.earliest && target.at <= range.latest
      ? `The plan sets that for ${moment(target.at, clock)}, inside these times.`
      : null;
  }
  const [shortest, longest] = gaps.map(duration);
  const gap = shortest === longest ? shortest : `${shortest} to ${longest}`;
  return `The plan sets that for ${moment(target.at, clock)}; at this pace it comes ${gap} ${order}.`;
}

/** Whether the run-out is the plan's intent, and what happens after it. */
export function afterRunOut(read: PaceRead, point: VerdictPoint | null, clock: Clock): string[] {
  const first = read.endsFirst.known ? read.endsFirst.value : null;
  const runsOut = point?.kind === "runs-out" ? point : null;
  const gap = runsOut ? null : runOutGap(read);
  if (gap) return [gap];
  // The level the verdict names. It is another one than the level that ends first when that
  // level's own time is not known; only a level already at its end is still spoken of then.
  const named = runsOut?.level ?? null;
  const atItsEnd = first !== null && readLevel(read, first)?.emptyAt.state === "reached";
  const level = (named === null || atItsEnd ? first : named) ?? named;
  if (level === null) return [];
  const { plan } = read;
  const planned =
    "targets" in plan &&
    plan.targets.some((target) => target.level === level && target.percent >= 100);
  const shared = readLevel(read, "shared-week");
  const renews = shared ? momentLong(shared.renewsAt, clock) : null;
  const overlap = level === first ? overlapOf(read) : null;
  // A forecast with a reset still to use keeps a time for a week that is already used up.
  // The gap sets the named level's own range against its own target, so overlapping ranges
  // of the two weeks do not bear on it.
  const reached = readLevel(read, level)?.emptyAt.state === "reached";
  const stated = reached || runsOut?.level !== level ? null : runsOut.range;
  let intent = planned ? "That is planned." : "The plan does not set that.";
  if (planned && stated) intent = gapToTarget(plan, level, stated, clock) ?? intent;
  if (plan.state === "unread") intent = `Whether the plan sets that is ${unknownWith(UNREAD)}.`;
  const parts = [intent];
  if (overlap) {
    // "The reset is due now" claims no order; "comes next" would.
    const due = read.reset.state === "now" ? RESET_WORDS.now.next : null;
    if (due) parts.push(due);
    parts.push(
      ...overlapWords(overlap, renews, clock, {
        named: runsOut,
        other: runOutForLevel(read, overlap.other),
      })
    );
    if (resetUnread(read)) parts.push(`Whether a reset is left is ${unknownWith(UNREAD)}.`);
    return parts;
  }
  if (level === "shared-week") {
    if (!renews) return parts;
    parts.push(
      runsOut?.open
        ? `At the slow pace the week renews first; if it is used up, nothing can work until it renews ${renews}.`
        : `After that nothing can work until the week renews ${renews}.`
    );
    if (resetUnread(read)) parts.push(`Whether a reset is left is ${unknownWith(UNREAD)}.`);
    return parts;
  }
  if (level === "five-hour") {
    const window = readLevel(read, level);
    if (window) parts.push(`Work pauses until it renews ${moment(window.renewsAt, clock)}.`);
    return parts;
  }
  const next = read.reset.state === "none" ? null : RESET_WORDS[read.reset.state].next;
  const switchesToReset = runsOut?.assumesNoReset === true && resetPending(read);
  if (next && (!switchesToReset || read.reset.state === "now")) parts.push(next);
  else if (!next && runsOutFirst(read)) parts.push("After that only other models can work.");
  if (resetUnread(read)) {
    // With the reset unknown, so is which forecast of the week's end holds.
    parts.push(
      `Whether a reset comes next and when the week is used up are unknown: ${why(UNREAD)}.`
    );
    return parts;
  }
  const weekEnds = scenarioOf(read).empty;
  if (weekEnds.state === "at" && renews) {
    const when = rangeWords(weekEnds, clock, true);
    const lead = switchesToReset ? WITH_RESET_WEEK : FULL["shared-week"].then;
    parts.push(
      weekEnds.open
        ? `${lead} ${when}; at the slow pace it renews first, ${renews}.`
        : `${lead} ${when}; after that nothing can work until it renews ${renews}.`
    );
  } else if (weekEnds.state === "unknown") {
    const lead = switchesToReset
      ? "With the reset, the week's run-out"
      : "When the week is used up";
    parts.push(`${lead} is ${unknownWith(weekEnds.reason)}.`);
  }
  return parts;
}
