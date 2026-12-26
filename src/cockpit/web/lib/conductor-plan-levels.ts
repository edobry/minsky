/** The three levels of the plan view: their names, and each as one line. */
import type { LevelId, PaceRead } from "./conductor-plan";
import { assumesNoReset, isOld, levelOf } from "./conductor-plan-facts";
import { runsOutFirst } from "./conductor-plan-order";
import {
  duration,
  IF_NO_RESET,
  midOf,
  moment,
  pct,
  rangeWords,
  unknownWith,
  type Clock,
} from "./conductor-plan-format";

export const LEVEL_NAMES: Record<LevelId, string> = {
  "shared-week": "Shared week",
  "fable-week": "Fable's week",
  "five-hour": "5-hour window",
};
export const LEVEL_ORDER: LevelId[] = ["shared-week", "fable-week", "five-hour"];
/** How a level being full is said: now, at a time to come, and as one word. */
export const FULL: Record<LevelId, { now: string; then: string; word: string }> = {
  "shared-week": { now: "The week is used up", then: "The week is used up", word: "used up" },
  "fable-week": { now: "Fable is empty", then: "Fable runs out", word: "empty" },
  "five-hour": {
    now: "Claude’s 5-hour allowance is used up",
    then: "Claude’s 5-hour allowance runs out",
    word: "used up",
  },
};

export function levelText(read: PaceRead, id: LevelId, clock: Clock): string {
  const level = levelOf(read, id);
  if (!level) return unknownWith("not-in-the-read");
  if (level.state === "unknown") return unknownWith(level.reason);
  const renews = `renews ${moment(level.renewsAt, clock)}`;
  const used = `${pct(level.usedPercent)} used`;
  if (isOld(read)) return `${used} at ${moment(level.readAt, clock)} · now unknown · ${renews}`;
  const { word } = FULL[id];
  const empty = level.emptyAt;
  let end: string | null = null;
  if (empty.state === "reached") end = `${word} now`;
  // A forecast the read could not make is said, with its reason: a level that will not fill
  // ("renews-first") has nothing after its renewal time, and the two must not look alike.
  if (empty.state === "unknown") end = `run-out ${unknownWith(empty.reason)}`;
  if (empty.state === "at") {
    const when = rangeWords(empty, clock);
    const condition = assumesNoReset(read, level) ? IF_NO_RESET : "";
    end = `${word} ${when}${condition}`;
    if (!empty.open) {
      const before = duration(level.renewsAt - midOf(empty));
      // Only Fable's week leaves other work possible; the other two pause everything.
      end +=
        id === "fable-week"
          ? `, about ${before} before it renews`
          : `: work pauses about ${before} until it renews`;
    }
  }
  const first = read.endsFirst.known && read.endsFirst.value === id && runsOutFirst(read);
  const last = end ? `${first ? "runs out first: " : ""}${end}` : first ? "runs out first" : null;
  return [used, renews, last].filter(Boolean).join(" · ");
}
