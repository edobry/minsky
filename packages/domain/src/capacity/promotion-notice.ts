/**
 * Noticing a Claude usage boost from Claude Code's own cached notice (mt#5799).
 *
 * Claude Code keeps the promotion notices it shows in its local state file. The bounded scan
 * (`scanClaudePromotionNotice` in `local-sources.ts`) hands this module the little it may keep,
 * and `detectPromotionNotice` decides, purely, whether there is anything to raise:
 * - a **dated** candidate: a complete promotion record with exact times, ready for the operator
 *   to accept or decline. Nothing here saves it;
 * - the **wording** alone, when no single dated entry can be trusted. A date that appears only
 *   in the wording is never turned into an instant;
 * - nothing.
 *
 * The fields are undocumented and Claude Code can rename or drop them at any time, so "nothing"
 * means "none seen", never "no promotion". The cache belongs to the installation: right after an
 * account switch it can still describe the previous account.
 */
import { z } from "zod";
import { safeTruncate } from "@minsky/shared/safe-truncate";
import {
  promotionInstant,
  earliestStart,
  promotionRecordSchema,
  type PromotionEntry,
  type PromotionRecord,
} from "./promotions";

const DAY_MS = 86_400_000;
/** Claude Code refreshes the cache within minutes while in use; a day covers a night's gap. */
const MAX_CACHE_AGE_MS = DAY_MS;
const MAX_WINDOW_MS = 90 * DAY_MS;
export const MAX_NOTICE_TEXT_CHARS = 200;

/** A dated entry reduced to its window and its advertised factor. */
export interface DatedBoost {
  readonly from: number;
  readonly to: number;
  readonly maxFactor: number;
}

/** Everything the scan may return from the state file. */
export interface PromotionNoticeSource {
  /** The cache's own timestamp; its age is judged by `detectPromotionNotice`. */
  readonly cachedAt: number | null;
  /** The readable text of the notice list's items, in order. */
  readonly texts: readonly string[];
  /** Every entry that has the shape of a dated boost. */
  readonly dated: readonly DatedBoost[];
}

export type PromotionNotice =
  | {
      readonly kind: "dated";
      readonly record: PromotionRecord;
      /** The account already decided this boost, but with an earlier end. */
      readonly extension: boolean;
      /**
       * For an extension: the added time alone, so that declining it leaves the decided boost and
       * what it keeps out of calibration as they are.
       */
      readonly declineRecord?: PromotionRecord;
    }
  | {
      readonly kind: "wording";
      readonly text: string;
      /** A dated boost that has not started yet: it can be recorded from then on. */
      readonly startsAt?: number;
    };

const noticeItem = z.object({ text: z.string() });

/** The items' texts, or null when the value is not a list with something in it. */
export function noticeTexts(list: unknown): string[] | null {
  if (!Array.isArray(list) || list.length === 0) return null;
  return list.flatMap((entry) => {
    const parsed = noticeItem.safeParse(entry);
    return parsed.success ? [parsed.data.text] : [];
  });
}

const FACTOR_LABEL = /^(?:up to )?(\d{1,3}(?:\.\d{1,3})?)x$/i;
// `Date.parse` rolls an impossible day over into the next month; this format check does not.
const isoInstant = z.iso.datetime({ offset: true }).transform((text) => Date.parse(text));

/** The only members of a dated entry that are read. */
export const DATED_BOOST_FIELDS = ["from", "to", "label", "notice"] as const;

const datedBoost = z
  .object({
    from: isoInstant,
    to: isoInstant,
    label: z.string().trim().regex(FACTOR_LABEL),
    notice: z.string().regex(/\busage\b/i),
  })
  .refine(({ from, to }) => from < to && to - from <= MAX_WINDOW_MS);

/**
 * Recognizes a dated boost by its shape, since its key is a code name that will probably change.
 * A factor outside the record's range still counts as a match here, so that it leaves the
 * wording alone instead of making another entry look like the only one.
 */
export function matchDatedBoost(value: unknown): DatedBoost | null {
  const parsed = datedBoost.safeParse(value);
  if (!parsed.success) return null;
  const { from, to, label } = parsed.data;
  return { from, to, maxFactor: Number(FACTOR_LABEL.exec(label)?.[1]) };
}

/** Plain text on one line: no control, formatting or unpaired surrogate characters. */
function plainText(raw: string): string {
  const text = raw
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/[\p{Cf}\p{Cs}]+/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  return safeTruncate(text, MAX_NOTICE_TEXT_CHARS, "head").trimEnd();
}

function candidateRecord(boost: DatedBoost, observedAt: number): PromotionRecord | null {
  const parsed = promotionRecordSchema.safeParse({
    // Named after its start, so an extension becomes a new version of the same record.
    id: `claude-boost-${new Date(boost.from).toISOString().slice(0, 10)}`,
    provider: "anthropic",
    plan: null,
    source: "operator-observed",
    observedAt,
    // The provider states its times in Pacific time.
    timezone: "America/Los_Angeles",
    start: { exact: boost.from, notBefore: null, notAfter: null },
    endsAt: boost.to,
    terms: {
      kind: "usage-boost",
      maxFactor: boost.maxFactor,
      provenFactor: null,
      pools: null,
      models: null,
      surfaces: null,
      peakExceptions: "unknown",
      meterBasis: "unknown",
    },
  });
  return parsed.success ? parsed.data : null;
}

/**
 * The ends of this account's decided boosts that overlap the candidate. Decided means that the
 * current version is confirmed (either way) or withdrawn: `foldPromotions` drops a confirmation
 * when a new version is recorded.
 */
function decidedEnds(
  entries: ReadonlyMap<string, PromotionEntry>,
  candidate: DatedBoost
): number[] {
  return [...entries.values()]
    .filter(
      ({ record, confirmation, withdrawnAt }) =>
        record.provider === "anthropic" &&
        record.terms.kind === "usage-boost" &&
        (confirmation !== null || withdrawnAt !== null) &&
        // The same earliest start that calibration isolation uses.
        earliestStart(record) < candidate.to &&
        candidate.from < record.endsAt
    )
    .map(({ record }) => record.endsAt);
}

/** The part of an extended boost after `from`, under its own id. */
function addedTime(record: PromotionRecord, from: number): PromotionRecord {
  return {
    ...record,
    id: `${record.id}-ext-${new Date(record.endsAt).toISOString().slice(0, 10)}`,
    start: { exact: from, notBefore: null, notAfter: null },
  };
}

/**
 * What to raise about the cached notice, for one account.
 *
 * `entries` is that account's own promotion history, or null when it could not be read. Without
 * it a dated boost is not raised, because it may already have been decided.
 */
export function detectPromotionNotice(
  source: PromotionNoticeSource | null,
  entries: ReadonlyMap<string, PromotionEntry> | null,
  now: number
): PromotionNotice | null {
  if (source === null) return null;
  const cachedAt = promotionInstant.safeParse(source.cachedAt);
  if (!cachedAt.success) return null;
  if (cachedAt.data > now || now - cachedAt.data > MAX_CACHE_AGE_MS) return null;

  const running = source.dated.filter(({ to }) => to > now);
  // The wording describes the boost that has just ended.
  if (running.length === 0 && source.dated.length > 0) return null;
  const [boost, another] = running;
  const candidate =
    boost === undefined || another !== undefined ? null : candidateRecord(boost, cachedAt.data);
  // One that has not started is only quoted: nobody can yet say whether the account has it.
  const upcoming = boost !== undefined && candidate !== null && boost.from > now ? boost : null;
  const startsAt = upcoming?.from ?? null;
  const record = upcoming === null ? candidate : null;
  if (upcoming !== null && entries !== null) {
    if (decidedEnds(entries, upcoming).some((end) => end >= upcoming.to)) return null;
  }
  if (boost !== undefined && record !== null) {
    if (entries === null) return null;
    const ends = decidedEnds(entries, boost);
    if (ends.some((end) => end >= boost.to)) return null;
    if (ends.length === 0) return { kind: "dated", record, extension: false };
    const declineRecord = addedTime(record, Math.max(...ends));
    return { kind: "dated", record, extension: true, declineRecord };
  }
  const text = source.texts.map(plainText).find((candidate) => candidate !== "");
  if (text === undefined) return null;
  return { kind: "wording", text, ...(startsAt === null ? {} : { startsAt }) };
}
