import { createHash } from "node:crypto";
import {
  codexObservationView,
  continuesCodexPage,
  parseCodexPage,
  type CodexChange,
  type CodexObservation,
  type CodexObservations,
  type CodexPage,
} from "./codex-observation";
import { CODEX_FRESH_MS } from "./reset-meters";
import { SAME_RENEWAL_MS, WEEK_MINUTES } from "./reset-use";

/** Stored privately alongside the account binding. The offset counts consumed records. */
export interface CodexNoticePosition {
  page: number;
  offset: number;
  observedAt: number;
  /** Binds a scheduled cursor to the records it has already consumed. */
  prefix?: string;
}

// Older checkpoints hold only the position, so resume those by reading the old page.
type WeeklyAnchor = CodexNoticePosition & { end?: number };

interface Inputs {
  owner(): Promise<string | null>;
  read: CodexObservations["read"];
  now(): number;
  after: CodexNoticePosition | null;
  maxPages: number;
  /** Omitted for the raw evidence reader, null when no previous week is held. */
  weeklyAfter?: WeeklyAnchor | null;
  /** Keep verifying an inherited checkpoint while emitting the raw reader's events. */
  rawChanges?: boolean;
}

type Timing = "before-end" | "at-or-after-end" | "correction";

type NoticePeriod = CodexChange["periods"][number] & { firstObservedAt?: number };
type NoticeChange = Omit<CodexChange, "periods"> & { periods: NoticePeriod[] };

function periodEvidence(
  { durationMinutes, previousResetAt, resetAt, firstObservedAt }: NoticePeriod,
  to: number
) {
  // The client can round the same renewal differently on consecutive reads.
  if (Math.abs(resetAt - previousResetAt) <= SAME_RENEWAL_MS) return null;
  const timing: Timing =
    resetAt < previousResetAt
      ? "correction"
      : (firstObservedAt ?? to) < previousResetAt
        ? "before-end"
        : "at-or-after-end";
  return { durationMinutes, previousResetAt, resetAt, timing };
}

function event({ from, to, planChanged, resetCountChanged, periods }: NoticeChange) {
  const windows = periods.map((p) => periodEvidence(p, to)).filter((p) => p !== null);
  if (!planChanged && !resetCountChanged && !windows.length) return null;
  // The writer groups facts by both endpoints. Page numbers can change when a page seals.
  return { key: `codex:${from}:${to}`, from, to, planChanged, resetCountChanged, periods: windows };
}

type Reason =
  | "account"
  | "changed"
  | "client"
  | "invalid"
  | "conflict"
  | "stale"
  | "clock"
  | "missing"
  | "gap"
  | "history"
  | "budget"
  | "unreadable";

type Evidence =
  | { state: "unavailable"; reason: Reason; changes: [] }
  | {
      state: "baseline" | "current";
      position: CodexNoticePosition;
      /** Earliest exclusive limit on this scan, including every observed window. */
      validUntil: number;
      weeklyAfter?: WeeklyAnchor;
      changes: NonNullable<ReturnType<typeof event>>[];
      /** Confirmed while reading raw changes. Only the scheduled writer can file these. */
      deferred?: NonNullable<ReturnType<typeof event>>[];
    };

function unavailable(reason: Reason): Evidence {
  return { state: "unavailable", reason, changes: [] };
}

function observationIssue(row: CodexObservation, owner: string): Reason | null {
  // Both a loss and a verified change have no binding. Preserve the distinction after recovery.
  if (row.kind === "unavailable" && row.binding === null && row.reason === "account")
    return "account";
  if (row.binding !== owner) return "changed";
  return row.kind === "unavailable" ? row.reason : null;
}

async function readPage(read: Inputs["read"], index?: number) {
  const value = await read(index);
  return value === null ? null : parseCodexPage(value);
}

// Bind the consumed portion, including the prior observation carried into this
// page. Later appends and sealing an unchanged page leave this value intact.
export function consumedPrefix(page: CodexPage, offset: number) {
  const prefix = { ...page, records: page.records.slice(0, offset) };
  return createHash("sha256").update(JSON.stringify(prefix)).digest("hex");
}

/** A saved cursor does not change when the producer replaces the current page.
 * Only the exact page and contents that passed the scheduled scan can send. */
export function matchesNoticeHead(
  value: Awaited<ReturnType<Inputs["read"]>>,
  position: CodexNoticePosition
) {
  if (!value || !position.prefix) return false;
  const head = parseCodexPage(value);
  return (
    head.index === position.page &&
    head.records.length === position.offset &&
    consumedPrefix(head, head.records.length) === position.prefix
  );
}

async function range(input: Inputs, head: CodexPage, after: CodexNoticePosition, owner: string) {
  if (
    !Number.isSafeInteger(after.page) ||
    after.page < 0 ||
    after.page > head.index ||
    !Number.isSafeInteger(after.offset) ||
    after.offset < 1
  )
    return "gap";
  const weekly = input.weeklyAfter;
  if (weekly && (weekly.page > after.page || weekly.observedAt > after.observedAt)) return "gap";
  const start = weekly && (!weekly.prefix || weekly.end === undefined) ? weekly : after;
  if (head.index - start.page >= input.maxPages) return "budget";
  const pages = [head];
  let next = head;
  for (let i = head.index - 1; i >= start.page; i--) {
    const page = await readPage(input.read, i);
    if (!page || page.index !== i || !continuesCodexPage(page, next)) return "gap";
    pages.push(page);
    next = page;
  }
  for (const point of [start, after]) {
    const anchor = pages.find((p) => p.index === point.page)?.records[point.offset - 1];
    if (anchor?.kind !== "observed" || anchor.observedAt !== point.observedAt) return "gap";
  }
  // Even a quiet baseline or a just-confirmed week supplies the next comparison.
  // The old page can be further back when upgrading a legacy weekly position.
  if (after.prefix !== undefined) {
    const page = pages.find((p) => p.index === after.page);
    if (!page || consumedPrefix(page, after.offset) !== after.prefix) return "gap";
  }
  if (weekly?.prefix && weekly.end !== undefined) {
    if ((after.prefix ?? consumedPrefix(next, after.offset)) !== weekly.prefix) return "gap";
    // Only the settled reading and the consumed row can affect the next
    // comparison. Check the source of the settled end even when it is older
    // than the unread range. This costs at most one direct archive lookup.
    if (!Number.isSafeInteger(weekly.page) || weekly.page < 0) return "gap";
    const origin = weekly.page === after.page ? next : await readPage(input.read, weekly.page);
    const row = origin?.records[weekly.offset - 1];
    if (
      origin?.index !== weekly.page ||
      row?.kind !== "observed" ||
      row.binding !== owner ||
      row.observedAt !== weekly.observedAt ||
      row.windows.find((w) => w.durationMinutes === WEEK_MINUTES)?.resetAt !== weekly.end ||
      (origin.index + 1 === next.index && !continuesCodexPage(origin, next))
    )
      return "gap";
  }
  // Reconstruct one verified range. This keeps sparse fields whose last value preceded the cursor.
  pages.reverse();
  return {
    history: parseCodexPage({ ...next, records: pages.flatMap((p) => p.records) }),
    pages,
    start,
  };
}

type Observed = Extract<CodexObservation, { kind: "observed" }>;
type WeeklyPoint = { position: CodexNoticePosition; end: number; validUntil: number };

function freshUntil(row: Pick<Observed, "observedAt" | "windows">): number {
  return Math.min(row.observedAt + CODEX_FRESH_MS, ...row.windows.map((w) => w.resetAt));
}

function weeklyPoint(row: Observed, page: number, offset: number): WeeklyPoint | null {
  const week = row.windows.find((w) => w.durationMinutes === WEEK_MINUTES);
  return week
    ? {
        position: { page, offset, observedAt: row.observedAt },
        end: week.resetAt,
        validUntil: freshUntil(row),
      }
    : null;
}

/**
 * The displayed end can move with every reading while the service is depleted.
 * Keep the previous settled sample until two distinct consecutive fresh readings
 * agree on the exact new end. This is evidence of a date, never of a refill.
 * Bind the settled end and its position to the consumed prefix. The last row
 * is always either the lone candidate or a break in the sequence. Rereading
 * that row also restores its original freshness deadline after a restart.
 */
function scheduledChanges(
  pages: CodexPage[],
  start: CodexNoticePosition,
  after: CodexNoticePosition,
  changes: CodexChange[],
  weekly: WeeklyAnchor | null,
  reportedWeeks: ReadonlySet<number>
) {
  const independent: NoticeChange[] = changes.map((c) => ({
    ...c,
    periods: c.periods.filter((p) => p.durationMinutes !== WEEK_MINUTES),
  }));
  let basis: Pick<WeeklyPoint, "position" | "end"> | null =
    weekly?.end === undefined || !weekly.prefix ? null : { position: weekly, end: weekly.end };
  let candidate: WeeklyPoint | null = null;
  for (const page of pages) {
    for (const [i, row] of page.records.entries()) {
      if (page.index === start.page && i + 1 < start.offset) continue;
      const point = row.kind === "observed" ? weeklyPoint(row, page.index, i + 1) : null;
      if (!point) {
        candidate = null;
        continue;
      }
      // An actual raw weekly notice already covers this reading. Keep earlier
      // confirmations and make this the basis for the remaining observations.
      if (reportedWeeks.has(point.position.observedAt)) {
        basis = point;
        candidate = null;
        continue;
      }
      if (!basis || Math.abs(basis.end - point.end) <= SAME_RENEWAL_MS) {
        // Compare each drift with the settled end. Chaining individually small
        // adjustments can otherwise conceal a confirmed change several minutes away.
        if (!basis || basis.end === point.end) basis = point;
        candidate = null;
        continue;
      }
      const to = point.position.observedAt;
      if (
        !candidate ||
        candidate.end !== point.end ||
        // A delayed check cannot confirm an observation that has already expired.
        row.checkedAt >= candidate.validUntil
      ) {
        candidate = point;
        continue;
      }
      const from = basis.position.observedAt;
      if (to > after.observedAt) {
        const period = {
          durationMinutes: WEEK_MINUTES,
          // The first reading establishes timing. Confirmation identifies the
          // event and advances the cursor independently of that first reading.
          firstObservedAt: candidate.position.observedAt,
          previousResetAt: basis.end,
          resetAt: point.end,
        };
        const same = independent.find((c) => c.from === from && c.to === to);
        if (same) same.periods.push(period);
        else
          independent.push({
            from,
            to,
            planChanged: false,
            resetCountChanged: false,
            periods: [period],
          });
      }
      basis = point;
      candidate = null;
    }
  }
  return {
    basis: basis && { ...basis.position, end: basis.end },
    changes: independent.sort((a, b) => a.to - b.to || a.from - b.from),
  };
}

/** Only the active account can resume. A missing position establishes a quiet baseline.
 * A gap returns no position. The caller must not acknowledge unseen evidence. */
export async function readCodexNoticeEvidence(input: Inputs): Promise<Evidence> {
  try {
    const { after, maxPages } = input;
    if (!Number.isSafeInteger(maxPages) || maxPages < 1) return unavailable("budget");
    const owner = await input.owner();
    if (!owner) return unavailable("account");
    const head = await readPage(input.read);
    if (!head) return unavailable("missing");
    const scan = after
      ? await range(input, head, after, owner)
      : { history: head, pages: [head], start: null };
    if (typeof scan === "string") return unavailable(scan);
    const { history, pages } = scan;
    if (history.index === 0 && history.prior !== null) return unavailable("gap");
    if ((await input.owner()) !== owner) return unavailable("changed");
    const last = head.records.at(-1);
    if (!last) return unavailable("missing");
    const reason = observationIssue(last, owner);
    if (reason) return unavailable(reason);
    const now = input.now();
    if (!Number.isSafeInteger(now) || now < last.checkedAt) return unavailable("clock");
    const view = codexObservationView(history, owner, now);
    if (!view.current) return unavailable("stale");
    // A bad row behind a healthy same-owner head is a continuity break, not a
    // current failure. The recorder re-baselines without comparing across it.
    if (scan.start) {
      for (const row of history.records.slice(scan.start.offset - 1, -1)) {
        const issue = observationIssue(row, owner);
        if (issue && issue !== "client") return unavailable("history");
      }
    }
    const prefix =
      input.weeklyAfter !== undefined || after?.prefix !== undefined
        ? consumedPrefix(head, head.records.length)
        : undefined;
    const position = {
      ...(prefix ? { prefix } : {}),
      page: head.index,
      offset: head.records.length,
      observedAt: view.current.observedAt,
    };
    const validUntil = freshUntil(view.current);
    if (!after) return { state: "baseline", position, validUntil, changes: [] };
    const recent = view.changes.filter((change) => change.to > after.observedAt);
    // Filter rounding before deciding whether the raw reader has reported a week.
    const raw = input.rawChanges ? recent.map(event).filter((c) => c !== null) : [];
    const hasWeek = (c: NonNullable<ReturnType<typeof event>>) =>
      c.periods.some((p) => p.durationMinutes === WEEK_MINUTES);
    const reportedWeeks = new Set(raw.filter(hasWeek).map((c) => c.to));
    const scheduled =
      input.weeklyAfter === undefined
        ? undefined
        : scheduledChanges(
            pages,
            scan.start ?? after,
            after,
            recent,
            input.weeklyAfter,
            reportedWeeks
          );
    const selected = (scheduled?.changes ?? recent).map(event).filter((c) => c !== null);
    // A sparse credit or plan change may have the same endpoints. Keep those
    // facts together under the one immutable key, with the scheduled proof.
    const deferred = input.rawChanges && scheduled ? selected.filter(hasWeek) : [];
    const reserved = new Set(deferred.map((c) => c.key));
    const changes = input.rawChanges ? raw.filter((c) => !reserved.has(c.key)) : selected;
    const basis = scheduled?.basis;
    return {
      state: "current",
      position,
      validUntil,
      changes,
      ...(deferred.length ? { deferred } : {}),
      ...(basis && basis.observedAt < position.observedAt
        ? { weeklyAfter: { ...basis, prefix } }
        : {}),
    };
  } catch {
    // intentional-swallow: a reader or validation error can contain private account details.
    return unavailable("unreadable");
  }
}
