/**
 * Decision: does a live `"read-only"` dispatch-intent declaration cover this
 * session, and so deny a session-mutating tool call? (mt#2865)
 *
 * Lifted from `.minsky/hooks/dispatch-intent-write-gate.ts` by mt#4374's first
 * extraction wave, together with the declaration matching it rests on.
 *
 * WHY THE DECLARATION TYPE AND ITS VALIDITY PREDICATE CAME ALONG. The gate's
 * verdict was already pure — `(sessionId, declarations, nowMs)`, clock injected
 * — so the move looked trivial. It was not: the verdict is computed by
 * `isDeclarationValid`, which lived in `.minsky/hooks/dispatch-intent-store.ts`,
 * a module the mt#4372 inventory classifies immovable as `no-decision: store`.
 * That classification is right about the FILE and wrong about this function:
 * expiry-and-session matching is a verdict over values, reading no clock and no
 * filesystem, while the store's actual storage concerns (paths, locking,
 * read-modify-write, parse) are what make the file immovable. Duplicating the
 * predicate here would be the exact add-here-keep-there shape mt#4330 exists to
 * flag, so it MOVED, and the store now imports it back and re-exports it — every
 * existing consumer of the store keeps its import unchanged.
 *
 * ADR-026 tier 2: only pure helpers are imported, so no `deps` parameter — nothing to inject.
 * `nowMs` is a value the caller supplies, not a clock this module reads.
 *
 * @see docs/architecture/adr-026-dependency-injection-convention.md — rule 2
 * @see docs/architecture/hooks/dispatch-intent-write-gate.md
 * @see mt#4374 — the extraction wave
 */

import { normalizeTaskId } from "../session/task-correspondence";
import { formatShortId, parseShortId } from "../utils/short-id";

/** The declared intent for a session's current dispatch. */
export type DispatchIntent = "read-only" | "implementation";

/** A dispatch-intent declaration, as issued by the orchestrator. */
export interface DispatchIntentDeclaration {
  /** Session id this declaration is scoped to (the shared workspace resource). */
  sessionId: string;
  /** The declared intent for this session's current dispatch. */
  intent: DispatchIntent;
  /** ISO-8601 timestamp the declaration was issued. */
  issuedAt: string;
  /** Declaration lifetime in milliseconds from `issuedAt`. */
  ttlMs: number;
  /** Free-form audit note identifying the issuing orchestrator/session. */
  issuedBy?: string;
  /** Free-form human-readable justification (e.g. the bounded lookup instruction). */
  reason?: string;
  /**
   * The session's task and its `ws#N` short id, so the write gate knows a call that names the
   * workspace by one of them without a database lookup (mt#5870). Absent on older declarations.
   */
  taskId?: string;
  shortId?: string;
}

/**
 * Cap on `reason`'s persisted length (PR #2033 R1 BLOCKING #2). `reason` is
 * free-form caller-supplied text (often a slice of a dispatch's
 * `instructions`) — an unbounded value could bloat the store file
 * indefinitely across repeated dispatches. Single definition shared by the
 * `src/`-side writer and the hooks-tree store (mt#4414).
 */
export const MAX_REASON_LENGTH = 300;

/**
 * Sanitize a `reason` value for storage: collapse any CR/LF sequences to a
 * single space (so the store's line-oriented integrity holds — a `reason`
 * embedding raw newlines could break a single-line audit/log consumer), trim,
 * and cap to `MAX_REASON_LENGTH`. Returns `undefined` for an
 * absent/empty/whitespace-only input.
 */
export function sanitizeReason(reason: string | undefined): string | undefined {
  if (reason === undefined) return undefined;
  const collapsed = reason.replace(/[\r\n]+/g, " ").trim();
  if (collapsed.length === 0) return undefined;
  return collapsed.length > MAX_REASON_LENGTH ? collapsed.slice(0, MAX_REASON_LENGTH) : collapsed;
}

export interface DispatchIntentMatchContext {
  /** Resolved session id for the current tool call, or null if unresolvable. */
  sessionId: string | null;
  /** The task the call names, for a call that names no session. Read by the write gate only. */
  task?: string | null;
}

/**
 * Normalize a session id for comparison: lowercase + trim.
 *
 * Mirrors `merge-grant-store.ts`'s `normalizeTaskId` convention — session ids
 * are UUID-shaped, not `#`-prefixed, but the same trim+lowercase normalization
 * is a superset-safe default.
 */
export function normalizeSessionId(id: string): string {
  return id.trim().toLowerCase();
}

function isUnexpired(declaration: DispatchIntentDeclaration, nowMs: number): boolean {
  const issuedMs = Date.parse(declaration.issuedAt);
  return !Number.isNaN(issuedMs) && nowMs < issuedMs + declaration.ttlMs;
}

/**
 * The shortest start of a session id that the session tools accept in its place. Equal to
 * `MIN_ID_PREFIX_LENGTH` in `../utils/id-prefix-resolver`, which this module does not import
 * because that one loads the database library; a test holds the two equal.
 */
export const MIN_SESSION_ID_PREFIX_LENGTH = 8;

/** True when `name` is the declared session's id, its `ws#N` short id or the start of its id. */
function namesSession(declaration: DispatchIntentDeclaration, name: string): boolean {
  const wanted = normalizeSessionId(name);
  const declared = normalizeSessionId(declaration.sessionId);
  if (wanted === declared) return true;

  const short = parseShortId(wanted);
  if (short) {
    const own = parseShortId(declaration.shortId ?? "");
    return (
      own !== null && formatShortId(own.prefix, own.n) === formatShortId(short.prefix, short.n)
    );
  }

  return (
    wanted.length >= MIN_SESSION_ID_PREFIX_LENGTH &&
    /^[0-9a-f-]+$/.test(wanted) &&
    declared.startsWith(wanted)
  );
}

/** True when `task` is the declared session's task, in any of its spellings (`mt#1`, `mt1`). */
function namesTask(declaration: DispatchIntentDeclaration, task: string): boolean {
  const own = normalizeTaskId(declaration.taskId);
  return own !== "" && normalizeTaskId(task) === own;
}

/**
 * True when `declaration` is unexpired at `nowMs` AND scoped to `ctx`'s session.
 *
 * An unresolvable session id is NOT a match: the guard cannot confirm the
 * declaration applies to this call, and a declaration that cannot be confirmed
 * must not deny.
 */
export function isDeclarationValid(
  declaration: DispatchIntentDeclaration,
  ctx: DispatchIntentMatchContext,
  nowMs: number
): boolean {
  if (!isUnexpired(declaration, nowMs)) return false;

  if (!ctx.sessionId) return false; // cannot confirm session match
  if (normalizeSessionId(declaration.sessionId) !== normalizeSessionId(ctx.sessionId)) return false;

  return true;
}

/**
 * Return the first LIVE (not expired) `"read-only"` declaration in
 * `declarations` that `ctx` names, by session or by task, or `null`. This is the
 * function the dispatch-intent write gate uses to decide whether to deny
 * a session-mutating/PR-mutating tool call. It matches more spellings than
 * `isDeclarationValid`, which the nested-fork guard goes by.
 */
export function findLiveReadOnlyDeclaration(
  declarations: DispatchIntentDeclaration[],
  ctx: DispatchIntentMatchContext,
  nowMs: number
): DispatchIntentDeclaration | null {
  const { sessionId, task } = ctx;
  return (
    declarations.find(
      (d) =>
        d.intent === "read-only" &&
        isUnexpired(d, nowMs) &&
        ((!!sessionId && namesSession(d, sessionId)) || (!!task && namesTask(d, task)))
    ) ?? null
  );
}

/**
 * True when ANY live declaration (read-only OR implementation) covers
 * `sessionId` — intentionally intent-agnostic (unlike
 * `findLiveReadOnlyDeclaration`): for the nested-fork guard, the mere presence
 * of an explicit prior declaration — of either intent — is what distinguishes a
 * dispatch the orchestrator consciously prepared for from the incident's
 * silently-undeclared one. An `"implementation"`-intent declaration does not
 * (and should not) also trigger the write gate's denial — that gate filters
 * specifically on `"read-only"` — so declaring `"implementation"` intent only
 * unblocks the DISPATCH, leaving the fork's write access exactly as
 * unrestricted as an ordinary top-level dispatch.
 */
export function hasLiveDeclaration(
  declarations: DispatchIntentDeclaration[],
  sessionId: string | null,
  nowMs: number
): boolean {
  return declarations.some((d) => isDeclarationValid(d, { sessionId }, nowMs));
}

export type DispatchIntentGateDecision =
  | { decision: "allow"; reason: string }
  | { decision: "deny"; reason: string };

/** The denial text shown to a subagent whose write was blocked. */
export function buildDispatchIntentDenialMessage(
  sessionId: string | null,
  declaration: DispatchIntentDeclaration,
  /** Set when the call was matched by the task it names, not by a session. */
  matchedTask?: string
): string {
  const sessionRef = matchedTask
    ? `the workspace ${declaration.sessionId} of task ${matchedTask}`
    : (sessionId ?? "this session");
  const otherWorkspace = matchedTask
    ? " A call for another workspace of this task names that workspace with `sessionId`, or is made from inside it."
    : "";
  const reasonPart = declaration.reason ? ` (declared reason: "${declaration.reason}")` : "";
  return (
    `Write denied (mt#2865 dispatch-intent gate): ${sessionRef} carries a live "read-only" ` +
    `dispatch-intent declaration${reasonPart}, issued ${declaration.issuedAt}. ` +
    "This dispatch was bound to read-only work (investigation, lookup, review) — it is not " +
    "authorized to change files, commit, or change this session or its pull request. Posting a " +
    "review stays allowed. Report your findings " +
    "back to the parent instead; the parent decides whether to act on them. If this dispatch " +
    "genuinely needs write access, it gets none until the block ends, and the block ends only " +
    `when the declaration expires, ${declaration.ttlMs / 60_000} minutes after it was issued. ` +
    `A new \`intent: "implementation"\` declaration does not lift it.${otherWorkspace}`
  );
}

/**
 * The verdict, given the resolved session id, the declarations already read
 * from the store, the current time, and the task the call names, if any.
 */
export function decideDispatchIntentGate(
  sessionId: string | null,
  declarations: DispatchIntentDeclaration[],
  nowMs: number,
  task: string | null = null
): DispatchIntentGateDecision {
  const match = findLiveReadOnlyDeclaration(declarations, { sessionId, task }, nowMs);
  if (match) {
    const bySession = !!sessionId && namesSession(match, sessionId);
    const matchedTask = bySession ? undefined : (task ?? undefined);
    return {
      decision: "deny",
      reason: buildDispatchIntentDenialMessage(sessionId, match, matchedTask),
    };
  }
  return {
    decision: "allow",
    reason: `no live read-only declaration for session=${sessionId ?? "?"} — write permitted`,
  };
}
