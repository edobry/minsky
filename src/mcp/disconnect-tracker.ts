/**
 * MCP Server Disconnect/Reconnect Tracker
 *
 * Tracks disconnect, reconnect, and process-lifecycle events for MCP servers
 * (both local `minsky` and hosted `minsky-hosted`). Exposes a structured
 * cadence counter so operators can answer "how many MCP disconnects happened
 * in the last 24h?" without manually grepping logs.
 *
 * Design (mt#1682):
 * - In-memory ring buffer of events (capped at MAX_EVENTS to bound memory).
 * - Persists events as **append-only JSONL** to a file in the Minsky state
 *   directory. Each `recordX()` call appends a single JSON line via
 *   `fs.appendFileSync`, so an event is durably on disk before the function
 *   returns even if the process is killed microseconds later. The legacy
 *   single-JSON-array format from mt#1645 is still readable on load
 *   (backward-compatible migration).
 * - Exposed via `mcp__minsky__debug_systemInfo` under `mcpDisconnects`.
 *
 * Cause classification (mt#1682):
 *   The single `stdin_close` cause from mt#1645 conflated four different
 *   real-world classes. We now distinguish them so operators can pick the
 *   right intervention:
 *
 *   1. Harness-driven cycling (hook / probe connections). Tagged
 *      `stdin_close`. Filtered from escalation when uptimeMs < 5s.
 *   2. Server-initiated `staleness_exit` (mt#1315 mechanism). Tagged
 *      `staleness_exit`. Excluded from escalation by cause.
 *   3. Genuine long-lived-session closure by the harness. Tagged `stdin_close`,
 *      uptimeMs >= 5s. Counts toward escalation — this is the user-visible
 *      reliability concern.
 *   4. Signal-driven shutdowns. Tagged `signal_sigterm` / `signal_sigint` /
 *      `signal_sighup`. Excluded from escalation by cause.
 *
 * Process-role classification (mt#1705):
 *   Even after filtering class 1 (uptimeMs < 5s), some "helper" processes
 *   (hooks spawning `minsky` CLI, /mcp reconnect probes, pre-flight harness
 *   checks) linger 33s–300s before closing. These show up as class 3 today
 *   and inflate the escalation count. The tool-call count is the discriminating
 *   signal:
 *
 *   - `"helper"`:     0 tool calls before disconnect → harness helper that
 *                     connected but never invoked a tool (hook spawner, probe,
 *                     pre-flight check). Excluded from escalation regardless of
 *                     uptime.
 *   - `"main_session"`: 1+ tool calls before disconnect → substantive working
 *                       session. Still subject to cause-based and uptime-based
 *                       escalation filters (class 2 and 4 exclusions remain).
 *
 *   Legacy events without `processRole` (from pre-mt#1705 logs) are treated
 *   conservatively as `"main_session"` — the existing uptime + cause filters
 *   still apply so escalation eligibility is unchanged for those events.
 *
 * Recurrence-threshold escalation rule:
 *   > 1 escalation-eligible disconnect per active session  → file a structural-fix task
 *   > 3 escalation-eligible disconnects per active day     → file a structural-fix task
 *
 *   "Escalation-eligible" excludes:
 *   - Server-initiated causes (class 2 and 4, cause-based exclusion).
 *   - Short-lived probe connections (class 1, uptimeMs < 5s).
 *   - Helper sessions (class per mt#1705, processRole === "helper").
 *
 * @see mt#1645 — measurement layer (parent task)
 * @see mt#1682 — cause classification + append-only log (this task)
 * @see mt#1705 — process-role classification to exclude helper sessions
 */

import fs from "fs";
import path from "path";
import os from "os";
import { log } from "@minsky/shared/logger";
import { emitBraintrustEvent } from "@minsky/domain/observability/braintrust";
import { scrubText } from "@minsky/domain/transcripts/credential-scrubber";
// Only the predicate is imported: nothing here reads the set directly any more
// (the predicate owns that), and `SERVER_INITIATED_CAUSES` is re-exported below
// via `export … from`, which needs no local binding.
import { isEscalationEligible as isSharedEscalationEligible } from "./disconnect-escalation";
import {
  decideRoll,
  listCorpusPaths,
  newestTimestampMonth,
  readTail,
  rollIfNeeded,
  TAIL_READ_BYTES,
} from "./disconnect-log-segments";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";

/**
 * The kind of event recorded.
 * - `process_start`: lifecycle marker emitted in the constructor of the MCP server.
 * - `disconnect`: MCP server transport closed (client-side, server-initiated, or signal).
 * - `reconnect`: MCP server successfully started/connected after a prior disconnect.
 * - `transport_error`: Transport-layer error (stderr/signal/stdio error).
 */
export type McpEventKind = "process_start" | "disconnect" | "reconnect" | "transport_error";

/**
 * What caused the event (best-effort attribution from available signals).
 *
 * Harness-side (i.e. Claude Code closed the pipe):
 * - `stdin_close`: stdio transport — stdin pipe closed without a server-initiated cause.
 *
 * Server-initiated (the server caused its own teardown — these are excluded
 * from escalation since they reflect by-design behavior):
 * - `staleness_exit`: mt#1315 staleness detector triggered `process.exit(0)`.
 * - `signal_sigterm` / `signal_sigint` / `signal_sighup`: process received the named signal.
 * - `server_close`: `server.close()` was called directly (normal shutdown).
 * - `idle_timeout`: one HTTP session closed by the idle-timeout reaper. A session with a
 *   request in progress is never idle, so this never ends a running call (mt#5879). The
 *   process keeps running and keeps recording.
 *
 * Proxy-observed (mt#2830): recorded by the stdio respawn proxy
 * (`src/mcp/stdio-proxy/proxy.ts`), which is a SEPARATE process from the
 * inner server and is therefore the only reliable observer of exits the
 * inner process cannot self-report — most importantly SIGKILL, which is
 * uncatchable and gives the inner server zero opportunity to run any
 * cleanup/recording code before it dies. These causes are NOT server-
 * initiated by design (an external actor — OOM killer, operator, a crash —
 * caused them), so they ARE escalation-eligible:
 * - `signal_sigkill`: child process was killed via SIGKILL. Only observable
 *   from outside the process (the proxy), never from the inner server itself.
 * - `proxy_observed_crash`: child exited with a non-zero code and no signal,
 *   as observed by the proxy. May duplicate an inner-recorded `stdin_close`/
 *   `transport_error` for the same underlying event (the proxy has no way to
 *   know whether the inner already recorded one) — deliberately recorded
 *   under a distinct `serverName` (`"minsky-proxy"`) rather than merged into
 *   the inner's own event stream, so historical `byServer`/cause-distribution
 *   stats for the inner server are unaffected; readers cross-reference by
 *   timestamp when correlating the two.
 *
 * Other:
 * - `transport_error`: error on the underlying transport stream.
 * - `process_start`: synthetic cause for `process_start` events (no actual disconnect).
 * - `reconnect`: synthetic cause for `reconnect` events (a session BEGINNING, so there is
 *   no disconnect to attribute). Same kind-as-cause shape as `process_start` above; added
 *   by mt#4511 to replace a `unknown` default that made every reconnect indistinguishable
 *   from an unclassified disconnect in the raw log.
 * - `signal`: a signal with no dedicated cause above — SIGSEGV, SIGABRT, SIGBUS
 *   and friends. Emitted ONLY by the stdio proxy's `classifyExitForDisconnectLog`
 *   `default:` branch (mt#2830); read `event.signal` for the actual name. These
 *   are runtime CRASHES and DO count toward escalation (mt#4499).
 *   Declared by mt#1645 as a backward-compat placeholder and described here as
 *   one until mt#4499 — but no mt#1645-era record ever carried it (that log's
 *   causes are `stdin_close` and `unknown` only), so the compat case it was
 *   named for never existed.
 * - `unknown`: no cause information was available.
 */
export type McpDisconnectCause =
  | "stdin_close"
  | "signal"
  | "signal_sigterm"
  | "signal_sigint"
  | "signal_sighup"
  | "signal_sigkill"
  | "transport_error"
  | "idle_timeout"
  | "server_close"
  | "staleness_exit"
  | "proxy_observed_crash"
  | "process_start"
  | "reconnect"
  | "unknown";

/**
 * Process role — classifies the MCP server process based on observed behavior
 * at disconnect time (mt#1705).
 *
 * - `"helper"`:      The process made 0 tool calls before disconnecting.
 *                    These are harness helpers (hook spawners, /mcp reconnect
 *                    probes, pre-flight checks) that connect but never do
 *                    substantive work. Excluded from escalation eligibility.
 * - `"main_session"`: The process made 1 or more tool calls before disconnecting.
 *                    These are substantive working sessions. Escalation filters
 *                    still apply (cause-based and uptime-based exclusions remain).
 *
 * Signal choice: tool-call count is the discriminating signal because helper
 * processes characteristically connect but never invoke a tool (they may
 * simply probe the server's availability). Using uptime alone is insufficient
 * because some helpers linger 33s–300s before closing (empirically observed
 * in ~/.local/state/minsky/mcp-disconnect-log.json), which overlaps with
 * short working sessions. Tool-call count has no such overlap.
 */
export type McpProcessRole = "helper" | "main_session" | "legacy";

/**
 * A single recorded event. Used for `disconnect`, `reconnect`,
 * `transport_error`, and `process_start` kinds.
 */
export interface McpDisconnectEvent {
  /** ISO-8601 timestamp of the event. */
  timestamp: string;
  /**
   * Server identifier.
   * `Minsky MCP Server` = local stdio server (the one running this code)
   * `minsky-hosted`     = HTTP-transport hosted deployment
   */
  serverName: string;
  /** Event kind. */
  kind: McpEventKind;
  /** Best-effort cause. */
  cause: McpDisconnectCause;
  /** Optional error message from the underlying transport, when available. */
  error?: string;
  /**
   * Process ID at event time. Always present on `process_start`; optional on
   * other events. Lets log readers correlate disconnect events back to the
   * specific server process that produced them.
   */
  pid?: number;
  /**
   * How long the thing that just ended had been alive, in milliseconds. Always
   * present on `disconnect` / `transport_error`. Used by the escalation filter to
   * distinguish short-lived harness probes (uptimeMs < 5s, class 1) from genuine
   * long-lived-session closures (class 3).
   *
   * **This is the SESSION's lifetime when the session's start is known, and the
   * PROCESS's uptime otherwise (mt#4511).** The two coincide for stdio, where one
   * process binds 1:1 with one session; they diverge sharply for HTTP, where many
   * short sessions live inside one long-running daemon. Before mt#4511 it was
   * unconditionally process uptime, which made the sub-5s probe filter inert for
   * every HTTP session.
   */
  uptimeMs?: number;
  /**
   * Process role classification (mt#1705). Populated on `disconnect` events
   * using the tool-call count at disconnect time: 0 calls → `"helper"`,
   * 1+ calls → `"main_session"`. Absent on `process_start`, `reconnect`, and
   * `transport_error` events (role classification is not meaningful there).
   *
   * Legacy events without this field (from pre-mt#1705 logs) are treated
   * conservatively as `"main_session"` for escalation eligibility.
   */
  processRole?: McpProcessRole;
  /**
   * Child process exit code, when known (mt#2830). Populated by the stdio
   * proxy's child-close observation (`src/mcp/stdio-proxy/proxy.ts`), which
   * is the only reliable source for this signal — the inner server cannot
   * report its own exit code from inside itself. `null` when the process was
   * killed by a signal (Node reports `code: null` in that case).
   */
  exitCode?: number | null;
  /**
   * POSIX signal name that terminated the child process, when known
   * (mt#2830). Populated by the stdio proxy's child-close observation.
   * Distinct from `cause` — e.g. `signal: "SIGKILL"` pairs with
   * `cause: "signal_sigkill"`, but this field carries the raw signal name
   * for any signal, not just the ones with a dedicated taxonomy entry.
   */
  signal?: string | null;
  /**
   * Bounded tail of the child process's stderr output captured immediately
   * before it closed (mt#2830). Populated by the stdio proxy, which pipes
   * (rather than inherits) the child's stderr specifically to keep this
   * ring buffer. Truncated to a fixed byte/line budget — see
   * `STDERR_TAIL_MAX_CHARS` in `src/mcp/stdio-proxy/proxy.ts`.
   */
  stderrTail?: string;
  /**
   * The last JSON-RPC line observed on the outbound path (child stdout →
   * client stdout) before the child closed, truncated (mt#2830). Populated
   * by the stdio proxy. Useful for distinguishing "died mid-response to a
   * specific tool call" from "died while idle" when reading the log.
   */
  lastTransportEvent?: string;
}

/**
 * Structured cadence summary returned by `debug.systemInfo`.
 */
export interface McpDisconnectSummary {
  /** Total disconnect events in the last 24 hours. */
  count24h: number;
  /** Total reconnect events in the last 24 hours. */
  reconnects24h: number;
  /** Breakdown by server name (all events combined). */
  byServer: Record<string, number>;
  /** Breakdown by event kind. */
  byKind: Record<McpEventKind, number>;
  /**
   * Breakdown by cause — **`disconnect` events only** (mt#4511), matching `byRole` below.
   *
   * A cause answers "why did a connection END?", so it is only meaningful for an ending.
   * Until mt#4511 this counted EVERY event kind, and the result was dominated by the two
   * kinds that cannot have a cause: `reconnect` (whose cause defaulted to `unknown`, so
   * every reconnect landed in the same bucket as a genuinely unclassified disconnect) and
   * `process_start` (whose cause tautologically repeats its kind). Measured on the live log
   * at 2026-08-25T00:58Z: 235 of 289 events read as `unknown`, of which 183 were reconnects
   * — so the headline "two thirds of events are unclassified" was an artifact of the
   * pooling, while the real figure, over disconnects, was 56 of 86.
   *
   * Kind totals are NOT lost by this narrowing: `byKind` above carries them.
   */
  byCause: Record<string, number>;
  /**
   * Breakdown by process role (disconnect events only, last 24h). Populated from
   * `McpDisconnectEvent.processRole` (mt#1705).
   * - `"helper"`: harness helper sessions (0 tool calls) — excluded from escalation.
   * - `"main_session"`: substantive working sessions (1+ tool calls) — escalation-eligible.
   * - `"legacy"`: events from pre-mt#1705 logs without a `processRole` field. Treated
   *   conservatively as escalation-eligible (same as `main_session`) but counted
   *   separately so operators can see the fraction of the log still in the old format.
   *   The `legacy` count should shrink toward 0 as new-format events saturate the log.
   */
  byRole: Record<McpProcessRole, number>;
  /** The most recent event, or null if no events recorded. */
  last: McpDisconnectEvent | null;
  /**
   * Escalation signal.
   *
   * `none`       = below both thresholds
   * `session`    = > 1 escalation-eligible disconnect this session
   * `daily`      = > 3 escalation-eligible disconnects in last 24h
   *
   * Escalation-eligible = `disconnect` events whose cause is NOT in
   * `SERVER_INITIATED_CAUSES` AND whose `uptimeMs` is >= `SHORT_LIVED_THRESHOLD_MS`
   * (or absent — legacy events without uptimeMs from mt#1645 are counted to
   * stay conservative on backward compat) AND whose `processRole` is NOT
   * `"helper"` (mt#1705 — helper sessions never count toward escalation).
   *
   * Legacy events without `processRole` are treated as `"main_session"` (counted).
   *
   * When set to `session` or `daily`, a structural-fix task should be filed.
   */
  escalation: "none" | "session" | "daily";
}

/** Maximum events to keep in the ring buffer (memory bound). */
const MAX_EVENTS = 500;

/** Session-lifetime escalation-eligible disconnect threshold. */
const ESCALATION_THRESHOLD_SESSION = 1;

/** 24-hour escalation-eligible disconnect threshold. */
const ESCALATION_THRESHOLD_24H = 3;

// `SHORT_LIVED_THRESHOLD_MS` (5s — well above the 1.8-2.1s typical handshake
// observed in Claude Code's MCP logs) moved to `./disconnect-escalation`
// alongside the predicate that reads it (mt#4499).

/**
 * Hard size bounds for the mt#2830 diagnostic fields (R1 review finding 3).
 * Enforced HERE, at `recordDisconnect` — the point of persistence — rather
 * than relying on callers (e.g. the stdio proxy) to have already truncated:
 * a hostile or merely-huge payload passed by any current or future caller
 * must not be able to bloat the persisted JSONL log. Callers that already
 * truncate (the proxy does, for `stderrTail`/`lastTransportEvent`) get a
 * harmless no-op re-truncation here — defense-in-depth, not a contradiction.
 */
const MAX_STDERR_TAIL_CHARS = 4000;
const MAX_LAST_TRANSPORT_EVENT_CHARS = 500;
/** POSIX signal names are short (e.g. "SIGRTMIN+15" is 11 chars); generous ceiling. */
const MAX_SIGNAL_CHARS = 32;
/** Same risk class as the new fields above; this field pre-dates mt#2830 but was never bounded. */
const MAX_ERROR_MESSAGE_CHARS = 2000;

/**
 * Fixed `sessionKey` used in stdio mode. A stdio MCP server process has
 * exactly one Server instance for its lifetime, so a constant key is correct.
 * mt#1705.
 */
export const STDIO_SESSION_KEY = "stdio";

/**
 * Fallback `sessionKey` used when an explicit key is not provided. Preserves
 * back-compat for `incrementToolCallCount()` / `recordDisconnect()` callers
 * that pre-date the per-session API. mt#1705.
 */
export const DEFAULT_SESSION_KEY = "_default";

/**
 * The escalation set and its predicate now live in `./disconnect-escalation`,
 * a dependency-free module (mt#4499). They had three hand-written copies —
 * here, the cadence rule, and the cockpit's S3-gauge widget — and the widget's
 * disagreed. That module's header carries the full history, including the
 * correction to mt#4481's account of when `"signal"` joined the set.
 *
 * Re-exported so existing importers of this module are unaffected.
 */
export { SERVER_INITIATED_CAUSES } from "./disconnect-escalation";

/** Directory where the persistent event log is written. */
function getStateDir(): string {
  const envDir = process.env.MINSKY_STATE_DIR;
  if (envDir) return envDir;
  return path.join(os.homedir(), ".local", "state", "minsky");
}

/**
 * Path to the persistent disconnect event log. The filename is kept as
 * `mcp-disconnect-log.json` for backward compat with mt#1645, but the contents
 * are now JSONL (one JSON object per line, no enclosing array). `loadFromDisk`
 * accepts both formats.
 */
function getLogPath(): string {
  return path.join(getStateDir(), "mcp-disconnect-log.json");
}

/**
 * Public accessor for the persistent disconnect event log path (mt#2537).
 * Used by the boot-time `mcp.disconnect` system-event sweep
 * (`src/mcp/disconnect-event-sweep.ts`), which reads this same JSONL file to
 * bridge disconnect events into the `system_events` durable log.
 */
export function getDisconnectLogPath(): string {
  return getLogPath();
}

/**
 * Validate that an unknown value parses as a structurally-valid event.
 * Used by `loadFromDisk` to skip malformed entries from either log format.
 */
function isValidEvent(item: unknown): item is McpDisconnectEvent {
  if (!item || typeof item !== "object") return false;
  const r = item as Record<string, unknown>;
  return (
    typeof r.timestamp === "string" &&
    typeof r.serverName === "string" &&
    typeof r.kind === "string" &&
    typeof r.cause === "string"
  );
}

/**
 * Validate, hard-truncate, and credential-scrub the mt#2830 diagnostic
 * fields before they are persisted (R1 review findings 2 and 3).
 *
 * Two distinct risks this closes:
 * - **Unbounded size** — a hostile or merely-huge payload (any current or
 *   future caller of `recordDisconnect`, not just the stdio proxy, which
 *   already self-truncates before calling in) must not be able to bloat the
 *   append-only JSONL log. Every string field is hard-capped here,
 *   regardless of what the caller passed.
 * - **Credential leakage** — `stderrTail` and `lastTransportEvent` carry
 *   live subprocess/transport output verbatim, which can contain
 *   credential-shaped content (the mt#2903-class discovery this review
 *   cites). Reusing the already-vetted `scrubText` (mt#2763's
 *   transcript-ingest scrubber) redacts any matching shape before the value
 *   is written into a durable, potentially-shared log file. This does NOT
 *   change the LIVE stderr mirror the proxy writes to its own stderr for
 *   operator visibility (`src/mcp/stdio-proxy/proxy.ts`) — that mirror
 *   matches the pre-mt#2830 pass-through behavior exactly (no new surface
 *   there); only the NEW persisted copy is scrubbed.
 *
 * Malformed `exitCode`/`signal` (wrong type, non-finite number) are dropped
 * (treated as absent) rather than persisted as garbage — a disconnect event
 * with a missing diagnostic field is far preferable to one with a corrupt
 * one that could confuse a downstream reader expecting `number | null` /
 * `string | null`.
 */
function sanitizeDiagnosticFields(input: {
  exitCode?: number | null;
  signal?: string | null;
  stderrTail?: string;
  lastTransportEvent?: string;
  errorMessage?: string;
}): {
  exitCode: number | null | undefined;
  signal: string | null | undefined;
  stderrTail: string | undefined;
  lastTransportEvent: string | undefined;
  errorMessage: string | undefined;
} {
  const exitCode =
    input.exitCode === null
      ? null
      : typeof input.exitCode === "number" && Number.isFinite(input.exitCode)
        ? input.exitCode
        : undefined;

  const signal =
    input.signal === null
      ? null
      : typeof input.signal === "string" && input.signal.length > 0
        ? input.signal.slice(0, MAX_SIGNAL_CHARS)
        : undefined;

  const stderrTail =
    typeof input.stderrTail === "string" && input.stderrTail.length > 0
      ? scrubText(input.stderrTail.slice(-MAX_STDERR_TAIL_CHARS)).text
      : undefined;

  const lastTransportEvent =
    typeof input.lastTransportEvent === "string" && input.lastTransportEvent.length > 0
      ? scrubText(input.lastTransportEvent.slice(0, MAX_LAST_TRANSPORT_EVENT_CHARS)).text
      : undefined;

  const errorMessage =
    typeof input.errorMessage === "string" && input.errorMessage.length > 0
      ? scrubText(input.errorMessage.slice(0, MAX_ERROR_MESSAGE_CHARS)).text
      : undefined;

  return { exitCode, signal, stderrTail, lastTransportEvent, errorMessage };
}

/**
 * DisconnectTracker — singleton in-memory counter with append-only file
 * persistence.
 *
 * Instantiated once per MCP server process. `DisconnectTracker.getInstance()`
 * returns the shared instance. Tests can call `DisconnectTracker.resetForTest()`
 * to get a clean state.
 *
 * File I/O is best-effort: a write failure logs a warning but never throws —
 * the in-memory counter continues to work regardless.
 */
export class DisconnectTracker {
  private static _instance: DisconnectTracker | null = null;

  private events: McpDisconnectEvent[] = [];
  private sessionDisconnects = 0;
  private eligibleSessionDisconnects = 0;
  private serverName: string;
  private persistPath: string;
  private processStartTime: number;
  private processPid: number;
  /**
   * Per-session tool-call counts (mt#1705). Keyed by `sessionKey`:
   *
   * - Stdio mode: a single fixed key (`STDIO_SESSION_KEY`) is used because
   *   one stdio process binds 1:1 with one Server instance for its lifetime.
   * - HTTP mode: each per-session Server generates a unique `sessionKey` at
   *   `createConfiguredServer()` time. Multiple HTTP sessions coexist in one
   *   process, so a process-wide counter would misclassify other sessions'
   *   disconnects (caught by minsky-reviewer[bot] R1 on PR #1027). Per-session
   *   counts are the only correct shape.
   *
   * Entries are evicted in `recordDisconnect()` after the role is computed,
   * bounding map size to live sessions.
   */
  private toolCallCounts: Map<string, number> = new Map();
  /**
   * Per-session start times (mt#4511). Keyed by the same `sessionKey` as
   * `toolCallCounts` above, and evicted on the same path in `recordDisconnect()`.
   *
   * Exists because `uptimeMs` was derived from `processStartTime` for EVERY
   * disconnect, which conflates two different quantities. For stdio that is
   * correct — one process binds 1:1 with one session for its lifetime, so process
   * uptime IS session lifetime. For HTTP it is not: many short sessions live inside
   * one long-running daemon, so a 200 ms poll session reported the daemon's
   * multi-hour uptime.
   *
   * That mattered because `isEscalationEligible` excludes short-lived harness probes
   * via `uptimeMs < SHORT_LIVED_THRESHOLD_MS` — a filter that could never fire for an
   * HTTP session, so routine poll churn counted as escalation-eligible and pinned the
   * escalation signal at `daily`. Measured on the live log at 2026-08-25T00:58Z: not
   * one of the 56 unclassified disconnects had an uptime under 10 minutes, because
   * every one of them was reporting the process's age rather than the session's.
   *
   * The argument is the same one already made for `toolCallCounts` above — a
   * process-wide value misclassifies per-session disconnects — and it simply was
   * never carried over to uptime.
   */
  private sessionStartTimes: Map<string, number> = new Map();
  /**
   * Set to true when a server-initiated disconnect cause has been recorded
   * (staleness_exit, signal_*, server_close). The SDK's `Server.onclose`
   * fires during stdio teardown after these events; the wireDisconnectHooks
   * chained handler checks this flag and suppresses the duplicate
   * `stdin_close` record so the cause isn't conflated. Stays true for the
   * life of the process — once shutdown has begun, no further disconnect
   * events are meaningful from this server. mt#1682.
   */
  private cleanShutdownInitiated = false;

  constructor(serverName: string, persistPath?: string) {
    this.serverName = serverName;
    this.persistPath = persistPath ?? getLogPath();
    this.processStartTime = Date.now();
    this.processPid = typeof process !== "undefined" ? process.pid : 0;
    this.loadFromDisk();
  }

  /**
   * Return the process-lifetime singleton, creating it with the given serverName
   * on the first call. Subsequent calls ignore `serverName` and return the same
   * instance.
   */
  static getInstance(serverName: string): DisconnectTracker {
    if (!DisconnectTracker._instance) {
      DisconnectTracker._instance = new DisconnectTracker(serverName);
    }
    return DisconnectTracker._instance;
  }

  /**
   * Reset the singleton for tests — creates a fresh instance backed by an
   * in-memory store (no file I/O) when `persistPath` is explicitly empty.
   */
  static resetForTest(serverName = "test-server", persistPath?: string): DisconnectTracker {
    DisconnectTracker._instance = new DisconnectTracker(serverName, persistPath ?? "");
    return DisconnectTracker._instance;
  }

  /**
   * Override the session disconnect count for test purposes.
   * Allows tests to isolate the daily-threshold check without triggering the
   * session-threshold check, without resorting to `as unknown` type assertions.
   * Only call from test code.
   */
  setSessionDisconnectCountForTest(total: number, eligible?: number): void {
    this.sessionDisconnects = total;
    this.eligibleSessionDisconnects = eligible ?? total;
  }

  /**
   * Override the recorded process start time for test purposes. Lets uptime-
   * filtering tests record disconnects with arbitrary `uptimeMs` values
   * without sleeping. Only call from test code.
   */
  setProcessStartTimeForTest(timestamp: number): void {
    this.processStartTime = timestamp;
  }

  /**
   * Override a session's recorded start time for test purposes (mt#4511). Lets
   * uptime-filtering tests produce an arbitrary SESSION lifetime without sleeping,
   * the same way `setProcessStartTimeForTest` does for process uptime. Only call
   * from test code.
   */
  noteSessionStartForTest(sessionKey: string, timestamp: number): void {
    this.sessionStartTimes.set(sessionKey, timestamp);
  }

  /**
   * Increment the tool-call counter for the given session (mt#1705).
   * Called from the `CallToolRequestSchema` handler in `server.ts` on each
   * tool invocation (before the handler runs, so the count is accurate even
   * if the tool throws). The count is read at `recordDisconnect(cause, { sessionKey })`
   * time to classify the session as `"helper"` (0 calls) or `"main_session"`
   * (1+ calls).
   *
   * `sessionKey` is `STDIO_SESSION_KEY` for stdio mode (one server per process)
   * or a per-session UUID for HTTP mode (multiple per-session Servers in one
   * process). Defaults to `DEFAULT_SESSION_KEY` for back-compat with callers
   * that don't yet pass a key (legacy tests, ad-hoc callers).
   */
  incrementToolCallCount(sessionKey: string = DEFAULT_SESSION_KEY): void {
    this.toolCallCounts.set(sessionKey, (this.toolCallCounts.get(sessionKey) ?? 0) + 1);
  }

  /**
   * Record when a session began, so its disconnect can report the SESSION's
   * lifetime rather than the process's (mt#4511).
   *
   * Call this once per session, at the point the session is established — for HTTP
   * that is beside the per-session `wireDisconnectHooks` call in `server.ts`.
   *
   * Deliberately NOT called for stdio: there, one process binds 1:1 with one session,
   * so `processStartTime` already IS the session start, and `recordDisconnect` falls
   * back to it when no entry exists. That fallback is also what keeps legacy and
   * ad-hoc callers behaving exactly as before.
   */
  noteSessionStart(sessionKey: string = DEFAULT_SESSION_KEY): void {
    this.sessionStartTimes.set(sessionKey, Date.now());
  }

  /**
   * Return the current tool-call count for a session. For use by tests and
   * diagnostics. If `sessionKey` is omitted, returns the sum across all
   * tracked sessions (useful for "did this process see any work at all"
   * diagnostics).
   */
  getToolCallCount(sessionKey?: string): number {
    if (sessionKey !== undefined) {
      return this.toolCallCounts.get(sessionKey) ?? 0;
    }
    let total = 0;
    for (const n of this.toolCallCounts.values()) total += n;
    return total;
  }

  /**
   * Record the start of this MCP server process. Called from the
   * `MinskyMCPServer` constructor before any tool can be invoked. The
   * `process_start` lifecycle marker lets log readers count actual server
   * processes (including those that lived <1s and never recorded a disconnect)
   * and correlate disconnect events back to the specific process that
   * produced them.
   */
  recordProcessStart(): McpDisconnectEvent {
    const event: McpDisconnectEvent = {
      timestamp: new Date(this.processStartTime).toISOString(),
      serverName: this.serverName,
      kind: "process_start",
      cause: "process_start",
      pid: this.processPid,
    };
    this.push(event);
    log.info("mcp_process_start", {
      serverName: event.serverName,
      pid: event.pid,
    });
    this.appendEvent(event);
    return event;
  }

  /**
   * Record a disconnect event. Emits a structured log line and durably
   * appends to disk before returning.
   *
   * Process role classification (mt#1705): at disconnect time, the tool-call
   * count is read from `this.toolCallCounts.get(sessionKey)` (incremented by
   * `incrementToolCallCount(sessionKey)` on each tool invocation in that
   * session). 0 calls → "helper", 1+ calls → "main_session". Helper sessions
   * are excluded from escalation eligibility regardless of uptime.
   *
   * The map entry for `sessionKey` is evicted after the role is computed,
   * keeping `toolCallCounts` bounded to live sessions only.
   *
   * Backward-compat: callers may pass `errorMessage` as the second positional
   * argument (legacy two-arg form) or the new `{ sessionKey?, errorMessage? }`
   * options object. The legacy form falls back to `DEFAULT_SESSION_KEY`,
   * matching the pre-mt#1705-per-session-counter behavior.
   *
   * mt#2830: the options object also accepts `exitCode`/`signal`/`stderrTail`
   * (best-effort child-process diagnostics, populated by the stdio proxy's
   * child-close observation — see `McpDisconnectEvent`'s field docs) and
   * `processRoleOverride`. The proxy runs in a SEPARATE process from the
   * inner server and has no tool-call-count visibility, so the default
   * `toolCallCounts`-derived helper/main_session heuristic would always
   * classify its events as "helper" (0 calls) and silently exclude them from
   * escalation — including the SIGKILL case this instrumentation exists to
   * surface. `processRoleOverride` lets such a caller supply the correct
   * classification directly instead of relying on the inapplicable heuristic.
   */
  recordDisconnect(
    cause: McpDisconnectCause,
    errorMessageOrOptions?:
      | string
      | {
          sessionKey?: string;
          errorMessage?: string;
          exitCode?: number | null;
          signal?: string | null;
          stderrTail?: string;
          lastTransportEvent?: string;
          processRoleOverride?: McpProcessRole;
        }
  ): McpDisconnectEvent {
    // Normalize the two call shapes.
    let sessionKey: string;
    let errorMessage: string | undefined;
    let exitCode: number | null | undefined;
    let signal: string | null | undefined;
    let stderrTail: string | undefined;
    let lastTransportEvent: string | undefined;
    let processRoleOverride: McpProcessRole | undefined;
    if (typeof errorMessageOrOptions === "string") {
      sessionKey = DEFAULT_SESSION_KEY;
      errorMessage = errorMessageOrOptions;
    } else if (errorMessageOrOptions) {
      sessionKey = errorMessageOrOptions.sessionKey ?? DEFAULT_SESSION_KEY;
      errorMessage = errorMessageOrOptions.errorMessage;
      exitCode = errorMessageOrOptions.exitCode;
      signal = errorMessageOrOptions.signal;
      stderrTail = errorMessageOrOptions.stderrTail;
      lastTransportEvent = errorMessageOrOptions.lastTransportEvent;
      processRoleOverride = errorMessageOrOptions.processRoleOverride;
    } else {
      sessionKey = DEFAULT_SESSION_KEY;
      errorMessage = undefined;
    }

    // mt#2830 R1 fix: validate, hard-truncate, and credential-scrub the
    // diagnostic fields at THIS boundary — the point of persistence — not
    // just trust that the caller (e.g. the stdio proxy) already did. See
    // `sanitizeDiagnosticFields`'s docstring for the two risks this closes.
    const sanitized = sanitizeDiagnosticFields({
      exitCode,
      signal,
      stderrTail,
      lastTransportEvent,
      errorMessage,
    });
    exitCode = sanitized.exitCode;
    signal = sanitized.signal;
    stderrTail = sanitized.stderrTail;
    lastTransportEvent = sanitized.lastTransportEvent;
    errorMessage = sanitized.errorMessage;

    // mt#4511: measure THIS SESSION's lifetime when we know when it started, falling
    // back to process uptime when we do not. The fallback is the stdio case (one
    // process == one session, so they are the same number) and any legacy/ad-hoc
    // caller. Without this, every HTTP session reported the daemon's uptime and the
    // `uptimeMs < SHORT_LIVED_THRESHOLD_MS` probe filter in `isEscalationEligible`
    // could not fire for HTTP at all — see `sessionStartTimes`.
    const sessionStart = this.sessionStartTimes.get(sessionKey);
    const uptimeMs = Date.now() - (sessionStart ?? this.processStartTime);
    // mt#1705: classify process role from PER-SESSION tool-call count at
    // disconnect time. Reading the process-wide counter (the original mt#1705
    // approach) misclassified HTTP per-session disconnects when any session
    // in the process had made a tool call — see R1 review on PR #1027.
    // 0 calls → "helper" (harness helper: hook spawner, probe, pre-flight check).
    // 1+ calls → "main_session" (substantive working session).
    // mt#2830: `processRoleOverride` bypasses this heuristic entirely — see
    // the method docstring above.
    const sessionToolCalls = this.toolCallCounts.get(sessionKey) ?? 0;
    const processRole: McpProcessRole =
      processRoleOverride ?? (sessionToolCalls === 0 ? "helper" : "main_session");
    // Evict the entries — the session is closing and we've captured what we need.
    this.toolCallCounts.delete(sessionKey);
    this.sessionStartTimes.delete(sessionKey);
    const event: McpDisconnectEvent = {
      timestamp: new Date().toISOString(),
      serverName: this.serverName,
      kind: "disconnect",
      cause,
      uptimeMs,
      processRole,
      ...(errorMessage ? { error: errorMessage } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(signal !== undefined ? { signal } : {}),
      ...(stderrTail ? { stderrTail } : {}),
      ...(lastTransportEvent ? { lastTransportEvent } : {}),
    };
    this.push(event);
    this.sessionDisconnects++;
    if (this.isEscalationEligible(event)) {
      this.eligibleSessionDisconnects++;
    }
    // `idle_timeout` is server-initiated too, but it ends one HTTP session and not the
    // process: setting the flag for it would silence every later disconnect and
    // tool-call count in a long-running daemon (mt#5879).
    if (
      cause !== "stdin_close" &&
      cause !== "transport_error" &&
      cause !== "unknown" &&
      cause !== "idle_timeout"
    ) {
      // Server-initiated cause was just recorded — suppress any subsequent
      // SDK-driven `stdin_close` event from the stdio teardown that follows.
      this.cleanShutdownInitiated = true;
    }
    log.warn("mcp_disconnect", {
      serverName: event.serverName,
      kind: event.kind,
      cause: event.cause,
      uptimeMs: event.uptimeMs,
      processRole: event.processRole,
      ...(event.error ? { error: event.error } : {}),
    });
    this.appendEvent(event);
    // mt#1778: emit a Braintrust log event alongside the JSONL append so the
    // disconnect cause distribution is queryable in the Braintrust dashboard.
    //
    // Delivery semantics (at-most-once, intentional per mt#1778 R1 NON-BLOCKING #2):
    // - Fire-and-forget (`void`) so the synchronous `recordDisconnect()` signature is
    //   preserved — callers may invoke this from signal handlers or stdio teardown
    //   where async-await isn't safe.
    // - On abrupt process exit (kill -9, OOM, parent dropping stdio), the in-flight
    //   `logger.log` HTTP request may not complete before the process dies. Up to one
    //   disconnect event per process lifetime can be dropped at the very tail. Acceptable
    //   for observability signal: the JSONL log at
    //   `~/.local/state/minsky/mcp-disconnect-log.json` remains the source of truth and
    //   captures the same event durably before this fire-and-forget call.
    // - `asyncFlush: false` in the shared emitter (`src/domain/observability/braintrust.ts`)
    //   forces a synchronous flush on each `logger.log`, so under normal teardown paths
    //   the event lands before the next event-loop tick.
    // - Failures inside the emitter (network, SDK, config) are silently swallowed per the
    //   shared module's graceful-degradation contract.
    void emitBraintrustEvent({
      output: {
        cause: event.cause,
        uptimeMs: event.uptimeMs,
        processRole: event.processRole,
        ...(event.error ? { error: event.error } : {}),
      },
      metadata: {
        serverName: event.serverName,
        kind: event.kind,
        timestamp: event.timestamp,
        source: "minsky.mcp.disconnect-tracker",
      },
    });
    return event;
  }

  /**
   * Whether a clean (server-initiated) shutdown has already been recorded.
   * The SDK-driven `wireDisconnectHooks` onclose handler checks this before
   * recording its own event so the same teardown isn't double-counted.
   */
  isCleanShutdownInitiated(): boolean {
    return this.cleanShutdownInitiated;
  }

  /**
   * Record a reconnect event. Emits a structured log line and durably
   * appends to disk before returning.
   */
  recordReconnect(cause?: McpDisconnectCause): McpDisconnectEvent {
    const event: McpDisconnectEvent = {
      timestamp: new Date().toISOString(),
      serverName: this.serverName,
      kind: "reconnect",
      // mt#4511: a reconnect is a session BEGINNING and has no disconnect cause, so
      // this defaults to the tautological `"reconnect"` rather than `"unknown"` —
      // the same kind-as-cause shape `process_start` already uses. Defaulting to
      // `"unknown"` put every reconnect in the same bucket as a genuinely
      // unclassified disconnect, which is what made the log read as two-thirds
      // unclassified. `byCause` now counts disconnects only, so this value never
      // reaches the cause distribution; it is fixed here so that anyone reading the
      // raw JSONL (mt#4487 does) is not misled by it either.
      cause: cause ?? "reconnect",
    };
    this.push(event);
    log.info("mcp_reconnect", {
      serverName: event.serverName,
      kind: event.kind,
    });
    this.appendEvent(event);
    return event;
  }

  /**
   * Record a transport error event. Includes process uptime so callers can
   * distinguish errors during handshake from errors against long-lived
   * sessions.
   */
  recordTransportError(errorMessage: string): McpDisconnectEvent {
    const uptimeMs = Date.now() - this.processStartTime;
    const event: McpDisconnectEvent = {
      timestamp: new Date().toISOString(),
      serverName: this.serverName,
      kind: "transport_error",
      cause: "transport_error",
      error: errorMessage,
      uptimeMs,
    };
    this.push(event);
    log.error("mcp_transport_error", {
      serverName: event.serverName,
      kind: event.kind,
      error: event.error,
      uptimeMs,
    });
    this.appendEvent(event);
    return event;
  }

  /**
   * Compute a structured summary for `debug.systemInfo`.
   *
   * Includes the escalation signal based on session and daily thresholds.
   * The escalation count excludes server-initiated causes (staleness_exit,
   * signal_*, server_close, idle_timeout), short-lived harness probes
   * (uptimeMs < SHORT_LIVED_THRESHOLD_MS), and helper sessions (processRole
   * === "helper", mt#1705).
   */
  getSummary(): McpDisconnectSummary {
    const now = Date.now();
    const cutoff24h = now - 24 * 60 * 60 * 1000;

    const recent = this.events.filter((e) => new Date(e.timestamp).getTime() >= cutoff24h);

    const count24h = recent.filter((e) => e.kind === "disconnect").length;
    const reconnects24h = recent.filter((e) => e.kind === "reconnect").length;

    const byServer: Record<string, number> = {};
    const byKind: Record<McpEventKind, number> = {
      process_start: 0,
      disconnect: 0,
      reconnect: 0,
      transport_error: 0,
    };
    const byCause: Record<string, number> = {};
    const byRole: Record<McpProcessRole, number> = {
      helper: 0,
      main_session: 0,
      legacy: 0,
    };

    for (const e of recent) {
      byServer[e.serverName] = (byServer[e.serverName] ?? 0) + 1;
      byKind[e.kind] = (byKind[e.kind] ?? 0) + 1;
      // byCause and byRole BOTH count disconnect events only. Cause and role are
      // properties of an ENDING: neither is meaningful for a `reconnect` (a session
      // beginning) or a `process_start` (a lifecycle marker). Until mt#4511 only the
      // role half applied that filter, so the cause distribution pooled three
      // populations and read as mostly-unclassified no matter what the disconnects
      // actually were — see `McpDisconnectSummary.byCause` for the measurement.
      //
      // Events without processRole come from pre-mt#1705 logs and are counted in the
      // explicit "legacy" bucket so operators can see the fraction of the log still in
      // the old format (it should shrink toward 0 as new-format events saturate the
      // log). Note: `isEscalationEligible` still treats legacy/undefined events as
      // eligible (conservative) — only the aggregate breakdown shows them separately.
      if (e.kind === "disconnect") {
        byCause[e.cause] = (byCause[e.cause] ?? 0) + 1;
        const role = e.processRole ?? "legacy";
        byRole[role] = (byRole[role] ?? 0) + 1;
      }
    }

    const last = this.events.length > 0 ? this.events[this.events.length - 1] : null;

    const eligibleCount24h = recent.filter((e) => this.isEscalationEligible(e)).length;

    let escalation: McpDisconnectSummary["escalation"] = "none";
    if (eligibleCount24h > ESCALATION_THRESHOLD_24H) {
      escalation = "daily";
    } else if (this.eligibleSessionDisconnects > ESCALATION_THRESHOLD_SESSION) {
      escalation = "session";
    }

    return {
      count24h,
      reconnects24h,
      byServer,
      byKind,
      byCause,
      byRole,
      last: last ?? null,
      escalation,
    };
  }

  /**
   * Return all recorded events (newest-last). For use by tests and diagnostics.
   */
  getEvents(): readonly McpDisconnectEvent[] {
    return this.events;
  }

  /** Number of disconnect events recorded in this server session (since startup). */
  getSessionDisconnectCount(): number {
    return this.sessionDisconnects;
  }

  /** Number of escalation-eligible disconnect events recorded in this server session. */
  getEligibleSessionDisconnectCount(): number {
    return this.eligibleSessionDisconnects;
  }

  /** Wall-clock timestamp (ms) when this tracker — and thus the server process — started. */
  getProcessStartTime(): number {
    return this.processStartTime;
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  /**
   * Delegates to the shared predicate (mt#4499) so this tracker and the
   * cockpit's S3-gauge widget cannot answer differently about the same event.
   * The eligibility rules and their rationale live in `./disconnect-escalation`.
   */
  private isEscalationEligible(event: McpDisconnectEvent): boolean {
    return isSharedEscalationEligible(event);
  }

  private push(event: McpDisconnectEvent): void {
    this.events.push(event);
    if (this.events.length > MAX_EVENTS) {
      this.events = this.events.slice(this.events.length - MAX_EVENTS);
    }
  }

  /**
   * True when the persist file exists, is non-empty, and its final byte is not
   * a newline — i.e. appending directly would produce a line carrying two
   * records' worth of text.
   *
   * Reads exactly one byte at the tail rather than the whole file: this log is
   * megabytes after a few months (mt#4495), and the question is about the last
   * byte only.
   */
  private lastByteIsNotNewline(): boolean {
    if (!this.persistPath) return false;
    let fd: number | undefined;
    try {
      const { size } = fs.statSync(this.persistPath);
      if (size === 0) return false; // Nothing to separate from.
      fd = fs.openSync(this.persistPath, "r");
      // Uint8Array rather than Buffer: this repo's ambient Buffer type exposes
      // only `from`, and readSync takes any ArrayBufferView.
      const tail = new Uint8Array(1);
      fs.readSync(fd, tail, 0, 1, size - 1);
      return tail[0] !== 0x0a; // 0x0a === "\n"
    } catch {
      // intentional-swallow: the file is missing or unreadable, so there is no
      // preceding byte to separate from. appendFileSync below reports the real
      // failure if the path is genuinely broken — this probe must not turn a
      // readability problem into a lost event.
      return false;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  /**
   * Durably append a single event as one JSON line to the persist file.
   * Uses `appendFileSync` (O_APPEND semantics) so the write is atomic at the
   * line boundary and complete before the call returns — even if the process
   * exits microseconds later.
   *
   * mt#4481 — why the leading separator. The mt#1645 writer emitted
   * `JSON.stringify(events, null, 2)`, which ends in `]` with NO trailing
   * newline. This method writes a TRAILING newline only, so the first append
   * after that migration was glued onto the closing bracket, producing a
   * single `]{"timestamp":...}` line. The loader below tolerates it (its
   * cursor advances past the matched bracket before line-splitting), but the
   * OPERATOR read path does not: `jq` aborts a stream at its first parse
   * error, and that line is the first one a `"kind":"process_start"` grep
   * matches — so the restart query dies at exit 5 emitting zero rows, which
   * reads as "the tracker stopped recording" rather than as a malformed file.
   *
   * The check is unconditional rather than first-append-only. Every append
   * writes a complete line ending in a newline, so after the first one the
   * probe always answers false — including under concurrent writers, which is
   * why no cross-process coordination is needed. Three syscalls on a path that
   * fires a handful of times per process lifetime is not worth optimizing into
   * a state flag that could go stale.
   */
  private appendEvent(event: McpDisconnectEvent): void {
    if (!this.persistPath) return; // In-memory-only mode (tests)
    try {
      const dir = path.dirname(this.persistPath);
      fs.mkdirSync(dir, { recursive: true });
      const separator = this.lastByteIsNotNewline() ? "\n" : "";
      const line = `${separator}${JSON.stringify(event)}\n`;
      fs.appendFileSync(this.persistPath, line, "utf-8");
    } catch (err) {
      log.warn("mcp_disconnect_tracker: failed to append event log", {
        path: this.persistPath,
        error: getLoggableErrorSummary(err),
      });
    }
  }

  /**
   * Load past events from disk. Accepts both the new JSONL format (one event
   * per line, no enclosing array) and the legacy single-array JSON format
   * from mt#1645. Legacy logs are loaded as-is; subsequent appends from this
   * process write JSONL after the legacy bytes, producing a hybrid file that
   * remains parseable on next startup (the legacy `[ ... ]` block is followed
   * by additional `{...}\n` lines, both of which the parser handles).
   *
   * Hybrid-file note: the parser detects the leading `[` as the legacy
   * marker, parses it via `JSON.parse` up to the matching `]`, then resumes
   * line-by-line parsing for any trailing JSONL content.
   */
  private loadFromDisk(): void {
    if (!this.persistPath) return; // In-memory-only mode (tests)
    try {
      // Roll BEFORE reading (mt#4495). The roll is a rename, so the read below
      // sees whichever file the active path now points at — a fresh empty one
      // just after a month boundary, in which case the walk falls through into
      // the segment that was just rolled.
      this.maybeRollSegment();

      // Bounded read (mt#4495 SC3). Walk the corpus NEWEST-first, taking a
      // bounded tail of each file, and stop as soon as the ring is full. In
      // steady state that is exactly one 256 KB read regardless of how much
      // history exists; the older segments are touched only in the window right
      // after a roll, when the active file cannot fill the ring by itself.
      const corpus = listCorpusPaths(this.persistPath);
      const valid: McpDisconnectEvent[] = [];
      let segmentsRead = 0;
      for (let i = corpus.length - 1; i >= 0 && valid.length < MAX_EVENTS; i--) {
        const segment = corpus[i];
        if (!segment) continue;
        const tail = readTail(segment, TAIL_READ_BYTES);
        segmentsRead++;
        if (tail.raw.trim() === "") continue;
        // Prepend: we are walking backwards in time, so each older file's
        // records belong BEFORE everything gathered so far.
        valid.unshift(...this.parseLogText(tail.raw));
      }

      this.events = valid.slice(-MAX_EVENTS);
      log.debug("mcp_disconnect_tracker: loaded events from disk", {
        count: this.events.length,
        path: this.persistPath,
        // Both, because they differ and the difference is the point: the loop
        // stops once the ring is full, so in steady state ONE segment is read
        // out of however many exist (reviewer R1 non-blocking).
        segmentsRead,
        segmentsDiscovered: corpus.length,
      });
    } catch (err) {
      log.debug("mcp_disconnect_tracker: failed to load event log from disk (non-fatal)", {
        path: this.persistPath,
        error: getLoggableErrorSummary(err),
      });
    }
  }

  /**
   * Roll the active file to a monthly segment when the calendar or the size
   * valve says so (mt#4495).
   *
   * Runs at load time, NEVER on the append path — `appendEvent` stays a single
   * `appendFileSync` with no read-modify-write, which is what keeps a record
   * durable when the process is about to die (mt#4495 SC5).
   */
  private maybeRollSegment(): void {
    if (!this.persistPath) return;
    try {
      if (!fs.existsSync(this.persistPath)) return;
      const activeSize = fs.statSync(this.persistPath).size;
      // A small window is enough: the decision only needs the LAST record's
      // month, and `newestTimestampMonth` scans from the end.
      const probe = readTail(this.persistPath, 8 * 1024);
      const decision = decideRoll({
        activeSize,
        newestRecordMonth: newestTimestampMonth(probe.raw),
        currentMonth: new Date().toISOString().slice(0, 7),
      });
      const rolled = rollIfNeeded(this.persistPath, decision);
      if (rolled) {
        log.debug("mcp_disconnect_tracker: rolled log to monthly segment", {
          segment: rolled,
          reason: decision.reason,
        });
      }
    } catch (err) {
      // intentional-swallow: a failed roll leaves the log exactly as it was,
      // which is the pre-mt#4495 status quo. Never fail a boot over rotation.
      log.debug("mcp_disconnect_tracker: segment roll skipped (non-fatal)", {
        error: getLoggableErrorSummary(err),
      });
    }
  }

  /**
   * Parse log text in EITHER format into valid events.
   *
   * Extracted verbatim from the old `loadFromDisk` (mt#4495) so the legacy
   * hybrid tolerance is preserved exactly — mt#4481's glued-seam fixture still
   * exercises this path, and other hosts can still present a hybrid even though
   * this one no longer does (mt#4558).
   */
  private parseLogText(raw: string): McpDisconnectEvent[] {
    const trimmed = raw.trim();
    if (!trimmed) return [];

    const valid: McpDisconnectEvent[] = [];
    let cursor = 0;

    // Legacy single-array format detection (mt#1645). The original `persist`
    // wrote `JSON.stringify(events, null, 2)` so the file started with `[`.
    // Parse the array, then advance the cursor past it for any trailing
    // JSONL content appended by post-mt#1682 writers.
    if (trimmed.startsWith("[")) {
      const arrayStart = raw.indexOf("[");
      const arrayEnd = this.findMatchingBracket(raw, arrayStart);
      if (arrayEnd >= 0) {
        const arraySlice = raw.slice(arrayStart, arrayEnd + 1);
        try {
          const parsed: unknown = JSON.parse(arraySlice);
          if (Array.isArray(parsed)) {
            for (const item of parsed) {
              if (isValidEvent(item)) valid.push(item);
            }
          }
        } catch {
          // Fall through — corrupted legacy block won't block JSONL load
        }
        cursor = arrayEnd + 1;
      }
    }

    // JSONL parse: split remaining content on newlines, parse each non-blank line.
    const remaining = raw.slice(cursor);
    const lines = remaining.split("\n");
    for (const line of lines) {
      const trimmedLine = line.trim();
      if (!trimmedLine) continue;
      if (trimmedLine.startsWith("[") || trimmedLine.startsWith("]")) continue; // legacy bracket residue
      try {
        const parsed: unknown = JSON.parse(trimmedLine);
        if (isValidEvent(parsed)) valid.push(parsed);
      } catch {
        // skip malformed line
      }
    }

    return valid;
  }

  /**
   * Find the index of the closing `]` that matches the opening `[` at `start`.
   * Walks the string tracking string literals so brackets inside JSON strings
   * don't confuse the matcher. Returns -1 if no match is found.
   *
   * Used only for the legacy-format path; JSONL doesn't need this.
   */
  private findMatchingBracket(s: string, start: number): number {
    if (s[start] !== "[") return -1;
    let depth = 0;
    let inString = false;
    let escape = false;
    for (let i = start; i < s.length; i++) {
      const c = s[i];
      if (escape) {
        escape = false;
        continue;
      }
      if (c === "\\" && inString) {
        escape = true;
        continue;
      }
      if (c === '"') {
        inString = !inString;
        continue;
      }
      if (inString) continue;
      if (c === "[") depth++;
      else if (c === "]") {
        depth--;
        if (depth === 0) return i;
      }
    }
    return -1;
  }
}
