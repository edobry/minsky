/**
 * Guard against commands that raise the ChatGPT app (mt#7068).
 *
 * `open -g codex://threads/<id>` asks for the background, but the app brings
 * itself forward when it receives the address: measured on the operator's Mac,
 * it held the keyboard 0.07 seconds after the command. So no flag makes the
 * command safe, and the guard refuses the command itself.
 *
 * Refused: `open` with an address or the name, id or path of the app, and
 * `osascript` that activates, launches or opens it.
 *
 * The variable in the refusal is read from the environment the harness was
 * started with, so a chat cannot set it for itself (ADR-028 D8).
 *
 * It reads the command text only. What it does not catch is listed in
 * `docs/architecture/hooks/block-codex-app-open.md`.
 */

import { posix } from "node:path";
import {
  commandText,
  invocations,
  payloadsOf,
  substitutions,
  type Invocation,
} from "./block-live-cluster-deletion";
import { withoutComments } from "./block-secret-file-read";
import type { DispatchContext, GuardOutcome } from "./registry";
import type { ToolHookInput } from "./types";

const GUARD_NAME = "block-codex-app-open";

/** How deep `sh -c 'sh -c …'` and `eval` are followed. */
const MAX_NESTING = 4;

/** The app registers `codex:`. The other form is refused in case it is added. */
const APP_ADDRESS = /^(?:codex|chatgpt):/i;
const ADDRESS_ANYWHERE = /(?:codex|chatgpt):\/\//i;

/** The app's name, with or without its ending, or its id. `CodexBar` is another program. */
const APP_NAME = /^(?:chatgpt|codex)(?:\.app)?$/i;
const APP_ID = /^com\.openai\.codex$/i;
/** The bundle at the end of a path. AppleScript also writes a path with colons. */
const APP_PATH = /(?:^|[/:])(?:chatgpt|codex)\.app$/i;

/** The local path a word names, in its plain form, or `null` for an address on the web. */
function localPath(word: string): string | null {
  const file = /^file:(?:\/\/[^/]*)?(\/.*)$/i.exec(word)?.[1];
  if (file === undefined && /^[a-z][a-z0-9+.-]*:\/\//i.test(word)) return null;
  return posix.normalize((file ?? word).replace(/%2e/gi, ".")).replace(/\/+$/, "");
}

function isAppPath(word: string): boolean {
  return APP_PATH.test(localPath(word) ?? "");
}

function namesApp(value: string): boolean {
  return APP_NAME.test(value) || APP_ID.test(value) || isAppPath(value);
}

/** Options of `open` that take a value, from its manual page. */
const OPEN_VALUE_LETTERS = "absuio";
const OPEN_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "--env",
  "--stdin",
  "--stdout",
  "--stderr",
  "--arch",
]);

/** Whether `open`, given these arguments, raises the app. */
function openRaisesApp(args: readonly string[]): boolean {
  let raises = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    // What follows belongs to the program that is started.
    if (arg === "--args") break;
    if (arg === "--reveal") return false;
    if (arg.startsWith("--")) {
      if (OPEN_VALUE_OPTIONS.has(arg)) i++;
      continue;
    }
    if (!/^-./.test(arg)) {
      raises ||= APP_ADDRESS.test(arg) || isAppPath(arg);
      continue;
    }
    // Joined letters: `-ga name` and `-aname` both give `-a` its value.
    for (let at = 1; at < arg.length; at++) {
      const letter = arg.charAt(at);
      // `-R` shows a file in Finder and starts nothing.
      if (letter === "R") return false;
      if (!OPEN_VALUE_LETTERS.includes(letter)) continue;
      const value = arg.slice(at + 1) || (args[++i] ?? "");
      if (letter === "a" || letter === "b") raises ||= namesApp(value);
      if (letter === "u") raises ||= APP_ADDRESS.test(value);
      break;
    }
  }
  return raises;
}

/** Stand-ins for what a script names, so that the words inside its strings are not read. */
const THE_APP = " \uE001 ";
const OTHER_APP = " \uE002 ";
const THE_ADDRESS = " \uE003 ";

const RAISING_VERB =
  /\b(?:activate|launch|reopen|open)\b|\bfrontmost\b.*(?:\bto\s+true\b|=\s*true\b)/i;
const OPENED_ADDRESS = new RegExp(`\\bopen\\s*location\\b[\\s(]*${THE_ADDRESS.trim()}`, "i");

/**
 * The statements of a script. The apps it names become stand-ins, every other
 * string becomes empty, and comments go.
 */
function statementsOf(script: string): string[] {
  const reference = /\b(?:application|app|process)\b\s*(?:id\s*)?\(?\s*(["'])(.*?)\1\s*\)?/gi;
  let text = script
    .replace(/\\(["'])/g, "$1")
    .replace(reference, (_all, _quote, name: string) => (namesApp(name) ? THE_APP : OTHER_APP))
    .replace(/(["'])(.*?)\1/g, (_all, _quote, value: string) =>
      APP_ADDRESS.test(value) ? THE_ADDRESS : ' "" '
    )
    .replace(/\(\*[\s\S]*?\*\)|\/\*[\s\S]*?\*\//g, " ")
    .replace(/(?:--|#|\/\/).*$/gm, "")
    .replace(/\u00ac[ \t]*\n/g, " ");
  // `set chat to application "ChatGPT"` and `const chat = Application("ChatGPT")`.
  const held = /(?:\bset\s+(\w+)\s+to|\b(\w+)\s*=)\s*\uE001/g;
  for (const [, first, second] of [...text.matchAll(held)]) {
    text = text.replace(new RegExp(`\\b${first ?? second}\\b(?!\\s*(?:to|=)\\s)`, "g"), THE_APP);
  }
  return text.split(/[\n;]/);
}

/** Whether an AppleScript or JavaScript for `osascript` raises the app. */
function scriptRaisesApp(script: string): boolean {
  // One entry per open `tell`: whether it addresses the app. A verb belongs to the innermost.
  const blocks: boolean[] = [];
  for (const statement of statementsOf(script)) {
    if (OPENED_ADDRESS.test(statement)) return true;
    const forApp = statement.includes(THE_APP.trim());
    const forAnother = !forApp && statement.includes(OTHER_APP.trim());
    if (RAISING_VERB.test(statement) && (forApp || (blocks.at(-1) && !forAnother))) {
      return true;
    }
    if (/^\s*tell\b/i.test(statement) && !/\sto\s/i.test(statement))
      blocks.push(forApp || (!forAnother && blocks.at(-1) === true));
    else if (/^\s*end\s+tell\b/i.test(statement)) blocks.pop();
  }
  return false;
}

/**
 * Whether the last command in a piece of a line is an `osascript` that takes its
 * script from its input: it has no `-e` and names no script file.
 */
function readsScriptFromInput(line: string): boolean {
  const call = invocations(line).at(-1);
  if (call?.program !== "osascript") return false;
  const { args } = call;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "-") return true;
    if (arg === "-l" || arg === "-s") i++;
    else if (arg.startsWith("-e") || !arg.startsWith("-")) return false;
  }
  return true;
}

/** Stand-ins for a redirect that replaces the input, and for one that takes the output away. */
const INPUT_REPLACED = "\uE011";
const OUTPUT_AWAY = "\uE012";

/**
 * A quoted part, or one redirect: its number if it stands as a word of its own,
 * its sign, and its target as a whole word, quoted parts and escapes included.
 */
const QUOTED_OR_REDIRECT =
  /("(?:\\.|[^"\\])*"|'[^']*'|\\[^])|(?:(?<!\S)(\d+))?(&>>|&>|<<<|<<-?|<>|<&|<|>\||>>|>&|>)(?!\()\s*((?:"(?:\\.|[^"\\])*"|'[^']*'|\\[^]|[^\s<>|;&()"'\\])*)/g;

/**
 * Text with every redirect replaced by what it does to input and output. As in
 * the shell, the number decides and not the direction of the sign: `0>&-` closes
 * the input and `1<&2` moves the output. Another number does neither.
 */
function markRedirects(text: string): string {
  return text.replace(
    QUOTED_OR_REDIRECT,
    (all: string, quoted?: string, digits?: string, sign = "", target = "") => {
      if (quoted !== undefined) return all;
      const number = digits === undefined ? (sign.startsWith("<") ? 0 : 1) : Number(digits);
      const copied = target.replace(/["'\\]/g, "");
      if (sign.endsWith("&") && copied === String(number)) return " "; // a copy of itself
      if (number === 0) return ` ${INPUT_REPLACED} `;
      return number === 1 || sign.startsWith("&") ? ` ${OUTPUT_AWAY} ` : " ";
    }
  );
}

/** Text with every quoted part emptied, so that a sign inside quotes is not read as one. */
function withoutQuotedText(text: string): string {
  return text.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "'_'");
}

/**
 * The commands of the pipe behind a here-document's end word, the first being the
 * rest of its own: joined over `\` line ends, without comments and quoted text.
 */
function restOfPipe(command: string, from: number): string[] {
  const line = /^(?:\\\n|[^\n])*/.exec(command.slice(from))?.[0] ?? "";
  const plain = withoutComments(withoutQuotedText(line.replace(/\\\n/g, " ")));
  const marked = markRedirects(plain).replace(/\|&/g, "|");
  return (marked.split(/[;&)`]|\|\|/)[0] ?? "").split("|");
}

/**
 * Whether a here-document reaches an `osascript` that runs it: the command it is
 * given to (`before` and what follows on the line), or a later one in the pipe,
 * unless the output goes elsewhere on the way.
 */
function reachesScript(before: string, [own = "", ...later]: readonly string[]): boolean {
  // `3<<EOF` is not the input. Behind it stand arguments or an input that replaces it.
  if (/(?<!\S)0*[1-9]\d*$/.test(before) || own.includes(INPUT_REPLACED)) return false;
  const words = (text: string) => text.replace(/[\uE011\uE012]/g, " ");
  let stage = `${markRedirects(before)} ${own}`;
  if (readsScriptFromInput(words(stage))) return true;
  for (const next of later) {
    if (stage.includes(OUTPUT_AWAY) || next.includes(INPUT_REPLACED)) return false;
    if (readsScriptFromInput(words(next))) return true;
    stage = next;
  }
  return false;
}

/** A quotation, a substitution or a group that is open, and where its command began. */
interface OpenPart {
  closer: string;
  outerStart: number;
}

/**
 * The here-documents given to `osascript`, directly (`osascript <<EOF`) or by a
 * pipe (`cat <<EOF | osascript`). Those of other commands are only text, and so
 * is one that stands inside quotes, unless a `$(…)` there runs it.
 */
function hereDocumentScripts(command: string): string[] {
  const scripts: string[] = [];
  const open: OpenPart[] = [];
  let waiting: { delimiter: string; tabs: boolean; isScript: boolean }[] = [];
  let start = 0; // where the command at this place began
  let i = 0;
  const enter = (closer: string, length: number) => {
    open.push({ closer, outerStart: start });
    i += length;
    start = i;
  };
  while (i < command.length) {
    const ch = command.charAt(i);
    const quoted = open.at(-1)?.closer === '"';
    const opened = quoted
      ? null
      : /^<<(?!<)-?[ \t]*(['"]?)([A-Za-z_]\w*)\1/.exec(command.slice(i, i + 200));
    if (ch === "\\") i += 2;
    else if (ch === open.at(-1)?.closer) {
      start = open.pop()?.outerStart ?? 0;
      i++;
    } else if (ch === '"') enter('"', 1);
    else if (ch === "`") enter("`", 1);
    else if (command.startsWith("$(", i)) enter(")", 2);
    else if (quoted) i++;
    else if (ch === "(") enter(")", 1);
    else if (ch === "'") i = endOf(command, "'", i + 1);
    else if (ch === "#" && /^$|[\s;&|(]/.test(command.charAt(i - 1)))
      i = command.indexOf("\n", i) === -1 ? command.length : command.indexOf("\n", i);
    else if (command.startsWith("<<<", i)) i += 3;
    else if (opened) {
      const after = i + opened[0].length;
      waiting.push({
        delimiter: opened[2] ?? "",
        tabs: opened[0].startsWith("<<-"),
        isScript: reachesScript(command.slice(start, i), restOfPipe(command, after)),
      });
      i = after;
    } else if (ch === "\n" && waiting.length > 0) {
      i++;
      for (const { delimiter, tabs, isScript } of waiting) {
        const body: string[] = [];
        while (i < command.length) {
          const line = command.slice(i, endOf(command, "\n", i)).replace(/\n$/, "");
          i = endOf(command, "\n", i);
          // As the shell does: the word alone on its line, after tabs only for `<<-`.
          if ((tabs ? line.replace(/^\t+/, "") : line) === delimiter) break;
          body.push(line);
        }
        if (isScript) scripts.push(body.join("\n"));
      }
      waiting = [];
      start = i;
    } else {
      if (endsCommand(command, i)) start = i + 1;
      i++;
    }
  }
  return scripts;
}

/** Whether the sign at this place ends a command, and is no part of `2>&1`, `&>` or `>|`. */
function endsCommand(text: string, at: number): boolean {
  const ch = text.charAt(at);
  const before = text.charAt(at - 1);
  if (ch === "&") return !/[<>]/.test(before) && text.charAt(at + 1) !== ">";
  if (ch === "|") return before !== ">";
  return ch === ";" || ch === "\n";
}

/** The place after the next `mark`, or the end of the text. */
function endOf(text: string, mark: string, from: number): number {
  const at = text.indexOf(mark, from);
  return at === -1 ? text.length : at + 1;
}

function raisesApp(call: Invocation, command: string): boolean {
  if (call.program === "open") {
    // From `xargs` the address comes through the pipe, so the whole command is read.
    return openRaisesApp(call.args) || (call.viaXargs && ADDRESS_ANYWHERE.test(command));
  }
  return call.program === "osascript" && scriptRaisesApp(call.args.join("\n"));
}

/** The first command that would raise the app, or `null`. */
export function findCodexAppOpen(command: string, depth = 0): string | null {
  const text = commandText(command);
  const script = hereDocumentScripts(command).find(scriptRaisesApp);
  if (script !== undefined) return `osascript: ${script.trim()}`;
  for (const call of invocations(text)) {
    if (raisesApp(call, command)) return call.segment.trim();
    if (depth >= MAX_NESTING) continue;
    for (const payload of payloadsOf(call.program, call.words) ?? []) {
      const nested = findCodexAppOpen(payload.text, depth + 1);
      if (nested !== null) return nested;
    }
  }
  if (depth >= MAX_NESTING) return null;
  for (const inner of substitutions(text)) {
    const nested = findCodexAppOpen(inner, depth + 1);
    if (nested !== null) return nested;
  }
  return null;
}

function buildDenialReason(segment: string): string {
  return (
    `Refused: \`${segment.slice(0, 160)}\` brings the ChatGPT app to the front and takes the ` +
    `operator's keyboard, also with \`-g\`: the app raises itself. ` +
    `To send a message to a Codex chat, use ` +
    `\`~/.local/share/minsky/supervisor-handover/message-codex.ts\`. It never opens the app, and ` +
    `a message for a chat that is not loaded waits until that chat is next opened. ` +
    `Do not hurry it by another way into the app. If the operator asked for the ` +
    `app to be opened, give them the link. The override, set before the harness starts, is \`MINSKY_HOOK_OVERRIDE=${GUARD_NAME}\`.`
  );
}

export function run(input: ToolHookInput, _ctx: DispatchContext): GuardOutcome | null {
  const command = input.tool_input?.["command"];
  if (typeof command !== "string") return null;
  const found = findCodexAppOpen(command);
  return found === null ? null : { deny: { reason: buildDenialReason(found) } };
}
