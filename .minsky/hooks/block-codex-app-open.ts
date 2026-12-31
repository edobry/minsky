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
 * It reads the command text only. What it does not catch is listed in
 * `docs/architecture/hooks/block-codex-app-open.md`.
 */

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
const APP_PATH = /(?:^|\/)(?:chatgpt|codex)\.app\/?$/i;

function namesApp(value: string): boolean {
  return APP_NAME.test(value) || APP_ID.test(value) || APP_PATH.test(value);
}

/** Whether `open`, given these arguments, raises the app. */
function openRaisesApp(args: readonly string[]): boolean {
  // What follows `--args` belongs to the program that is started.
  const end = args.indexOf("--args");
  const own = end === -1 ? args : args.slice(0, end);
  // `-R` shows a file in Finder and starts nothing.
  if (own.some((arg) => /^-[a-z]*R/.test(arg) || arg === "--reveal")) return false;
  return own.some((arg, i) => {
    if (APP_ADDRESS.test(arg) || APP_PATH.test(arg)) return true;
    // `-a name`, `-ga name`, `-aname`, and the same for `-b id`.
    const flag = /^-[a-zA-Z]*?[ab](.*)$/.exec(arg);
    if (!flag) return false;
    return namesApp(flag[1] || (own[i + 1] ?? "")) || namesApp(own[i + 1] ?? "");
  });
}

const SCRIPT_NAMES_APP =
  /\b(?:application|app|process)\b\s*(?:id\s*)?\(?\s*["'](?:chatgpt(?:\.app)?|codex(?:\.app)?|com\.openai\.codex)["']/i;
const SCRIPT_RAISES =
  /\b(?:activate|launch|reopen|open)\b|\bfrontmost\b[^\n]*(?:\bto\s+true\b|=\s*true\b)/i;
const SCRIPT_OPENS_ADDRESS = /\bopen\s*location\b[^\n]*(?:codex|chatgpt):/i;

/** Whether an AppleScript or JavaScript for `osascript` raises the app. */
function scriptRaisesApp(script: string): boolean {
  return (
    SCRIPT_OPENS_ADDRESS.test(script) ||
    (SCRIPT_NAMES_APP.test(script) && SCRIPT_RAISES.test(script))
  );
}

function raisesApp(call: Invocation, command: string): boolean {
  if (call.program === "open") {
    // From `xargs` the address comes through the pipe, so the whole command is read.
    return openRaisesApp(call.args) || (call.viaXargs && ADDRESS_ANYWHERE.test(command));
  }
  if (call.program !== "osascript") return false;
  // A here-document is not among the arguments, so it is read from the whole command.
  const script = call.args.join("\n") + (command.includes("<<") ? `\n${command}` : "");
  return scriptRaisesApp(script);
}

/** The first command that would raise the app, or `null`. */
export function findCodexAppOpen(command: string, depth = 0): string | null {
  const text = commandText(command);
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
    `Do not open, click or script the app another way to hurry it. If the operator asked for the ` +
    `app to be opened, give them the link. The override is \`MINSKY_HOOK_OVERRIDE=${GUARD_NAME}\`.`
  );
}

export function run(input: ToolHookInput, _ctx: DispatchContext): GuardOutcome | null {
  const command = input.tool_input?.["command"];
  if (typeof command !== "string") return null;
  const found = findCodexAppOpen(command);
  return found === null ? null : { deny: { reason: buildDenialReason(found) } };
}
