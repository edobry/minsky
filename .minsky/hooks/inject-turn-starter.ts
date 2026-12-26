// UserPromptSubmit guard: tell the agent who started its turn (mt#5930).
//
// Closing messages pile up while Eugene is away: a worker's report, another chat
// or a background job wakes the agent, and it writes a full message nobody is
// there to read. Two notes, both only once at least three closing messages are
// waiting:
//
//   - away: the turn was not started by Eugene, so keep it to a sentence or two;
//   - return: Eugene is back and has read none of it, so answer them, then say what
//     is true. Only after 30 minutes away, or with ten or more waiting: a quick
//     reply usually means they were there.
//
// ## Where "who started it" comes from
//
// The prompt may arrive before its transcript line (mt#3280). Use the envelope
// when the app's forwarding marks are unavailable. Check the preceding decision
// against the stored origin and marks on the next run (mt#6425).
//
// ## Do no harm
//
// A prompt that cannot be placed, an unreadable transcript, or fewer than three
// waiting closing messages means no note. A failed read is logged and is never
// treated as "nothing is waiting".
//
// Registered in `registry-prompt-injection-guards.ts`. Override:
// `MINSKY_HOOK_OVERRIDE=inject-turn-starter`, applied by the dispatcher.
//
// @see docs/architecture/hooks/inject-turn-starter.md

import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  classifyUserLineOrigin,
  OTHER_CHAT_ORIGIN,
} from "../../packages/domain/src/transcripts/user-line-origin";
import type { ClaudeHookInput } from "./types";
import type { DispatchContext, GuardOutcome } from "./registry";

const GUARD_NAME = "inject-turn-starter";

/** Fewer waiting closing messages than this is an ordinary exchange (mt#5930). */
export const MIN_WAITING = 3;

/**
 * For the return note only: with fewer than {@link MANY_WAITING} waiting, Eugene
 * must also have been gone this long. Most messages that find three or more
 * waiting come within ten minutes of the last one, so Eugene was probably there.
 */
export const MIN_AWAY_MS = 30 * 60_000;

/** This many waiting is a return however soon Eugene writes again. */
export const MANY_WAITING = 10;

/** Conversations whose last decision is kept for the next run's comparison. */
const MAX_KEPT_DECISIONS = 200;

export type Starter = "eugene" | "machine" | "unknown";

export interface TurnStarterDecision {
  kind: Exclude<Starter, "unknown">;
  /** Hash of the prompt, so no message text is stored. */
  promptHash: string;
  /** Only for submissions carrying a prompt id. Never persist the id itself. */
  promptIdHash?: string;
  /** Earliest possible transcript index for this prompt. Older records have only the hash. */
  promptFrom?: number;
  /** Lines already on disk at submission cannot belong to a later prompt. */
  transcriptLength?: number;
}

export interface TurnStarterIo {
  /** The transcript's raw text. THROWS when it cannot be read. */
  readTranscript(path: string): string;
  readDecision(conversationId: string): TurnStarterDecision | null;
  writeDecision(conversationId: string, decision: TurnStarterDecision): void;
  appendLog(record: Record<string, unknown>): void;
}

export interface TurnStarterDeps {
  io: TurnStarterIo;
  now: () => number;
  env: NodeJS.ProcessEnv;
}

// ---------------------------------------------------------------------------
// Who started the turn
// ---------------------------------------------------------------------------

const REMINDER_BLOCK = /^\s*<system-reminder>[\s\S]*?<\/system-reminder>/;

/** The text without the system-reminder blocks that may stand before it. */
export function stripReminders(text: string): string {
  let rest = text;
  while (REMINDER_BLOCK.test(rest)) rest = rest.replace(REMINDER_BLOCK, "");
  return rest.trim();
}

const ANOTHER_SESSION = "Another Claude session sent a message:";

const MACHINE_ENVELOPES = [
  "<agent-message",
  "<cross-session-message",
  "<task-notification",
  "<side-sessions-event",
  "[SYSTEM NOTIFICATION",
];

/** Tags that open a message Eugene sent. Any other leading tag is unplaceable. */
const EUGENE_TAGS = ["<pasted_content", "<!--", "<send_user_message_question"];

/** Harness-written prompts that carry no envelope and no leading tag. */
const UNPLACEABLE_STARTS = [
  "[Artifact comment",
  "[Request interrupted",
  "The app was quit while",
  "Permission granted for this exact",
  "Background (from the session that started",
  "This session is being continued",
  "This chat continues",
];

export function classifyPrompt(prompt: string): Starter {
  const text = stripReminders(prompt);
  if (text === "") return "unknown";
  if (text.startsWith(ANOTHER_SESSION)) {
    const rest = text.slice(ANOTHER_SESSION.length).trimStart();
    return MACHINE_ENVELOPES.some((e) => rest.startsWith(e)) ? "machine" : "unknown";
  }
  if (MACHINE_ENVELOPES.some((e) => text.startsWith(e))) return "machine";
  if (EUGENE_TAGS.some((t) => text.startsWith(t))) return "eugene";
  if (text.startsWith("<")) return "unknown";
  if (UNPLACEABLE_STARTS.some((s) => text.startsWith(s))) return "unknown";
  return "eugene";
}

// ---------------------------------------------------------------------------
// Transcript
// ---------------------------------------------------------------------------

export interface Line {
  type?: string;
  timestamp?: string;
  isSidechain?: boolean;
  uuid?: string;
  promptId?: string;
  origin?: { kind?: string };
  message?: { id?: string; model?: string; stop_reason?: string; content?: unknown };
  attachment?: { type?: string; origin?: { kind?: string }; prompt?: unknown };
}

export function parseLines(raw: string): Line[] {
  const lines: Line[] = [];
  for (const row of raw.split("\n")) {
    if (!row.trim()) continue;
    try {
      const parsed = JSON.parse(row) as Line | null;
      if (parsed && typeof parsed === "object") lines.push(parsed);
    } catch {
      // intentional-swallow: a half-written last line is normal, the file is appended to live
    }
  }
  return lines;
}

export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as Array<{ type?: string; text?: unknown } | null>)
    .map((b) => (b?.type === "text" && typeof b.text === "string" ? b.text : ""))
    .filter(Boolean)
    .join("\n");
}

function isForwarded(source: unknown): boolean {
  return classifyUserLineOrigin(source) === OTHER_CHAT_ORIGIN;
}

/** Use the same effective origin for the current turn, history and reconciliation. */
export function incoming(line: Line): { origin: string | undefined; text: string } | null {
  if (line.isSidechain === true) return null;
  const queued = line.type === "attachment" ? line.attachment : undefined;
  if (line.type !== "user" && queued?.type !== "queued_command") return null;
  const text = textOf(queued ? queued.prompt : line.message?.content);
  if (!text && !queued) return null;
  const forwarded = isForwarded(line) || (queued && isForwarded(queued));
  const origin = forwarded ? OTHER_CHAT_ORIGIN : (queued ?? line).origin?.kind;
  return { origin, text };
}

function hashPrompt(text: string): string {
  return createHash("sha256").update(stripReminders(text)).digest("hex").slice(0, 16);
}

interface Submission extends ClaudeHookInput {
  prompt_id?: string;
  fromConnector?: boolean;
  textNotTyped?: boolean;
}

/** A prompt may arrive while another submission with identical text is unanswered. */
function currentTurn(
  lines: Line[],
  promptHash: string,
  input: Submission,
  previous: TurnStarterDecision | null
): { before: number; forwarded: boolean; ambiguous?: boolean } {
  const pending = { before: lines.length, forwarded: isForwarded(input) };
  const hasMarks = input.fromConnector === true || input.textNotTyped === true;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line || line.isSidechain) continue;
    if (line.type === "assistant") break;
    const message = incoming(line);
    if (!message) continue;
    if (hashPrompt(message.text) !== promptHash) break;
    const forwarded = message.origin === OTHER_CHAT_ORIGIN;
    if (input.prompt_id && line.promptId) {
      if (input.prompt_id !== line.promptId) break;
      return { before: i, forwarded: pending.forwarded || forwarded };
    }
    // Without an id, never reuse an already seen line or contradict explicit input.
    const seen = previous?.transcriptLength ?? 0;
    if (seen <= lines.length && i < seen) break;
    if (hasMarks && pending.forwarded !== forwarded) break;
    if (
      previous?.promptHash === promptHash &&
      previousMessage(lines, i + 1, previous)?.index === i
    ) {
      // Only one line has appeared for two submissions. Reconcile the old decision
      // against it, but do not issue another note on that evidence alone.
      return { ...pending, ambiguous: !hasMarks };
    }
    return { before: i, forwarded };
  }
  return pending;
}

/** Index of the last direct message before the current turn, or -1. */
function lastEugeneIndex(lines: Line[], before: number): number {
  for (let i = before - 1; i >= 0; i--) {
    const line = lines[i];
    if (line && incoming(line)?.origin === "human") return i;
  }
  return -1;
}

/**
 * Closing messages after `from`. One message is often split over several lines,
 * so they are counted by message id. Imported chats mark every text as a closing
 * message under the model `<synthetic>`, so those are left out.
 */
function countClosing(lines: Line[], from: number): number {
  const ids = new Set<string>();
  for (let i = from + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line?.type !== "assistant" || line.isSidechain === true) continue;
    const message = line.message;
    if (message?.stop_reason !== "end_turn" || message.model === "<synthetic>") continue;
    if (!textOf(message.content).trim()) continue;
    ids.add(message.id ?? line.uuid ?? String(i));
  }
  return ids.size;
}

/** Match the previous decision strictly before this turn, newest first for legacy records. */
function previousMessage(lines: Line[], before: number, decision: TurnStarterDecision) {
  const step = decision.promptFrom === undefined ? -1 : 1;
  for (let i = decision.promptFrom ?? before - 1; i >= 0 && i < before; i += step) {
    const line = lines[i];
    if (!line) continue;
    const message = incoming(line);
    if (!message || hashPrompt(message.text) !== decision.promptHash) continue;
    if (
      decision.promptIdHash &&
      typeof line.promptId === "string" &&
      hashPrompt(line.promptId) !== decision.promptIdHash
    ) {
      continue;
    }
    return { index: i, origin: message.origin };
  }
  return null;
}

/** The origin to log when the last decision does not match the transcript, else null. */
function mismatchedOrigin(
  lines: Line[],
  before: number,
  decision: TurnStarterDecision
): string | null {
  const origin = previousMessage(lines, before, decision)?.origin;
  if (origin === undefined) return null;
  return (origin === "human") === (decision.kind === "eugene") ? null : origin;
}

// ---------------------------------------------------------------------------
// The notes
// ---------------------------------------------------------------------------

export function formatDuration(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  const hours = Math.floor(minutes / 60);
  return hours > 0 ? `${hours} h ${minutes % 60} min` : `${minutes} min`;
}

export function formatAwayNote(since: string, waiting: number, forwarded = false): string {
  const source = forwarded
    ? `[${GUARD_NAME}] The app forwarded this message. The reader is unknown. `
    : "This turn was started by a worker, another chat or a background job, not by Eugene. ";
  return (
    `${source}Eugene last wrote here ${since} ago, and ${waiting} closing messages are ` +
    "waiting for them. " +
    "Close with one or two short sentences: what changed, and whether work goes on, waits " +
    "(for what), or is done. Write it in full only if it is the result of Eugene's last " +
    "request, if something now needs Eugene or is broken, or if it would surprise them."
  );
}

export function formatReturnNote(since: string, waiting: number): string {
  return (
    `Eugene is back after ${since}. ${waiting} closing messages are waiting; assume none was ` +
    "read. Answer their message first. Then say what is true now and what needs Eugene, with " +
    "each question in full, and briefly what changed, what went wrong and what is still to do. " +
    "Do not refer to earlier messages."
  );
}

// ---------------------------------------------------------------------------
// State and log on disk
// ---------------------------------------------------------------------------

function stateDir(): string {
  return process.env["MINSKY_STATE_DIR"] ?? join(homedir(), ".local", "state", "minsky");
}

const decisionsPath = (): string => join(stateDir(), "turn-starter-decisions.json");

function readDecisions(): Record<string, TurnStarterDecision> {
  try {
    return JSON.parse(readFileSync(decisionsPath(), "utf8")) as Record<string, TurnStarterDecision>;
  } catch {
    // intentional-swallow: no file yet means no earlier decision to compare
    return {};
  }
}

export const realIo: TurnStarterIo = {
  readTranscript: (path) => readFileSync(path, "utf8"),
  readDecision: (conversationId) => readDecisions()[conversationId] ?? null,
  writeDecision(conversationId, decision) {
    try {
      const all = readDecisions();
      // Re-insert at the end, so the oldest conversation is the one dropped.
      delete all[conversationId];
      all[conversationId] = decision;
      const kept = Object.fromEntries(Object.entries(all).slice(-MAX_KEPT_DECISIONS));
      const path = decisionsPath();
      mkdirSync(dirname(path), { recursive: true });
      const temp = `${path}.${process.pid}.tmp`;
      writeFileSync(temp, JSON.stringify(kept));
      renameSync(temp, path);
    } catch (error) {
      console.error(`[${GUARD_NAME}] could not store the decision: ${String(error)}`);
    }
  },
  appendLog(record) {
    try {
      mkdirSync(stateDir(), { recursive: true });
      appendFileSync(join(stateDir(), "turn-starter-log.jsonl"), `${JSON.stringify(record)}\n`);
    } catch (error) {
      console.error(`[${GUARD_NAME}] could not write the log: ${String(error)}`);
    }
  },
};

// ---------------------------------------------------------------------------
// Guard
// ---------------------------------------------------------------------------

export function run(
  input: Submission,
  _ctx?: DispatchContext,
  deps: TurnStarterDeps = { io: realIo, now: Date.now, env: process.env }
): GuardOutcome | null {
  const { io, env } = deps;
  if (input.hook_event_name !== "UserPromptSubmit") return null;
  // Workers and runs without a person have nobody who could be away.
  if (input.agent_id || env["CLAUDE_CODE_ENTRYPOINT"] === "sdk-cli") return null;

  const prompt = input.prompt;
  const conversationId = input.session_id;
  if (!prompt || !conversationId) return null;

  const nowMs = deps.now();
  const auditLines: string[] = [];
  const log = (event: string, fields: Record<string, unknown>): void => {
    const record = {
      timestamp: new Date(nowMs).toISOString(),
      event,
      conversationId,
      ...fields,
    };
    io.appendLog(record);
    auditLines.push(`[${GUARD_NAME}] ${JSON.stringify(record)}\n`);
  };

  let lines: Line[];
  try {
    if (!input.transcript_path) throw new Error("the hook input has no transcript_path");
    lines = parseLines(io.readTranscript(input.transcript_path));
  } catch (error) {
    log("transcript-unreadable", {
      error: error instanceof Error ? error.message : String(error),
    });
    return { auditLines };
  }

  const promptHash = hashPrompt(prompt);
  const promptIdHash =
    typeof input.prompt_id === "string" && input.prompt_id
      ? hashPrompt(input.prompt_id)
      : undefined;
  const previous = io.readDecision(conversationId);
  const { before, forwarded: viaApp, ambiguous } = currentTurn(lines, promptHash, input, previous);
  const starter = ambiguous ? "unknown" : viaApp ? "machine" : classifyPrompt(prompt);

  if (previous) {
    // Only an exact id can make this same visible line a replay of the prior submission.
    const replay = promptIdHash && previous.promptIdHash === promptIdHash;
    const origin = mismatchedOrigin(lines, replay ? lines.length : before, previous);
    if (origin !== null) log("origin-mismatch", { decided: previous.kind, origin });
    // An unknown prompt won't replace the old decision below. Correct it once.
    if (origin !== null && starter === "unknown") {
      io.writeDecision(conversationId, {
        ...previous,
        kind: origin === "human" ? "eugene" : "machine",
        transcriptLength: lines.length,
      });
    }
  }

  let note: string | undefined;
  if (starter !== "unknown") {
    io.writeDecision(conversationId, {
      kind: starter,
      promptHash,
      ...(promptIdHash ? { promptIdHash } : {}),
      promptFrom: before,
      transcriptLength: lines.length,
    });

    const from = lastEugeneIndex(lines, before);
    const waiting = from < 0 ? 0 : countClosing(lines, from);
    const wroteAt = Date.parse(lines[from]?.timestamp ?? "");
    const due = starter === "machine" || waiting >= MANY_WAITING || nowMs - wroteAt >= MIN_AWAY_MS;
    if (waiting >= MIN_WAITING && Number.isFinite(wroteAt) && due) {
      const since = formatDuration(nowMs - wroteAt);
      note =
        starter === "machine"
          ? formatAwayNote(since, waiting, viaApp)
          : formatReturnNote(since, waiting);
      log("note", { starter, waiting });
    }
  }

  if (note === undefined && auditLines.length === 0) return null;
  return {
    ...(note === undefined ? {} : { additionalContext: note }),
    ...(auditLines.length === 0 ? {} : { auditLines }),
  };
}
