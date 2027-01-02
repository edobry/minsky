#!/usr/bin/env bun
// The composing step (mt#6182): tell the agent when its closing message is to be
// composed with `principal.compose`, and log at the end of the turn whether it was.
//
// One module on three events, all registered in `.claude/settings.json`:
//
//   - UserPromptSubmit: a new turn. Stores who started it and sets the count to 0.
//     A timer's prompt reads like a typed one, so the note and the end-of-turn
//     check also read the stored chat's `turnOrigin`.
//   - PreToolUse, every tool: counts the call. At the 15th call of a turn Eugene
//     started, with nothing composed yet, the agent gets one note.
//   - Stop: logs composed, changed, missed or failed. It writes nothing to
//     stdout, so it can neither block the turn nor send the agent back.
//
// ## Why not the dispatcher
//
// The count needs every tool call, and the PreToolUse dispatcher only starts for
// the tools some guard is registered on. A match-all dispatcher entry would run
// every guard twice on those tools. The other two events sit in the same module
// so that one state file and one off switch cover all three.
//
// ## Fast on every call
//
// A tool call appends one character to a file of a few hundred bytes and reads
// that file. Tool calls sent together run this hook at the same time, so the
// count is the number of appended marks, not a number that is read and written
// back, and the note is claimed by creating a marker file exclusively. A tool call
// reads the transcript in full once, when the note is due. A turn whose note was
// withheld then reads only the bytes added since, until the note is given. After
// that no tool call reads it. The end of a turn that was due, or that composed,
// reads it in full.
//
// Off: `MINSKY_HOOK_OVERRIDE=compose-step` (or `all`), read here.
//
// @see docs/architecture/hooks/compose-step.md

import {
  appendFileSync,
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isCloudMessageText } from "../../packages/domain/src/session/cloud/join-message";
import {
  splitOutsideQuotes,
  stripEnvVarAssignments,
  stripSurroundingQuotes,
} from "./command-shape";
import {
  classifyPrompt,
  incoming,
  parseLines,
  textOf,
  type Line,
  type Starter,
} from "./inject-turn-starter";

const GUARD_NAME = "compose-step";

/** A turn with fewer tool calls than this is an ordinary exchange. */
export const MIN_CALLS = 15;

export type ClosingOutcome = "composed" | "changed" | "missed" | "failed";

/** The fields of the hook input this module reads, over all three events. */
export interface ComposeStepInput {
  hook_event_name?: string;
  session_id?: string;
  agent_id?: string;
  prompt?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  transcript_path?: string;
  stop_hook_active?: boolean;
  last_assistant_message?: string;
}

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

export interface TurnState {
  starter: Starter;
  /** When the turn's prompt was submitted, or null when the state file does not say. */
  startedAt: number | null;
  /** Tool calls since the message that started the turn. */
  calls: number;
  /** How many of them were a compose call. */
  composeCalls: number;
  /** The turn already had a closing message. */
  closed: boolean;
  /**
   * Set when the note was withheld because no person started the turn: the byte of the stored
   * chat up to which it holds no message of Eugene's.
   */
  withheldTo: number | null;
  /** The turn was given its note. */
  noted: boolean;
}

export interface DueInput extends TurnState {
  /** The call comes from a worker (`agent_id` is set). */
  worker: boolean;
  /** A run without a person (`CLAUDE_CODE_ENTRYPOINT=sdk-cli`). */
  headless: boolean;
}

/** Whether this turn's closing message is to be composed. */
export function isComposeDue(input: DueInput): boolean {
  if (input.worker || input.headless) return false;
  if (input.starter !== "eugene") return false;
  if (input.closed || input.composeCalls > 0) return false;
  return input.calls >= MIN_CALLS;
}

const MARK_CALL = "c";
const MARK_COMPOSE = "k";
const MARK_CLOSED = "s";
const MARK_NOTED = "n";
/** Followed by the byte of the stored chat that has been looked at. */
const MARK_WITHHELD = "w";

/** The state file: one JSON line for the start of the turn, then one mark per line. */
export function parseTurnState(raw: string | null): TurnState | null {
  if (!raw) return null;
  const [head, ...marks] = raw.split("\n");
  let starter: unknown;
  let at: unknown;
  try {
    ({ starter, at } = JSON.parse(head ?? "") as { starter?: unknown; at?: unknown });
  } catch {
    // intentional-swallow: an unreadable state file means no decision, so no note
    return null;
  }
  if (starter !== "eugene" && starter !== "machine" && starter !== "unknown") return null;
  const count = (mark: string): number => marks.filter((m) => m === mark).length;
  const composeCalls = count(MARK_COMPOSE);
  return {
    starter,
    startedAt: typeof at === "number" ? at : null,
    calls: count(MARK_CALL) + composeCalls,
    composeCalls,
    closed: count(MARK_CLOSED) > 0,
    withheldTo: marks.reduce<number | null>(
      (to, m) => (m.startsWith(MARK_WITHHELD) ? Math.max(to ?? 0, Number(m.slice(1)) || 0) : to),
      null
    ),
    noted: count(MARK_NOTED) > 0,
  };
}

const COMPOSE_TOOL = /^mcp__.+__principal[._]compose$/;

/** `;`, `&`, `|` and a line break end a command, outside quotes. `&&` and `||` are two of them. */
const endsCommand = (ch: string): number => (";&|\n".includes(ch) ? 1 : 0);
const isSpace = (ch: string): number => (/\s/.test(ch) ? 1 : 0);

/**
 * Whether a shell text RUNS `minsky principal compose`. The words inside a quoted argument (a
 * search, a commit message) are not a run, and neither is a call for the help text.
 */
export function isComposeCommand(command: string): boolean {
  for (const part of splitOutsideQuotes(command, endsCommand)) {
    const words = stripEnvVarAssignments(splitOutsideQuotes(part, isSpace).filter(Boolean));
    const program = stripSurroundingQuotes(words[0] ?? "");
    if (program.split("/").at(-1) !== "minsky") continue;
    if (words[1] !== "principal" || words[2] !== "compose") continue;
    const args = words.slice(3);
    const end = args.indexOf("--");
    const options = end < 0 ? args : args.slice(0, end);
    if (!options.includes("--help") && !options.includes("-h")) return true;
  }
  return false;
}

/** A call of the tool, or a run of `minsky principal compose` in a shell. */
export function isComposeCall(toolName: string, toolInput?: Record<string, unknown>): boolean {
  if (COMPOSE_TOOL.test(toolName)) return true;
  const command = toolInput?.["command"];
  return typeof command === "string" && isComposeCommand(command);
}

// ---------------------------------------------------------------------------
// The note
// ---------------------------------------------------------------------------

export function formatNote(calls: number): string {
  return (
    `[${GUARD_NAME}] This turn has made ${calls} tool calls since Eugene's message, so its ` +
    "closing message is to be composed.\n\n" +
    "Before your final message, write the sheet and call the Minsky tool `principal_compose` " +
    "with it. Post the returned `message` unchanged, as your only closing message. No such " +
    "tool in this chat: run `minsky principal compose --json --true-now=… --decisions=… " +
    '--needed=… --problems=… --words=… --last-messages=… -- "<asked>"`.\n\n' +
    "Do not compose if Eugene asked a direct question that needs a direct answer, or if you " +
    "go on working in this same turn. A message that ends your turn while workers or " +
    "background jobs still run is a closing message: compose it. If the answer says it was " +
    "not composed, post your own message."
  );
}

// ---------------------------------------------------------------------------
// The check at the end of the turn
// ---------------------------------------------------------------------------

function findComposed(value: unknown, depth: number): string | null {
  if (!value || typeof value !== "object" || depth > 3) return null;
  const record = value as Record<string, unknown>;
  if (record["composed"] === true && typeof record["message"] === "string") {
    return record["message"];
  }
  for (const inner of Object.values(record)) {
    const found = findComposed(inner, depth + 1);
    if (found !== null) return found;
  }
  return null;
}

/** The composed message in a tool result, or null when the result holds none. */
export function extractComposedMessage(resultText: string): string | null {
  const start = resultText.indexOf("{");
  const end = resultText.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return findComposed(JSON.parse(resultText.slice(start, end + 1)), 0);
  } catch {
    // intentional-swallow: an error text is not JSON, and that is a failed call
    return null;
  }
}

const squash = (text: string): string => text.replace(/\s+/g, " ").trim();

/** A line of a result that says the call returned no message. */
const REFUSED_LINE = /^\s*"?composed"?\s*:\s*false\b|^\s*(?:"error"\s*:\s*")?Not composed \(/m;
/** A line of a printed result that says it did. `true` alone is `jq -r .composed`. */
const COMPOSED_LINE = /^\s*"?composed"?\s*:\s*true\b|^true$/m;
/** A shorter text found in a result says nothing about where it came from. */
const MIN_FOUND_TEXT = 40;

/** The `message` value of a key and value listing, up to the next key. */
const LISTED_MESSAGE =
  /^message: ([\s\S]*?)(?=\n(?:composed|inputTokens|model|outputTokens|seconds|success): |$(?![\s\S]))/m;
/** The `message` string of a JSON answer, also when the JSON around it is cut off. */
const JSON_MESSAGE = /"message"\s*:\s*("(?:[^"\\]|\\.)*")/;

/** The texts in a printed result that can be a whole message. */
function wholeMessages(result: string): string[] {
  const found = [result];
  const listed = LISTED_MESSAGE.exec(result)?.[1];
  if (listed !== undefined) found.push(listed);
  const quoted = JSON_MESSAGE.exec(result)?.[1];
  if (quoted !== undefined) {
    try {
      found.push(String(JSON.parse(quoted)));
    } catch {
      // intentional-swallow: a broken escape means this is not the JSON answer
    }
  }
  return found;
}

/**
 * What one compose result says about the closing message. A shell run can print the answer in
 * any shape (key and value lines, a filtered or cut-off JSON), so when no JSON parses the
 * closing message is looked for in the printed text.
 */
function outcomeOfResult(closingText: string, result: string): ClosingOutcome {
  const parsed = extractComposedMessage(result);
  if (parsed !== null) return squash(parsed) === squash(closingText) ? "composed" : "changed";
  if (REFUSED_LINE.test(result)) return "failed";
  // A cut-off JSON still holds its line breaks and quotes as escapes.
  const printed = [result, result.replace(/\\n/g, "\n").replace(/\\"/g, '"')].map(squash);
  const shows = (text: string): boolean =>
    text.length >= MIN_FOUND_TEXT && printed.some((p) => p.includes(text));
  const closing = squash(closingText);
  // A short message counts only as the whole printed text or the whole `message` value.
  const isWhole = closing !== "" && wholeMessages(result).some((m) => squash(m) === closing);
  if (isWhole || shows(closing)) return "composed";
  if (COMPOSED_LINE.test(result)) return "changed";
  const kept = closingText.split("\n").some((line) => shows(squash(line)));
  return kept ? "changed" : "failed";
}

/**
 * `composeResults`: the result text of each compose call found in the stored chat, in order.
 * `composeCalls`: how many compose calls the hook itself counted in this turn. A turn that
 * called the tool is never a miss, also when the stored chat does not show the call.
 */
export function classifyClosing(
  closingText: string,
  composeResults: string[],
  composeCalls = composeResults.length
): ClosingOutcome {
  if (composeResults.length === 0) return composeCalls > 0 ? "failed" : "missed";
  const outcomes = composeResults.map((result) => outcomeOfResult(closingText, result));
  return outcomes.filter((outcome) => outcome !== "failed").at(-1) ?? "failed";
}

interface Block {
  type?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: unknown;
}

/**
 * The result texts of the compose calls of the turn that started at `sinceMs`.
 *
 * The turn starts where the hook's own count starts: at the submitted prompt. A message that
 * arrives while the agent works (a queued message, a notice from a background job) does not
 * start a new turn, so the place is found by time and not by the last incoming message.
 */
export function composeResultsSince(rawTranscript: string, sinceMs: number): string[] {
  const lines = parseLines(rawTranscript);
  const from = lines.findIndex((line) => Date.parse(line.timestamp ?? "") >= sinceMs);
  if (from < 0) return [];
  const callIds: string[] = [];
  const results = new Map<string, string>();
  for (const line of lines.slice(from)) {
    const content = line.message?.content;
    if (line.isSidechain === true || !Array.isArray(content)) continue;
    for (const block of content as Array<Block | null>) {
      if (block?.type === "tool_use" && block.id && isComposeCall(block.name ?? "", block.input)) {
        callIds.push(block.id);
      }
      if (block?.type === "tool_result" && block.tool_use_id) {
        const body = block.content;
        results.set(block.tool_use_id, typeof body === "string" ? body : textOf(body));
      }
    }
  }
  return callIds.map((id) => results.get(id) ?? "");
}

/**
 * Values of a stored prompt line's `turnOrigin` that mean no person started the turn. A timer's
 * prompt has no envelope, so its text reads like a typed one and only this field tells.
 */
const MACHINE_ORIGINS = new Set([
  "scheduled",
  "peer",
  "task_notification",
  "system",
  "auto_continuation",
]);

interface OriginLine {
  turnOrigin?: unknown;
  isCompactSummary?: boolean;
}

/** The `turnOrigin` of a line that starts a turn no person started, else null. */
export function machineOriginOf(line: Line): string | null {
  const { turnOrigin, isCompactSummary } = line as Line & OriginLine;
  // A compaction summary carries an origin of its own, which is not the turn's.
  if (line.type !== "user" || line.isSidechain === true || isCompactSummary) return null;
  return typeof turnOrigin === "string" && MACHINE_ORIGINS.has(turnOrigin) ? turnOrigin : null;
}

/** A message Eugene sent: typed, or queued while the agent worked. */
function isFromEugene(line: Line): boolean {
  return !(line as Line & OriginLine).isCompactSummary && incoming(line)?.origin === "human";
}

/** The harness stores a turn's prompt line a little before the prompt hook runs. */
const PROMPT_LINE_LEAD_MS = 60_000;

/**
 * Who started the turn that began at `startedAt`, when the stored chat says it was no person:
 * the last prompt line with a `turnOrigin`, unless a message of Eugene's came after it.
 */
export function machineTurnOrigin(
  rawTranscript: string,
  startedAt: number | null = null
): string | null {
  const since = startedAt === null ? null : startedAt - PROMPT_LINE_LEAD_MS;
  let origin: string | null = null;
  for (const line of parseLines(rawTranscript)) {
    const { turnOrigin, isCompactSummary } = line as Line & OriginLine;
    if (line.isSidechain === true || isCompactSummary) continue;
    if (since !== null && !(Date.parse(line.timestamp ?? "") >= since)) continue;
    if (isFromEugene(line)) origin = null;
    else if (line.type === "user" && typeof turnOrigin === "string") {
      origin = machineOriginOf(line);
    }
  }
  return origin;
}

/** The byte after the last whole line of a text that starts at `fromByte`. */
const wholeLinesEnd = (text: string, fromByte: number): number =>
  fromByte + Buffer.from(text).lastIndexOf("\n") + 1;

// ---------------------------------------------------------------------------
// State and log on disk
// ---------------------------------------------------------------------------

export interface ComposeStepIo {
  /** The state file's text, or null when there is none. */
  readTurn(conversationId: string): string | null;
  /** Start a new turn: replaces the state file and frees the note. */
  startTurn(conversationId: string, head: string): void;
  appendMark(conversationId: string, mark: string): void;
  /** True for exactly one caller per turn. */
  claimNote(conversationId: string): boolean;
  /** The chat from `fromByte` on. THROWS when it cannot be read. */
  readTranscript(path: string, fromByte?: number): string;
  appendLog(record: Record<string, unknown>): void;
}

export interface ComposeStepDeps {
  io: ComposeStepIo;
  now: () => number;
  env: NodeJS.ProcessEnv;
}

function stateRoot(): string {
  return process.env["MINSKY_STATE_DIR"] ?? join(homedir(), ".local", "state", "minsky");
}

const turnsDir = (): string => join(stateRoot(), "compose-step");
const turnPath = (id: string): string => join(turnsDir(), `${id}.turn`);
const notedPath = (id: string): string => join(turnsDir(), `${id}.noted`);

/** Above this many files the state directory is swept at the start of a turn. */
const SWEEP_ABOVE = 600;
const SWEEP_OLDER_THAN_MS = 7 * 24 * 3_600_000;

function sweep(nowMs: number): void {
  const names = readdirSync(turnsDir());
  if (names.length <= SWEEP_ABOVE) return;
  for (const name of names) {
    const path = join(turnsDir(), name);
    if (nowMs - statSync(path).mtimeMs > SWEEP_OLDER_THAN_MS) unlinkSync(path);
  }
}

export const realIo: ComposeStepIo = {
  readTurn(id) {
    try {
      return readFileSync(turnPath(id), "utf8");
    } catch {
      // intentional-swallow: no file means the turn's start was not seen, so no note
      return null;
    }
  },
  startTurn(id, head) {
    mkdirSync(turnsDir(), { recursive: true });
    writeFileSync(turnPath(id), `${head}\n`);
    try {
      unlinkSync(notedPath(id));
    } catch {
      // intentional-swallow: the last turn had no note
    }
    sweep(Date.now());
  },
  appendMark: (id, mark) => appendFileSync(turnPath(id), `${mark}\n`),
  claimNote(id) {
    try {
      writeFileSync(notedPath(id), "", { flag: "wx" });
      return true;
    } catch {
      // intentional-swallow: the file exists, so a call at the same time has the note
      return false;
    }
  },
  readTranscript(path, fromByte = 0) {
    if (fromByte === 0) return readFileSync(path, "utf8");
    const file = openSync(path, "r");
    try {
      const buffer = Buffer.alloc(Math.max(0, fstatSync(file).size - fromByte));
      const read = readSync(file, buffer, 0, buffer.length, fromByte);
      return buffer.toString("utf8", 0, read);
    } finally {
      closeSync(file);
    }
  },
  appendLog(record) {
    mkdirSync(stateRoot(), { recursive: true });
    appendFileSync(join(stateRoot(), "compose-step-log.jsonl"), `${JSON.stringify(record)}\n`);
  },
};

// ---------------------------------------------------------------------------
// The hook
// ---------------------------------------------------------------------------

function switchedOff(env: NodeJS.ProcessEnv): boolean {
  const tokens = (env["MINSKY_HOOK_OVERRIDE"] ?? "").split(",").map((t) => t.trim().toLowerCase());
  return tokens.includes(GUARD_NAME) || tokens.includes("all");
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,100}$/;

/** Returns the note for the agent, or null. Only a PreToolUse call can return one. */
export function run(
  input: ComposeStepInput,
  deps: ComposeStepDeps = { io: realIo, now: Date.now, env: process.env }
): string | null {
  const { io, env } = deps;
  const id = input.session_id;
  // A worker's calls are not the chat's, and a run without a person has no reader.
  if (input.agent_id || env["CLAUDE_CODE_ENTRYPOINT"] === "sdk-cli") return null;
  if (!id || !SAFE_ID.test(id) || switchedOff(env)) return null;

  const log = (event: string, fields: Record<string, unknown>): void =>
    io.appendLog({
      timestamp: new Date(deps.now()).toISOString(),
      event,
      conversationId: id,
      ...fields,
    });

  if (input.hook_event_name === "UserPromptSubmit") {
    // Another hook blocks a message for the cloud machine, so no turn starts and none
    // of it is read here.
    const forTheMachine =
      env["CLAUDE_CODE_REMOTE"] === "true" && isCloudMessageText(input.prompt ?? "");
    if (input.prompt && !forTheMachine) {
      io.startTurn(id, JSON.stringify({ starter: classifyPrompt(input.prompt), at: deps.now() }));
    }
    return null;
  }

  if (input.hook_event_name === "PreToolUse") {
    if (io.readTurn(id) === null) return null;
    const composing = isComposeCall(input.tool_name ?? "", input.tool_input);
    io.appendMark(id, composing ? MARK_COMPOSE : MARK_CALL);
    const state = parseTurnState(io.readTurn(id));
    // Once the note is given, a later call has nothing to decide and reads no chat.
    if (!state || state.noted || !isComposeDue({ ...state, worker: false, headless: false })) {
      return null;
    }
    if (input.transcript_path) {
      try {
        const from = state.withheldTo ?? 0;
        const raw = io.readTranscript(input.transcript_path, from);
        if (state.withheldTo === null) {
          const turnOrigin = machineTurnOrigin(raw, state.startedAt);
          if (turnOrigin !== null) {
            io.appendMark(id, `${MARK_WITHHELD}${wholeLinesEnd(raw, from)}`);
            log("no-note", { calls: state.calls, turnOrigin });
            return null;
          }
        } else if (!parseLines(raw).some(isFromEugene)) {
          const end = wholeLinesEnd(raw, from);
          if (end > from) io.appendMark(id, `${MARK_WITHHELD}${end}`);
          return null;
        }
      } catch (error) {
        // A withheld turn stays withheld. Otherwise the prompt's own classification stands.
        // Either way the log says the chat was not read.
        log("transcript-unreadable", {
          error: error instanceof Error ? error.message : String(error),
        });
        if (state.withheldTo !== null) return null;
      }
    }
    if (!io.claimNote(id)) return null;
    io.appendMark(id, MARK_NOTED);
    log("note", { calls: state.calls });
    return formatNote(state.calls);
  }

  if (input.hook_event_name === "Stop") {
    // This hook never sends the agent back, so `stop_hook_active` means another Stop hook did.
    // What follows is then a new closing message, and it is checked again; the last `closing`
    // line of a turn is the one that counts.
    const sentBack = input.stop_hook_active === true;
    const state = parseTurnState(io.readTurn(id));
    if (!state || (state.closed && !sentBack)) return null;
    if (!state.closed) io.appendMark(id, MARK_CLOSED);
    let reached = state.starter === "eugene" && state.calls >= MIN_CALLS;
    if (!reached && state.composeCalls === 0) return null;
    let results: string[];
    try {
      if (!input.transcript_path) throw new Error("the hook input has no transcript_path");
      const raw = io.readTranscript(input.transcript_path);
      results = composeResultsSince(raw, state.startedAt ?? Number.POSITIVE_INFINITY);
      // A withheld turn that never got its note cannot have missed it.
      reached &&=
        (state.withheldTo === null || state.noted) &&
        machineTurnOrigin(raw, state.startedAt) === null;
    } catch (error) {
      log("transcript-unreadable", {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
    if (!reached && state.composeCalls === 0) return null;
    log("closing", {
      outcome: classifyClosing(input.last_assistant_message ?? "", results, state.composeCalls),
      calls: state.calls,
      composeCalls: state.composeCalls,
      resultsRead: results.length,
      reached,
      ...(sentBack ? { afterSendBack: true } : {}),
    });
  }
  return null;
}

if (import.meta.main) {
  try {
    const input = (await Bun.stdin.json()) as ComposeStepInput;
    const note = run(input);
    if (note !== null) {
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: note },
        })
      );
    }
  } catch (error) {
    // Never in the way of a tool call or of the end of a turn.
    process.stderr.write(
      `[${GUARD_NAME}] warn: ${error instanceof Error ? error.message : String(error)}\n`
    );
  }
  process.exit(0);
}
