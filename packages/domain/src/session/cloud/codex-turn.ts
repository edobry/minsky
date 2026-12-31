/**
 * Reads the JSON event stream of one `codex exec --json` invocation and reduces it to typed
 * evidence. Prompt text, item bodies, error messages and raw lines never leave this module.
 *
 * `completed` describes the provider turn only. Whether the requested work happened is for the
 * caller to verify in the checkout and against the actual operation.
 */

export type CodexTurnOutcome =
  | "not_submitted"
  | "completed"
  | "provider_rejected"
  /** The request may have reached the provider; do not submit it again automatically. */
  | "interrupted_unconfirmed";

export type CodexTurnIssue =
  | "invalid_input"
  | "launch_failed"
  | "malformed_event"
  | "invalid_sequence"
  | "thread_mismatch"
  | "turn_mismatch"
  | "conflicting_terminal"
  | "missing_terminal"
  | "contradictory_exit"
  | "stream_interrupted";

export interface CodexTurnUsage {
  inputTokens: number;
  cachedInputTokens?: number;
  outputTokens: number;
}

export interface CodexTurnEvidence {
  outcome: CodexTurnOutcome;
  conversationId?: string;
  /** Present only for an explicit turn_id on a turn event. */
  providerTurnId?: string;
  turnStarted: boolean;
  /** `null` when the process was killed or its exit status was never read. */
  exitCode: number | null;
  usage?: CodexTurnUsage;
  issues: CodexTurnIssue[];
}

export type CodexTurnEnd = { kind: "exited"; exitCode: number | null } | { kind: "interrupted" };

export interface CodexTurnReaderOptions {
  /** The conversation being resumed. Omit when starting a new one. */
  expectedConversationId?: string;
  /** Called as soon as the identity line is read. Must not throw. */
  onConversation?: (conversationId: string) => void;
  /** Called as soon as the turn start line is read. Must not throw. */
  onStarted?: (providerTurnId?: string) => void;
}

export interface CodexTurnReader {
  push(chunk: Uint8Array): void;
  /** The first call decides the evidence; later calls and later chunks change nothing. */
  finish(end: CodexTurnEnd): CodexTurnEvidence;
}

const CONVERSATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TURN_ID_PATTERN = /^[a-zA-Z0-9._:-]+$/;

export function isCodexConversationId(value: unknown): value is string {
  return typeof value === "string" && CONVERSATION_ID_PATTERN.test(value);
}

export function notSubmittedEvidence(issue: "invalid_input" | "launch_failed"): CodexTurnEvidence {
  return { outcome: "not_submitted", turnStarted: false, exitCode: null, issues: [issue] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function readUsage(value: unknown): CodexTurnUsage | undefined {
  if (!isRecord(value)) return undefined;
  const { input_tokens: input, cached_input_tokens: cached, output_tokens: output } = value;
  if (!isTokenCount(input) || !isTokenCount(output)) return undefined;
  if (cached !== undefined && cached !== null && !isTokenCount(cached)) return undefined;
  return {
    inputTokens: input,
    ...(isTokenCount(cached) ? { cachedInputTokens: cached } : {}),
    outputTokens: output,
  };
}

// Codex exec can emit a configuration warning between thread.started and
// turn.started. Its message is diagnostic text, never launch evidence.
function isStartupWarning(event: Record<string, unknown>): boolean {
  const item = event["item"];
  return (
    event["type"] === "item.completed" &&
    !("turn_id" in event) &&
    isRecord(item) &&
    item["type"] === "error" &&
    item["severity"] === "warning" &&
    typeof item["id"] === "string" &&
    item["id"].length > 0 &&
    typeof item["message"] === "string"
  );
}

export function createCodexTurnReader(options: CodexTurnReaderOptions): CodexTurnReader {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const issues = new Set<CodexTurnIssue>();
  let pending = "";
  let decodingFailed = false;
  let conversationId: string | undefined;
  let providerTurnId: string | undefined;
  let turnStarted = false;
  let completed = false;
  let turnFailed = false;
  let rejected = false;
  let usage: CodexTurnUsage | undefined;
  let evidence: CodexTurnEvidence | undefined;

  function readThread(threadId: unknown): void {
    if (!isCodexConversationId(threadId)) {
      issues.add("malformed_event");
      return;
    }
    const expected = conversationId ?? options.expectedConversationId;
    if (expected !== undefined && threadId !== expected) {
      issues.add("thread_mismatch");
      return;
    }
    if (conversationId !== undefined || completed || rejected) {
      issues.add("invalid_sequence");
      return;
    }
    conversationId = threadId;
    options.onConversation?.(threadId);
  }

  function matchesTurn(event: Record<string, unknown>, adopt = true): boolean {
    // Current Codex JSONL can omit turn_id. The stream still belongs to its launch.
    if (!("turn_id" in event)) return true;
    const id = event["turn_id"];
    if (typeof id !== "string" || !TURN_ID_PATTERN.test(id)) {
      issues.add("malformed_event");
      return false;
    }
    if (providerTurnId !== undefined && providerTurnId !== id) {
      issues.add("turn_mismatch");
      return false;
    }
    if (adopt) providerTurnId = id;
    return true;
  }

  function readEvent(event: Record<string, unknown>): void {
    if (
      event["type"] !== "thread.started" &&
      "thread_id" in event &&
      event["thread_id"] !== (conversationId ?? options.expectedConversationId)
    ) {
      issues.add("thread_mismatch");
      return;
    }
    switch (event["type"]) {
      case "thread.started":
        readThread(event["thread_id"]);
        return;
      case "turn.started":
        if (conversationId === undefined || turnStarted || completed || rejected) {
          issues.add("invalid_sequence");
          return;
        }
        if (!matchesTurn(event)) return;
        turnStarted = true;
        options.onStarted?.(providerTurnId);
        return;
      case "item.started":
      case "item.updated":
      case "item.completed":
        if (conversationId && !turnStarted && !completed && !rejected && isStartupWarning(event)) {
          return;
        }
        if (!turnStarted || completed || rejected) issues.add("invalid_sequence");
        return;
      case "turn.completed": {
        if (rejected) {
          issues.add("conflicting_terminal");
          return;
        }
        if (!turnStarted || completed) {
          issues.add("invalid_sequence");
          return;
        }
        if (!matchesTurn(event)) return;
        const read = readUsage(event["usage"]);
        if (!read) {
          issues.add("malformed_event");
          return;
        }
        usage = read;
        completed = true;
        return;
      }
      case "turn.failed":
        // A turn starts only after its conversation is known. A failure
        // cannot establish that link or supply a turn ID on its own.
        if (!turnStarted) {
          issues.add("invalid_sequence");
          return;
        }
        if (!isRecord(event["error"]) || typeof event["error"]["message"] !== "string") {
          issues.add("malformed_event");
          return;
        }
        if (!matchesTurn(event)) return;
        if (completed) issues.add("conflicting_terminal");
        else if (turnFailed) issues.add("invalid_sequence");
        turnFailed = true;
        rejected = true;
        return;
      case "error":
        if (typeof event["message"] !== "string") {
          issues.add("malformed_event");
          return;
        }
        if (!matchesTurn(event, false)) return;
        if (completed) issues.add("conflicting_terminal");
        rejected = true;
        return;
      default:
        // Codex emits progress types this reader has no use for.
        if (typeof event["type"] !== "string" || event["type"].length === 0) {
          issues.add("malformed_event");
        }
    }
  }

  function readLine(line: string): void {
    if (line.trim() === "") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // intentional-swallow: the parser message quotes the line; only the typed issue is kept
      issues.add("malformed_event");
      return;
    }
    if (isRecord(parsed)) readEvent(parsed);
    else issues.add("malformed_event");
  }

  function decode(chunk?: Uint8Array): void {
    if (decodingFailed) return;
    try {
      pending += chunk ? decoder.decode(chunk, { stream: true }) : decoder.decode();
    } catch {
      // intentional-swallow: invalid UTF-8 is reported as a typed issue
      decodingFailed = true;
      issues.add("malformed_event");
    }
  }

  return {
    push(chunk) {
      if (evidence) return;
      decode(chunk);
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      lines.forEach(readLine);
    },

    finish(end) {
      if (evidence) return evidence;
      decode();
      readLine(pending);
      pending = "";

      const exitCode = end.kind === "exited" ? end.exitCode : null;
      if (end.kind === "interrupted") {
        issues.add("stream_interrupted");
      } else if (!completed && !rejected) {
        issues.add("missing_terminal");
      } else if (
        (completed && exitCode !== 0) ||
        (rejected && (exitCode === null || exitCode === 0))
      ) {
        issues.add("contradictory_exit");
      }

      let outcome: CodexTurnOutcome = "interrupted_unconfirmed";
      if (issues.size === 0) outcome = completed ? "completed" : "provider_rejected";

      evidence = {
        outcome,
        ...(conversationId === undefined ? {} : { conversationId }),
        ...(providerTurnId === undefined ? {} : { providerTurnId }),
        turnStarted,
        exitCode,
        ...(usage ? { usage } : {}),
        issues: [...issues],
      };
      return evidence;
    },
  };
}
