/**
 * Dry-run preview of a historical capacity import (mt#5512).
 *
 * Counts what an import WOULD take from local history, and why the rest would
 * be excluded, without persisting anything. Nothing here builds capacity state,
 * so historical rows can never reach current account advice.
 *
 * - **Codex** session logs are read one line at a time. The first record must be
 *   an account-scoped `session_meta`; its account id and session id are held in
 *   memory only, to bind, dedupe and detect conflicts, and are never part of the
 *   report. Each `token_count` event goes through `codexEventToFrame` and
 *   `normalizeFrame`. History carries no receipt time, so the adapter is given a
 *   SYNTHETIC receipt equal to the event's own timestamp solely to pass its
 *   validation; the report states receipt time as unavailable and never implies
 *   the event was received then.
 * - **Duplicates and conflicts.** An event is identified by account, session id
 *   and reading. The same event seen again (an archived copy of an active log)
 *   is a duplicate. A session attributed to different accounts is a conflict,
 *   and every event from that session is excluded. Equal readings in
 *   independent sessions are kept: equal values are not evidence of a copy.
 * - **Bounds.** At most `maxDistinctEvents` events are held, per file and in
 *   total: the earliest by event time, ties broken by a fixed key order. Every
 *   other occurrence is counted in `excludedOverLimit`. The selection does not
 *   depend on file order, so the report is the same for the same inputs.
 * - **Claude** CodexBar cost slices are a separate consumption series. No
 *   provider limit, reset or redemption is inferred, totals say whether they are
 *   complete, and an unknown format is rejected rather than guessed.
 *
 * The report carries counts and window coverage only — no identity, session id,
 * path, transcript content or credential.
 */
import { type QuotaObservation, type ClaudeConsumption } from "./history-store";
import { isIdentity } from "./collector";
import { join } from "node:path";
import { codexEventToFrame, type CodexRefusal } from "./codex-source";
import type { PlanType } from "./plan-evidence";
import { normalizeFrame } from "./normalize";
import type { AccountBinding, Observation, RejectReason } from "./types";

export type CodexOrigin = "active" | "archived";
export type IdentityStatus =
  | "verified"
  | "missing-identity"
  | "unverified-identity"
  | "conflicting-identity";
type QuarantineStatus = Exclude<IdentityStatus, "verified">;

export type LineEvent =
  | { readonly kind: "line"; readonly text: string; readonly terminated: boolean }
  | { readonly kind: "oversized" };

export const MAX_HISTORY_LINE_CHARS = 4 * 1024 * 1024;
/** Distinct events held in memory; the earliest are kept and the rest counted. */
export const MAX_DISTINCT_EVENTS = 2_000_000;
/** Gap between consecutive cost slices worth labelling: 24h. */
export const GAP_THRESHOLD_MS = 24 * 60 * 60 * 1_000;
const UNAVAILABLE = "unavailable";
/** The only Codex `limit_id` the report may carry. */
export const KNOWN_CODEX_LIMIT_ID = "codex";
/** Largest instant `Date` can represent; also a valid adapter receipt time. */
const MAX_DATE_MS = 8.64e15;
const MICRO = 1_000_000;
const ORIGIN_BIT: Record<CodexOrigin, number> = { active: 1, archived: 2 };
const BOTH_ORIGINS = ORIGIN_BIT.active | ORIGIN_BIT.archived;

/**
 * Splits a byte stream into lines without holding more than `maxLineChars` of
 * any one line, counting raw characters (a trailing CR included). A longer line
 * is dropped and reported as `oversized` whatever the chunk layout; the final
 * line is marked unterminated when the stream ends without a newline.
 */
export async function* splitLines(
  chunks: AsyncIterable<Uint8Array>,
  maxLineChars: number
): AsyncGenerator<LineEvent> {
  const decoder = new TextDecoder();
  let pending = "";
  let oversized = false;
  const line = (text: string, terminated: boolean): LineEvent => ({
    kind: "line",
    text: text.replace(/\r$/, ""),
    terminated,
  });
  const consume = function* (text: string): Generator<LineEvent> {
    let start = 0;
    for (let nl = text.indexOf("\n"); nl !== -1; nl = text.indexOf("\n", start)) {
      const segment = text.slice(start, nl);
      const tooLong = oversized || pending.length + segment.length > maxLineChars;
      yield tooLong ? { kind: "oversized" } : line(pending + segment, true);
      pending = "";
      oversized = false;
      start = nl + 1;
    }
    const rest = text.slice(start);
    if (oversized) return;
    if (pending.length + rest.length > maxLineChars) {
      pending = "";
      oversized = true;
    } else {
      pending += rest;
    }
  };
  for await (const chunk of chunks) yield* consume(decoder.decode(chunk, { stream: true }));
  yield* consume(decoder.decode());
  if (oversized) yield { kind: "oversized" };
  else if (pending !== "") yield line(pending, false);
}

/**
 * Reads a byte stream as UTF-8, or returns null as soon as it exceeds
 * `maxBytes` — the limit holds while reading, not only against a size read
 * beforehand, and no chunk past it is buffered.
 */
export async function readBoundedText(
  chunks: AsyncIterable<Uint8Array>,
  maxBytes: number
): Promise<string | null> {
  const parts: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of chunks) {
    total += chunk.byteLength;
    if (total > maxBytes) return null;
    parts.push(chunk);
  }
  return Buffer.concat(parts).toString("utf8");
}

/** `other` covers symlinks and special files, which are never followed or read. */
export type EntryKind = "file" | "directory" | "other";

/** Read-only view of the filesystem; directory entries are yielded one at a time. */
export interface FileTree {
  kind(path: string): Promise<EntryKind>;
  entries(dir: string): AsyncIterable<{ readonly name: string; readonly kind: EntryKind }>;
}

/** Entries examined while walking, whatever their kind, before the walk is refused. */
export const MAX_TRAVERSAL_ENTRIES = 1_000_000;

export class TraversalLimitExceeded extends Error {
  constructor() {
    super("too-many-entries");
  }
}

export class FileBudgetExceeded extends Error {
  constructor() {
    super("too-many-files");
  }
}

/**
 * Shared by every call it is passed to. `remaining` bounds matching files kept;
 * `entriesRemaining` bounds traversal work — every root and every directory
 * entry examined, matching or not — and defaults to `MAX_TRAVERSAL_ENTRIES`.
 */
export interface TraversalBudget {
  remaining: number;
  entriesRemaining?: number;
}

/**
 * Collects `*.jsonl` files under the given roots (a root that is itself a file
 * is taken as given), in sorted order. Each root and each directory entry is
 * charged to `budget.entriesRemaining` as it is examined, and each matching
 * file to `budget.remaining` before it is kept; listing stops at the first
 * charge over either limit. Directories are walked from a worklist rather than
 * recursively, and each is read to its end — closing it — before the next is
 * opened, so one directory is open at a time at any depth.
 */
export async function collectJsonlFiles(
  roots: readonly string[],
  budget: TraversalBudget,
  tree: FileTree
): Promise<string[]> {
  const found = new Set<string>();
  const charge = () => {
    const left = budget.entriesRemaining ?? MAX_TRAVERSAL_ENTRIES;
    if (left <= 0) throw new TraversalLimitExceeded();
    budget.entriesRemaining = left - 1;
  };
  const take = (path: string) => {
    if (found.has(path)) return;
    if (budget.remaining <= 0) throw new FileBudgetExceeded();
    budget.remaining -= 1;
    found.add(path);
  };
  // Every queued directory was charged once, so the worklist is bounded by the limit.
  const worklist: string[] = [];
  for (const root of roots) {
    charge();
    const kind = await tree.kind(root);
    if (kind === "file") take(root);
    else if (kind === "directory") worklist.push(root);
    for (let dir = worklist.pop(); dir !== undefined; dir = worklist.pop()) {
      for await (const entry of tree.entries(dir)) {
        charge();
        const path = join(dir, entry.name);
        if (entry.kind === "directory") worklist.push(path);
        else if (entry.kind === "file" && entry.name.endsWith(".jsonl")) take(path);
      }
    }
  }
  return [...found].sort();
}

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return Object.prototype.hasOwnProperty.call(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

interface Identity {
  readonly status: IdentityStatus;
  readonly accountId: string | null;
  readonly sessionId: string | null;
}

const MISSING: Identity = { status: "missing-identity", accountId: null, sessionId: null };

/** Return verified UUIDs in the original spelling so legacy evidence remains checkable. */
export function historicalCodexIdentity(meta: unknown): Identity {
  if (field(meta, "type") !== "session_meta") return MISSING;
  const payload = field(meta, "payload");
  const accountId = field(payload, "creator_account_id");
  if (field(payload, "account_scoped") !== true) {
    return { status: "unverified-identity", accountId: null, sessionId: null };
  }
  if (!isIdentity(accountId)) return MISSING;
  const sessionId = field(payload, "id");
  if (sessionId != null && !isIdentity(sessionId)) return MISSING;
  return {
    status: "verified",
    accountId,
    sessionId: sessionId ?? null,
  };
}

function parse(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    // intentional-swallow: a corrupt record is counted, and its text is never echoed.
    return { ok: false };
  }
}

/** Synthetic receipt for validation only — history records no receipt time. */
function syntheticReceipt(event: unknown): number {
  const ms = Date.parse(String(field(event, "timestamp")));
  return Number.isSafeInteger(ms) ? ms : MAX_DATE_MS;
}

function fingerprint(observations: readonly Observation[]): string {
  const rows = observations.map((o) =>
    JSON.stringify([
      o.source,
      o.key.limitId,
      o.key.scope,
      o.key.durationMinutes,
      o.usedPercent,
      o.observedAt,
      o.resetAt,
    ])
  );
  return rows.sort().join("|");
}

/**
 * Track distinct attributions separately. Identical copies from the same
 * account and session merge. The owner map quarantines every disputed
 * session even when the competing claim is outside the retained event cap.
 */
export interface EventUnit {
  readonly session: string | null;
  readonly key: string;
  readonly at: number;
  readonly account: string;
  readonly observations: readonly Observation[];
  /**
   * Plans named for each observation across every merged copy. Plan is not part of the
   * fingerprint, so copies that differ only in it merge; the union keeps what any copy knew.
   * Allocate the map only when an observation names a plan. A missing entry and
   * an absent map both mean that no copy supplied evidence for the observation.
   */
  plans: Map<string, Set<PlanType>> | undefined;
  occurrences: number;
  origins: number;
}

const observationId = (o: Observation) =>
  JSON.stringify([o.source, o.key.limitId, o.key.scope, o.key.durationMinutes]);

/** One plan, or none when no copy named one or copies named different ones. */
function planFields(
  unit: EventUnit,
  o: { limitId: string; scope: string; durationMinutes: number; source: string }
): { planType?: PlanType } {
  const found = unit.plans?.get(JSON.stringify([o.source, o.limitId, o.scope, o.durationMinutes]));
  const [only] = found ?? [];
  return found?.size === 1 && only !== undefined ? { planType: only } : {};
}

/** Undefined when no observation names a plan; a later observation with the same id wins. */
function plansOf(observations: readonly Observation[]): Map<string, Set<PlanType>> | undefined {
  let plans: Map<string, Set<PlanType>> | undefined;
  for (const o of observations) {
    if (o.planType) {
      plans ??= new Map();
      plans.set(observationId(o), new Set([o.planType]));
    } else {
      // Optional chaining also avoids serializing the id on the plan-free path.
      plans?.delete(observationId(o));
    }
  }
  return plans !== undefined && plans.size > 0 ? plans : undefined;
}

const isEarlier = (a: EventUnit, b: EventUnit): boolean =>
  a.at !== b.at ? a.at < b.at : a.key < b.key;

/**
 * Holds the `cap` earliest distinct events by (event time, key), merging
 * repeats in place. A max-heap keeps the latest held event at its root, so a
 * new event either displaces it or is counted as excluded — never held.
 */
class EarliestEvents {
  readonly held = new Map<string, EventUnit>();
  private readonly heap: EventUnit[] = [];
  excluded = 0;

  constructor(private readonly cap: number) {}

  add(unit: EventUnit): void {
    const existing = this.held.get(unit.key);
    if (existing !== undefined) {
      existing.occurrences += unit.occurrences;
      existing.origins |= unit.origins;
      if (unit.plans !== undefined) {
        const plans = (existing.plans ??= new Map());
        for (const [id, found] of unit.plans) {
          const held = plans.get(id);
          if (held) for (const plan of found) held.add(plan);
          else plans.set(id, new Set(found));
        }
      }
      return;
    }
    if (this.heap.length < this.cap) {
      this.heap.push(unit);
      this.held.set(unit.key, unit);
      this.siftUp(this.heap.length - 1);
      return;
    }
    const latest = this.heap[0];
    if (latest === undefined || !isEarlier(unit, latest)) {
      this.excluded += unit.occurrences;
      return;
    }
    this.held.delete(latest.key);
    this.excluded += latest.occurrences;
    this.heap[0] = unit;
    this.held.set(unit.key, unit);
    this.siftDown(0);
  }

  private swap(i: number, j: number): void {
    const a = this.heap[i];
    const b = this.heap[j];
    if (a === undefined || b === undefined) return;
    this.heap[i] = b;
    this.heap[j] = a;
  }

  private laterAt(i: number, j: number): boolean {
    const a = this.heap[i];
    const b = this.heap[j];
    return a !== undefined && b !== undefined && isEarlier(b, a);
  }

  private siftUp(index: number): void {
    let i = index;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!this.laterAt(i, parent)) return;
      this.swap(i, parent);
      i = parent;
    }
  }

  private siftDown(index: number): void {
    let i = index;
    for (;;) {
      let latest = i;
      for (const child of [2 * i + 1, 2 * i + 2]) {
        if (child < this.heap.length && this.laterAt(child, latest)) latest = child;
      }
      if (latest === i) return;
      this.swap(i, latest);
      i = latest;
    }
  }
}

export interface CodexSeriesCoverage {
  readonly account: string;
  readonly source: string;
  readonly limitId: string;
  readonly scope: string;
  readonly durationMinutes: number;
  readonly observations: number;
  readonly firstObservedAt: string | null;
  readonly lastObservedAt: string | null;
  readonly distinctResetAts: number;
  readonly receivedAt: typeof UNAVAILABLE;
}

export interface CodexHistoryReport {
  readonly files: Record<CodexOrigin | IdentityStatus, number>;
  readonly records: Record<"read" | "ignored" | "oversized" | "corrupt" | "truncated", number>;
  readonly refused: Partial<Record<CodexRefusal, number>>;
  readonly rejected: Partial<Record<RejectReason, number>>;
  readonly quarantined: Record<QuarantineStatus, number>;
  /** Repeat occurrences of accepted events. */
  readonly duplicates: { readonly total: number; readonly acrossActiveAndArchived: number };
  /**
   * Distinct owner and event pairs held for a disputed session. Same-owner
   * copies merge, while the session owner map includes claims beyond the cap.
   */
  readonly conflictingAccountEvents: number;
  /** Occurrences outside the earliest `maxDistinctEvents` distinct events. */
  readonly excludedOverLimit: number;
  /** Events whose `limit_id` is not exactly the known Codex id; never echoed. */
  readonly unknownLimitIds: number;
  readonly acceptedEvents: number;
  /** Accounts of verified files. */
  readonly distinctAccounts: number;
  readonly receiptTime: typeof UNAVAILABLE;
  readonly series: readonly CodexSeriesCoverage[];
}

export interface CodexHistoryPreview {
  addFile(origin: CodexOrigin, lines: AsyncIterable<LineEvent>): Promise<void>;
  report(): CodexHistoryReport;
  quotaRows(): Iterable<QuotaObservation>;
}

const bump = <K extends string>(counts: Partial<Record<K, number>>, key: K) => {
  counts[key] = (counts[key] ?? 0) + 1;
};

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

interface SeriesAccumulator {
  readonly base: Pick<
    CodexSeriesCoverage,
    "account" | "source" | "limitId" | "scope" | "durationMinutes"
  >;
  observations: number;
  first: number | null;
  last: number | null;
  readonly resets: Set<number>;
}

/** Running aggregates, never an argument spread: a series can hold millions of observations. */
function coverageOf(
  units: Iterable<EventUnit>,
  labels: ReadonlyMap<string, string>
): CodexSeriesCoverage[] {
  const series = new Map<string, SeriesAccumulator>();
  for (const unit of units) {
    const account = labels.get(unit.account) ?? "";
    for (const o of unit.observations) {
      const { limitId, scope, durationMinutes } = o.key;
      const id = JSON.stringify([account, o.source, limitId, scope, durationMinutes]);
      let entry = series.get(id);
      if (entry === undefined) {
        const base = { account, source: o.source, limitId, scope, durationMinutes };
        entry = { base, observations: 0, first: null, last: null, resets: new Set() };
        series.set(id, entry);
      }
      entry.observations += 1;
      if (o.observedAt !== null) {
        entry.first = entry.first === null ? o.observedAt : Math.min(entry.first, o.observedAt);
        entry.last = entry.last === null ? o.observedAt : Math.max(entry.last, o.observedAt);
      }
      if (o.resetAt !== null) entry.resets.add(o.resetAt);
    }
  }
  return [...series.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, entry]) => ({
      ...entry.base,
      observations: entry.observations,
      firstObservedAt: iso(entry.first),
      lastObservedAt: iso(entry.last),
      distinctResetAts: entry.resets.size,
      receivedAt: UNAVAILABLE,
    }));
}

/** What ingestion counted; the report carries these through unchanged. */
type IngestionCounts = Pick<
  CodexHistoryReport,
  | "files"
  | "records"
  | "refused"
  | "rejected"
  | "quarantined"
  | "excludedOverLimit"
  | "unknownLimitIds"
>;

/** What ingestion holds: distinct events, session owners and verified accounts. */
interface HeldHistory {
  readonly events: Pick<ReadonlyMap<string, EventUnit>, "size" | "values">;
  /** A null owner marks a session that verified files attribute to several accounts. */
  readonly owners: ReadonlyMap<string, string | null>;
  readonly accounts: ReadonlySet<string>;
}

function* acceptedUnits({ events, owners }: HeldHistory): Generator<EventUnit> {
  for (const unit of events.values()) {
    if (unit.session === null || owners.get(unit.session) === unit.account) yield unit;
  }
}

/**
 * The whole report as a function of what was ingested. The events are read in
 * one pass that keeps no copy of them, since there can be millions.
 */
export function codexHistoryReport(
  counts: IngestionCounts,
  history: HeldHistory
): CodexHistoryReport {
  const { accounts, events } = history;
  const labels = new Map([...accounts].sort().map((a, i) => [a, `account-${i + 1}`]));
  let accepted = 0;
  let duplicates = 0;
  let acrossOrigins = 0;
  function* counted() {
    for (const unit of acceptedUnits(history)) {
      accepted += 1;
      duplicates += unit.occurrences - 1;
      if (unit.origins === BOTH_ORIGINS) acrossOrigins += 1;
      yield unit;
    }
  }
  // Drains the pass, so the counts above are final from here on.
  const series = coverageOf(counted(), labels);

  return {
    files: { ...counts.files },
    records: { ...counts.records },
    refused: { ...counts.refused },
    rejected: { ...counts.rejected },
    quarantined: { ...counts.quarantined },
    duplicates: { total: duplicates, acrossActiveAndArchived: acrossOrigins },
    conflictingAccountEvents: events.size - accepted,
    excludedOverLimit: counts.excludedOverLimit,
    unknownLimitIds: counts.unknownLimitIds,
    acceptedEvents: accepted,
    distinctAccounts: accounts.size,
    receiptTime: UNAVAILABLE,
    series,
  };
}

export function createCodexHistoryPreview(
  maxDistinctEvents: number = MAX_DISTINCT_EVENTS
): CodexHistoryPreview {
  const files = {
    active: 0,
    archived: 0,
    verified: 0,
    "missing-identity": 0,
    "unverified-identity": 0,
    "conflicting-identity": 0,
  };
  const records = { read: 0, ignored: 0, oversized: 0, corrupt: 0, truncated: 0 };
  const refused: Partial<Record<CodexRefusal, number>> = {};
  const rejected: Partial<Record<RejectReason, number>> = {};
  const quarantined = {
    "missing-identity": 0,
    "unverified-identity": 0,
    "conflicting-identity": 0,
  };
  let events = new EarliestEvents(maxDistinctEvents);
  /** Accounts of verified files; at most one per file, held in memory only. */
  const accounts = new Set<string>();
  // A null owner quarantines the entire session, including disjoint measurements.
  const owners = new Map<string, string | null>();
  let unknownLimitIds = 0;

  async function addFile(origin: CodexOrigin, lines: AsyncIterable<LineEvent>) {
    files[origin] += 1;
    let identity: Identity | null = null;
    let conflict = false;
    // Repeats merge in place and only the earliest distinct events are held,
    // so a file's buffer is bounded by the cap, not by its length.
    const local = new EarliestEvents(maxDistinctEvents);
    let normalizedEvents = 0;

    for await (const line of lines) {
      records.read += 1;
      const first = identity === null;
      if (first) identity = MISSING;
      if (line.kind === "oversized") {
        records.oversized += 1;
        continue;
      }
      // Skip unparsed only what cannot be a meta or token_count record; an
      // unterminated tail is always classified, since it is a censored trace.
      const relevant = line.text.includes("token_count") || line.text.includes("session_meta");
      if (!first && line.terminated && !relevant) {
        records.ignored += 1;
        continue;
      }
      const parsed = parse(line.text);
      if (!parsed.ok) {
        if (line.terminated) records.corrupt += 1;
        else records.truncated += 1;
        continue;
      }
      const record = parsed.value;
      if (field(record, "type") === "session_meta") {
        const raw = historicalCodexIdentity(record);
        const seen = {
          status: raw.status,
          accountId: raw.accountId?.toLowerCase() ?? null,
          sessionId: raw.sessionId?.toLowerCase() ?? null,
        };
        if (first) identity = seen;
        else if (
          seen.status !== identity?.status ||
          seen.accountId !== identity.accountId ||
          seen.sessionId !== identity.sessionId
        ) {
          conflict = true;
        }
        continue;
      }
      if (
        field(record, "type") !== "event_msg" ||
        field(field(record, "payload"), "type") !== "token_count"
      ) {
        records.ignored += 1;
        continue;
      }
      const accountId = identity?.accountId ?? null;
      const account: AccountBinding =
        accountId !== null ? { kind: "bound", accountRef: accountId } : { kind: "unbound" };
      const result = codexEventToFrame(record, { receivedAt: syntheticReceipt(record), account });
      if (result.kind === "refused") {
        bump(refused, result.reason);
        continue;
      }
      // `limit_id` is free text from the log and the only string the report
      // would echo, so anything but the known id is counted, never carried.
      if (result.frame.readings.some((r) => r.limitId !== KNOWN_CODEX_LIMIT_ID)) {
        unknownLimitIds += 1;
        continue;
      }
      const normalized = normalizeFrame(result.frame);
      if (normalized.kind === "rejected") {
        bump(rejected, normalized.reason);
        continue;
      }
      // Postgres stores integral epoch milliseconds. Never round reset evidence.
      if (
        normalized.kind === "accepted" &&
        normalized.frame.observations.some(
          (o) => !isInstant(o.observedAt) || (o.resetAt !== null && !isInstant(o.resetAt))
        )
      ) {
        bump(rejected, "malformed-reading");
        continue;
      }
      normalizedEvents += 1;
      if (normalized.kind === "quarantined" || accountId === null) continue;
      const observations = normalized.frame.observations;
      const session = identity?.sessionId ?? null;
      const print = fingerprint(observations);
      local.add({
        session,
        key: JSON.stringify([session, accountId, print]),
        at: observations[0]?.observedAt ?? MAX_DATE_MS,
        account: accountId,
        observations,
        plans: plansOf(observations),
        occurrences: 1,
        origins: ORIGIN_BIT[origin],
      });
    }

    const status: IdentityStatus = conflict ? "conflicting-identity" : (identity ?? MISSING).status;
    files[status] += 1;
    if (status !== "verified") {
      quarantined[status] += normalizedEvents;
      return;
    }
    if (identity?.accountId != null) {
      const { accountId, sessionId } = identity;
      accounts.add(accountId);
      if (sessionId !== null) {
        const prior = owners.get(sessionId);
        owners.set(sessionId, prior === undefined || prior === accountId ? accountId : null);
      }
    }
    if (events.held.size === 0) {
      // A verified file already has the right cap and order. Adopt its heap without
      // inserting every event a second time. Keep exclusions from earlier empty files.
      local.excluded += events.excluded;
      events = local;
      return;
    }
    events.excluded += local.excluded;
    for (const unit of local.held.values()) events.add(unit);
  }

  // Read on each call: `addFile` can replace `events`.
  const held = (): HeldHistory => ({ events: events.held, owners, accounts });

  function report(): CodexHistoryReport {
    const excludedOverLimit = events.excluded;
    return codexHistoryReport(
      { files, records, refused, rejected, quarantined, excludedOverLimit, unknownLimitIds },
      held()
    );
  }

  function* quotaRows(): Generator<QuotaObservation> {
    if (events.excluded || records.oversized) throw new Error("partial-preview");
    // All file identities have been checked before import can commit its first batch.
    for (const unit of acceptedUnits(held())) {
      const accountRef = unit.account;
      const sessionRef = unit.session;
      for (const {
        key: { limitId, scope, durationMinutes },
        source,
        usedPercent,
        observedAt,
        resetAt,
        share,
      } of unit.observations) {
        if (observedAt === null) throw new Error("undated");
        yield {
          provider: "openai",
          accountRef,
          sessionRef,
          limitId,
          scope,
          durationMinutes,
          source,
          usedPercent,
          observedAt,
          resetAt,
          share,
          ...planFields(unit, { limitId, scope, durationMinutes, source }),
          receivedAt: null,
          epoch: null,
        };
      }
    }
  }

  return { addFile, report, quotaRows };
}

const CLAUDE_FORMAT = 1;
const CLAUDE_HEADER_VERSION = 1;
const CLAUDE_SEMANTICS_VERSION = 14;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

export type ClaudeCostRejection = "unsupported-format" | "malformed-report";

export interface ClaudeConsumptionReport {
  readonly series: "consumption";
  readonly account: "unattributed";
  readonly limitsInferred: false;
  readonly slices: number;
  readonly duplicates: number;
  readonly malformedSlices: number;
  readonly incompleteCostSlices: number;
  readonly incompleteTokenSlices: number;
  /** Null when the sum cannot be represented exactly. */
  readonly totalTokens: number | null;
  /**
   * Sum of each slice's cost rounded to whole microdollars; null when the sum
   * cannot be represented exactly.
   */
  readonly costUSD: number | null;
  /**
   * False when any slice is incomplete or malformed, a total is unavailable,
   * or a slice's cost has precision below a microdollar that `costUSD` rounds.
   */
  readonly totalsComplete: boolean;
  readonly firstAt: string | null;
  readonly lastAt: string | null;
  /** Spans with no slice; absence of a slice is not evidence of zero use. */
  readonly gaps: {
    readonly thresholdMs: number;
    readonly count: number;
    readonly largestMs: number;
  };
}

export type ClaudeCostResult =
  | { readonly kind: "preview"; readonly report: ClaudeConsumptionReport }
  | { readonly kind: "rejected"; readonly reason: ClaudeCostRejection };

interface Slice {
  readonly at: number;
  readonly tokens: number;
  /** Source cost, unrounded: the identity used for deduplication. */
  readonly cost: number;
  /** Cost in whole microdollars, the unit totals are summed in. */
  readonly micros: number;
  /** False when `micros` rounds away part of the source cost. */
  readonly wholeMicros: boolean;
  readonly costComplete: boolean;
  readonly tokensComplete: boolean;
}

const isInstant = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= MAX_DATE_MS;

function toSlice(raw: unknown): Slice | null {
  const at = field(raw, "timestampUnixMs");
  const tokens = field(raw, "totalTokens");
  const cost = field(raw, "costUSD");
  const costComplete = field(raw, "costIsComplete");
  const tokensComplete = field(raw, "tokensAreComplete");
  const micros = typeof cost === "number" && cost >= 0 ? Math.round(cost * MICRO) : NaN;
  const valid =
    isInstant(at) &&
    Number.isSafeInteger(tokens) &&
    (tokens as number) >= 0 &&
    Number.isSafeInteger(micros) &&
    typeof costComplete === "boolean" &&
    typeof tokensComplete === "boolean";
  if (!valid) return null;
  return {
    at,
    tokens: tokens as number,
    cost: cost as number,
    micros,
    wholeMicros: micros / MICRO === cost,
    costComplete,
    tokensComplete,
  };
}

/** Exact integer sum, or null once it leaves the safe-integer range. */
function exactSum(values: readonly number[]): number | null {
  let sum = 0;
  for (const value of values) {
    sum += value;
    if (!Number.isSafeInteger(sum)) return null;
  }
  return sum;
}

function decodeHeader(header: unknown): unknown {
  if (typeof header !== "string" || header.length % 4 !== 0 || !BASE64.test(header)) {
    return undefined;
  }
  const parsed = parse(Buffer.from(header, "base64").toString("utf8"));
  return parsed.ok ? parsed.value : undefined;
}

/** Summarizes a CodexBar Claude cost report as consumption only. Pure; the caller bounds input size. */
export function previewClaudeCost(text: string, accepted?: ClaudeConsumption[]): ClaudeCostResult {
  const outer = parse(text);
  if (!outer.ok) return { kind: "rejected", reason: "malformed-report" };
  if (field(outer.value, "format") !== CLAUDE_FORMAT) {
    return { kind: "rejected", reason: "unsupported-format" };
  }
  const header = decodeHeader(field(outer.value, "header"));
  if (header === undefined) return { kind: "rejected", reason: "malformed-report" };
  if (
    field(header, "version") !== CLAUDE_HEADER_VERSION ||
    field(header, "reportSemanticsVersion") !== CLAUDE_SEMANTICS_VERSION
  ) {
    return { kind: "rejected", reason: "unsupported-format" };
  }
  const rawSlices = field(header, "quotaSlices");
  if (!Array.isArray(rawSlices)) return { kind: "rejected", reason: "malformed-report" };

  const seen = new Map<string, Slice>();
  let malformed = 0;
  let duplicates = 0;
  for (const raw of rawSlices) {
    const slice = toSlice(raw);
    if (slice === null) {
      malformed += 1;
      continue;
    }
    // Source values, not rounded ones: costs that differ below a microdollar are distinct.
    const { at, tokens, cost, costComplete, tokensComplete } = slice;
    const key = JSON.stringify([at, tokens, cost, costComplete, tokensComplete]);
    if (seen.has(key)) duplicates += 1;
    else seen.set(key, slice);
  }
  const slices = [...seen.values()].sort((a, b) => a.at - b.at);

  if (accepted)
    for (const { at, tokens, cost, costComplete, tokensComplete } of slices) {
      accepted.push({ at, tokens, cost, costComplete, tokensComplete });
    }
  let gapCount = 0;
  let largestGap = 0;
  for (let i = 1; i < slices.length; i += 1) {
    const gap = (slices[i]?.at ?? 0) - (slices[i - 1]?.at ?? 0);
    if (gap > GAP_THRESHOLD_MS) gapCount += 1;
    largestGap = Math.max(largestGap, gap);
  }
  const incompleteCost = slices.filter((s) => !s.costComplete).length;
  const incompleteTokens = slices.filter((s) => !s.tokensComplete).length;
  const totalTokens = exactSum(slices.map((s) => s.tokens));
  const totalMicros = exactSum(slices.map((s) => s.micros));
  const totalsComplete =
    incompleteCost === 0 &&
    incompleteTokens === 0 &&
    malformed === 0 &&
    totalTokens !== null &&
    totalMicros !== null &&
    slices.every((s) => s.wholeMicros);

  return {
    kind: "preview",
    report: {
      series: "consumption",
      account: "unattributed",
      limitsInferred: false,
      slices: slices.length,
      duplicates,
      malformedSlices: malformed,
      incompleteCostSlices: incompleteCost,
      incompleteTokenSlices: incompleteTokens,
      totalTokens,
      costUSD: totalMicros === null ? null : totalMicros / MICRO,
      totalsComplete,
      firstAt: iso(slices[0]?.at ?? null),
      lastAt: iso(slices[slices.length - 1]?.at ?? null),
      gaps: { thresholdMs: GAP_THRESHOLD_MS, count: gapCount, largestMs: largestGap },
    },
  };
}
