/**
 * Dry-run preview of a historical capacity import (mt#5512).
 *
 * Counts what an import WOULD take from local history, and why the rest would
 * be excluded, without persisting anything. Nothing here builds capacity state,
 * so historical rows can never reach current account advice.
 *
 * - **Codex** session logs are read one line at a time. The first record must be
 *   an account-scoped `session_meta`; its account id is held in memory only, to
 *   bind, dedupe and detect conflicts, and is never part of the report. Each
 *   `token_count` event goes through `codexEventToFrame` and `normalizeFrame`.
 *   History carries no receipt time, so the adapter is given a SYNTHETIC receipt
 *   equal to the event's own timestamp solely to pass its validation; the report
 *   states receipt time as unavailable and never implies the event was received
 *   then.
 * - **Claude** CodexBar cost slices are a separate consumption series. No
 *   provider limit, reset or redemption is inferred, totals say whether they are
 *   complete, and an unknown format is rejected rather than guessed.
 *
 * The report is order-independent: the same inputs in any file order give the
 * same result. It carries counts and window coverage only — no identity, path,
 * transcript content or credential.
 */
import { codexEventToFrame, type CodexRefusal } from "./codex-source";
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

/** Distinct events held in memory before further new events are excluded. */
export const MAX_DISTINCT_EVENTS = 2_000_000;
/** Gap between consecutive cost slices worth labelling: 24h. */
export const GAP_THRESHOLD_MS = 24 * 60 * 60 * 1_000;
const UNAVAILABLE = "unavailable";
/** The only Codex `limit_id` the report may carry. */
export const KNOWN_CODEX_LIMIT_ID = "codex";
/** Valid adapter receipt time used only when the event timestamp does not parse. */
const FALLBACK_RECEIPT_MS = 8.64e15;
const MICRO = 1_000_000;

/**
 * Splits a byte stream into lines without holding more than `maxLineChars` of
 * any one line. A longer line is dropped and reported as `oversized`; the final
 * line is marked unterminated when the stream ends without a newline.
 */
export async function* splitLines(
  chunks: AsyncIterable<Uint8Array>,
  maxLineChars: number
): AsyncGenerator<LineEvent> {
  const decoder = new TextDecoder();
  let pending = "";
  let oversized = false;
  const take = (text: string, terminated: boolean): LineEvent => {
    if (oversized) return { kind: "oversized" };
    const line = text.replace(/\r$/, "");
    return { kind: "line", text: line, terminated };
  };
  const consume = function* (text: string): Generator<LineEvent> {
    let start = 0;
    for (let nl = text.indexOf("\n"); nl !== -1; nl = text.indexOf("\n", start)) {
      yield take(pending + text.slice(start, nl), true);
      pending = "";
      oversized = false;
      start = nl + 1;
    }
    if (!oversized) pending += text.slice(start);
    if (pending.length > maxLineChars) {
      pending = "";
      oversized = true;
    }
  };
  for await (const chunk of chunks) yield* consume(decoder.decode(chunk, { stream: true }));
  yield* consume(decoder.decode());
  if (pending !== "" || oversized) yield take(pending, false);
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
}

const MISSING: Identity = { status: "missing-identity", accountId: null };

function identityOf(meta: unknown): Identity {
  const payload = field(meta, "payload");
  const accountId = field(payload, "creator_account_id");
  if (field(payload, "account_scoped") !== true) {
    return { status: "unverified-identity", accountId: null };
  }
  if (typeof accountId !== "string" || accountId.trim() === "") return MISSING;
  return { status: "verified", accountId };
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
  return Number.isSafeInteger(ms) ? ms : FALLBACK_RECEIPT_MS;
}

interface StoredEvent {
  readonly accounts: Set<string>;
  readonly origins: Set<CodexOrigin>;
  readonly observations: readonly Observation[];
  occurrences: number;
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
  readonly duplicates: { readonly total: number; readonly acrossActiveAndArchived: number };
  readonly conflictingAccountEvents: number;
  readonly excludedOverLimit: number;
  /** Events whose `limit_id` is not exactly the known Codex id; never echoed. */
  readonly unknownLimitIds: number;
  readonly acceptedEvents: number;
  readonly distinctAccounts: number;
  readonly receiptTime: typeof UNAVAILABLE;
  readonly series: readonly CodexSeriesCoverage[];
}

export interface CodexHistoryPreview {
  addFile(origin: CodexOrigin, lines: AsyncIterable<LineEvent>): Promise<void>;
  report(): CodexHistoryReport;
}

const bump = <K extends string>(counts: Partial<Record<K, number>>, key: K) => {
  counts[key] = (counts[key] ?? 0) + 1;
};

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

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
  const events = new Map<string, StoredEvent>();
  let excludedOverLimit = 0;
  let unknownLimitIds = 0;

  function commit(origin: CodexOrigin, accountId: string, observations: readonly Observation[]) {
    const key = fingerprint(observations);
    let stored = events.get(key);
    if (stored === undefined) {
      if (events.size >= maxDistinctEvents) {
        excludedOverLimit += 1;
        return;
      }
      stored = { accounts: new Set(), origins: new Set(), observations, occurrences: 0 };
      events.set(key, stored);
    }
    stored.accounts.add(accountId);
    stored.origins.add(origin);
    stored.occurrences += 1;
  }

  async function addFile(origin: CodexOrigin, lines: AsyncIterable<LineEvent>) {
    files[origin] += 1;
    let identity: Identity | null = null;
    let conflict = false;
    const accepted: Observation[][] = [];
    let unbound = 0;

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
        const seen = identityOf(record);
        if (first) identity = seen;
        else if (seen.status !== identity?.status || seen.accountId !== identity.accountId) {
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
      const account: AccountBinding =
        identity?.accountId != null
          ? { kind: "bound", accountRef: identity.accountId }
          : { kind: "unbound" };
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
      if (normalized.kind === "quarantined") unbound += 1;
      else if (normalized.kind === "rejected") bump(rejected, normalized.reason);
      else accepted.push([...normalized.frame.observations]);
    }

    const status: IdentityStatus = conflict ? "conflicting-identity" : (identity ?? MISSING).status;
    files[status] += 1;
    if (status !== "verified") {
      quarantined[status] += unbound + accepted.length;
      return;
    }
    const accountId = identity?.accountId ?? "";
    for (const observations of accepted) commit(origin, accountId, observations);
  }

  function report(): CodexHistoryReport {
    const allAccounts = new Set<string>();
    for (const stored of events.values()) for (const a of stored.accounts) allAccounts.add(a);
    const labels = new Map([...allAccounts].sort().map((a, i) => [a, `account-${i + 1}`]));

    let duplicates = 0;
    let acrossOrigins = 0;
    let conflicting = 0;
    let acceptedEvents = 0;
    // Running aggregates, never an argument spread: a series can hold millions
    // of observations, and `Math.min(...values)` overflows the call stack.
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
    const series = new Map<string, SeriesAccumulator>();
    for (const stored of events.values()) {
      duplicates += stored.occurrences - 1;
      if (stored.origins.size > 1) acrossOrigins += 1;
      if (stored.accounts.size > 1) {
        conflicting += 1;
        continue;
      }
      acceptedEvents += 1;
      const account = labels.get(stored.accounts.values().next().value ?? "") ?? "";
      for (const o of stored.observations) {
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

    const coverage: CodexSeriesCoverage[] = [...series.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, entry]) => ({
        ...entry.base,
        observations: entry.observations,
        firstObservedAt: iso(entry.first),
        lastObservedAt: iso(entry.last),
        distinctResetAts: entry.resets.size,
        receivedAt: UNAVAILABLE,
      }));

    return {
      files: { ...files },
      records: { ...records },
      refused: { ...refused },
      rejected: { ...rejected },
      quarantined: { ...quarantined },
      duplicates: { total: duplicates, acrossActiveAndArchived: acrossOrigins },
      conflictingAccountEvents: conflicting,
      excludedOverLimit,
      unknownLimitIds,
      acceptedEvents,
      distinctAccounts: allAccounts.size,
      receiptTime: UNAVAILABLE,
      series: coverage,
    };
  }

  return { addFile, report };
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
  readonly totalTokens: number;
  readonly costUSD: number;
  /** False when any slice's cost or token count is itself incomplete. */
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
  readonly micros: number;
  readonly costComplete: boolean;
  readonly tokensComplete: boolean;
}

function toSlice(raw: unknown): Slice | null {
  const at = field(raw, "timestampUnixMs");
  const tokens = field(raw, "totalTokens");
  const cost = field(raw, "costUSD");
  const costComplete = field(raw, "costIsComplete");
  const tokensComplete = field(raw, "tokensAreComplete");
  const valid =
    Number.isSafeInteger(at) &&
    Number.isSafeInteger(tokens) &&
    (tokens as number) >= 0 &&
    typeof cost === "number" &&
    Number.isFinite(cost) &&
    cost >= 0 &&
    typeof costComplete === "boolean" &&
    typeof tokensComplete === "boolean";
  if (!valid) return null;
  return {
    at: at as number,
    tokens: tokens as number,
    micros: Math.round(cost * MICRO),
    costComplete,
    tokensComplete,
  };
}

function decodeHeader(header: unknown): unknown {
  if (typeof header !== "string" || header.length % 4 !== 0 || !BASE64.test(header)) {
    return undefined;
  }
  const parsed = parse(Buffer.from(header, "base64").toString("utf8"));
  return parsed.ok ? parsed.value : undefined;
}

/** Summarizes a CodexBar Claude cost report as consumption only. Pure; the caller bounds input size. */
export function previewClaudeCost(text: string): ClaudeCostResult {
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
    const key = JSON.stringify(slice);
    if (seen.has(key)) duplicates += 1;
    else seen.set(key, slice);
  }
  const slices = [...seen.values()].sort((a, b) => a.at - b.at);

  let gapCount = 0;
  let largestGap = 0;
  for (let i = 1; i < slices.length; i += 1) {
    const gap = (slices[i]?.at ?? 0) - (slices[i - 1]?.at ?? 0);
    if (gap > GAP_THRESHOLD_MS) gapCount += 1;
    largestGap = Math.max(largestGap, gap);
  }
  const incompleteCost = slices.filter((s) => !s.costComplete).length;
  const incompleteTokens = slices.filter((s) => !s.tokensComplete).length;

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
      totalTokens: slices.reduce((sum, s) => sum + s.tokens, 0),
      costUSD: slices.reduce((sum, s) => sum + s.micros, 0) / MICRO,
      totalsComplete: incompleteCost === 0 && incompleteTokens === 0 && malformed === 0,
      firstAt: iso(slices[0]?.at ?? null),
      lastAt: iso(slices[slices.length - 1]?.at ?? null),
      gaps: { thresholdMs: GAP_THRESHOLD_MS, count: gapCount, largestMs: largestGap },
    },
  };
}
