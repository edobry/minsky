#!/usr/bin/env bun
/**
 * Live-verify the session-film event endpoint against a real ingested
 * conversation (mt#3184 — the sandbox this task was implemented in has no
 * DB access, so this script is the main agent's post-PR verification step).
 *
 * Usage:
 *   bun scripts/verify-session-film-endpoint.ts [conversationId] [--port N]
 *   bun scripts/verify-session-film-endpoint.ts [conversationId] [--base-url http://host:port]
 *
 * An unreachable daemon yields SKIP. A non-OK picker response fails the check.
 * A healthy picker can be empty even when conversations exist, for example
 * when every row has metadata but no stored or pending turns.
 *
 * With a conversationId, check only that recording. If the picker does not
 * list it, fail even when the list is empty. Without an ID, skip an empty
 * picker. Otherwise try up to MAX_CANDIDATES in order of most recent ingest.
 * A listed recording may yield no events. In automatic mode only, advance
 * on an empty events response and fail if no candidate yields events.
 *
 * What it asserts:
 *   1. GET /api/cockpit/session-film/sessions lists the requested recording
 *      or supplies candidates for an automatic check.
 *   2. GET /api/cockpit/session-film/events?conversationId=<id> returns 200
 *      with a non-empty `events` array for the target or an automatic candidate.
 *   3. The returned events are ORDERED (non-decreasing `tStart`, allowing
 *      ties within a parallel batch).
 *   4. Every event has the expected SemanticEvent shape (schemaVersion,
 *      actor.kind, verb, target.realm/id, adapterVersion).
 *
 * This script does NOT start a server itself — point it at an already-running
 * cockpit daemon (`bun src/cli.ts cockpit start`). `--port N` (default 3737,
 * matching the daemon's own default — see `src/commands/cockpit/start-
 * command.ts`'s `DEFAULT_PORT`) builds `http://127.0.0.1:<port>`; `--base-url
 * <url>` overrides the whole base URL (host/protocol included) and takes
 * precedence over `--port` when both are given. A plain CLI flag is used
 * instead of a `MINSKY_*` env var so this override needs no entry in the
 * `no-unregistered-minsky-env-var`-enforced environment-mappings registry
 * (mt#3188).
 */

interface SessionRow {
  agentSessionId: string;
  /**
   * Sort key for candidate selection. This used to be `scrubGateOk`, which
   * ADR-040 / mt#3268 removed from the route's row along with the gate itself
   * ("`scrubGateOk`, the picker's disabled rows and refusal copy … all go").
   * The selector kept testing it, so `find` returned undefined on every row and
   * the script SKIPped every no-argument run while the endpoint was healthy —
   * it verified nothing from mt#3268 until mt#4188. Key selection on a field
   * the route actually returns.
   */
  ingestedAt: string | null;
}

/**
 * How many recent conversations to try before giving up. A conversation can be
 * listed and still yield no events (pre-adapter ingest, windowed-out lines), so
 * one candidate is not a verdict on the endpoint — mirrors
 * `verify-session-film-panes.ts`'s MAX_CANDIDATES for the same reason.
 */
const MAX_CANDIDATES = 6;

/** Matches the cockpit daemon's own default (`DEFAULT_PORT` in `src/commands/cockpit/start-command.ts`). */
const DEFAULT_PORT = 3737;

const USAGE =
  "Usage: bun scripts/verify-session-film-endpoint.ts [conversationId] [--port N] [--base-url http://host:port]";

/** Prints a usage error + the usage line, then exits with code 2 (distinct from the assertion-failure exit code 1). */
function usageError(message: string): never {
  console.error(`USAGE ERROR: ${message}`);
  console.error(USAGE);
  process.exit(2);
}

function parseArgs(argv: string[]): {
  conversationId: string | undefined;
  port: number;
  baseUrl: string | undefined;
} {
  let conversationId: string | undefined;
  let port = DEFAULT_PORT;
  let baseUrl: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--port") {
      const next = argv[i + 1];
      if (!next) usageError("--port requires a value.");
      const parsed = Number(next);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        usageError("--port must be an integer between 1 and 65535.");
      }
      port = parsed;
      i++;
    } else if (arg === "--base-url") {
      const next = argv[i + 1];
      if (!next) usageError("--base-url requires a value.");
      try {
        const parsedUrl = new URL(next);
        if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
          usageError("--base-url must use http:// or https://.");
        }
      } catch {
        usageError("--base-url is not a valid URL.");
      }
      baseUrl = next;
      i++;
    } else if (arg && !arg.startsWith("--")) {
      conversationId = arg;
    }
  }
  return { conversationId, port, baseUrl };
}

// These diagnostics are captured. Only describe the expected shape, never the
// received value, the request URL or an exception that may contain either.
function fail(reason: string): never {
  console.error(`FAIL: ${reason}`);
  process.exit(1);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function fetchRows(
  base: string,
  route: "sessions" | "events",
  conversationId?: string
): Promise<unknown[]> {
  let response: Response;
  try {
    const query = conversationId ? `?conversationId=${encodeURIComponent(conversationId)}` : "";
    response = await fetch(`${base}/api/cockpit/session-film/${route}${query}`);
  } catch {
    if (route === "sessions") {
      console.error("SKIP: could not reach cockpit daemon.");
      process.exit(0);
    }
    fail("/events request failed.");
  }
  if (!response.ok) fail(`/${route} returned HTTP ${response.status}`);

  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) fail(`/${route} returned invalid JSON.`);
    fail(`/${route} response could not be read.`);
  }

  const rows = isRecord(body) ? body[route] : undefined;
  if (!Array.isArray(rows)) fail(`/${route} expected a ${route} array.`);
  return rows;
}

function readSession(row: unknown, index: number, automatic: boolean): SessionRow {
  if (!isRecord(row)) fail(`/sessions[${index}] must be an object.`);
  const { agentSessionId } = row;
  if (typeof agentSessionId !== "string" || !agentSessionId.trim()) {
    fail(`/sessions[${index}].agentSessionId must be a non-empty string.`);
  }
  // An explicit request uses only the key, even if a recording has malformed metadata.
  const ingestedAt = automatic ? row.ingestedAt : null;
  if (ingestedAt != null && typeof ingestedAt !== "string") {
    fail(`/sessions[${index}].ingestedAt must be a string or null.`);
  }
  return { agentSessionId, ingestedAt: ingestedAt ?? null };
}

function verifyEvents(events: unknown[]): void {
  let prevT = -Infinity;
  for (const [i, event] of events.entries()) {
    if (!isRecord(event)) fail(`event[${i}] must be an object.`);
    for (const field of ["schemaVersion", "verb", "adapterVersion"]) {
      if (typeof event[field] !== "string") fail(`event[${i}].${field} must be a string.`);
    }
    if (!isRecord(event.actor) || typeof event.actor.kind !== "string") {
      fail(`event[${i}].actor.kind must be a string.`);
    }
    if (!isRecord(event.target) || typeof event.target.realm !== "string") {
      fail(`event[${i}].target.realm must be a string.`);
    }
    if (typeof event.target.id !== "string") fail(`event[${i}].target.id must be a string.`);

    const t = typeof event.tStart === "string" ? Date.parse(event.tStart) : NaN;
    if (Number.isNaN(t)) fail(`event[${i}].tStart must be a parseable timestamp.`);
    if (t < prevT) fail(`events are not ordered — event[${i}].tStart precedes a prior event.`);
    prevT = t;
  }
}

async function main(): Promise<void> {
  const { conversationId: explicitId, port, baseUrl } = parseArgs(process.argv.slice(2));
  const base = baseUrl ?? `http://127.0.0.1:${port}`;

  console.error("Probing /api/cockpit/session-film/sessions ...");
  const rows = await fetchRows(base, "sessions");
  const sessions = rows.map((row, index) => readSession(row, index, explicitId === undefined));
  let candidates: SessionRow[];
  if (explicitId) {
    const requested = sessions.find((s) => s.agentSessionId === explicitId);
    if (!requested) fail(`Requested recording unavailable (${sessions.length} listed).`);
    candidates = [requested];
  } else {
    if (sessions.length === 0) {
      console.error("SKIP: The filtered Film picker is empty.");
      return;
    }
    candidates = sessions
      .sort((a, b) => (b.ingestedAt ?? "").localeCompare(a.ingestedAt ?? ""))
      .slice(0, MAX_CANDIDATES);
  }

  for (const [index, row] of candidates.entries()) {
    const position = `candidate ${index + 1}/${candidates.length}`;
    console.error(`Verifying ${position} (${sessions.length} listed) ...`);
    const events = await fetchRows(base, "events", row.agentSessionId);
    if (events.length === 0) {
      console.error(`  no events for ${position}.`);
      continue;
    }
    verifyEvents(events);
    console.error(`PASS: ${events.length} ordered SemanticEvent(s) returned for ${position}.`);
    return;
  }

  // A nonempty picker that yields no events is a failed check, even with an explicit ID.
  fail(
    `none of the ${candidates.length} candidate conversation(s) returned any events ` +
      `though /sessions listed ${sessions.length}.`
  );
}

if (import.meta.main) {
  main().catch(() => fail("Unexpected verifier error."));
}
