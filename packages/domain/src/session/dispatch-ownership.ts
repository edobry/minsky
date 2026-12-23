/**
 * Who dispatched a subagent, and who may close its record by hand (mt#5610).
 *
 * The owner is the conversation in `subagent_invocations.parent_agent_session_id`.
 * `tasks.dispatch` and `session.generate_prompt` write it when they create the
 * row, and the PreToolUse hook on the `Agent` tool replaces it with the
 * conversation that really made the call. A resumed attempt is a new row, so a
 * row without an owner takes the owner of the attempt it resumes.
 *
 * Pure functions, no I/O: `tasks.dispatch-recover` decides with them who may
 * close a dispatch, and the dispatch watchdog decides who is told about one.
 */
import { conversationIdFromAgentId } from "../agent-identity/format";
import { DISPATCH_PROGRESS_STALE_MS } from "./dispatch-recovery-classifier";

/**
 * How long the owner's conversation may be quiet before other conversations are
 * told about its silent dispatch.
 *
 * The owner sees the note with its next prompt, so a wait only matters when
 * nobody is typing there. The value is the bound this subsystem already uses
 * for "still alive, but nothing comes of it" (`DISPATCH_PROGRESS_STALE_MS`, two
 * hours): a working subagent refreshes its parent conversation's run state with
 * each tool call, so an owner this quiet has neither a user nor a live worker.
 */
export const DISPATCH_OWNER_GONE_AFTER_MS = DISPATCH_PROGRESS_STALE_MS;

/** The columns of a `subagent_invocations` row that ownership is read from. */
export interface OwnedDispatchRow {
  id: string;
  parentAgentSessionId: string | null;
  resumedFromInvocationId: string | null;
}

/**
 * The conversation that owns a dispatch, or null when no row in its retry chain
 * names one. `chain` holds the task's rows, in any order.
 */
export function resolveDispatchOwner(
  row: OwnedDispatchRow,
  chain: readonly OwnedDispatchRow[]
): string | null {
  const byId = new Map(chain.map((r) => [r.id, r]));
  const seen = new Set<string>();
  let current: OwnedDispatchRow | undefined = row;
  while (current && !seen.has(current.id)) {
    if (current.parentAgentSessionId) return current.parentAgentSessionId;
    seen.add(current.id);
    current = current.resumedFromInvocationId
      ? byId.get(current.resumedFromInvocationId)
      : undefined;
  }
  return null;
}

/**
 * Whether two conversation ids name the same conversation. The harness payload
 * keeps the id's own case, while an ADR-006 agent id carries it in lower case.
 */
export function isSameConversation(a: string | null, b: string | null): boolean {
  return a !== null && b !== null && a.toLowerCase() === b.toLowerCase();
}

/** What `conversation_run_state` last observed of a conversation. */
export interface OwnerRunState {
  lastEventAtMs: number | null;
  /** When `SessionEnd` was observed, if it was. */
  endedHintAtMs: number | null;
}

/**
 * Whether an owner's conversation can no longer be relied on to see a note.
 *
 * No run state counts as gone. That errs towards telling somebody: the note to
 * the owner itself does not depend on this answer, so a wrong "gone" costs one
 * rationed note elsewhere, and a wrong "present" costs a dispatch nobody sees.
 */
export function isDispatchOwnerGone(state: OwnerRunState, nowMs: number): boolean {
  if (state.lastEventAtMs === null) return true;
  if (state.endedHintAtMs !== null && state.lastEventAtMs <= state.endedHintAtMs) return true;
  return nowMs - state.lastEventAtMs >= DISPATCH_OWNER_GONE_AFTER_MS;
}

/** Who is asking for a dispatch to be closed. */
export type DispatchCloser =
  | { kind: "conversation"; conversationId: string; agentId: string }
  | { kind: "person" }
  | { kind: "unidentified"; agentId: string | null };

/**
 * Identify the caller of a close request.
 *
 * A person is a command-line call from an interactive terminal that carries no
 * agent identity. An agent's shell has no terminal on stdin, and a Claude Code
 * shell names its conversation, so neither passes for a person by accident.
 * Over MCP the server supplies the id; one that names a process and not a
 * conversation stays unidentified.
 */
export function identifyDispatchCloser(input: {
  callerInterface: string | undefined;
  /** The caller's resolved ADR-006 agent id, or null when no source names one. */
  callerAgentId: string | null;
  interactiveTerminal: boolean;
}): DispatchCloser {
  const { callerInterface, callerAgentId, interactiveTerminal } = input;
  if (callerAgentId) {
    const conversationId = conversationIdFromAgentId(callerAgentId);
    if (conversationId) return { kind: "conversation", conversationId, agentId: callerAgentId };
    return { kind: "unidentified", agentId: callerAgentId };
  }
  if (callerInterface === "cli" && interactiveTerminal) return { kind: "person" };
  return { kind: "unidentified", agentId: null };
}

/** An open row a close request can apply to. */
export interface ClosableDispatchRow extends OwnedDispatchRow {
  subagentSessionId: string | null;
  endedAt: Date | null;
}

export type DispatchCloseRefusal =
  /** The task has no open dispatch (in the named session, when one was named). */
  | { cause: "nothing-open" }
  /** Open dispatches in several sessions: the caller has to name one. */
  | { cause: "several-sessions"; sessionIds: string[] }
  | { cause: "not-owner"; owner: string }
  | { cause: "owner-unknown" }
  | { cause: "caller-unidentified" };

export type DispatchCloseDecision<Row extends ClosableDispatchRow> =
  | { kind: "close"; rows: Row[]; closedBy: string }
  | { kind: "refuse"; refusal: DispatchCloseRefusal };

/** Shortest session id prefix a close request accepts: the first uuid group. */
const MIN_SESSION_PREFIX = 8;

function matchesSession(row: ClosableDispatchRow, sessionId: string): boolean {
  if (row.subagentSessionId === null) return false;
  if (row.subagentSessionId === sessionId) return true;
  return sessionId.length >= MIN_SESSION_PREFIX && row.subagentSessionId.startsWith(sessionId);
}

/**
 * Decide whether a close request may go ahead, and for which rows.
 *
 * One request closes one dispatch: every open row of a single session. Only the
 * conversation that owns all of them, or a person, may do it, because a closed
 * dispatch is no longer watched by anyone.
 */
export function decideDispatchClose<Row extends ClosableDispatchRow>(input: {
  chain: readonly Row[];
  closer: DispatchCloser;
  sessionId?: string;
}): DispatchCloseDecision<Row> {
  const { chain, closer, sessionId } = input;
  const open = chain.filter((row) => row.endedAt === null);
  const rows = sessionId ? open.filter((row) => matchesSession(row, sessionId)) : open;
  if (rows.length === 0) return { kind: "refuse", refusal: { cause: "nothing-open" } };

  const sessionIds = [...new Set(rows.map((row) => row.subagentSessionId ?? "(no session id)"))];
  if (sessionIds.length > 1) {
    return { kind: "refuse", refusal: { cause: "several-sessions", sessionIds } };
  }

  if (closer.kind === "person") {
    return { kind: "close", rows, closedBy: "a person at a terminal" };
  }
  if (closer.kind === "unidentified") {
    return { kind: "refuse", refusal: { cause: "caller-unidentified" } };
  }
  for (const row of rows) {
    const owner = resolveDispatchOwner(row, chain);
    if (owner === null) return { kind: "refuse", refusal: { cause: "owner-unknown" } };
    if (!isSameConversation(owner, closer.conversationId)) {
      return { kind: "refuse", refusal: { cause: "not-owner", owner } };
    }
  }
  return { kind: "close", rows, closedBy: closer.agentId };
}
