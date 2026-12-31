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
import type { DispatchContext, GuardOutcome } from "./registry";
import type { ToolHookInput } from "./types";

export const GUARD_NAME = "block-codex-app-open";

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

/** Whether `open`, given these arguments, raises the app. */
function openRaisesApp(args: readonly string[]): boolean {
  // What follows `--args` belongs to the program that is started.
  const end = args.indexOf("--args");
  const own = end === -1 ? args : args.slice(0, end);
  // `-R` shows a file in Finder and starts nothing.
  if (own.some((arg) => /^-[a-z]*R/.test(arg) || arg === "--reveal")) return false;
  return own.some((arg, i) => {
    if (APP_ADDRESS.test(arg) || isAppPath(arg)) return true;
    // `-a name`, `-ga name`, `-aname`, and the same for `-b id`.
    const flag = /^-[a-zA-Z]*?[ab](.*)$/.exec(arg);
    if (!flag) return false;
    return namesApp(flag[1] || (own[i + 1] ?? "")) || namesApp(own[i + 1] ?? "");
  });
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
  const blocks: boolean[] = []; // one entry per open `tell`: whether it addresses the app
  for (const statement of statementsOf(script)) {
    if (OPENED_ADDRESS.test(statement)) return true;
    const forApp = statement.includes(THE_APP.trim());
    const forAnother = !forApp && statement.includes(OTHER_APP.trim());
    if (RAISING_VERB.test(statement) && (forApp || (blocks.includes(true) && !forAnother))) {
      return true;
    }
    if (/^\s*tell\b/i.test(statement) && !/\sto\s/i.test(statement)) blocks.push(forApp);
    else if (/^\s*end\s+tell\b/i.test(statement)) blocks.pop();
  }
  return false;
}

/** The program of the last command in a piece of a line. */
function lastProgram(line: string): string {
  return invocations(line.split(/[;&|(`]/).at(-1) ?? "").at(-1)?.program ?? "";
}

/**
 * The here-documents given to `osascript`, directly (`osascript <<EOF`) or by a
 * pipe (`cat <<EOF | osascript`). Those of other commands are only text.
 */
function hereDocumentScripts(command: string): string[] {
  const scripts: string[] = [];
  const lines = command.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const opened = /(?<!<)<<(?!<)-?\s*(['"]?)([A-Za-z_]\w*)\1/.exec(line);
    if (!opened) continue;
    const close = lines.findIndex((l, at) => at > i && l.trim() === opened[2]);
    if (close === -1) continue;
    const rest = line.slice(opened.index + opened[0].length);
    const piped = rest
      .split("|")
      .slice(1)
      .some((part) => lastProgram(part) === "osascript");
    if (piped || lastProgram(line.slice(0, opened.index)) === "osascript") {
      scripts.push(lines.slice(i + 1, close).join("\n"));
    }
    i = close;
  }
  return scripts;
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

export function buildDenialReason(segment: string): string {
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
