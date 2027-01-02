/**
 * Reduce one anonymous codex-resets.com status response. The mirror and every copy of a
 * post are one source. Even a public execution report says nothing about a local allowance.
 */
import { z } from "zod";
import {
  civil,
  creditWords,
  dayWords,
  hedgeWords,
  promotionWords,
  readResetDay,
  resetDaySchema,
} from "./reset-day";
import {
  RESET_DAY_CHANGES_LIMIT,
  resetDayChangeSchema,
  resetDayRevision,
  sameDay,
  withResetDay,
} from "./reset-day-changes";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
export const RESET_NOTICE_MAX_BACKOFF_MS = HOUR_MS;
// Shared cache max-age and stale-while-revalidate, respectively.
export const RESET_NOTICE_FRESH_MS = 5 * MINUTE_MS;
const HISTORY_LIMIT = 64; // Even with the longest IDs, well under the 64 KiB marker limit.
const SOURCE = "https://x.com/thsottiaux/status/";
const id = z.string().regex(/^[1-9]\d{0,19}$/);
const epoch = z.int().nonnegative().max(8.64e15);
const instant = z.iso.datetime({ offset: true }).transform(Date.parse).pipe(epoch);
const zone = z.enum(["PT", "PST", "PDT", "Pacific"]);
const errors = ["network", "http", "too-large", "invalid", "rate-limit"] as const;

const recoverable = ["withdrawn", "ambiguous-time", "time-mismatch", "tracker-dispute"] as const;
const recoverableCause = z.enum(recoverable);

const evidence = {
  // Missing in older markers. "by" includes "before" and is only an upper bound.
  bound: z.enum(["at", "by"]).optional(),
  suspendedFor: recoverableCause.optional(),
  disputedAt: epoch.optional(),
  id,
  sourceUrl: z.string(),
  announcedAt: epoch,
  firstSeenAt: epoch,
  updatedAt: epoch,
  supersededBy: id.nullable(),
  status: z.enum(["scheduled", "cancelled", "confirmed", "uncertain"]),
};

function validSource(row: { id: string; sourceUrl: string }) {
  return row.sourceUrl === `${SOURCE}${row.id}`;
}

const promise = { ...evidence, kind: z.literal("promise"), deadline: epoch, zone };
const notice = z.strictObject(promise).refine(validSource);

const otherKinds = ["hint", "banked", "personal", "promotion"] as const;
const sourceReasons = ["source-stale", "no-schedule", "observed"] as const;
const timeReasons = ["ambiguous-time", "time-mismatch", "elapsed"] as const;
const changes = [
  "withdrawn",
  "conflict",
  "cancelled",
  "confirmed",
  "tracker-dispute",
  "needs-agreement",
] as const;
const archived = z
  .strictObject({
    ...evidence,
    kind: z.enum(["promise", "confirmation", "cancellation", ...otherKinds]),
    deadline: epoch.nullable(),
    zone: zone.nullable(),
  })
  .refine(validSource);

// Keep a bounded inbox of validated facts. Raw public strings and account details never enter it.
export const RESET_NEWS_LIMIT = 32;
const resetEvent = z
  .strictObject({
    seq: z.int().positive(),
    post: id,
    target: id.nullable(),
    publishedAt: epoch,
    capturedAt: epoch.nullable(),
    detectedAt: epoch,
    version: z.int().positive().optional(),
    kind: z.enum([
      "announced",
      "hint",
      "conflict",
      "corrected",
      "cancelled",
      "withdrawn",
      "confirmed",
      "restored",
      "imminent",
      "estimate",
      "revision",
      "retracted",
    ]),
    association: z.enum(["same", "unknown", "other-reply"]),
    minutes: z.int().positive().max(60).optional(),
    deadline: epoch.optional(),
    bound: z.enum(["by", "at"]).optional(),
    withheld: z.literal(true).optional(),
    otherDeadline: epoch.optional(),
  })
  .refine(
    (e) =>
      e.publishedAt <= (e.capturedAt ?? e.detectedAt) &&
      (e.capturedAt ?? e.detectedAt) <= e.detectedAt
  );
// Newest accepted revision per post, independent of the bounded delivery log.
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z
  .strictObject({
    post: id,
    publishedAt: epoch,
    capturedAt: epoch,
    version: z.int().positive(),
    captureId: z.uuid(),
    // Unbound cache entries can establish order but cannot verify a recheck.
    bodyHash: fingerprint.optional(),
    removed: z.boolean(),
    evaluated: z.boolean().optional(),
    recheck: z.strictObject({ at: epoch, changed: z.boolean() }).optional(),
  })
  .refine((r) => r.publishedAt <= r.capturedAt && (!r.recheck || r.capturedAt <= r.recheck.at));
const bulletin = z.strictObject({
  versions: z.array(revision).max(RESET_NEWS_LIMIT).optional(),
  // Bound conflict evidence across the whole bulletin, not per version.
  undatedConflicts: z
    .array(
      z.strictObject({
        post: id,
        captureId: z.uuid(),
        fingerprint,
        at: epoch,
      })
    )
    .max(RESET_NEWS_LIMIT)
    .optional(),
  // A rejected page can precede the first saved version of this post.
  pageConflicts: z
    .array(z.strictObject({ post: id, fingerprint, at: epoch }))
    .max(RESET_NEWS_LIMIT)
    .optional(),
  resolvedConflicts: z
    .array(z.strictObject({ post: id, fingerprint }))
    .max(RESET_NEWS_LIMIT)
    .optional(),
  withheld: id.optional(),
  nextAt: epoch,
  comparison: z.enum(["other-post", "unknown", "same-post", "conflict", "withdrawn"]),
  otherDeadline: epoch.optional(),
  archive: z.enum(["matched", "historical", "inconsistent", "unknown"]),
  feed: z.enum(["ok", "invalid", "unavailable", "inactive"]),
  retry: z.strictObject({ until: epoch, failures: z.int().positive() }).optional(),
  events: z
    .array(resetEvent)
    .max(RESET_NEWS_LIMIT)
    .refine((rows) => rows.every((row, i) => i === 0 || row.seq === (rows[i - 1]?.seq ?? 0) + 1)),
});
export type ResetBulletin = z.infer<typeof bulletin>;
export type ResetNews = z.infer<typeof resetEvent>;

export const resetNoticeStateSchema = z.strictObject({
  bulletin: bulletin.optional(),
  source: z.literal("codex-resets.com"),
  scope: z.literal("public-codex"),
  confidence: z.literal("single-source"),
  beaconCursor: epoch.optional(),
  beaconBackoff: z.strictObject({ until: epoch, failures: z.int().positive() }).optional(),
  corroboratedUntil: epoch.optional(),
  corroboration: z.enum(["agreed", "disagreed", "unavailable"]).optional(),
  health: z.enum(["ok", "unknown", "stale", "conflict", "error"]),
  reason: z
    .enum([...errors, ...otherKinds, ...sourceReasons, ...timeReasons, ...changes])
    .nullable(),
  checkedAt: epoch,
  lastSuccessAt: epoch.nullable(),
  nextCheckAt: epoch,
  failures: z.int().nonnegative(),
  cursor: epoch.nullable(),
  notice: notice.nullable(),
  archive: z.array(archived).max(HISTORY_LIMIT),
  // Absent in older records, and whenever the schedule names no day.
  resetDay: resetDaySchema.optional(),
  // Oldest first. The last one describes the day above, or how it went away.
  resetDayChanges: z.array(resetDayChangeSchema).max(RESET_DAY_CHANGES_LIMIT).optional(),
});

export type ResetNoticeState = z.infer<typeof resetNoticeStateSchema>;
type Notice = z.infer<typeof notice>;
type Entry = z.infer<typeof archived>;
type Failure = { kind: "error"; reason: (typeof errors)[number]; retryAt?: number };
type Input = { kind: "ok"; payload: unknown } | Failure;

// Only the v1 fields used for evidence. Neither stats nor an AI-classified watch is a promise.
const post = z.object({
  id: z.string().min(1).max(64),
  reset_type: z.enum(["regular", "banked"]),
  announced_at: instant,
  text: z.string().max(4096),
  source: z.union([
    z.object({ type: z.literal("observed") }),
    z.object({ type: z.literal("x_post"), author: z.literal("thsottiaux"), url: z.string() }),
  ]),
});
type Post = z.infer<typeof post>;
const scheduled = post.extend({
  status: z.literal("scheduled"),
  scheduled_for: instant.nullable(),
});
const envelope = z.object({
  meta: z.object({ api_version: z.literal("v1"), generated_at: instant }),
  data: z.object({
    scheduled_reset: scheduled.nullable(),
    latest_reset: post.nullable(),
    active_watch: z.unknown().optional(),
  }),
});

function validPost(item: Post | null, generated: number) {
  if (!item) return true;
  if (item.announced_at > generated) return false;
  return (
    item.source.type === "observed" ||
    (id.safeParse(item.id).success && validSource({ id: item.id, sourceUrl: item.source.url }))
  );
}

const clauses = (text: string) => text.trim().split(/[.!](?:\s+|$)/);
const subject = /^(?:(?:another|second|a second|new) )?(?:codex )?reset\b/i;
const timing =
  /^(?: (?:lands|landing|will land|coming|is coming))?(?: (?:today|tomorrow))? (?:before|by|at)\s+(1[0-2]|[1-9])(?::([0-5]\d))?\s*([ap])m\s*(pst|pdt|pt|pacific(?: time)?)(?: (?:today|tomorrow))?$/i;
const clockWords = /\b\d+(?::\d+)?\s*[ap]m\b/gi;

// Only resolve “another one” when a completed reset is the sole possible referent.
// An optional trailing short link is never followed. Keep all clock/day checks below.
const followOn =
  /^(?:plus |codex )?reset (?:got a bit stuck, but (?:is )?done now|(?:is )?done now|completed)[.!] tomorrow there is another one(?: to celebrate the holidays)?[.!] lands ((?:by|at|before) [^.!?]+)[.!]?(?: https:\/\/t\.co\/[a-z0-9]+)?$/i;

function scheduledClause(text: string) {
  const next = followOn.exec(text.trim().replace(/\s+/g, " "));
  if (next) return `Reset tomorrow ${next[1]}`;
  return clauses(text).find((part) => subject.test(part) && part.match(clockWords));
}

export function readDeadline(item: Pick<Post, "text" | "announced_at">) {
  const { text, announced_at: at } = item;
  const clause = scheduledClause(text);
  if (!clause || text.match(clockWords)?.length !== 1) return null;
  const match = timing.exec(clause.replace(subject, ""));
  const days = clause.match(dayWords) ?? [];
  if (!match || days.length > 1 || days.length !== (text.match(dayWords) ?? []).length) return null;

  const [, hour = "", minute = "0", meridiem = "", label = ""] = match;
  const zoneName = label.toLowerCase().startsWith("pacific") ? "Pacific" : label.toUpperCase();
  const basis = zone.safeParse(zoneName);
  if (!basis.success) return null;
  const h = (Number(hour) % 12) + (meridiem.toLowerCase() === "p" ? 12 : 0);
  const target = h * 60 + Number(minute);
  const day = civil(at).day + (days[0]?.toLowerCase() === "tomorrow" ? 24 * HOUR_MS : 0);
  // Round-trip each possible Pacific offset. A spring gap has no match. A fall fold needs
  // an explicit PST/PDT designation. Reject an abbreviation that contradicts the calendar.
  const offsets = basis.data === "PST" ? [8] : basis.data === "PDT" ? [7] : [7, 8];
  const valid = offsets
    .map((offset) => day + target * MINUTE_MS + offset * HOUR_MS)
    .filter((ms) => {
      const local = civil(ms);
      return local.day === day && local.minute === target;
    });
  const [deadline] = valid;
  if (valid.length !== 1 || deadline === undefined || deadline <= at) return null;
  const bound = /\bat\s+\d/i.test(clause) ? ("at" as const) : ("by" as const);
  return { deadline, zone: basis.data, bound };
}

// Interpret only narrowly recognizable clauses from an attributed post. External strings
// never enter the marker, except the validated decimal ID and its canonical link.
const completion =
  /(?:^|[.!]\s+)(?:mostly propagated|(?:codex )?reset (?:has )?(?:completed|landed|propagated|is complete))(?=[.!]|$)/i;
const cancellation = /(?:^|[.!]\s+)(?:codex )?reset (?:is |was |has been )?cancell?ed(?=[.!]|$)/i;

// An announcement to everyone names everyone's limits. A reply speaks to one person.
const everyonesLimits = /\byour (?:(?:codex|rate|usage|weekly) )*(?:limits?|usage)\b/gi;

function nonPromise(item: Post) {
  if (item.reset_type === "banked" || creditWords.test(item.text)) return "banked";
  const text = item.text.startsWith("@") ? item.text : item.text.replace(everyonesLimits, "");
  if (/\b(?:your|my|personal|rollover)\b/i.test(text)) return "personal";
  if (promotionWords.test(item.text)) return "promotion";
  if (hedgeWords.test(item.text)) return "hint";
  return null;
}

function classify(item: Post, fromSchedule: boolean): Entry["kind"] {
  const excluded = nonPromise(item);
  if (excluded) return excluded;
  if (cancellation.test(item.text)) return "cancellation";
  if (!fromSchedule && completion.test(item.text)) return "confirmation";
  return fromSchedule &&
    (scheduledClause(item.text) || clauses(item.text).some((part) => subject.test(part)))
    ? "promise"
    : "hint";
}

function entry(item: Post, kind: Entry["kind"], now: number): Entry {
  return {
    id: item.id,
    kind,
    sourceUrl: `${SOURCE}${item.id}`,
    announcedAt: item.announced_at,
    firstSeenAt: now,
    updatedAt: now,
    supersededBy: null,
    deadline: null,
    zone: null,
    status:
      kind === "confirmation" ? "confirmed" : kind === "cancellation" ? "cancelled" : "uncertain",
  };
}

function remember(state: ResetNoticeState, row: Entry) {
  const seen = state.archive.some(
    (old) =>
      old.id === row.id &&
      old.kind === row.kind &&
      old.deadline === row.deadline &&
      old.status === row.status
  );
  if (seen) return false;
  state.archive = [...state.archive, row].slice(-HISTORY_LIMIT);
  return true;
}

function terminal(current: Notice) {
  return current.status === "confirmed" || current.status === "cancelled";
}

/** Accept only an explicit, linked update. Keep the displaced identity in the archive.
 * A correction is a provisional target, never a second attestation or a grant. */
export function supersedeReset(
  state: ResetNoticeState,
  change: Omit<ResetNews, "seq">,
  zoneName?: Notice["zone"]
) {
  const old = state.notice;
  if (
    !old ||
    terminal(old) ||
    change.target !== old.id ||
    change.association !== "same" ||
    change.publishedAt <= old.announcedAt
  )
    return;
  const cancelled = change.kind === "cancelled";
  if (!cancelled && (change.kind !== "corrected" || !change.deadline || !zoneName)) return;
  const action = { updatedAt: change.detectedAt, supersededBy: change.post };
  state.health = "unknown";
  state.corroboration = "unavailable";
  delete state.corroboratedUntil;
  if (cancelled) {
    state.notice = { ...old, ...action, status: "cancelled" };
    state.reason = "cancelled";
    return;
  }
  if (!zoneName || !change.deadline) return;
  remember(state, { ...old, ...action, status: "uncertain" });
  state.notice = {
    id: change.post,
    sourceUrl: SOURCE + change.post,
    kind: "promise",
    status: "uncertain",
    zone: zoneName,
    announcedAt: change.publishedAt,
    deadline: change.deadline,
    bound: change.bound,
    firstSeenAt: change.detectedAt,
    updatedAt: change.detectedAt,
    supersededBy: null,
    suspendedFor: "ambiguous-time",
    disputedAt: change.detectedAt,
  };
  state.reason = "needs-agreement";
}

/** The capture ledger validates source order before applying a revision. A cached
 * schedule can arrive locally after this revision was captured upstream. */
export function revisedReset(
  state: ResetNoticeState,
  row: {
    sourceId: string;
    sourceTimestamp: number;
    capturedAt: number;
    version: number;
    textFull: string;
  },
  now: number
): Omit<ResetNews, "seq"> | null {
  const old = state.notice;
  if (
    !old ||
    terminal(old) ||
    row.version <= 1 ||
    row.sourceId !== old.id ||
    row.sourceTimestamp !== old.announcedAt
  )
    return null;
  const post: Post = {
    id: old.id,
    announced_at: old.announcedAt,
    text: row.textFull,
    reset_type: "regular",
    source: { type: "x_post", author: "thsottiaux", url: old.sourceUrl },
  };
  const kind = classify(post, true);
  const when = kind === "promise" ? readDeadline(post) : null;
  const change = {
    post: old.id,
    target: old.id,
    association: "same" as const,
    publishedAt: old.announcedAt,
    capturedAt: row.capturedAt,
    version: row.version,
    detectedAt: now,
  };
  if (kind === "cancellation") {
    state.notice = { ...old, updatedAt: now, status: "cancelled", supersededBy: old.id };
    state.health = "unknown";
    state.reason = "cancelled";
    state.corroboration = "unavailable";
    delete state.corroboratedUntil;
    return { ...change, kind: "cancelled" };
  }
  if (!when || when.deadline <= now || (when.deadline === old.deadline && when.bound === old.bound))
    return null;
  remember(state, { ...old, updatedAt: now, status: "uncertain", supersededBy: old.id });
  state.notice = {
    ...old,
    ...when,
    status: "uncertain",
    suspendedFor: "time-mismatch",
    updatedAt: now,
    disputedAt: now,
  };
  state.health = "unknown";
  state.reason = "needs-agreement";
  state.corroboration = "unavailable";
  delete state.corroboratedUntil;
  return { ...change, kind: "corrected", deadline: when.deadline, bound: when.bound };
}

function reconcileLatest(state: ResetNoticeState, latest: Post | null, scheduledId?: string) {
  if (!latest || latest.source.type === "observed") return;
  const kind = classify(latest, false);
  const current = state.notice;
  if (kind === "hint" && (latest.id === scheduledId || latest.id === current?.id)) return;
  const report = entry(latest, kind, state.checkedAt);
  if (!remember(state, report)) return;
  if (!current || terminal(current) || current.id === scheduledId) return;
  if (kind !== "confirmation" && kind !== "cancellation") return;
  // One post can say the earlier reset landed and promise another. Never let it confirm itself.
  if (report.id === current.id || report.announcedAt <= current.announcedAt) return;
  state.notice = {
    ...current,
    status: report.status,
    updatedAt: state.checkedAt,
    supersededBy: report.id,
  };
}

function uncertain(state: ResetNoticeState, reason: ResetNoticeState["reason"]) {
  const current = state.notice;
  const cause = recoverableCause.safeParse(reason);
  const boundary = state.cursor ?? state.checkedAt;
  // Repeated withdrawals move the boundary. Waiting for agreement, an outage or
  // a replay of the same generation must not move it or revive a terminal post.
  if (
    current?.status === "scheduled" ||
    (current?.status === "uncertain" &&
      current.suspendedFor &&
      cause.success &&
      boundary > (current.disputedAt ?? current.updatedAt))
  ) {
    state.notice = {
      ...current,
      status: "uncertain",
      updatedAt: state.checkedAt,
      ...(cause.success ? { suspendedFor: cause.data, disputedAt: boundary } : {}),
    };
  }
  state.health = reason === "conflict" || reason === "time-mismatch" ? "conflict" : "unknown";
  state.reason = reason;
}

function contradicts(current: Entry, proposal: Entry) {
  return current.id === proposal.id
    ? current.announcedAt !== proposal.announcedAt
    : current.announcedAt >= proposal.announcedAt;
}

function reconcileSchedule(state: ResetNoticeState, item: z.infer<typeof scheduled>) {
  const now = state.checkedAt;
  const current = state.notice;
  const kind = classify(item, true);
  const row = entry(item, kind, now);
  const previous = state.archive.find((old) => old.id === row.id);
  row.firstSeenAt = current?.id === row.id ? current.firstSeenAt : (previous?.firstSeenAt ?? now);
  if (kind === "cancellation") {
    if (current && !terminal(current) && !contradicts(current, row)) {
      state.notice = { ...current, status: "cancelled", supersededBy: row.id, updatedAt: now };
    }
    remember(state, row);
    return uncertain(state, "cancelled");
  }
  if (kind !== "promise") {
    remember(state, row);
    return uncertain(state, kind === "confirmation" ? "hint" : kind);
  }
  const when = readDeadline(item);
  if (!when || item.scheduled_for === null || item.scheduled_for !== when.deadline) {
    remember(state, { ...row, deadline: item.scheduled_for, zone: when?.zone ?? null });
    return uncertain(
      state,
      !when || item.scheduled_for === null ? "ambiguous-time" : "time-mismatch"
    );
  }

  const newerReport = state.archive.some(
    (old) => (old.kind === "confirmation" || old.kind === "cancellation") && contradicts(old, row)
  );
  if (newerReport || (current && contradicts(current, row))) {
    remember(state, { ...row, ...when });
    return uncertain(state, "conflict");
  }
  // Recheck a suspended announcement at the same cadence as an agreed one.
  // Otherwise the next due time can fall past the stated deadline.
  if (when.deadline > now && when.deadline - now <= RESET_NOTICE_FRESH_MS)
    state.nextCheckAt = now + MINUTE_MS;
  const sameId = current !== null && current.id === row.id;
  const unchanged = sameId && current.deadline === when.deadline;
  if (unchanged && current.status === "uncertain" && current.suspendedFor && now < when.deadline) {
    // The primary is coherent again. Only a new reading with a matching second
    // interpretation can restore it. Replays and terminal notices cannot qualify.
    return uncertain(state, "needs-agreement");
  }
  if (sameId && (terminal(current) || (unchanged && current.status === "uncertain"))) {
    return uncertain(state, unchanged && now >= current.deadline ? "elapsed" : "conflict");
  }
  if (!unchanged) {
    const replayed = state.archive.some(
      (old) =>
        old.id === row.id &&
        (old.kind === "cancellation" ||
          (old.kind === "promise" && old.deadline === when.deadline && old.supersededBy !== null))
    );
    if (replayed) return uncertain(state, "conflict");
    if (current) {
      remember(state, {
        ...current,
        status: terminal(current) ? current.status : "uncertain",
        updatedAt: now,
        supersededBy: current.supersededBy ?? row.id,
      });
    }
    const candidate = { ...row, ...when, kind: "promise" as const };
    // A deadline edit changes the proposed time but cannot lift a suspension of this post.
    if (sameId && current.status === "uncertain" && current.suspendedFor) {
      state.notice = {
        ...candidate,
        status: "uncertain",
        suspendedFor: current.suspendedFor,
        disputedAt: current.disputedAt ?? current.updatedAt,
      };
      return uncertain(state, now < when.deadline ? "needs-agreement" : "elapsed");
    }
    state.notice = { ...candidate, status: "scheduled" };
  }
  if (unchanged && current.bound !== when.bound && state.notice) {
    state.notice = { ...state.notice, bound: when.bound, updatedAt: now };
  }
  if (when.deadline <= now) return uncertain(state, "elapsed");
}

export function retryResetRead(now: number, failures: number, hint?: number) {
  const retry = typeof hint === "number" && Number.isFinite(hint) ? Math.ceil(hint) : 0;
  const delay = RESET_NOTICE_FRESH_MS * 2 ** Math.min(failures, 4);
  return Math.min(now + RESET_NOTICE_MAX_BACKOFF_MS, Math.max(now + delay, retry));
}

function failed(state: ResetNoticeState, failure: Failure | "source-stale") {
  state.health = failure === "source-stale" ? "stale" : "error";
  state.reason = failure === "source-stale" ? failure : failure.reason;
  const hint = failure === "source-stale" ? undefined : failure.retryAt;
  state.nextCheckAt = retryResetRead(state.checkedAt, state.failures, hint);
  state.failures++;
  return state;
}

/** Only a new tracker generation can show that a day went away. */
function recordResetDay(
  state: ResetNoticeState,
  pending: z.infer<typeof scheduled> | null,
  latest: Post | null
) {
  const last = state.resetDayChanges?.at(-1);
  const { resetDay: day, checkedAt, notice: timed } = state;
  const later = (item: Post | null) =>
    item !== null && item.id !== last?.id && item.announced_at > (last?.announcedAt ?? 0);
  const superseded =
    later(pending) ||
    later(latest) ||
    // The timed reader took over the same post, or the post moved to the results.
    (timed !== null && timed.status !== "cancelled" && timed.id === last?.id) ||
    latest?.id === last?.id;
  const firstSeenAt = state.archive.find((row) => row.id === day?.id)?.firstSeenAt;
  const changes = withResetDay(state.resetDayChanges ?? [], day, checkedAt, {
    firstSeenAt,
    superseded,
  });
  if (changes.length > 0) state.resetDayChanges = changes;
}

export function updateResetNotice(
  previous: ResetNoticeState | null,
  input: Input,
  now: number
): ResetNoticeState {
  const state: ResetNoticeState = {
    source: "codex-resets.com",
    scope: "public-codex",
    confidence: "single-source",
    health: "ok",
    reason: null,
    checkedAt: now,
    lastSuccessAt: previous?.lastSuccessAt ?? null,
    nextCheckAt: now + RESET_NOTICE_FRESH_MS,
    failures: previous?.failures ?? 0,
    cursor: previous?.cursor ?? null,
    ...(previous?.beaconCursor !== undefined ? { beaconCursor: previous.beaconCursor } : {}),
    ...(previous?.bulletin ? { bulletin: previous.bulletin } : {}),
    notice: previous?.notice ?? null,
    archive: previous?.archive ?? [],
    ...(previous?.resetDay && { resetDay: previous.resetDay }),
    ...(previous?.resetDayChanges && { resetDayChanges: previous.resetDayChanges }),
  };
  if (input.kind === "error") return failed(state, input);
  const parsed = envelope.safeParse(input.payload);
  const invalid = { kind: "error", reason: "invalid" } as const;
  if (!parsed.success) return failed(state, invalid);

  const { meta, data } = parsed.data;
  const generated = meta.generated_at;
  const older = state.cursor !== null && generated < state.cursor;
  if (generated > now || now - generated > RESET_NOTICE_FRESH_MS || older) {
    return failed(state, "source-stale");
  }
  const { scheduled_reset: pending, latest_reset: latest } = data;
  if (!validPost(pending, generated) || !validPost(latest, generated))
    return failed(state, invalid);
  state.cursor = generated;
  state.lastSuccessAt = now;
  state.failures = 0;
  reconcileLatest(state, latest, pending?.id);
  if (pending?.source.type === "x_post") {
    reconcileSchedule(state, pending);
  } else if (state.notice && terminal(state.notice)) {
    state.reason = state.notice.status === "confirmed" ? "confirmed" : "cancelled";
  } else if (state.notice) {
    uncertain(state, "withdrawn");
  } else {
    const observed = pending?.source.type === "observed" || latest?.source.type === "observed";
    uncertain(state, observed ? "observed" : data.active_watch ? "hint" : "no-schedule");
  }
  const day = readResetDay(pending);
  // Keep a stated hour while the tracker still files that instant for this announcement.
  const known = previous?.resetDay;
  const kept = known?.id === day?.id && known?.hour?.at === pending?.scheduled_for;
  if (day) state.resetDay = { ...day, ...(kept && known?.hour && { hour: known.hour }) };
  else delete state.resetDay;
  if (!previous || generated !== previous.cursor) {
    recordResetDay(state, pending, latest);
    return state;
  }

  // Only a newer generation can add evidence. The reducer reuses unchanged references,
  // so a different notice or archive at the same cursor means conflicting reports.
  const replay = {
    ...previous,
    checkedAt: now,
    nextCheckAt: Math.max(previous.nextCheckAt, now + MINUTE_MS),
  };
  delete replay.corroboration;
  delete replay.corroboratedUntil;
  if (day?.id !== previous.resetDay?.id || day?.date !== previous.resetDay?.date)
    delete replay.resetDay;
  else if (state.resetDay?.hour?.at !== previous.resetDay?.hour?.at)
    replay.resetDay = state.resetDay;
  if (state.notice !== previous.notice || state.archive !== previous.archive) {
    uncertain(replay, state.reason === "elapsed" ? "elapsed" : "conflict");
  }
  return replay;
}

/** A failed check does not extend the last good reading. */
function readingCurrent(state: ResetNoticeState, now: number) {
  return (
    state.cursor !== null && now >= state.checkedAt && now - state.cursor < RESET_NOTICE_FRESH_MS
  );
}

/**
 * The announced day, while the last good public reading behind it is current. A failed check
 * does not extend that reading. A dispute about some other, timed post does not hide the day.
 */
export function currentResetDay(state: ResetNoticeState | null, now: number) {
  const day = state?.resetDay;
  if (!day || !readingCurrent(state, now) || now >= day.endsAt) return;
  return {
    date: day.date,
    endsAt: day.endsAt,
    announcedAt: day.announcedAt,
    sourceUrl: `${SOURCE}${day.id}`,
    ...(day.hour && { at: day.hour.at, hourSourceUrl: `${SOURCE}${day.hour.id}` }),
  };
}

// The same period for which the page marks a refill.
const RESET_DAY_GONE_MS = 24 * HOUR_MS;

/**
 * The newest change to the announced day, while the reading behind it is current. A day that went
 * away stays news for a day after that, even when its own date has passed.
 */
export function currentResetDayChange(state: ResetNoticeState | null, now: number) {
  const change = state?.resetDayChanges?.at(-1);
  if (!state || !change || !readingCurrent(state, now)) return;
  const { resetDay: day } = state;
  // Two answers for one tracker generation leave no day, and say nothing about a withdrawal.
  const holds =
    change.status === "announced"
      ? day !== undefined && sameDay(change, day) && now < day.endsAt
      : day === undefined && now - change.changedAt < RESET_DAY_GONE_MS;
  return holds ? resetDayRevision(change) : undefined;
}

/**
 * Every kept change, for a sender that missed a check. Only the newest, current one may start a
 * message. The earlier ones identify messages that were sent before.
 */
export function resetDayEvents(state: ResetNoticeState | null, now: number) {
  const changes = state?.resetDayChanges ?? [];
  const current = currentResetDayChange(state, now);
  const until = (state?.cursor ?? 0) + RESET_NOTICE_FRESH_MS;
  return changes.map((change) => {
    const event = resetDayRevision(change);
    const eligible = event.eventId === current?.eventId;
    // When to read the source again. It says nothing about the hour of the reset.
    return { ...event, eligible, evidenceUntil: eligible ? until : null };
  });
}
