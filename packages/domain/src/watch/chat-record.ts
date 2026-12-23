/**
 * What a chat's transcript says about its work, read line by line (mt#5978): the tasks it
 * filed or took on, the background commands that still run, its timers, where it stopped,
 * and when the principal last typed.
 *
 * Pure: lines in, facts out. The rules for "own task" are those of the check that runs when a
 * single chat stops (mt#4658), so that both name the same tasks.
 */

import { classifyUserLineOrigin, OPERATOR_ORIGIN } from "../transcripts/user-line-origin";
import type { TurnUsage } from "./hourly-watch-text";
import type { BackgroundCommand } from "./stalled-chats";

type Json = Record<string, unknown>;

function asObject(value: unknown): Json | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : undefined;
}

function blocksOf(line: Json): Json[] {
  const content = asObject(line.message)?.content;
  if (!Array.isArray(content)) return [];
  return content.map(asObject).filter((block): block is Json => block !== undefined);
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .map((block) => asObject(block)?.text)
    .filter((text): text is string => typeof text === "string")
    .join("\n");
}

/** A transcript line as an object, or undefined for a torn or foreign line. */
export function parseTranscriptLine(line: string): Json | undefined {
  try {
    return asObject(JSON.parse(line));
  } catch {
    // intentional-swallow: the last line of a live transcript can be half written
    return undefined;
  }
}

/** Epoch milliseconds of a line, or undefined. */
export function lineTimeMs(line: Json): number | undefined {
  const ms = Date.parse(String(line.timestamp ?? ""));
  return Number.isNaN(ms) ? undefined : ms;
}

/**
 * Whether the principal typed this line. Unlike `isOperatorAuthored` it needs the mark
 * `origin: human` itself: a line without any mark must not end the watch. A message typed
 * while the chat was busy is not a `user` line but a `queued_command` attachment.
 */
export function isTypedByPrincipal(line: Json): boolean {
  if (line.type === "attachment") {
    const attachment = asObject(line.attachment);
    return (
      attachment?.type === "queued_command" && asObject(attachment.origin)?.kind === OPERATOR_ORIGIN
    );
  }
  if (line.type !== "user" || line.isSidechain === true) return false;
  return (
    asObject(line.origin)?.kind === OPERATOR_ORIGIN &&
    classifyUserLineOrigin(line) === OPERATOR_ORIGIN
  );
}

/** Minsky calls that put a task into a chat's hands. The server's name differs by client. */
const TAKING_TOOL_RE =
  /^mcp__.+__(?:session_start|tasks_dispatch|tasks_claim|session_generate_prompt|session_pr_create)$/;
const CREATE_TOOL_RE = /^mcp__.+__tasks_create$/;
const STATUS_TOOL_RE = /^mcp__.+__tasks_status_set$/;
const TAKING_STATUSES = new Set(["PLANNING", "READY", "IN-PROGRESS", "IN-REVIEW"]);

/** `mt#12`, `12` and `MT#12` as `mt#12`, or undefined for anything else. */
function canonicalTaskId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const match = /^([a-z]*)#?(\d+)$/i.exec(raw.trim().replace(/^#/, ""));
  return match ? `${(match[1] || "mt").toLowerCase()}#${match[2]}` : undefined;
}

/** The last paragraph of a message holds a sentence that ends in a question mark. */
function endsWithQuestion(text: string): boolean {
  const last = text
    .split(/\n\s*\n/)
    .filter((part) => part.trim().length > 0)
    .at(-1);
  // Link targets are dropped, so that a `?` in an address is not read as a question.
  return /\?["')\]*_]*(?:\s|$)/.test((last ?? "").replace(/\]\([^)]*\)/g, "]"));
}

/**
 * The chat says that all its work is paused, or that it no longer is. The principal pauses a
 * chat in chat, and nothing else records it. The patterns are those of mt#4658.
 */
const PAUSED_RE =
  /\b(?:(?:is|are|stays?|still|everything|fully) (?:\w+ )?paused|(?:lift|during) (?:the|your|that) pause|told to (?:stop|wait|pause|hold))\b/i;
const RESUMED_RE = /\b(?:pause is (?:over|lifted)|lifted the pause|unpaused|resumed)\b/i;

/** Words with which a chat says that a task waits, or is somebody else's. From mt#4658. */
const DEFER_RE =
  /\b(?:wait(?:s|ing|ed)?|blocked|on hold|held|parked|later|not now|until|after|once|depends on|deferred|postponed|backlog|queued?|low priority|not urgent|no hurry|needs? (?:Eugene|you|your)|your (?:yes|answer|decision|go-ahead|call)|belongs? to|owned by|owns|handed (?:to|over)|goes to|supervisor|starts? (?:on|at|when))\b/i;

/** The tasks a text puts off, each named by id in a sentence that says so. */
function deferredTaskIds(text: string): string[] {
  return text
    .split(/\n+|(?<=[.!?])\s+/)
    .filter((sentence) => DEFER_RE.test(sentence))
    .flatMap((sentence) => [...sentence.matchAll(/\b([a-z]{2})(?:#|%23)(\d+)\b/gi)])
    .map((match) => `${(match[1] ?? "").toLowerCase()}#${match[2]}`);
}

export interface ChatRecord {
  /** Tasks it filed or took on, latest first. */
  ownTaskIds: string[];
  /** Background commands without an end notice. */
  commands: BackgroundCommand[];
  /** When its next timer fires; a recurring one counts as due at any time. */
  nextTimerMs(nowMs: number): number | null;
  /** Names the stop: the chat's last own line, and when it was written. */
  stopId: string | null;
  stoppedMs: number | null;
  endedWithQuestion: boolean;
  /** When it last said that its work is paused, or null if it resumed or the principal wrote. */
  pausedMs: number | null;
  /** Own tasks it said something waits for, with the time, since it last took them on. */
  explained: ReadonlyMap<string, number>;
}

/** Collects a {@link ChatRecord}. Feed it every line of the main transcript, in order. */
export class ChatRecordReader {
  private readonly uses = new Map<string, { name: string; input: Json }>();
  private readonly own = new Set<string>();
  private readonly commands = new Map<string, BackgroundCommand>();
  private readonly timers = new Map<string, { firesMs: number; recurring: boolean }>();
  private stopId: string | null = null;
  private stoppedMs: number | null = null;
  /** The app's closing tool named a question, or the last text ends in one. */
  private askedInWrapUp = false;
  private askedInText = false;
  private pausedMs: number | null = null;
  private readonly explained = new Map<string, number>();

  read(line: Json): void {
    if (line.isSidechain === true) return;
    // Whatever he wrote may have lifted a pause; if it did not, the chat will say so again.
    if (isTypedByPrincipal(line)) this.pausedMs = null;
    if (line.type === "assistant") this.readAssistant(line);
    else if (line.type === "user") this.readUser(line);
    else if (line.type === "attachment") this.readEndNotice(asObject(line.attachment)?.prompt);
  }

  private readAssistant(line: Json): void {
    this.stopId = String(line.uuid ?? line.timestamp ?? "") || this.stopId;
    this.stoppedMs = lineTimeMs(line) ?? this.stoppedMs;
    for (const block of blocksOf(line)) {
      if (block.type === "text") {
        const text = String(block.text ?? "");
        this.askedInText = endsWithQuestion(text);
        if (RESUMED_RE.test(text)) this.pausedMs = null;
        else if (PAUSED_RE.test(text)) this.pausedMs = lineTimeMs(line) ?? this.pausedMs;
        this.explain(text, line);
      }
      if (block.type !== "tool_use") continue;
      const name = String(block.name ?? "");
      const input = asObject(block.input) ?? {};
      this.uses.set(String(block.id), { name, input });
      if (name.endsWith("__wrap_up")) {
        this.askedInWrapUp = String(input.ask ?? "").trim() !== "";
        this.explain(String(input.recap ?? ""), line);
      }
    }
  }

  private explain(text: string, line: Json): void {
    const atMs = lineTimeMs(line);
    if (atMs === undefined) return;
    for (const id of deferredTaskIds(text)) if (this.own.has(id)) this.explained.set(id, atMs);
  }

  private readUser(line: Json): void {
    let isResult = false;
    for (const block of blocksOf(line)) {
      if (block.type !== "tool_result") continue;
      isResult = true;
      const use = this.uses.get(String(block.tool_use_id));
      if (!use) continue;
      this.uses.delete(String(block.tool_use_id));
      this.readResult(use, textOf(block.content), asObject(line.toolUseResult), lineTimeMs(line));
    }
    if (isResult) return;
    // A line without an origin is not a message: the app also writes some while a chat is idle.
    if (asObject(line.origin)) {
      this.askedInWrapUp = false;
      this.askedInText = false;
    }
    this.readEndNotice(asObject(line.message)?.content);
  }

  private readResult(
    use: { name: string; input: Json },
    text: string,
    value: Json | undefined,
    atMs: number | undefined
  ): void {
    const started =
      value?.backgroundTaskId ?? (value?.persistent === undefined ? null : value.taskId);
    if (started && atMs !== undefined) {
      this.commands.set(String(started), {
        id: String(started),
        command: String(use.input.command ?? ""),
        startedMs: atMs,
        monitor: use.name === "Monitor",
      });
    }
    if (value?.task_id && /stopped/i.test(String(value.message ?? "")))
      this.commands.delete(String(value.task_id));
    if (typeof value?.nextFireAt === "number")
      this.timers.set(String(value.id), {
        firesMs: value.nextFireAt,
        recurring: value.recurring === true,
      });
    if (use.name === "CronDelete") this.timers.delete(String(use.input.id));

    if (/"success"\s*:\s*false/.test(text)) return;
    if (CREATE_TOOL_RE.test(use.name)) this.take(/"taskId"\s*:\s*"([a-z]+#\d+)"/i.exec(text)?.[1]);
    else if (TAKING_TOOL_RE.test(use.name)) this.take(use.input.task ?? use.input.taskId);
    else if (STATUS_TOOL_RE.test(use.name) && TAKING_STATUSES.has(String(use.input.status)))
      this.take(use.input.taskId);
  }

  private take(raw: unknown): void {
    const id = canonicalTaskId(raw);
    if (!id) return;
    // Deleted first, so that the set stays in the order of the latest call.
    this.own.delete(id);
    this.own.add(id);
    this.explained.delete(id);
  }

  /** Only a notice with a status says that the command ended; others report on the way. */
  private readEndNotice(content: unknown): void {
    const text = textOf(content);
    if (!text.includes("<task-notification>") || !text.includes("<status>")) return;
    for (const match of text.matchAll(/<task-id>([^<]+)<\/task-id>/g))
      this.commands.delete(match[1] ?? "");
  }

  result(): ChatRecord {
    const timers = [...this.timers.values()];
    return {
      ownTaskIds: [...this.own].reverse(),
      commands: [...this.commands.values()],
      nextTimerMs: (nowMs) => {
        const due = timers.flatMap(({ firesMs, recurring }) => {
          if (firesMs > nowMs) return [firesMs];
          return recurring ? [nowMs + 1] : [];
        });
        return due.length > 0 ? Math.min(...due) : null;
      },
      stopId: this.stopId,
      stoppedMs: this.stoppedMs,
      endedWithQuestion: this.askedInWrapUp || this.askedInText,
      pausedMs: this.pausedMs,
      explained: new Map(this.explained),
    };
  }
}

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

function usageTokens(usage: Json): number {
  return [
    usage.input_tokens,
    usage.output_tokens,
    usage.cache_creation_input_tokens,
    usage.cache_read_input_tokens,
  ].reduce<number>((sum, value) => sum + (typeof value === "number" ? value : 0), 0);
}

/**
 * Adds up the turn that each trigger line started, up to the end the app recorded or the next
 * message. One model call spans several lines with the same usage, so calls count once.
 */
export class TurnUsageReader {
  private readonly turns = new Map<string, Map<string, number>>();
  private current: Map<string, number> | null = null;

  /** `triggerOf` names the turn a line starts, or null for an ordinary line. */
  constructor(private readonly triggerOf: (line: Json) => string | null) {}

  read(line: Json): void {
    if (line.isSidechain === true) return;
    const trigger = this.triggerOf(line);
    if (trigger !== null && !this.turns.has(trigger)) {
      this.current = new Map();
      this.turns.set(trigger, this.current);
      return;
    }
    if (line.type === "system" && line.subtype === "stop_hook_summary") {
      // A trigger that came while the chat was busy is answered in the turn that is ending or
      // in the next one, so a turn without a call yet stays open.
      if (this.current && this.current.size > 0) this.current = null;
      return;
    }
    const message = asObject(line.message);
    const usage = asObject(message?.usage);
    if (line.type === "assistant" && this.current && usage)
      this.current.set(String(message?.id ?? line.uuid), usageTokens(usage));
  }

  result(): Map<string, TurnUsage> {
    return new Map(
      [...this.turns].map(([trigger, calls]) => [
        trigger,
        { calls: calls.size, tokens: [...calls.values()].reduce((sum, n) => sum + n, 0) },
      ])
    );
  }
}

/** The text a line hands to the chat: a prompt, a message of another chat, or a notice. */
export function incomingText(line: Json): string {
  if (line.type === "attachment") return textOf(asObject(line.attachment)?.prompt);
  return line.type === "user" ? textOf(asObject(line.message)?.content) : "";
}
