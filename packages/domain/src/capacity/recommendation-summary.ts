/**
 * The plain sentences of a recommendation that was judged by room or from an older reading.
 *
 * `plainSummary` answers in one or two sentences which allowance, how much is left, when it
 * renews and how old the reading is. It returns null for every answer it has no sentence for, and
 * the caller then keeps the earlier wording. Pure: it reads the finished recommendation only.
 */
import { ROOM_MODEL_ORDER, span, type Difficulty } from "./planning-balance";
import { localTime } from "./promotions";
import type { RankedOption, Recommendation, WindowFit } from "./recommendation";

type Body = Omit<Recommendation, "summary">;

export interface SummaryContext {
  readonly difficulty: Difficulty | undefined;
  /** IANA zone for times; undefined writes ISO in UTC. */
  readonly timeZone: string | undefined;
  readonly maxAgeMs: number | undefined;
  readonly nearlyFullPoints: number | undefined;
}

const WEEK_MINUTES = 10_080;
const SESSION_MINUTES = 300;
const MODEL_SCOPE = "model:";
const ROOM_ONLY = "room-only";
const HARD_HINT =
  " For hard work (design, unclear bugs, risky changes) ask again with difficulty hard.";

/** One decimal at most, so 62 stays `62` and 12.40001 is `12.4`. */
const num = (n: number): string => String(Math.round(n * 10) / 10);

const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** `the shared week`, `the Fable week`, `the 5-hour session`; any other allowance keeps its label. */
export function allowanceName({ scope, durationMinutes }: WindowFit["allowance"]): string {
  if (durationMinutes === WEEK_MINUTES && scope === "all") return "the shared week";
  if (durationMinutes === WEEK_MINUTES && scope.startsWith(MODEL_SCOPE)) {
    return `the ${capital(scope.slice(MODEL_SCOPE.length))} week`;
  }
  if (durationMinutes === SESSION_MINUTES) return "the 5-hour session";
  return `the ${scope} ${durationMinutes}-minute allowance`;
}

const timeOf = (at: number, zone: string | undefined): string =>
  zone === undefined ? new Date(at).toISOString() : localTime(at, zone);

/** `about 3h`, `about 2d`, `about 40m`: how long the room lasts at a pace. */
function about(hours: number): string {
  if (hours >= 48) return `about ${Math.round(hours / 24)}d`;
  if (hours >= 1) return `about ${Math.round(hours)}h`;
  return `about ${Math.max(1, Math.round(hours * 60))}m`;
}

const judgedByRoom = (w: WindowFit | null): w is WindowFit =>
  w !== null && w.demandPercent === null && w.reasons.includes(ROOM_ONLY);

const hasEstimate = (w: WindowFit): boolean => w.demandPercent !== null;

/** The reading behind an answer when it is an older one; the binding allowance's first. */
function agedUse(top: RankedOption) {
  const aged = [top.binding, ...top.windows].find((w) => w?.lastReading?.used === true);
  const use = aged?.lastReading;
  return use === undefined || use === null || !use.used ? null : use;
}

/** `reading 8m old, 1.6 points added`; empty when the answer rests on a current reading. */
function ageOf(top: RankedOption): string {
  const use = agedUse(top);
  if (use === null) return "";
  const added = use.paceKnown
    ? `${num(use.addedPercent)} points added`
    : `pace unknown, ${num(use.ratePerHour)} points an hour assumed`;
  return `reading ${span(use.ageMs)} old, ${added}`;
}

const NEXT_CHECK = " Next check ";

/**
 * Adds to the earlier wording what it cannot say: the age of an older reading, and that
 * allowances with no estimate were judged by room. Both go before the next check, so a reader of
 * a shortened sentence still gets them.
 */
export function withNotes(summary: string, r: Body): string {
  const top = r.options[0];
  if (top === undefined || (r.decision.kind !== "assign" && r.decision.kind !== "wait")) {
    return summary;
  }
  const age = ageOf(top);
  const mixed = top.windows.some(judgedByRoom) && top.windows.some(hasEstimate);
  const notes =
    (age === "" ? "" : ` ${capital(age)}.`) +
    (mixed ? " Allowances with no estimate were judged by room." : "");
  const [head = "", ...rest] = summary.split(NEXT_CHECK);
  const tail = rest.length === 0 ? "" : `${NEXT_CHECK}${rest.join(NEXT_CHECK)}`;
  return `${head}${notes}${tail}`;
}

/** How much one allowance has left, when it renews and how old the reading is. */
function roomOf(w: WindowFit, age: string): string {
  const name = allowanceName(w.allowance);
  const renews = w.remainingMs === null ? "" : `, renews in ${span(w.remainingMs)}`;
  const reading = age === "" ? "" : ` (${age})`;
  const recent = w.pace.recentPerHour;
  const lasts =
    w.verdict === "tight" && recent !== null && recent > 0 && w.headroomPercent !== null
      ? `; at the recent pace (${num(recent)} points an hour) it lasts ` +
        `${about(w.headroomPercent / recent)}`
      : "";
  return `${name} has ${num(w.headroomPercent ?? 0)}% left${renews}${reading}${lasts}`;
}

/** `for routine work` / `for hard work`, when the room order is what named this model. */
function workOf(top: RankedOption, difficulty: Difficulty | undefined): string {
  const listed = (ROOM_MODEL_ORDER.routine as readonly string[]).includes(top.model);
  if (!listed || top.pinned || top.preferred) return "";
  return ` for ${difficulty ?? "routine"} work`;
}

function assignByRoom(r: Body, top: RankedOption, ctx: SummaryContext): string | null {
  const b = top.binding;
  if (!judgedByRoom(b)) return null;
  const work = workOf(top, ctx.difficulty);
  const short = top.fit === "tight" ? ", but room is short" : "";
  const others = top.windows
    .filter((w) => w !== b && w.headroomPercent !== null)
    .map((w) => `; ${allowanceName(w.allowance)} has ${num(w.headroomPercent ?? 0)}% left`)
    .join("");
  const judged = top.windows.some(hasEstimate)
    ? "Judged by room where no estimate was given."
    : "Judged by room.";
  const peers = r.alternatives
    .filter((o) => o.account === top.account && o.fit === top.fit && judgedByRoom(o.binding))
    .map((o) => o.model);
  const also = peers.length === 0 ? "" : ` Also with room: ${peers.join(", ")}.`;
  // Last, because a reader that shortens the sentence may cut it.
  const hint = work !== "" && ctx.difficulty === undefined ? HARD_HINT : "";
  return (
    `Use ${top.account}/${top.model}${work}${short}: ${roomOf(b, ageOf(top))}${others}. ` +
    `${judged}${also}${hint}`
  );
}

function waitNearlyFull(r: Body, top: RankedOption, ctx: SummaryContext): string | null {
  const full = (o: RankedOption) => o.fit === "exceeds" && o.reasons.includes("nearly-full");
  const b = top.binding;
  if (!r.options.every(full) || !judgedByRoom(b)) return null;
  const subject =
    r.pin !== null || r.options.length === 1
      ? `${top.account}/${top.model} is`
      : r.options.every((o) => o.provider === "anthropic")
        ? "every Claude model is"
        : "every eligible model is";
  const under =
    ctx.nearlyFullPoints === undefined ? "" : ` (under ${num(ctx.nearlyFullPoints)} points)`;
  const renews =
    b.resetAt === null || b.remainingMs === null
      ? "; no renewal time is known"
      : `, renews in ${span(b.remainingMs)} at ${timeOf(b.resetAt, ctx.timeZone)}`;
  const age = ageOf(top);
  return (
    `Wait: ${subject} nearly full. ${capital(allowanceName(b.allowance))} has ` +
    `${num(b.headroomPercent ?? 0)}% left${under}${renews}${age === "" ? "" : ` (${age})`}.`
  );
}

const REFUSALS = ["too-old", "before-renewal", "renewal-unknown"] as const;

function cannotRank(r: Body, top: RankedOption, ctx: SummaryContext): string | null {
  if (ctx.maxAgeMs === undefined || !r.reasons.includes("evidence-stale")) return null;
  const next =
    r.nextCheck.at === null ? "" : ` Next check ${timeOf(r.nextCheck.at, ctx.timeZone)}.`;
  for (const why of REFUSALS) {
    const w = top.windows.find((x) => x.lastReading?.used === false && x.lastReading.why === why);
    const age = w?.lastReading?.ageMs;
    if (w === undefined || age === null || age === undefined) continue;
    if (why === "too-old") {
      return (
        `Cannot rank yet: the last reading is ${span(age)} old and the limit is ` +
        `${span(ctx.maxAgeMs)}. Readings normally come every 10 minutes; check that the ` +
        `checker is running.${next}`
      );
    }
    if (why === "before-renewal" && w.resetAt !== null) {
      return (
        `Cannot rank yet: the last reading was taken before the renewal at ` +
        `${timeOf(w.resetAt, ctx.timeZone)}.${next}`
      );
    }
    if (why === "renewal-unknown") {
      return (
        `Cannot rank yet: the last reading is ${span(age)} old and its renewal time is ` +
        `unknown, so it cannot be told from one taken before a renewal.${next}`
      );
    }
  }
  return null;
}

/** The plain sentence for this answer, or null when the earlier wording still says it. */
export function plainSummary(r: Body, ctx: SummaryContext): string | null {
  const top = r.options[0];
  if (top === undefined) return null;
  if (r.decision.kind === "assign") return assignByRoom(r, top, ctx);
  if (r.decision.kind === "wait") return waitNearlyFull(r, top, ctx);
  if (r.decision.kind === "needs-evidence") return cannotRank(r, top, ctx);
  return null;
}
