/**
 * The unused limit resets of the signed-in Claude account, as its usage page shows them.
 *
 * Claude shows unused resets in one place: the part "Limit resets" of the signed-in usage page.
 * No file that Claude Code writes on this machine holds their number, scope or expiry. This
 * module turns the visible text of that page into a reading, compares two readings, and reports
 * a stored reading with its age.
 *
 * Pure: the text, the source and the clock are arguments. A source hands over text and nothing
 * else, so nothing here can press a control; a reset is used only by the account's owner.
 * What the text does not state plainly is `unknown`, never a guess. Only the page's own
 * empty-state line is a known zero.
 *
 * @see docs/conductor-capacity.md
 */
import { z } from "zod";
import { isButtonLabel, parseOfferTitle, rowTitle, type OfferTitle } from "./reset-offer-rows";
import { RESET_EVIDENCE_DEFAULT_MAX_AGE_MS } from "./reset-offers";

export const USAGE_PAGE_SOURCE = "claude-usage-page";
export const USAGE_PAGE_URL = "https://claude.ai/new#settings/usage";
/** A reading older than this is reported as stale: the age at which typed reset evidence stops counting. */
export const RESET_OFFER_STALE_AFTER_MS = RESET_EVIDENCE_DEFAULT_MAX_AGE_MS;
export const MAX_PAGE_CHARS = 200_000;
/** A feeder's clock may run one sampler tick ahead of ours before its reading counts as undated. */
export const READ_AT_SKEW_MS = 60_000;
const MAX_SECTION_LINES = 60;
const MAX_OFFERS = 50;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const UNRECOGNIZED = "unrecognized-layout";

export const RESET_OFFER_UNKNOWN_REASONS = [
  "unreachable",
  "signed-out",
  "section-missing",
  "interaction-required",
  UNRECOGNIZED,
  "too-large",
] as const;
export type ResetOfferUnknownReason = (typeof RESET_OFFER_UNKNOWN_REASONS)[number];

const instant = z.number().int().nonnegative().max(8.64e15);
const sourceName = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/);
const scopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("week") }).strict(),
  z
    .object({ kind: z.literal("model"), model: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/) })
    .strict(),
]);
const offerSchema = z
  .object({ scope: scopeSchema, expiresOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) })
  .strict();

/** One reading. `known` with no offers is a known zero; `unknown` always says why. */
export const resetOfferReadingSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("known"),
      readAt: instant,
      source: sourceName,
      offers: z.array(offerSchema).max(MAX_OFFERS),
    })
    .strict(),
  z
    .object({
      kind: z.literal("unknown"),
      readAt: instant,
      source: sourceName,
      reason: z.enum(RESET_OFFER_UNKNOWN_REASONS),
    })
    .strict(),
]);
export type ResetOfferReading = z.infer<typeof resetOfferReadingSchema>;
export type KnownResetOffers = Extract<ResetOfferReading, { kind: "known" }>;
export type ResetOffer = KnownResetOffers["offers"][number];
export type ResetOfferScope = ResetOffer["scope"];

/**
 * Fewer offers of one scope in a later reading than in the one before it. `used` when none of
 * the missing ones could have expired between the two; otherwise the two cannot be told apart.
 */
export const resetUseSchema = z
  .object({
    scope: scopeSchema,
    count: z.number().int().positive().max(MAX_OFFERS),
    cause: z.enum(["used", "expired-or-used"]),
    /** The earlier reading still showed them. */
    after: instant,
    /** The later reading no longer did. */
    before: instant,
  })
  .strict();
export type ResetUse = z.infer<typeof resetUseSchema>;

export const scopeKey = (scope: ResetOfferScope): string =>
  scope.kind === "week" ? "week" : `model:${scope.model}`;

const dayStart = (day: string): number => Date.parse(`${day}T00:00:00Z`);
/** The last moment a calendar day is still running anywhere (UTC-12). */
const latestEndOf = (day: string): number => dayStart(day) + DAY_MS + 12 * HOUR_MS;
/** The first moment a calendar day is over anywhere (UTC+14). */
const earliestEndOf = (day: string): number => dayStart(day) + DAY_MS - 14 * HOUR_MS;

const MONTH =
  "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|" +
  "sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?";
const WEEKDAY = "(?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*,?\\s+)?";
const ORDINAL = "(?:st|nd|rd|th)?";
const YEAR = "(?:,?\\s+(\\d{4}))?";
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?!\d)/;
const MONTH_FIRST = new RegExp(
  `^${WEEKDAY}${MONTH}\\s+(\\d{1,2})${ORDINAL}${YEAR}(?![\\d\\w])`,
  "i"
);
const DAY_FIRST = new RegExp(`^${WEEKDAY}(\\d{1,2})${ORDINAL}\\s+${MONTH}${YEAR}(?![\\d\\w])`, "i");
const MONTH_NAMES = [
  "jan",
  "feb",
  "mar",
  "apr",
  "may",
  "jun",
  "jul",
  "aug",
  "sep",
  "oct",
  "nov",
  "dec",
];

function calendarDay(year: number, month: number, day: number): string | null {
  const at = new Date(Date.UTC(year, month, day));
  const same =
    at.getUTCFullYear() === year && at.getUTCMonth() === month && at.getUTCDate() === day;
  return same ? at.toISOString().slice(0, 10) : null;
}

/**
 * The calendar day a date text names, or null. A text without a year means the next such day:
 * an expiry lies ahead of the reading that shows it.
 */
export function parsePageDate(text: string, readAt: number): string | null {
  const iso = ISO_DATE.exec(text);
  if (iso) return calendarDay(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
  const monthFirst = MONTH_FIRST.exec(text);
  const dayFirst = monthFirst ? null : DAY_FIRST.exec(text);
  const [name, dayText, yearText] = monthFirst
    ? [monthFirst[1], monthFirst[2], monthFirst[3]]
    : dayFirst
      ? [dayFirst[2], dayFirst[1], dayFirst[3]]
      : [undefined, undefined, undefined];
  if (name === undefined || dayText === undefined) return null;
  const month = MONTH_NAMES.indexOf(name.slice(0, 3).toLowerCase());
  if (month === -1) return null;
  const day = Number(dayText);
  if (yearText !== undefined) return calendarDay(Number(yearText), month, day);
  const year = new Date(readAt).getUTCFullYear();
  const thisYear = calendarDay(year, month, day);
  return thisYear !== null && latestEndOf(thisYear) >= readAt
    ? thisYear
    : calendarDay(year + 1, month, day);
}

const SECTION_HEADING = /^limit resets$/i;
/** Lines the page puts after the part; one of them must follow a list of offers. */
const SECTION_END = /^(?:usage credits|give friends a free week|last updated\b.*)$/i;
/** The whole line: the same words with more after them are not the page's empty state. */
const EMPTY_STATE = /^no resets right now[.!]?$/i;
const EMPTY_HINT = /^when you get one, it shows up here\b/i;
const SIGNED_OUT = /\b(?:log in|sign in|sign up|continue with (?:google|email|sso|apple))\b/i;
const EXPIRY =
  /\b(?:expires?|expiring|valid (?:until|through|thru)|use (?:it |them )?by)\b[\s:]*(?:on\s+)?/i;
/** All that may follow an expiry date on its line: a time of day. */
const AFTER_DATE =
  /^(?:,? ?(?:at )?\d{1,2}(?::\d{2}(?: ?[ap]\.?m\.?)?| ?[ap]\.?m\.?)(?: (?:utc|gmt|[ecmp][sd]t))?)?\.?$/i;
/** A control that hides part of the list: reading on would mean pressing it. */
const COLLAPSED = /^(?:show|view|see|load|expand)\b.{0,40}$|\bmore$/i;

const dateLength = (text: string): number =>
  (ISO_DATE.exec(text) ?? MONTH_FIRST.exec(text) ?? DAY_FIRST.exec(text))?.[0].length ?? 0;

/**
 * The expiry a line states, with the words in front of it. A date counts only after a word that
 * calls it the expiry: a bare date could be the day the offer was granted.
 */
function expiryOf(
  line: string,
  readAt: number
): { label: string; day: string } | "unreadable" | null {
  const phrase = EXPIRY.exec(line);
  if (!phrase) return null;
  const dated = line.slice(phrase.index + phrase[0].length);
  const day = parsePageDate(dated, readAt);
  // Words after the date can change what the row means ("· Used"), so they are not read past.
  if (day === null || !AFTER_DATE.test(dated.slice(dateLength(dated)))) return "unreadable";
  return { label: line.slice(0, phrase.index), day };
}

const compareOffers = (a: ResetOffer, b: ResetOffer): number =>
  `${a.expiresOn} ${scopeKey(a.scope)}` < `${b.expiresOn} ${scopeKey(b.scope)}` ? -1 : 1;

/** Reads the part "Limit resets" out of the visible text of the usage page. */
export function parseUsagePage(
  text: string,
  readAt: number,
  source: string = USAGE_PAGE_SOURCE
): ResetOfferReading {
  const unknown = (reason: ResetOfferUnknownReason): ResetOfferReading => ({
    kind: "unknown",
    readAt,
    source,
    reason,
  });
  if (text.length > MAX_PAGE_CHARS) return unknown("too-large");
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line !== "");
  const starts = lines.flatMap((line, index) => (SECTION_HEADING.test(line) ? [index] : []));
  const [start, ...repeats] = starts;
  if (start === undefined) return unknown(SIGNED_OUT.test(text) ? "signed-out" : "section-missing");
  if (repeats.length > 0) return unknown(UNRECOGNIZED);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => SECTION_END.test(line));
  const section = end === -1 ? rest : rest.slice(0, end);
  if (section.some((line) => EMPTY_STATE.test(line))) {
    return section.every((line) => EMPTY_STATE.test(line) || EMPTY_HINT.test(line))
      ? { kind: "known", readAt, source, offers: [] }
      : unknown(UNRECOGNIZED);
  }
  // A list with nothing known after it may be cut off, and a cut list has no count.
  if (end === -1 || section.length === 0 || section.length > MAX_SECTION_LINES) {
    return unknown(UNRECOGNIZED);
  }
  if (section.some((line) => COLLAPSED.test(line))) return unknown("interaction-required");
  const offers: ResetOffer[] = [];
  let above: OfferTitle | null = null;
  for (const line of section) {
    const expiry = expiryOf(line, readAt);
    if (expiry === "unreadable") return unknown(UNRECOGNIZED);
    if (expiry === null) {
      if (isButtonLabel(line)) continue;
      // Any other line has to be the one title of the next offer. A line that is read past
      // could be a row of its own, or say that the offer above it is gone.
      const title = above === null ? parseOfferTitle(line) : null;
      if (title === null) return unknown(UNRECOGNIZED);
      above = title;
      continue;
    }
    const title = rowTitle(above, expiry.label);
    if (title === null || offers.length + title.count > MAX_OFFERS) return unknown(UNRECOGNIZED);
    const scope: ResetOfferScope =
      title.model === null ? { kind: "week" } : { kind: "model", model: title.model };
    for (let i = 0; i < title.count; i++) offers.push({ scope, expiresOn: expiry.day });
    above = null;
  }
  if (above !== null || offers.length === 0) return unknown(UNRECOGNIZED);
  return { kind: "known", readAt, source, offers: offers.sort(compareOffers) };
}

/** Where page text comes from. It hands over text and nothing else: it cannot act on the page. */
export interface ResetOfferSource {
  readonly name: string;
  readonly text: () => Promise<string>;
}

/** One reading from a source. A source that fails is an `unreachable` reading, not an error. */
export async function readResetOffers(
  source: ResetOfferSource,
  now: number
): Promise<ResetOfferReading> {
  let text: string;
  try {
    text = await source.text();
  } catch {
    // intentional-swallow: the failure is the reading; its message can carry page content
    return { kind: "unknown", readAt: now, source: source.name, reason: "unreachable" };
  }
  return parseUsagePage(text, now, source.name);
}

/** What disappeared between two known readings, one record per scope. */
export function usesBetween(earlier: KnownResetOffers, later: KnownResetOffers): ResetUse[] {
  if (later.readAt <= earlier.readAt) return [];
  const scopes = new Map(earlier.offers.map((offer) => [scopeKey(offer.scope), offer.scope]));
  const uses: ResetUse[] = [];
  for (const [key, scope] of [...scopes].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const before = earlier.offers.filter((offer) => scopeKey(offer.scope) === key);
    const kept = later.offers.filter((offer) => scopeKey(offer.scope) === key);
    const drop = before.length - kept.length;
    if (drop <= 0) continue;
    const remaining = kept.map((offer) => offer.expiresOn);
    const gone = before.filter((offer) => {
      const at = remaining.indexOf(offer.expiresOn);
      if (at !== -1) remaining.splice(at, 1);
      return at === -1;
    });
    const mayHaveExpired = gone.some((offer) => earliestEndOf(offer.expiresOn) <= later.readAt);
    uses.push({
      scope,
      count: drop,
      cause: mayHaveExpired ? "expired-or-used" : "used",
      after: earlier.readAt,
      before: later.readAt,
    });
  }
  return uses;
}

/** What a store holds for one account. `readAt` of a row is when it was last seen unchanged. */
export interface ResetOfferView {
  readonly latest: ResetOfferReading | null;
  readonly lastKnown: KnownResetOffers | null;
  readonly uses: readonly ResetUse[];
}

export interface ResetOfferReport {
  /** `current` and `stale` describe a known reading; the other three have none that is current. */
  readonly status: "current" | "stale" | "unknown" | "never-read" | "unavailable";
  readonly staleAfterMs: number;
  /** The last known reading, also when a later attempt failed. Null when there never was one. */
  readonly reading: {
    readonly source: string;
    readonly readAt: number;
    readonly ageMs: number;
    readonly stale: boolean;
    /** Offers not yet past their expiry day anywhere. */
    readonly count: number;
    readonly offers: readonly (ResetOffer & { readonly expired: boolean })[];
  } | null;
  /** The latest attempt, when it could not be read. */
  readonly lastAttempt: {
    readonly source: string;
    readonly readAt: number;
    readonly ageMs: number;
    readonly reason: ResetOfferUnknownReason;
  } | null;
  readonly uses: readonly ResetUse[];
  readonly explanation: string;
}

function ageText(ms: number): string {
  if (ms < HOUR_MS) return `${Math.max(0, Math.round(ms / 60_000))} min`;
  return ms < 2 * DAY_MS ? `${Math.round(ms / HOUR_MS)} h` : `${Math.round(ms / DAY_MS)} days`;
}

function offersText(offers: readonly ResetOffer[]): string {
  if (offers.length === 0) return "no unused resets";
  const rows = offers.map(
    (o) => `${o.scope.kind === "week" ? "the whole week" : o.scope.model} until ${o.expiresOn}`
  );
  return `${offers.length} unused: ${rows.join(", ")}`;
}

/** The stored reading with its age. A null view means the store could not be opened. */
export function reportResetOffers(
  view: ResetOfferView | null,
  now: number,
  staleAfterMs: number = RESET_OFFER_STALE_AFTER_MS
): ResetOfferReport {
  const again = `Read ${USAGE_PAGE_URL} (text only, no clicks) and pass it to capacity reset-offers.`;
  const empty = { staleAfterMs, reading: null, lastAttempt: null, uses: [] };
  if (view === null) {
    const explanation = "The stored readings could not be opened, so unused resets are not known.";
    return { status: "unavailable", ...empty, explanation };
  }
  const { latest, lastKnown } = view;
  if (latest === null) {
    return {
      status: "never-read",
      ...empty,
      explanation: `Unused resets were never read. ${again}`,
    };
  }
  const known = latest.kind === "known" ? latest : lastKnown;
  const ageMs = known === null ? 0 : now - known.readAt;
  const stale = ageMs > staleAfterMs || ageMs < -READ_AT_SKEW_MS;
  const live = known === null ? [] : known.offers.filter((o) => latestEndOf(o.expiresOn) >= now);
  const reading =
    known === null
      ? null
      : {
          source: known.source,
          readAt: known.readAt,
          ageMs,
          stale,
          count: live.length,
          offers: known.offers.map((o) => ({ ...o, expired: !live.includes(o) })),
        };
  const seen = reading === null ? "" : `${offersText(live)}, read ${ageText(ageMs)} ago`;
  if (latest.kind === "unknown") {
    const earlier =
      reading === null ? "There is no earlier reading." : `The earlier reading: ${seen}.`;
    return {
      status: "unknown",
      staleAfterMs,
      reading,
      lastAttempt: {
        source: latest.source,
        readAt: latest.readAt,
        ageMs: now - latest.readAt,
        reason: latest.reason,
      },
      uses: view.uses,
      explanation: `Not known: the last read failed (${latest.reason}). ${earlier} ${again}`,
    };
  }
  const explanation = stale
    ? `Stale, not current: ${seen}; older than ${ageText(staleAfterMs)}. ${again}`
    : `${seen.charAt(0).toUpperCase()}${seen.slice(1)}.`;
  return {
    status: stale ? "stale" : "current",
    staleAfterMs,
    reading,
    lastAttempt: null,
    uses: view.uses,
    explanation,
  };
}

export type ResetOfferLookup = (accountBinding: string) => Promise<ResetOfferView | null>;

/** The report for one account. A lookup that throws is reported as `unavailable`. */
export async function storedResetOffers(
  lookup: ResetOfferLookup,
  accountBinding: string,
  now: number
): Promise<ResetOfferReport> {
  try {
    return reportResetOffers(await lookup(accountBinding), now);
  } catch {
    // intentional-swallow: store errors can carry paths; the outcome is an explicit unavailable
    return reportResetOffers(null, now);
  }
}
