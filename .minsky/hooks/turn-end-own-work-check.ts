#!/usr/bin/env bun
// Stop-event guard: one push when a chat stops with open work of its own, or with a
// question to the principal that it has not filed as an ask (mt#4658).
//
// It reads state, not wording. Condition 1 needs the Stop input (nothing running, no timer),
// the transcript (which tasks this chat filed or took on) and the task table (which of them
// are open, unblocked and not another chat's). Condition 2 needs the question field of the
// app's `wrap_up` tool or the last paragraph of the closing message, and the ask table. The
// chat's own words are read in one direction only: they can keep the check silent, never
// make it fire. An earlier check that matched wording was wrong in 82% to 92% of its fires.
//
// `decideOwnWork` is the whole decision. It takes the Stop input, the transcript, the task
// lookup, the earlier pushes and the clock as arguments, so the replay over recorded chats
// (scripts/replay-own-work-check.ts) runs exactly the code that runs live.
//
// A push is `additionalContext` on Stop: Claude Code then continues the turn once and hands
// the text to the chat. "Could not look" is never a push; it is logged as such.
//
// Mechanism, limits, measurements: docs/architecture/hooks/turn-end-own-work-check.md

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getMinskyStateDirWithOverride } from "@minsky/shared/paths";
import { safeTruncate } from "@minsky/shared/safe-truncate";
import type { SqlCapablePersistenceProvider } from "../../packages/domain/src/persistence/types";
import { normalizeTaskSubjectId } from "../../packages/domain/src/presence/normalize";
import { logEvaluationRecord, runWithDeadline } from "./dispatcher";
import { describeProviderResolutionFailure, ensureHookDomainBootstrap } from "./domain-bootstrap";
import { elideQuotedContexts } from "./elision";
import { classifyPrompt } from "./inject-turn-starter";
import type { DispatchContext, GuardOutcome } from "./registry";
import { TERMINAL_TASK_STATUSES } from "./task-statuses";
import {
  findToolCallsWithResults,
  isRealUserPrompt,
  type ToolCallWithResult,
  type TranscriptLine,
} from "./transcript";
import type { StopHookInput } from "./types";

export const GUARD_NAME = "turn-end-own-work-check";
/** The evaluation log gets every stop looked at, the calibration log all but the silent ones. */
const EVALUATION_LOG_NAME = "own-work";

/**
 * Off: the check decides and logs, and holds no turn. In the half of the recorded chats that
 * was not used for tuning, 8 of 24 pushes were wrong, and more than one in five may not be.
 * Before switching it on, measure again on the evaluation log (see the page).
 */
export const PUSH_ENABLED: boolean = false;

const MINUTE_MS = 60_000;
/** A pushed-at window never reaches back further than this, however long the principal is away. */
export const PUSH_WINDOW_MS = 12 * 60 * MINUTE_MS;
export const MAX_PUSHES_PER_CHAT = 3;
/** Of those, the last is kept for open work: a repeated question must not use up all three. */
export const MAX_QUESTION_PUSHES_PER_CHAT = 2;
export const MAX_PUSHES_ALL_CHATS = 20;
/** Everything the lookup does, connection included, has to fit in here. */
export const LOOKUP_DEADLINE_MS = 2_500;
/** A claim of another conversation counts for this long after its last refresh. */
export const CLAIM_FRESH_MS = 24 * 60 * MINUTE_MS;
/**
 * Asks that wait for the principal. Commits and reviews make asks of their own, which a
 * machine answers; those say nothing about whether a task can go on.
 */
export const PRINCIPAL_ASKS_SQL =
  "kind <> 'quality.review' and title not like 'Commit authorization:%'";
/** Beyond this the older half of the store is dropped; at 40 pushes a day that is weeks old. */
export const MAX_STORED_PUSHES = 1_000;
/** Most tasks named in one push. */
export const MAX_NAMED_TASKS = 3;

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

/** The Stop input as Claude Code 2.1.353 and later send it. */
export interface OwnWorkStopInput extends StopHookInput {
  background_tasks?: unknown;
  session_crons?: unknown;
}

export interface TaskRow {
  id: string;
  title: string;
  status: string;
  kind: string;
  /** The tag list as stored, a JSON string. */
  tags: string;
}

/** What the database knows about this chat's tasks and asks. */
export interface OwnWorkFacts {
  tasks: TaskRow[];
  /** Task id to the ids of its dependencies that are not finished. */
  openDependencies: Record<string, string[]>;
  /** Tasks that still have open children: the children are the work, not the parent. */
  withOpenChildren: string[];
  /** Task ids on which another conversation has a claim. */
  claimedElsewhere: string[];
  /** Pull request number to task id, because a chat often names only the pull request. */
  pullRequests: Record<string, string>;
  openAsks: AskRow[];
}

export interface AskRow {
  shortId: string;
  id: string;
  title: string;
  question: string;
  /** The task the ask belongs to, or null. */
  taskId: string | null;
  /** True when this conversation filed it. */
  mine: boolean;
}

export interface OwnWorkRequest {
  conversationId: string;
  /** Empty when only the question is looked at. */
  taskIds: string[];
  /** Whether work packages this conversation holds are wanted too. */
  wantsPackages: boolean;
  /** Ids (`ask#N` or uuid) of the asks this chat's transcript shows it filed. */
  filedAskIds: string[];
}

export type OwnWorkLookupResult = { ok: true; facts: OwnWorkFacts } | { ok: false; error: string };
export type OwnWorkLookup = (request: OwnWorkRequest) => Promise<OwnWorkLookupResult>;

export type PushReason = "own-work" | "question";

export interface PushRecord {
  at: number;
  conversationId: string;
  reasons: PushReason[];
  taskIds: string[];
  question?: string;
}

export interface PushHistory {
  pushes: PushRecord[];
  /** When the principal last wrote in any chat, as far as earlier stops have seen it. */
  lastPrincipalMs?: number;
}

export interface OwnWorkDecision {
  outcome: "push" | "held" | "silent" | "could-not-look";
  reasons: PushReason[];
  tasks: TaskRow[];
  question?: string;
  text?: string;
  /** Why condition 1 and condition 2 did not contribute; "fired" when they did. */
  ownWork: string;
  asked: string;
  detail?: string;
  starter: TurnStarter;
  ownTaskCount: number;
  /** Open tasks of this chat that were not named, with the reason. */
  leftOut: Record<string, string>;
  /** When the principal last wrote in this chat. */
  principalMs?: number;
}

// ---------------------------------------------------------------------------
// Reading the transcript
// ---------------------------------------------------------------------------

export type TurnStarter = "principal" | "other";

/**
 * Openings of a message that another chat or the app sent, besides the envelopes that
 * `classifyPrompt` knows. Only needed for lines without an `origin`.
 */
const CHAT_NOTICE_RE =
  /^\s*(?:Background \(from the session that started this one\)|<system-reminder>\s*(?:Linked sessions now|The session "))/;

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (block as { type?: string; text?: string } | null) ?? {})
    .map((block) => (block.type === "text" && typeof block.text === "string" ? block.text : ""))
    .filter(Boolean)
    .join("\n");
}

function originKind(value: unknown): string | undefined {
  const kind = (value as { origin?: { kind?: unknown } } | undefined)?.origin?.kind;
  return typeof kind === "string" ? kind : undefined;
}

/**
 * Whether the principal wrote this line. A line without an `origin` that does not open like a
 * harness message counts as the principal's: taking them for a machine would push a chat they
 * are talking to, and the reverse only costs a push.
 */
export function isPrincipalMessage(line: TranscriptLine): boolean {
  if (line.type === "attachment") {
    const attachment = (line as { attachment?: { type?: string } }).attachment;
    return attachment?.type === "queued_command" && originKind(attachment) === "human";
  }
  if (!isRealUserPrompt(line)) return false;
  const kind = originKind(line);
  if (kind !== undefined) return kind === "human";
  const text = textOf(line.message?.content);
  return !CHAT_NOTICE_RE.test(text) && classifyPrompt(text) !== "machine";
}

function timeOf(line: TranscriptLine | undefined): number | undefined {
  const ms = Date.parse(line?.timestamp ?? "");
  return Number.isNaN(ms) ? undefined : ms;
}

function isStopMarker(line: TranscriptLine): boolean {
  return line.type === "system" && (line as { subtype?: string }).subtype === "stop_hook_summary";
}

export interface TurnFacts {
  turnLines: TranscriptLine[];
  /** "principal" if they wrote anything since the previous stop, at its start or during it. */
  starter: TurnStarter;
  lastPrincipalMs?: number;
}

/** The turn that is ending: everything after the previous stop the harness recorded. */
export function readTurn(lines: TranscriptLine[]): TurnFacts {
  let start = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line && isStopMarker(line)) {
      start = i + 1;
      break;
    }
  }
  const turnLines = lines.slice(start);
  const starter = turnLines.some(isPrincipalMessage) ? "principal" : "other";
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line && isPrincipalMessage(line)) {
      return { turnLines, starter, lastPrincipalMs: timeOf(line) };
    }
  }
  return { turnLines, starter };
}

/** Calls that put a task into this chat's hands, with the statuses that count for a transition. */
const TAKING_TOOLS = new Set([
  "mcp__minsky__session_start",
  "mcp__minsky__tasks_dispatch",
  "mcp__minsky__tasks_claim",
  "mcp__minsky__session_generate_prompt",
  "mcp__minsky__session_pr_create",
]);
const STATUS_TOOL = "mcp__minsky__tasks_status_set";
const TAKING_STATUSES = new Set(["PLANNING", "READY", "IN-PROGRESS", "IN-REVIEW"]);
const CREATE_TOOL = "mcp__minsky__tasks_create";
const ASK_TOOL = "mcp__minsky__asks_create";

/** The call's result as an object; undefined for errors in plain text, refusals and no result. */
function resultOf(call: ToolCallWithResult): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(call.resultText);
    return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
  } catch {
    // intentional-swallow: a refused or failed call answers in prose, and that is no success
    return undefined;
  }
}

/** Only a result that says so is a success: a refused call never put a task in this chat's hands. */
function succeeded(call: ToolCallWithResult): boolean {
  return resultOf(call)?.["success"] === true;
}

function resultField(call: ToolCallWithResult, field: string): string | undefined {
  const value = resultOf(call)?.[field];
  return typeof value === "string" && value ? value : undefined;
}

/** The ids of the ask a call filed; empty when it filed none. */
function filedAsk(call: ToolCallWithResult): string[] {
  if (call.toolName !== ASK_TOOL) return [];
  return [resultField(call, "id"), resultField(call, "shortId")].filter((id) => id !== undefined);
}

function canonicalTaskId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const match = /^([a-z]*)#?(\d+)$/i.exec(raw.trim().replace(/^#/, ""));
  return match ? `${(match[1] || "mt").toLowerCase()}#${match[2]}` : undefined;
}

export interface OwnTask {
  id: string;
  how: "filed" | "taken";
  /** Line of the latest call that made it this chat's. */
  latest: number;
}

export interface ChatRecord {
  tasks: Map<string, OwnTask>;
  filedAskIds: string[];
  calls: ToolCallWithResult[];
}

/** The tasks this chat filed or took on, and the asks it filed, over its whole history. */
export function readChatRecord(lines: TranscriptLine[]): ChatRecord {
  const tasks = new Map<string, OwnTask>();
  const filedAskIds: string[] = [];
  const calls = findToolCallsWithResults(lines);
  const own = (raw: unknown, how: OwnTask["how"], index: number): void => {
    const id = canonicalTaskId(raw);
    if (!id) return;
    const known = tasks.get(id);
    tasks.set(id, { id, how: known?.how ?? how, latest: index });
  };
  for (const call of calls) {
    filedAskIds.push(...filedAsk(call));
    if (!succeeded(call)) continue;
    if (call.toolName === CREATE_TOOL) own(resultField(call, "taskId"), "filed", call.index);
    else if (TAKING_TOOLS.has(call.toolName))
      own(call.input["task"] ?? call.input["taskId"], "taken", call.index);
    else if (call.toolName === STATUS_TOOL && TAKING_STATUSES.has(String(call.input["status"])))
      own(call.input["taskId"], "taken", call.index);
  }
  return { tasks, filedAskIds, calls };
}

// ---------------------------------------------------------------------------
// What is running
// ---------------------------------------------------------------------------

/**
 * A background command that only waits, and for what. Both patterns take the whole command:
 * anything before or after the wait could be work, so such a command counts as work. The one
 * thing allowed after it is a `jq` that shapes its output.
 */
const ARGS = String.raw`[^;&|<>()$\`\n]*`;
const BEFORE = String.raw`^(?:cd [^;&|<>()$\`\n]+&& *)?minsky (?:tools )?`;
const SHAPED = String.raw`(?:\| *jq\b${ARGS})?$`;
const ASK_WAIT_RE = new RegExp(`${BEFORE}asks wait-for-response (\\S+)${ARGS}${SHAPED}`);
const PR_WAIT_RE = new RegExp(
  `${BEFORE}session pr (?:wait-for-review|drive|checks)\\b${ARGS}--task[ =]([a-z]+#\\d+)\\b${ARGS}${SHAPED}`
);

/**
 * The command with its harmless parts out of the way: redirections, whose `&` starts no second
 * command, and quoted text, except a quoted task id. Double quotes that run a command stay.
 */
function bareCommand(command: string): string {
  return command
    .replace(/'([^'\n]*)'|"([^"$`\n]*)"/g, (_whole, single?: string, double?: string) => {
      const inner = single ?? double ?? "";
      return /^[a-z]+#\d+$/i.test(inner) ? inner : "Q";
    })
    .replace(/\d?>(?:&\d|[^\s;&|<>()$`]+)/g, "")
    .trim();
}

export interface RunningWork {
  /** Entries that may be work. */
  work: number;
  /** Asks this chat has a background wait on. Such a wait does no work (mt#5980). */
  awaitedAskIds: string[];
  /** Tasks whose pull request a background command watches: those are busy, others are not. */
  watchedTaskIds: string[];
}

/** Sorts `background_tasks` into work and mere waits; undefined when the field is not a list. */
export function readRunning(entries: unknown): RunningWork | undefined {
  if (!Array.isArray(entries)) return undefined;
  const running: RunningWork = { work: 0, awaitedAskIds: [], watchedTaskIds: [] };
  for (const entry of entries) {
    const command = (entry as { command?: unknown } | null)?.command;
    const text = typeof command === "string" ? bareCommand(command) : "";
    const ask = ASK_WAIT_RE.exec(text)?.[1];
    const task = canonicalTaskId(PR_WAIT_RE.exec(text)?.[1]);
    if (ask) running.awaitedAskIds.push(ask);
    else if (task) running.watchedTaskIds.push(task);
    else running.work += 1;
  }
  return running;
}

// ---------------------------------------------------------------------------
// The chat's own words, used only to stay silent
// ---------------------------------------------------------------------------

/** Words that say a task waits, or is somebody else's. */
const DEFER_RE =
  /\b(?:wait(?:s|ing|ed)?|blocked|on hold|held|parked|later|not now|until|after|once|depends on|deferred|postponed|backlog|queued?|low priority|not urgent|no hurry|needs? (?:Eugene|you|your)|your (?:yes|answer|decision|go-ahead|call)|belongs? to|owned by|owns|handed (?:to|over)|goes to|supervisor|before (?:it|they) can|starts? (?:on|at|when))\b/i;

/** What this chat wrote into a spec when it filed the task for later, or parked it. */
const FILED_LATER_RE =
  /^\W*Backlog\b|\bPriority: low\b|\b(?:do not|don't) start\b|\b(?:do not|don't) build (?:it|this)\b|\bparked\b|\bnot right now\b|\bstart (?:it |this )?(?:only )?(?:after|once|when)\b/im;
const SPEC_TEXT_TOOLS = new Map([
  [CREATE_TOOL, ["spec"]],
  ["mcp__minsky__tasks_spec_patch", ["content"]],
  ["mcp__minsky__tasks_spec_search_replace", ["replace"]],
  ["mcp__minsky__tasks_edit", ["specContent", "spec"]],
]);

/** The closing message says that the chat waits for something. */
const WAITING_RE =
  /\b(?:wait(?:s|ing)? (?:on|for|until)|waiting|blocked|stopped until|until you|once you|needs? your|held until|on hold)\b/i;

/** The ids named in a sentence, whether bare or inside a link. */
function idsIn(text: string): Set<string> {
  const ids = new Set<string>();
  for (const match of text.matchAll(/\b([a-z]{2})(?:#|%23)(\d+)\b/gi)) {
    ids.add(`${(match[1] ?? "").toLowerCase()}#${match[2]}`);
  }
  return ids;
}

function sentences(text: string): string[] {
  return text.split(/\n+|(?<=[.!?])\s+/).filter((part) => part.trim().length > 0);
}

/**
 * Tasks for which this chat has already said, by id, what they wait for or whose they are. What
 * it said counts until it takes the task up again.
 */
export function explainedTasks(
  lines: TranscriptLine[],
  record: ChatRecord,
  pullRequests: Record<string, string> = {}
): Map<string, string> {
  const explained = new Map<string, string>();
  const named = (text: string): Set<string> => {
    const ids = idsIn(text);
    for (const match of text.matchAll(/\bPR #(\d+)\b/g)) {
      const task = pullRequests[match[1] ?? ""];
      if (task) ids.add(task);
    }
    return ids;
  };
  const read = (text: string, index: number): void => {
    if (!text.includes("#") && !text.includes("%23")) return;
    // A line that opens with a task is about that task, so its reason may stand in a later
    // sentence. Anywhere else the reason has to stand in the sentence that names the task.
    const parts = text
      .split("\n")
      .flatMap((part) => (/^\W*[a-z]{2}#\d+/i.test(part) ? [part] : sentences(part)));
    for (const part of parts) {
      if (!DEFER_RE.test(part)) continue;
      for (const id of named(part)) {
        const task = record.tasks.get(id);
        if (task && index >= task.latest) explained.set(id, "explained");
      }
    }
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line?.type === "assistant") read(textOf(line.message?.content), i);
  }
  for (const call of record.calls) {
    const fields = SPEC_TEXT_TOOLS.get(call.toolName);
    if (fields?.some((field) => FILED_LATER_RE.test(String(call.input[field] ?? "")))) {
      const id = canonicalTaskId(call.input["taskId"] ?? resultField(call, "taskId")) ?? "";
      const task = record.tasks.get(id);
      if (task && call.index >= task.latest) explained.set(id, "filed-for-later");
    }
    if (call.toolName.endsWith("__wrap_up")) read(String(call.input["recap"] ?? ""), call.index);
    // Handed to another chat, in a message that names it.
    if (call.toolName === "SendMessage" && String(call.input["to"] ?? "").startsWith("local_")) {
      for (const id of named(String(call.input["message"] ?? ""))) {
        const task = record.tasks.get(id);
        if (task && call.index >= task.latest) explained.set(id, "handed-over");
      }
    }
  }
  return explained;
}

// ---------------------------------------------------------------------------
// The question
// ---------------------------------------------------------------------------

const ASK_CITATION_RE = /\bask#\d+\b|minsky:\/\/ask\/|\/asks?\/[0-9a-f]{8}-[0-9a-f-]{27}/i;

/** Drops link targets, so that a `?` in an address is not read as a question. */
function plain(text: string): string {
  return elideQuotedContexts(text).replace(/\]\([^)]*\)/g, "]");
}

function lastParagraph(message: string): string {
  const paragraphs = message.split(/\n\s*\n/).filter((part) => part.trim().length > 0);
  const last = paragraphs.at(-1) ?? "";
  const isList = last.split("\n").every((line) => /^\s*(?:[-*]|\d+[.)])\s/.test(line));
  return isList && paragraphs.length > 1 ? `${paragraphs.at(-2)}\n${last}` : last;
}

export interface ClosingQuestion {
  text: string;
  source: "wrap_up" | "closing-message";
}

/** The question a turn leaves with the principal, or undefined. */
export function findClosingQuestion(
  calls: ToolCallWithResult[],
  closingMessage: string
): ClosingQuestion | undefined {
  const wrapUp = calls.filter((call) => call.toolName.endsWith("__wrap_up")).at(-1);
  const field = wrapUp?.input["ask"];
  if (typeof field === "string" && field.trim()) return { text: field.trim(), source: "wrap_up" };
  const paragraph = plain(lastParagraph(closingMessage));
  const question = sentences(paragraph)
    .filter((sentence) => /\?["')\]*_]*$/.test(sentence.trim()))
    .at(-1);
  return question ? { text: question.trim(), source: "closing-message" } : undefined;
}

/**
 * An offer to write something down ("Should I file a task?"). The chat may do that without
 * asking, so an ask for it would only cost the principal attention.
 */
const BOOKKEEPING_RE =
  /\b(?:want me to|should I|shall I|may I)\s+(?:also\s+)?(?:record|file|add|note|log|track|write (?:it|this|that) (?:down|up)|create a (?:\w+ )?task)\b/i;

/** The question is only announced, or the message says that no answer is needed. */
const NOT_ASKED_NOW_RE =
  /\b(?:you (?:don't|do not) need to do anything|nothing (?:is )?needed from you|I(?:'ll| will) (?:send|ask) you)\b/i;

/** The chat says that all its work is paused, or that it no longer is. */
const PAUSED_RE =
  /\b(?:(?:is|are|stays?|still|everything|fully) (?:\w+ )?paused|(?:lift|during) (?:the|your|that) pause|told to (?:stop|wait|pause|hold))\b/i;
const RESUMED_RE = /\b(?:pause is (?:over|lifted)|lifted the pause|unpaused|resumed)\b/i;
/** How long a statement that everything is paused counts, unless the principal wrote since. */
const PAUSE_MS = 12 * 60 * MINUTE_MS;

function isPaused(lines: TranscriptLine[], closing: string, sinceMs: number): boolean {
  if (PAUSED_RE.test(plain(closing))) return true;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line?.type !== "assistant") continue;
    if ((timeOf(line) ?? 0) < sinceMs) return false;
    const text = plain(textOf(line.message?.content));
    if (RESUMED_RE.test(text)) return false;
    if (PAUSED_RE.test(text)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

/** Which of several startable tasks to name first: the one furthest along. */
const STATUS_ORDER = ["IN-REVIEW", "IN-PROGRESS", "READY", "PLANNING", "TODO"];

/** Kinds that are never started themselves; their children or members are. */
const CONTAINER_KINDS = new Set(["umbrella", "work-package"]);

function mentions(ask: AskRow, taskId: string): boolean {
  return ask.taskId === taskId || idsIn(`${ask.title}\n${ask.question}`).has(taskId);
}

/** Why an open task cannot be started by this chat now, or undefined if it can. */
function obstacle(
  task: TaskRow,
  facts: OwnWorkFacts,
  excluded: Map<string, string>
): string | undefined {
  if (!STATUS_ORDER.includes(task.status)) return "status";
  if (CONTAINER_KINDS.has(task.kind) || facts.withOpenChildren.includes(task.id)) return "parent";
  if (/\b(?:backlog|later)\b/i.test(task.tags)) return "filed-for-later";
  if ((facts.openDependencies[task.id]?.length ?? 0) > 0) return "dependency";
  if (facts.claimedElsewhere.includes(task.id)) return "claimed-elsewhere";
  if (facts.openAsks.some((ask) => mentions(ask, task.id))) return "open-ask";
  return excluded.get(task.id);
}

function sortTasks(tasks: TaskRow[], record: ChatRecord): TaskRow[] {
  const latest = (task: TaskRow): number => record.tasks.get(task.id)?.latest ?? 0;
  return [...tasks].sort(
    (a, b) =>
      STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) || latest(b) - latest(a)
  );
}

function pushesSince(history: PushHistory, sinceMs: number, conversationId?: string): PushRecord[] {
  return history.pushes.filter(
    (push) =>
      push.at >= sinceMs && (conversationId === undefined || push.conversationId === conversationId)
  );
}

/** Whether an earlier push was about exactly these tasks. A set that changed is a new push. */
function sameTasks(pushedIds: string[], tasks: TaskRow[]): boolean {
  return pushedIds.length === tasks.length && tasks.every((task) => pushedIds.includes(task.id));
}

function sameQuestion(a: string, b: string): boolean {
  const words = (text: string): Set<string> =>
    new Set(text.toLowerCase().match(/[a-z0-9#]{3,}/g) ?? []);
  const left = words(a);
  const right = words(b);
  if (left.size === 0 || right.size === 0) return a.trim() === b.trim();
  const shared = [...left].filter((word) => right.has(word)).length;
  return shared >= 0.6 * Math.min(left.size, right.size);
}

export interface DecideParams {
  input: OwnWorkStopInput;
  lines: TranscriptLine[];
  lookup: OwnWorkLookup;
  history: PushHistory;
  nowMs?: number;
}

/** The whole decision for one stop. Reads nothing but its arguments. */
export async function decideOwnWork(params: DecideParams): Promise<OwnWorkDecision> {
  const { input, lines, lookup, history } = params;
  const nowMs = params.nowMs ?? Date.now();
  const conversationId = input.session_id;
  const turn = readTurn(lines);
  const decision: OwnWorkDecision = {
    outcome: "silent",
    reasons: [],
    tasks: [],
    ownWork: "not-looked",
    asked: "not-looked",
    starter: turn.starter,
    ownTaskCount: 0,
    leftOut: {},
    principalMs: turn.lastPrincipalMs,
  };
  // The turn a Stop hook continued is never held again, whatever the state.
  if (input.stop_hook_active === true) {
    return { ...decision, ownWork: "continued-by-a-hook", asked: "continued-by-a-hook" };
  }

  const record = readChatRecord(lines);
  decision.ownTaskCount = record.tasks.size;
  const earlier = history.pushes.filter((push) => push.conversationId === conversationId);

  const closing = input.last_assistant_message ?? "";

  // Condition 1, the part that needs no lookup.
  const running = readRunning(input.background_tasks);
  const timers = input.session_crons;
  if (turn.starter === "principal") decision.ownWork = "principal-wrote";
  else if (!running || !Array.isArray(timers)) decision.ownWork = "no-running-list";
  else if (running.work > 0) decision.ownWork = "running";
  else if (timers.length > 0) decision.ownWork = "timer";
  else if (isPaused(lines, closing, Math.max(nowMs - PAUSE_MS, turn.lastPrincipalMs ?? 0)))
    decision.ownWork = "paused";
  else decision.ownWork = "candidate";

  // Condition 2, the part that needs no lookup.
  const turnCalls = findToolCallsWithResults(turn.turnLines);
  const question = findClosingQuestion(turnCalls, closing);
  if (!question) decision.asked = "no-question";
  else if (ASK_CITATION_RE.test(`${question.text}\n${closing}`)) decision.asked = "ask-cited";
  else if (turnCalls.some((call) => filedAsk(call).length > 0))
    decision.asked = "ask-filed-this-turn";
  else if (BOOKKEEPING_RE.test(question.text)) decision.asked = "bookkeeping-offer";
  else if (NOT_ASKED_NOW_RE.test(lastParagraph(closing))) decision.asked = "announced-for-later";
  else if (earlier.some((push) => push.question && sameQuestion(push.question, question.text)))
    decision.asked = "already-pushed";
  else decision.asked = "candidate";

  if (decision.ownWork !== "candidate" && decision.asked !== "candidate") {
    if (decision.ownWork === "no-running-list") decision.outcome = "could-not-look";
    return decision;
  }

  const found = await lookup({
    conversationId,
    taskIds: decision.ownWork === "candidate" ? [...record.tasks.keys()] : [],
    wantsPackages: decision.ownWork === "candidate",
    filedAskIds: [...record.filedAskIds, ...(running?.awaitedAskIds ?? [])],
  });
  if (!found.ok) {
    for (const key of ["ownWork", "asked"] as const) {
      if (decision[key] === "candidate") decision[key] = "lookup-failed";
    }
    return { ...decision, outcome: "could-not-look", detail: found.error };
  }

  const { facts } = found;
  if (decision.ownWork === "candidate") {
    const excluded = explainedTasks(lines, record, facts.pullRequests);
    for (const id of running?.watchedTaskIds ?? []) excluded.set(id, "watched");
    for (const id of idsIn(question?.text ?? "")) excluded.set(id, "asked-about");
    const open = facts.tasks.filter((task) => !TERMINAL_TASK_STATUSES.has(task.status));
    const startable = sortTasks(
      open.filter((task) => obstacle(task, facts, excluded) === undefined),
      record
    );
    for (const task of open) {
      const why = obstacle(task, facts, excluded);
      if (why) decision.leftOut[task.id] = why;
    }
    if (startable.length === 0) decision.ownWork = "nothing-startable";
    // With one task left, what the chat asks or waits for is most likely that task.
    else if (startable.length === 1 && (question || WAITING_RE.test(plain(closing))))
      decision.ownWork = "only-task-waits";
    else if (earlier.some((push) => sameTasks(push.taskIds, startable)))
      decision.ownWork = "already-pushed";
    else {
      decision.ownWork = "fired";
      decision.reasons.push("own-work");
      decision.tasks = startable;
    }
  }
  if (decision.asked === "candidate") {
    // Whether an open ask is about this question cannot be told from the two texts.
    if (facts.openAsks.some((ask) => ask.mine)) decision.asked = "open-ask";
    else {
      decision.asked = "fired";
      decision.reasons.push("question");
      decision.question = question?.text;
    }
  }
  if (decision.reasons.length === 0) {
    // Condition 1 was never looked at, so this stop is not known to be fine.
    if (decision.ownWork === "no-running-list") decision.outcome = "could-not-look";
    return decision;
  }

  const windowStart = nowMs - PUSH_WINDOW_MS;
  const here = pushesSince(
    history,
    Math.max(windowStart, turn.lastPrincipalMs ?? 0),
    conversationId
  );
  const everywhere = pushesSince(
    history,
    Math.max(windowStart, turn.lastPrincipalMs ?? 0, history.lastPrincipalMs ?? 0)
  );
  const questionsOnly = here.filter((push) => !push.reasons.includes("own-work"));
  const questionLimit =
    !decision.reasons.includes("own-work") && questionsOnly.length >= MAX_QUESTION_PUSHES_PER_CHAT;
  if (here.length >= MAX_PUSHES_PER_CHAT || questionLimit)
    return { ...decision, outcome: "held", detail: "limit-per-chat" };
  if (everywhere.length >= MAX_PUSHES_ALL_CHATS)
    return { ...decision, outcome: "held", detail: "limit-all-chats" };

  const first = earlier.find((push) => push.reasons.some((r) => decision.reasons.includes(r)));
  decision.outcome = "push";
  decision.text = renderPush({
    tasks: decision.tasks,
    question: decision.question,
    principalWrote: turn.starter === "principal",
    firstPushMs: first?.at,
  });
  return decision;
}

// ---------------------------------------------------------------------------
// The text
// ---------------------------------------------------------------------------

function clip(text: string, words: number, chars: number): string {
  const parts = text.replace(/\s+/g, " ").trim().split(" ");
  const short = parts.slice(0, words).join(" ");
  const cut = short.length > chars ? safeTruncate(short, chars, "head") : short;
  return cut.length < parts.join(" ").length ? `${cut.replace(/[\s,.;:]+$/, "")}…` : cut;
}

/** The push: the action first, at most three tasks, within 80 words. */
export function renderPush(params: {
  tasks: TaskRow[];
  question?: string;
  principalWrote: boolean;
  firstPushMs?: number;
}): string {
  const { tasks, question, principalWrote, firstPushMs } = params;
  const both = tasks.length > 0 && question !== undefined;
  const parts: string[] = [];
  if (question !== undefined) {
    const quoted = clip(question, both ? 8 : 16, 120);
    const alsoHere = principalWrote ? " Also put the whole question into the closing message." : "";
    parts.push(`File an ask now for "${quoted}": this chat has no open ask.${alsoHere}`);
  }
  if (tasks.length > 0) {
    const named = tasks.slice(0, both ? 2 : MAX_NAMED_TASKS);
    parts.push(
      `Start ${named[0]?.id} now, or say what each of these waits for. No work is running here, and they are open and yours:\n${named
        .map((task) => `- ${task.id} ${clip(task.title, both ? 6 : 8, 70)}`)
        .join("\n")}`
    );
  }
  if (firstPushMs !== undefined) {
    const time = new Date(firstPushMs).toLocaleTimeString("en-US", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      timeZoneName: "short",
    });
    parts.push(`Asked before at ${time}.`);
  }
  return `[${GUARD_NAME}] ${parts.join("\n")}`;
}

/** The longest text this check can produce: both reasons, clipped titles, a repeated push. */
export function renderWorstCase(): string {
  const title = "Verylongwordinatitle ".repeat(12);
  return renderPush({
    tasks: ["mt#10001", "mt#10002", "mt#10003", "mt#10004"].map((id) => ({
      id,
      title,
      status: "READY",
      kind: "implementation",
      tags: "",
    })),
    question: title,
    principalWrote: true,
    firstPushMs: Date.UTC(2026, 11, 22, 6, 37),
  });
}

// ---------------------------------------------------------------------------
// The database
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;
type Db = { execute(query: unknown): Promise<unknown> };

const text = (value: unknown): string => (typeof value === "string" ? value : "");

async function readFacts(request: OwnWorkRequest): Promise<OwnWorkLookupResult> {
  const boot = await ensureHookDomainBootstrap();
  if (!boot.ok) return { ok: false, error: `domain bootstrap failed: ${boot.error}` };
  const { resolvePersistenceProviderOrError } = await import(
    "../../packages/domain/src/persistence/factory"
  );
  const resolution = await resolvePersistenceProviderOrError();
  if (!resolution.ok) return { ok: false, error: describeProviderResolutionFailure(resolution) };
  const { provider } = resolution;
  if (!provider.capabilities.sql || typeof provider.getDatabaseConnection !== "function")
    return { ok: false, error: "provider is not SQL-capable" };
  const db = (await (
    provider as SqlCapablePersistenceProvider
  ).getDatabaseConnection()) as Db | null;
  if (!db) return { ok: false, error: "no database connection" };

  const { sql } = await import("drizzle-orm");
  const read = async (query: unknown): Promise<Row[]> => {
    const rows = await db.execute(query);
    return Array.isArray(rows) ? (rows as Row[]) : [];
  };
  const conversation = `%${request.conversationId}%`;
  const terminal = [...TERMINAL_TASK_STATUSES];
  const anyOf = (column: unknown, values: string[]): unknown =>
    values.length > 0 ? sql`${column} in ${values}` : sql`false`;

  const members =
    request.taskIds.length > 0 || request.wantsPackages
      ? await read(sql`
          select m.member_task_id as id
          from work_package_members m join tasks p on p.id = m.package_task_id
          where p.status::text not in ${terminal}
            and (p.claimed_by like ${conversation} or ${anyOf(sql`p.id`, request.taskIds)})
        `)
      : [];
  const ids = [...new Set([...request.taskIds, ...members.map((row) => text(row["id"]))])];
  const subjects = new Map(ids.map((id) => [normalizeTaskSubjectId(id), id]));
  const none: Promise<Row[]> = Promise.resolve([]);

  const [tasks, dependencies, parents, claims, pullRequests, asks] = await Promise.all([
    ids.length === 0
      ? none
      : read(
          sql`select id, title, status::text as status, kind, tags from tasks where id in ${ids}`
        ),
    ids.length === 0
      ? none
      : read(sql`
          select r.from_task_id as id, r.to_task_id as needs
          from task_relationships r join tasks t on t.id = r.to_task_id
          where r.type = 'depends' and r.from_task_id in ${ids}
            and t.status::text not in ${terminal}
        `),
    ids.length === 0
      ? none
      : read(sql`
          select distinct r.to_task_id as id
          from task_relationships r join tasks c on c.id = r.from_task_id
          where r.type = 'parent' and r.to_task_id in ${ids}
            and c.status::text not in ${terminal}
        `),
    ids.length === 0
      ? none
      : read(sql`
          select distinct subject_id as id from presence_claims
          where subject_kind = 'task' and subject_id in ${[...subjects.keys()]}
            and cc_conversation_id is not null and cc_conversation_id <> ${request.conversationId}
            and last_refreshed_at >= ${new Date(Date.now() - CLAIM_FRESH_MS).toISOString()}
        `),
    ids.length === 0
      ? none
      : read(sql`
          select related_task_id as id, payload->>'prNumber' as number from system_events
          where event_type = 'changeset.created' and related_task_id in ${ids}
        `),
    read(sql`
      select id::text as id, short_id, title, question, parent_task_id,
        coalesce(filed_by_agent_id like ${conversation}, false)
          or ${anyOf(sql`short_id`, request.filedAskIds)}
          or ${anyOf(sql`id::text`, request.filedAskIds)} as mine
      from asks
      where state in ('detected', 'classified', 'routed', 'suspended')
        and ${sql.raw(PRINCIPAL_ASKS_SQL)}
        and (filed_by_agent_id like ${conversation}
          or ${anyOf(sql`short_id`, request.filedAskIds)}
          or ${anyOf(sql`id::text`, request.filedAskIds)}
          or ${anyOf(sql`parent_task_id`, ids)})
    `),
  ]);

  const openDependencies: Record<string, string[]> = {};
  for (const row of dependencies)
    (openDependencies[text(row["id"])] ??= []).push(text(row["needs"]));
  return {
    ok: true,
    facts: {
      tasks: tasks.map((row) => ({
        id: text(row["id"]),
        title: text(row["title"]),
        status: text(row["status"]),
        kind: text(row["kind"]),
        tags: text(row["tags"]),
      })),
      openDependencies,
      withOpenChildren: parents.map((row) => text(row["id"])),
      claimedElsewhere: claims.map((row) => subjects.get(text(row["id"])) ?? ""),
      pullRequests: Object.fromEntries(
        pullRequests.map((row) => [text(row["number"]), text(row["id"])])
      ),
      openAsks: asks.map((row) => ({
        id: text(row["id"]),
        shortId: text(row["short_id"]),
        title: text(row["title"]),
        question: text(row["question"]),
        taskId: text(row["parent_task_id"]) || null,
        mine: row["mine"] === true,
      })),
    },
  };
}

/** {@link readFacts} within {@link LOOKUP_DEADLINE_MS}; every failure becomes a value. */
export async function lookupOwnWork(
  request: OwnWorkRequest,
  readFactsFn: typeof readFacts = readFacts,
  deadlineMs: number = LOOKUP_DEADLINE_MS
): Promise<OwnWorkLookupResult> {
  const work = readFactsFn(request).catch(
    (err): OwnWorkLookupResult => ({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    })
  );
  const raced = await runWithDeadline(work, deadlineMs);
  return raced.timedOut
    ? { ok: false, error: `lookup took longer than ${deadlineMs} ms` }
    : raced.value;
}

// ---------------------------------------------------------------------------
// The store of earlier pushes
// ---------------------------------------------------------------------------

/** The four file calls the store needs, so that a test can hand it others. */
export interface StoreFs {
  readFileSync(path: string, encoding: "utf8"): string;
  appendFileSync(path: string, data: string): void;
  writeFileSync(path: string, data: string): void;
  mkdirSync(path: string, options: { recursive: true }): unknown;
}

export interface PushStore {
  /** Throws when the store exists and cannot be read. */
  read(): PushHistory;
  add(push: PushRecord): void;
  notePrincipal(ms: number): void;
}

/**
 * Earlier pushes and the principal's latest message, shared by all chats on this machine.
 *
 * `read` throws rather than reporting nothing: without its history a push could repeat without
 * end, so the caller must not push then. While the check only logs (`delivers` false), what it
 * would have pushed counts as pushed; once it delivers, only what it delivered does.
 */
export function filePushStore(
  delivers: boolean,
  dir: string = join(getMinskyStateDirWithOverride(), "turn-end-own-work"),
  fs: StoreFs = { readFileSync, appendFileSync, writeFileSync, mkdirSync }
): PushStore {
  const pushesPath = join(dir, "pushes.jsonl");
  const principalPath = join(dir, "last-principal-message");
  const readOrEmpty = (path: string): string => {
    try {
      return fs.readFileSync(path, "utf8");
    } catch (err) {
      if ((err as { code?: string }).code === "ENOENT") return "";
      throw err;
    }
  };
  return {
    read() {
      const pushes: PushRecord[] = [];
      for (const line of readOrEmpty(pushesPath).split("\n")) {
        if (!line) continue;
        try {
          const push = JSON.parse(line) as PushRecord & { delivered?: boolean };
          if (push.delivered || !delivers) pushes.push(push);
        } catch {
          // intentional-swallow: a line cut off by a crash is one lost push, not a broken store
          continue;
        }
      }
      const last = Number(readOrEmpty(principalPath));
      return { pushes, ...(last > 0 ? { lastPrincipalMs: last } : {}) };
    },
    add(push) {
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(pushesPath, `${JSON.stringify({ ...push, delivered: delivers })}\n`);
      const lines = readOrEmpty(pushesPath).split("\n").filter(Boolean);
      if (lines.length > MAX_STORED_PUSHES)
        fs.writeFileSync(pushesPath, `${lines.slice(-MAX_STORED_PUSHES / 2).join("\n")}\n`);
    },
    notePrincipal(ms) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(principalPath, String(ms));
    },
  };
}

// ---------------------------------------------------------------------------
// The guard
// ---------------------------------------------------------------------------

export interface OwnWorkDeps {
  lookup: OwnWorkLookup;
  store: PushStore;
  pushEnabled: boolean;
  entrypoint: string | undefined;
  nowMs: number;
  logEvaluation: (record: Record<string, unknown>, cwd: string) => void;
}

function defaultDeps(): OwnWorkDeps {
  return {
    lookup: lookupOwnWork,
    store: filePushStore(PUSH_ENABLED),
    pushEnabled: PUSH_ENABLED,
    entrypoint: process.env["CLAUDE_CODE_ENTRYPOINT"],
    nowMs: Date.now(),
    logEvaluation: (record, cwd) =>
      logEvaluationRecord(EVALUATION_LOG_NAME, record, { fallbackCwd: cwd }),
  };
}

const lengthOf = (value: unknown): number | null => (Array.isArray(value) ? value.length : null);

/** Guard-dispatcher entry point (GuardModule contract). */
export async function run(
  input: OwnWorkStopInput,
  ctx: Pick<DispatchContext, "transcriptLines">,
  overrides: Partial<OwnWorkDeps> = {}
): Promise<GuardOutcome | null> {
  const deps = { ...defaultDeps(), ...overrides };
  // A worker ends with SubagentStop, and a run without a person has nobody to wait for.
  if (input.agent_id || deps.entrypoint === "sdk-cli") return null;

  const started = Date.now();
  const lines = ctx.transcriptLines ?? [];
  let decision: OwnWorkDecision | undefined;
  let error: string | undefined;
  if (lines.length === 0) error = "no transcript";
  else {
    try {
      const { lookup, nowMs, store } = deps;
      const history = store.read();
      decision = await decideOwnWork({ input, lines, lookup, history, nowMs });
      if (decision.principalMs && decision.principalMs > (history.lastPrincipalMs ?? 0))
        store.notePrincipal(decision.principalMs);
      if (decision.outcome === "push") {
        // Stored before it is given: a push that cannot be counted could repeat without end.
        store.add({
          at: nowMs,
          conversationId: input.session_id,
          reasons: decision.reasons,
          taskIds: decision.tasks.map((task) => task.id),
          ...(decision.question ? { question: decision.question } : {}),
        });
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }

  const outcome = error === undefined && decision ? decision.outcome : "could-not-look";
  const record: Record<string, unknown> = {
    source: "live",
    channel: "stop",
    timestamp: new Date(deps.nowMs).toISOString(),
    session_id: input.session_id,
    stop_hook_active: input.stop_hook_active === true,
    outcome,
    pushed: outcome === "push" && deps.pushEnabled,
    reasons: decision?.reasons ?? [],
    ownWork: decision?.ownWork,
    asked: decision?.asked,
    detail: error ?? decision?.detail,
    starter: decision?.starter,
    taskIds: decision?.tasks.map((task) => task.id) ?? [],
    leftOut: decision?.leftOut,
    question: decision?.question ? clip(decision.question, 40, 300) : undefined,
    durationMs: Date.now() - started,
    entrypoint: deps.entrypoint,
    // Names and lengths only, never contents: they show what this version of the app sends.
    stopInput: {
      keys: Object.keys(input).sort(),
      backgroundTasks: lengthOf(input.background_tasks),
      sessionCrons: lengthOf(input.session_crons),
    },
  };
  deps.logEvaluation(record, input.cwd);
  if (outcome === "silent") return null;
  return {
    calibration: record,
    ...(outcome === "push" && deps.pushEnabled ? { additionalContext: decision?.text } : {}),
  };
}
