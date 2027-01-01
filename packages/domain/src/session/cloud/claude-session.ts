/**
 * Reads what the `claude` program prints when it starts a cloud session or queues a message into
 * one. Briefs, titles, error messages and raw output never leave this module.
 *
 * Neither reply describes a turn. The program ends once the session exists or the message is
 * queued, so whether work ran is for the caller to learn from the worker or from GitHub.
 */

export type ClaudeCloudOutcome =
  | "not_submitted"
  /** A new session exists. */
  | "created"
  /** The message is queued in the saved session. */
  | "accepted"
  | "rejected"
  /** The request may have reached the provider; do not send it again automatically. */
  | "unconfirmed";

export type ClaudeCloudIssue =
  | "invalid_input"
  | "launch_failed"
  | "terminal_required"
  | "session_not_found"
  | "session_archived"
  | "provider_refused"
  | "missing_session"
  | "conflicting_session"
  | "session_mismatch"
  | "malformed_reply"
  | "contradictory_reply"
  | "contradictory_exit"
  | "stream_interrupted";

export interface ClaudeCloudEvidence {
  outcome: ClaudeCloudOutcome;
  sessionId?: string;
  url?: string;
  /** `null` when the process was killed or its exit status was never read. */
  exitCode: number | null;
  issues: ClaudeCloudIssue[];
}

export type ClaudeProcessEnd =
  | { kind: "exited"; exitCode: number | null }
  | { kind: "interrupted" };

export interface ClaudeStartReader {
  push(chunk: Uint8Array): void;
  /** The first call decides the evidence; later calls and later chunks change nothing. */
  finish(end: ClaudeProcessEnd): ClaudeCloudEvidence;
}

const SESSION_ID = /^session_[A-Za-z0-9]{10,64}$/;
// The title line above these can quote any text, so an id counts only on these two lines.
const SESSION_LINE =
  /^(?:View: https:\/\/claude\.ai\/code\/|Resume with: claude --teleport )(session_[A-Za-z0-9]+)(?:\?\S*)?$/;
const TITLE = "Created cloud session: ";
const TERMINAL_REFUSAL = "Error: --cloud requires an interactive terminal";

export function isClaudeSessionId(value: unknown): value is string {
  return typeof value === "string" && SESSION_ID.test(value);
}

export function claudeSessionUrl(sessionId: string): string {
  return `https://claude.ai/code/${sessionId}`;
}

export function claudeNotSubmitted(issue: "invalid_input" | "launch_failed"): ClaudeCloudEvidence {
  return { outcome: "not_submitted", exitCode: null, issues: [issue] };
}

function forSession(
  sessionId: string,
  exitCode: number | null,
  outcome: ClaudeCloudOutcome,
  issues: ClaudeCloudIssue[]
): ClaudeCloudEvidence {
  return { outcome, sessionId, url: claudeSessionUrl(sessionId), exitCode, issues };
}

/** `onSession` is called as soon as the id's line is complete. It must not throw. */
export function createClaudeStartReader(
  onSession?: (sessionId: string) => void
): ClaudeStartReader {
  const decoder = new TextDecoder();
  let pending = "";
  let sessionId: string | undefined;
  let conflicting = false;
  let terminalRefused = false;
  let evidence: ClaudeCloudEvidence | undefined;

  function readLine(line: string): void {
    // Terminal codes can come first on the line. The title can quote the refusal.
    if (line.includes(TERMINAL_REFUSAL) && !line.includes(TITLE)) terminalRefused = true;
    const found = SESSION_LINE.exec(line)?.[1];
    if (!isClaudeSessionId(found) || found === sessionId) return;
    if (sessionId !== undefined) {
      conflicting = true;
      return;
    }
    sessionId = found;
    onSession?.(found);
  }

  function decide(end: ClaudeProcessEnd): ClaudeCloudEvidence {
    const exitCode = end.kind === "exited" ? end.exitCode : null;
    const issues: ClaudeCloudIssue[] = [];
    if (end.kind === "interrupted") issues.push("stream_interrupted");
    if (sessionId === undefined) {
      if (terminalRefused && exitCode !== null && exitCode !== 0) {
        return { outcome: "rejected", exitCode, issues: ["terminal_required"] };
      }
      return { outcome: "unconfirmed", exitCode, issues: [...issues, "missing_session"] };
    }
    if (conflicting) issues.push("conflicting_session");
    if (terminalRefused) issues.push("contradictory_reply");
    if (end.kind === "exited" && exitCode !== 0) issues.push("contradictory_exit");
    return forSession(sessionId, exitCode, issues.length === 0 ? "created" : "unconfirmed", issues);
  }

  return {
    push(chunk) {
      if (evidence) return;
      pending += decoder.decode(chunk, { stream: true });
      const lines = pending.split("\n");
      // Text after the last line break stays unread: an id in it may be cut off.
      pending = lines.pop() ?? "";
      for (const line of lines) readLine(line.replace(/\r$/, ""));
    },
    finish(end) {
      evidence ??= decide(end);
      return evidence;
    },
  };
}

function parseReply(reply: Uint8Array): Record<string, unknown> | undefined {
  try {
    // Strict, so that a character cut off at the end is a damaged reply and not a shorter one.
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(reply));
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    return value as Record<string, unknown>;
  } catch {
    // intentional-swallow: the error can quote the reply; the caller gets a typed issue
    return undefined;
  }
}

function refusalReason(error: unknown): ClaudeCloudIssue {
  if (typeof error !== "string") return "provider_refused";
  if (error.startsWith("Session not found")) return "session_not_found";
  return error.includes("is archived") ? "session_archived" : "provider_refused";
}

/** Reads the whole JSON reply printed after a message is sent to `sessionId`. */
export function readClaudeFollowUp(
  sessionId: string,
  reply: Uint8Array,
  end: ClaudeProcessEnd
): ClaudeCloudEvidence {
  const exitCode = end.kind === "exited" ? end.exitCode : null;
  const unconfirmed = (issue: ClaudeCloudIssue) =>
    forSession(sessionId, exitCode, "unconfirmed", [issue]);

  if (end.kind === "interrupted") return unconfirmed("stream_interrupted");
  const parsed = parseReply(reply);
  const ok = parsed?.["ok"];
  if (!parsed || typeof ok !== "boolean") return unconfirmed("malformed_reply");
  if (parsed["session_id"] !== sessionId) return unconfirmed("session_mismatch");
  if (exitCode === null || ok !== (exitCode === 0)) return unconfirmed("contradictory_exit");
  if (!ok) return forSession(sessionId, exitCode, "rejected", [refusalReason(parsed["error"])]);
  const { url } = parsed;
  if (typeof url !== "string") return unconfirmed("malformed_reply");
  // The program adds a query to the link.
  if (url.split("?")[0] !== claudeSessionUrl(sessionId)) return unconfirmed("session_mismatch");
  return forSession(sessionId, exitCode, "accepted", []);
}
