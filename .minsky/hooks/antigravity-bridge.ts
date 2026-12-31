#!/usr/bin/env bun
/**
 * Runs Minsky's checks in Google's Antigravity (desktop app and `agy`).
 *
 * `.agents/hooks.json` starts it through `.agents/minsky-hook.sh` for each event, with the event
 * as JSON on stdin. It translates the event into Claude Code's form, runs the scripts that
 * `.agents/minsky-hooks.json` names for it, and turns their answers into Antigravity's.
 *
 * Antigravity lets a call through when a hook fails, so a check that crashes or runs out of time
 * refuses that one call here and says which check it was. On every other event a fault is only
 * written to stderr, which Antigravity logs.
 *
 * Built-in modules only, here and in what it imports: it has to answer in a checkout whose
 * packages are not installed.
 *
 * @see docs/architecture/antigravity.md
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ChatCopy } from "./antigravity-transcript";

/** What Antigravity sends. Only the fields used here. */
export interface AntigravityEvent {
  hookEventName: string;
  conversationId?: string;
  /** The main chat's id. A helper agent has a `conversationId` of its own. */
  rootConversationId?: string;
  /** The chat's own record, in its short form or in full. */
  transcriptPath?: string;
  cwd?: string;
  /** A folder Antigravity keeps for the chat; its docs give `scratch/` in it to hooks. */
  artifactDirectoryPath?: string;
  /** The person's last message, on every event. */
  lastUserInput?: string;
  toolCall?: { id?: string; name: string; args?: Record<string, unknown> };
  result?: string;
  error?: string;
  terminationReason?: string;
  continuationActive?: boolean;
}

/** One line of `.agents/minsky-hooks.json`. */
export interface Check {
  event: string;
  /** Claude Code's matcher over Claude Code's tool names. Absent: every call. */
  matcher?: string;
  script: string;
  /** Seconds. */
  timeout: number;
  /** Its text keeps to a limit of its own and is not cut here. */
  uncut?: boolean;
  /** It reads the chat's own record. */
  chat?: boolean;
}

export interface CheckList {
  /** Folder of the scripts, relative to the list. */
  scripts: string;
  checks: Check[];
}

export interface ClaudeTool {
  name: string;
  input: Record<string, unknown>;
}

/** How one script ended. */
export interface Ending {
  /** `null` when it was stopped. */
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export interface Verdict {
  script: string;
  refusal?: string;
  /** The check wants the person to decide. */
  question?: string;
  /** Text for the model, without a refusal. */
  note?: string;
  /** The note is passed on in full. */
  uncut?: boolean;
  /** The turn ends here although another check wants it to go on. */
  ends?: boolean;
  /** The check did not run to its end. */
  fault?: string;
  /** Said to the person. Antigravity has no place for it, so it goes to the log. */
  message?: string;
}

export type RunCheck = (check: Check, payload: string) => Promise<Ending>;

/** Keeps a note given before a call until the call's result is there. */
export interface NoteStore {
  put(event: AntigravityEvent, text: string): void;
  take(event: AntigravityEvent): string | undefined;
}

export type Answer = Record<string, unknown>;

const PRE = "PreToolUse";
const POST = "PostToolUse";
const STOP = "Stop";
const SESSION_START = "SessionStart";
/** Before every model call. The only event on which a new message can be noticed. */
const BEFORE_MODEL = "PreInvocation";
const SUBAGENT_STOP = "SubagentStop";

/** The model ended its turn itself. Any other reason is an error, a limit or the person. */
const ENDED_BY_MODEL = "NO_TOOL_CALL";
const SCRATCH = "scratch";
const MAX_TEXT = 8000;
const MAX_DETAIL = 300;

/** What repairs a checkout in which the checks cannot run. These pass a fault, never a refusal. */
const REPAIR_COMMANDS = ["bun install", "bun run src/cli.ts compile"];

/** By whole characters, so that none is cut in half. */
const cut = (value: string, length: number): string => Array.from(value).slice(0, length).join("");

const text = (value: unknown): string => (typeof value === "string" ? value : "");

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/**
 * The absolute path a file tool will use. Antigravity takes a `file://` address as well and
 * decodes it, so `%2Eenv` in one names `.env`; in a plain path it stands for itself.
 * @throws for an address that names no local file
 */
function filePath(value: unknown, cwd: string): string {
  const path = text(value);
  if (path === "") return "";
  if (/^file:/i.test(path)) return fileURLToPath(path);
  return resolve(cwd, path.replace(/^~(?=\/|$)/, homedir()));
}

function mcpArguments(value: unknown): Record<string, unknown> {
  return record(typeof value === "string" ? JSON.parse(value || "{}") : value);
}

/** The call in Claude Code's names, or `undefined` for a tool no check looks at. */
export function claudeTool(
  name: string,
  args: Record<string, unknown>,
  cwd: string
): ClaudeTool | undefined {
  switch (name) {
    case "run_command":
      return { name: "Bash", input: { command: text(args.CommandLine) } };
    case "read_file":
      return { name: "Read", input: { file_path: filePath(args.Path, cwd) } };
    case "write_file":
      return {
        name: "Write",
        input: { file_path: filePath(args.Path, cwd), content: text(args.Content) },
      };
    case "edit_file":
      return {
        name: "Edit",
        input: {
          file_path: filePath(args.Path, cwd),
          old_string: text(args.Target),
          // Several changes in one call come as `Edits`. No check applies them; some read the text.
          new_string:
            typeof args.Replacement === "string"
              ? args.Replacement
              : JSON.stringify(args.Edits ?? ""),
        },
      };
    case "ask_question":
      return { name: "AskUserQuestion", input: args };
    case "invoke_subagent":
      return {
        name: "Agent",
        input: {
          prompt: text(args.Prompt),
          description: text(args.Role),
          subagent_type: text(args.TypeName),
        },
      };
    case "call_mcp_tool":
      return {
        name: `mcp__${text(args.ServerName)}__${text(args.ToolName).replace(/\./g, "_")}`,
        input: mcpArguments(args.Arguments),
      };
  }
  // A tool of a server whose tools are loaded at the start: `mcp_<server>_<tool>`.
  const eager = /^mcp_([^_]+)_(.+)$/.exec(name);
  return eager ? { name: `mcp__${eager[1]}__${eager[2]}`, input: args } : undefined;
}

/** The exit code of a shell command, which Antigravity states in the first line of its result. */
export function exitCode(result: string): number | undefined {
  const code = /^Command exited with code (-?\d+)/.exec(result)?.[1];
  return code === undefined ? undefined : Number(code);
}

/**
 * A result as the checks read it. Antigravity sends text: a server's answer as JSON, which they
 * parse themselves, and a command's outcome in the first line, which they would not see.
 */
function toolResponse({ toolCall, result = "", error }: AntigravityEvent): unknown {
  if (error) return { is_error: true, content: error };
  const code = exitCode(result);
  if (toolCall?.name !== "run_command" || code === undefined) return result;
  return { is_error: code !== 0, exit_code: code, content: result };
}

/** For the scripts that only run in Antigravity. Claude Code has no such field. */
function ownPlaces({ artifactDirectoryPath, transcriptPath }: AntigravityEvent) {
  return {
    ...(artifactDirectoryPath ? { scratch: join(artifactDirectoryPath, SCRATCH) } : {}),
    record: transcriptPath,
  };
}

/** The event as Claude Code would send it, or `undefined` when no check has a say in it. */
export function claudePayload(
  event: AntigravityEvent,
  projectDir: string
): Record<string, unknown> | undefined {
  const conversation = event.conversationId ?? "";
  const main = event.rootConversationId || conversation;
  const helper = conversation !== main;
  const cwd = event.cwd || projectDir;
  const common = {
    session_id: main,
    // Claude Code sets this on a helper's calls only, and some checks give a helper fewer rights.
    ...(helper ? { agent_id: conversation } : {}),
    cwd,
  };
  switch (event.hookEventName) {
    case SESSION_START:
      return helper ? undefined : { ...common, hook_event_name: SESSION_START, source: "startup" };
    case BEFORE_MODEL:
      // A helper agent's event carries the person's message too, and nobody wrote to the helper.
      return helper
        ? undefined
        : { ...common, hook_event_name: "UserPromptSubmit", prompt: event.lastUserInput };
    case STOP:
      // A chat the person cancelled must not be told to go on.
      if (event.terminationReason && event.terminationReason !== ENDED_BY_MODEL) return undefined;
      return {
        ...common,
        hook_event_name: helper ? SUBAGENT_STOP : STOP,
        stop_hook_active: event.continuationActive === true,
      };
    case PRE:
    case POST: {
      if (!event.toolCall) throw new Error(`${event.hookEventName} without a tool call`);
      const tool = claudeTool(event.toolCall.name, record(event.toolCall.args), cwd);
      if (!tool) return undefined;
      return {
        ...common,
        hook_event_name: event.hookEventName,
        tool_name: tool.name,
        tool_input: tool.input,
        tool_use_id: event.toolCall.id,
        ...(event.hookEventName === POST
          ? { tool_response: toolResponse(event), antigravity: ownPlaces(event) }
          : {}),
      };
    }
    default:
      return undefined;
  }
}

/** The checks for an event, each script once with the longest of its limits. */
export function checksFor(list: CheckList, event: string, tool?: string): Check[] {
  const found = new Map<string, Check>();
  for (const check of list.checks) {
    if (check.event !== event) continue;
    const { matcher } = check;
    const every = matcher === undefined || matcher === "" || matcher === "*";
    if (!every && (tool === undefined || !new RegExp(`^(?:${matcher})$`).test(tool))) continue;
    const known = found.get(check.script);
    if (!known || known.timeout < check.timeout) found.set(check.script, check);
  }
  return [...found.values()];
}

const lastLine = (value: string): string => cut(value.trim().split("\n").pop() ?? "", MAX_DETAIL);

/** What one script said, by Claude Code's rules for exit codes and output. */
export function readVerdict(check: Check, ending: Ending): Verdict {
  const { script } = check;
  if (ending.timedOut) {
    return { script, fault: `it did not finish within ${check.timeout} seconds` };
  }
  if (ending.code === 2)
    return { script, refusal: ending.stderr.trim() || `Refused by ${script}.` };
  if (ending.code !== 0) {
    const detail = lastLine(ending.stderr);
    return { script, fault: `it ended with code ${ending.code}${detail ? `: ${detail}` : ""}` };
  }
  const said = ending.stdout.trim();
  if (said === "") return { script };
  let parsed: unknown;
  try {
    parsed = JSON.parse(said);
  } catch {
    // intentional-swallow: Claude Code takes plain output as text for the model at chat start only.
    return check.event === SESSION_START ? { script, note: said } : { script };
  }
  const output = record(parsed);
  const specific = record(output.hookSpecificOutput);
  const reason =
    text(specific.permissionDecisionReason) || text(output.reason) || `Refused by ${script}.`;
  const refuses =
    output.decision === "block" ||
    output.decision === "deny" ||
    specific.permissionDecision === "deny";
  const note = text(specific.additionalContext);
  const message = text(output.systemMessage);
  return {
    script,
    ...(refuses ? { refusal: reason } : {}),
    ...(specific.permissionDecision === "ask" ? { question: reason } : {}),
    ...(note ? { note, uncut: check.uncut } : {}),
    ...(message ? { message } : {}),
    ...(output.continue === false ? { ends: true } : {}),
  };
}

const present = (values: (string | undefined)[]): string[] =>
  values.filter((value): value is string => value !== undefined && value !== "");

const joined = (parts: string[]): string => cut(parts.join("\n\n"), MAX_TEXT);

function faultText({ script, fault }: Verdict): string {
  return (
    `Minsky's check "${script}" could not run: ${fault}. This call was refused, because it was ` +
    `not checked. Try once more. If it fails again, run one of these by itself: ` +
    `${REPAIR_COMMANDS.map((command) => `\`${command}\``).join(" or ")}. Tell the user if that ` +
    `does not help.`
  );
}

function repairsCheckout({ toolCall }: AntigravityEvent): boolean {
  const command = text(toolCall?.args?.CommandLine).trim();
  return toolCall?.name === "run_command" && REPAIR_COMMANDS.includes(command);
}

function beforeCall(event: AntigravityEvent, verdicts: Verdict[], notes: NoteStore): Answer {
  const refusals = present(verdicts.map((v) => v.refusal));
  if (!repairsCheckout(event)) refusals.push(...verdicts.filter((v) => v.fault).map(faultText));
  if (refusals.length > 0) return { decision: "deny", reason: joined(refusals) };

  const questions = present(verdicts.map((v) => v.question));
  if (questions.length > 0) return { decision: "ask", reason: joined(questions) };

  // Antigravity has no place for a note on a call that goes through.
  const said = present(verdicts.map((v) => v.note));
  if (said.length > 0) notes.put(event, joined(said));
  return {};
}

function afterCall(event: AntigravityEvent, verdicts: Verdict[], notes: NoteStore): Answer {
  const texts = (uncut: boolean) =>
    verdicts.filter((v) => Boolean(v.uncut) === uncut).flatMap((v) => [v.note, v.refusal]);
  const said = present([joined(present([notes.take(event), ...texts(false)])), ...texts(true)]);
  // The answer replaces the tool's result, so without the result there is nothing to add to.
  if (said.length === 0 || (event.result === undefined && !event.error)) return {};
  return { overwriteResult: [event.result || event.error, ...said].join("\n\n") };
}

/** Antigravity's answer to the event. */
export function antigravityAnswer(
  event: AntigravityEvent,
  verdicts: Verdict[],
  notes: NoteStore
): Answer {
  switch (event.hookEventName) {
    case PRE:
      return beforeCall(event, verdicts, notes);
    case POST:
      return afterCall(event, verdicts, notes);
    case SESSION_START:
    case BEFORE_MODEL: {
      const said = present(verdicts.map((v) => v.note));
      return said.length > 0
        ? { injectSteps: said.map((note) => ({ systemMessage: { systemMessage: note } })) }
        : {};
    }
    case STOP: {
      // Claude Code goes on for a note as well. Here only once, so that no note can keep a chat busy.
      const said = event.continuationActive ? [] : verdicts.map((v) => v.note);
      const wanted = present([...verdicts.map((v) => v.refusal), ...said]);
      if (wanted.length === 0 || verdicts.some((v) => v.ends)) return {};
      return { decision: "continue", reason: joined(wanted) };
    }
    default:
      return {};
  }
}

export interface BridgeDeps {
  run: RunCheck;
  notes: NoteStore;
  /** The chat's record in Claude Code's form. `undefined`, with a report, if it cannot be read. */
  openChat: (event: AntigravityEvent) => Promise<ChatCopy | undefined>;
  /** A line for the log: a fault that does not change the answer, or a check's word to the person. */
  report: (line: string) => void;
  /** Whether the person has written since this was last asked for the chat. */
  isNewMessage: (event: AntigravityEvent) => Promise<boolean>;
}

export async function handleEvent(
  event: AntigravityEvent,
  list: CheckList,
  projectDir: string,
  deps: BridgeDeps
): Promise<Answer> {
  const payload = claudePayload(event, projectDir);
  if (!payload) return {};
  if (event.hookEventName === BEFORE_MODEL && !(await deps.isNewMessage(event))) return {};
  const tool = payload.tool_name as string | undefined;
  const checks = checksFor(list, String(payload.hook_event_name), tool);
  const chat = checks.some((check) => check.chat) ? await deps.openChat(event) : undefined;
  try {
    const input = JSON.stringify(payload);
    const withChat = JSON.stringify({ ...payload, ...chatFields(event, chat) });
    const verdicts = await Promise.all(
      checks.map(async (check) =>
        readVerdict(check, await deps.run(check, check.chat ? withChat : input))
      )
    );
    for (const { script, fault, message } of verdicts) {
      for (const line of present([fault, message])) deps.report(`${script}: ${line}`);
    }
    return antigravityAnswer(event, verdicts, deps.notes);
  } finally {
    chat?.remove();
  }
}

function chatFields(event: AntigravityEvent, chat?: ChatCopy): Record<string, unknown> {
  if (!chat) return {};
  const closing = event.hookEventName === STOP ? chat.closing : undefined;
  return {
    transcript_path: chat.path,
    ...(closing === undefined ? {} : { last_assistant_message: closing }),
  };
}

/**
 * Opens the chat's record. Whatever goes wrong with that is reported and stops nothing: the checks
 * then run without it. A signal that ends this program removes the copy as well.
 */
function chatOpener(cwd: string, report: (line: string) => void): BridgeDeps["openChat"] {
  return async (event) => {
    try {
      // Loaded here and not at the top: if it or what it imports is missing or broken, the other
      // checks still have to run, and a translator that does not load refuses every call.
      const { copyChat } = await import("./antigravity-transcript");
      const call = (name: string, args: Record<string, unknown>) => claudeTool(name, args, cwd);
      // Before the copy is made: a signal that comes meanwhile is handled when it is there.
      for (const signal of ["SIGALRM", "SIGTERM", "SIGINT"] as const) {
        process.once(signal, () => {
          chat?.remove();
          process.exit(1);
        });
      }
      const chat = copyChat(event, { call, exitCode }, report);
      return chat;
    } catch (error) {
      report(`the chat's record: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  };
}

/** Runs a script in a process group of its own, so that stopping it also stops what it started. */
export function processRunner(scriptsDir: string, cwd: string, projectDir: string): RunCheck {
  const env = {
    ...process.env,
    // Scripts find the project and their own time limit through it, as under Claude Code.
    CLAUDE_PROJECT_DIR: projectDir,
    // For what the scripts start. An app opened from the Dock has a short path.
    PATH: [process.env.PATH, dirname(process.execPath), "/opt/homebrew/bin", "/usr/local/bin"]
      .filter(Boolean)
      .join(delimiter),
  };
  return async (check, payload) => {
    const options = {
      cwd,
      env,
      stdin: new Blob([payload]),
      stdout: "pipe",
      stderr: "pipe",
      // A process group of its own. Bun has it; the installed Bun types do not name it.
      detached: true,
    } as const;
    const child = Bun.spawn([process.execPath, join(scriptsDir, `${check.script}.ts`)], options);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // intentional-swallow: it ended in this moment.
      }
    }, check.timeout * 1000);
    try {
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { code: timedOut ? null : code, stdout, stderr, timedOut };
    } finally {
      clearTimeout(timer);
    }
  };
}

/** Notes as files in the chat's own scratch folder, one per call. */
export const fileNotes: NoteStore = {
  put(event, note) {
    const file = noteFile(event);
    if (!file) return;
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, note);
    } catch (error) {
      console.error(`Minsky note not kept: ${error instanceof Error ? error.message : error}`);
    }
  },
  take(event) {
    const file = noteFile(event);
    if (!file || !existsSync(file)) return undefined;
    try {
      const note = String(readFileSync(file, "utf-8"));
      rmSync(file, { force: true });
      return note;
    } catch (error) {
      console.error(`Minsky note not read: ${error instanceof Error ? error.message : error}`);
      return undefined;
    }
  },
};

function noteFile(event: AntigravityEvent): string | undefined {
  const id = event.toolCall?.id?.replace(/[^\w-]/g, "_");
  if (!id || !event.artifactDirectoryPath) return undefined;
  return join(event.artifactDirectoryPath, SCRATCH, "minsky-notes", `${id}.txt`);
}

async function main(eventName: string, listPath: string): Promise<Answer> {
  let event: AntigravityEvent | undefined;
  try {
    event = (await Bun.stdin.json()) as AntigravityEvent;
    const list = JSON.parse(String(readFileSync(listPath, "utf-8"))) as CheckList;
    const projectDir = dirname(dirname(resolve(listPath)));
    const cwd = event.cwd && existsSync(event.cwd) ? event.cwd : projectDir;
    const report = (line: string) => console.error(`Minsky check ${line}`);
    return await handleEvent(event, list, projectDir, {
      run: processRunner(resolve(dirname(listPath), list.scripts), cwd, projectDir),
      notes: fileNotes,
      openChat: chatOpener(cwd, report),
      report,
      isNewMessage: async (chatEvent) => {
        // Loaded here for the same reason as the chat's record.
        const { isNewMessage } = await import("./antigravity-new-message");
        return isNewMessage(chatEvent);
      },
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`Minsky checks failed: ${reason}`);
    if (eventName !== PRE || (event && repairsCheckout(event))) return {};
    return {
      decision: "deny",
      reason: `Minsky could not check this call: ${cut(reason, MAX_DETAIL)}. The call was refused. Tell the user if it happens again.`,
    };
  }
}

if (import.meta.main) {
  const answer = await main(process.argv[2] ?? "", process.argv[3] ?? "");
  process.stdout.write(`${JSON.stringify(answer)}\n`);
}
