/**
 * What Codex does with a hook entry written for Claude Code (mt#4431)
 *
 * Two tables, events and tool names, each row with its basis, plus the functions that read a
 * matcher from `.claude/settings.json` and write the Codex one. The measurements behind the rows
 * are in `docs/architecture/codex-hook-runtime.md`.
 *
 * Bases: `live` = a real Codex CLI ran; `doc` = the vendor's hooks page says so; `source` = read
 * in the public Codex source; `not-observed` = no such tool is known, and none was seen.
 *
 * To record a change in Codex, edit the row and its version. Nothing here notices one by itself:
 * `scripts/codex-hook-trust-status.ts` reports when the installed Codex is not the version below.
 */

/** The Codex version these tables were last checked against. */
export const CODEX_CONTRACT_VERSION = "0.179.0";

type Basis = "live" | "doc" | "source" | "not-observed";

export interface CodexEventFact {
  /** `measured`: seen firing. `documented`: named by the vendor only. `rejected`: a config error. */
  status: "measured" | "documented" | "rejected";
  basis: Basis;
  codexVersion: string;
}

const MEASURED: CodexEventFact = { status: "measured", basis: "live", codexVersion: "0.177.4" };
const DOCUMENTED: CodexEventFact = {
  status: "documented",
  basis: "doc",
  codexVersion: "vendor page read 2026-12-23",
};
const REJECTED: CodexEventFact = { status: "rejected", basis: "live", codexVersion: "0.177.4" };

export const CODEX_EVENTS: Readonly<Record<string, CodexEventFact>> = {
  PreToolUse: MEASURED,
  PostToolUse: MEASURED,
  UserPromptSubmit: MEASURED,
  Stop: MEASURED,
  SubagentStop: MEASURED,
  SessionStart: MEASURED,
  SessionEnd: MEASURED,
  PermissionRequest: DOCUMENTED,
  PreCompact: DOCUMENTED,
  PostCompact: DOCUMENTED,
  StopFailure: REJECTED,
  Notification: REJECTED,
  MessageDisplay: REJECTED,
};

/** Codex kills a SessionEnd hook after this many seconds, whatever its entry says. */
export const CODEX_SESSION_END_MAX_SECONDS = 3;

/** The one name Codex gives every file edit. A matcher `Edit` or `Write` also matches it. */
export const CODEX_EDIT_TOOL = "apply_patch";

/** The name the repository's Codex configuration gives the Minsky server. */
const CODEX_MINSKY_SERVER = "minsky";

export interface CodexToolFact {
  fires: boolean;
  basis: Basis;
  codexVersion: string;
}

const NO_CODEX_TOOL: CodexToolFact = {
  fires: false,
  basis: "not-observed",
  codexVersion: "0.177.4",
};

/** Claude Code's own tools. MCP tools follow a name rule instead: {@link classifyToolName}. */
export const CODEX_TOOLS: Readonly<Record<string, CodexToolFact>> = {
  Bash: { fires: true, basis: "live", codexVersion: "0.177.4" },
  Edit: { fires: true, basis: "live", codexVersion: "0.177.4" },
  Write: { fires: true, basis: "live", codexVersion: "0.177.4" },
  NotebookEdit: NO_CODEX_TOOL,
  Read: NO_CODEX_TOOL,
  Grep: NO_CODEX_TOOL,
  Glob: NO_CODEX_TOOL,
  Skill: NO_CODEX_TOOL,
  AskUserQuestion: NO_CODEX_TOOL,
  Agent: NO_CODEX_TOOL,
  Task: NO_CODEX_TOOL,
};

export function classifyCodexEvent(event: string): CodexEventFact | undefined {
  return Object.hasOwn(CODEX_EVENTS, event) ? CODEX_EVENTS[event] : undefined;
}

export type ParsedMatcher =
  | { form: "none" }
  | { form: "star" }
  | { form: "names"; names: string[] }
  | { form: "unreadable"; matcher: string };

/** `mcp__.*`: every MCP tool. */
const ANY_MCP_TOOL = "mcp__.*";
const BARE_NAME = /^[A-Za-z0-9_-]+$/;
/** `mcp__.+__<tool>`: that tool under any server name. */
const ANY_SERVER_TOOL = /^mcp__\.\+__([A-Za-z0-9_-]+)$/;

/** Split a matcher into tool names. Anything but the known forms is reported, never guessed at. */
export function parseClaudeMatcher(matcher: string | undefined): ParsedMatcher {
  if (matcher === undefined || matcher === "") return { form: "none" };
  if (matcher === "*") return { form: "star" };
  const body =
    /^\^\(\?:(.+)\)\$$/.exec(matcher)?.[1] ?? /^\^([^|]+)\$$/.exec(matcher)?.[1] ?? matcher;
  const names = body.split("|");
  const readable = names.every(
    (n) => BARE_NAME.test(n) || ANY_SERVER_TOOL.test(n) || n === ANY_MCP_TOOL
  );
  return readable ? { form: "names", names } : { form: "unreadable", matcher };
}

export type ToolClass =
  | { kind: "fires"; codexName: string }
  | { kind: "no-codex-tool" }
  | { kind: "unknown" };

/** What Codex does with one tool name from a Claude matcher. */
export function classifyToolName(name: string): ToolClass {
  const fact = Object.hasOwn(CODEX_TOOLS, name) ? CODEX_TOOLS[name] : undefined;
  if (fact) return fact.fires ? { kind: "fires", codexName: name } : { kind: "no-codex-tool" };
  const anyServer = ANY_SERVER_TOOL.exec(name)?.[1];
  if (anyServer) return { kind: "fires", codexName: `mcp__${CODEX_MINSKY_SERVER}__${anyServer}` };
  if (name === ANY_MCP_TOOL || /^mcp__[A-Za-z0-9-]+__[A-Za-z0-9_-]+$/.test(name)) {
    return { kind: "fires", codexName: name };
  }
  return { kind: "unknown" };
}

export type MatcherClass = "fires" | "cannot-fire" | "unknown";

/** Whether a Claude matcher names at least one tool Codex has. */
export function classifyClaudeMatcher(matcher: string | undefined): MatcherClass {
  const parsed = parseClaudeMatcher(matcher);
  if (parsed.form === "unreadable") return "unknown";
  if (parsed.form !== "names") return "fires";
  const kinds = parsed.names.map((n) => classifyToolName(n).kind);
  if (kinds.includes("fires")) return "fires";
  return kinds.includes("unknown") ? "unknown" : "cannot-fire";
}

export interface CodexMatcher {
  matcher: string | undefined;
  /** Names in Claude's matcher that Codex has no tool for. */
  dropped: string[];
}

/**
 * Write the Codex matcher: a plain `a|b|c` list.
 *
 * Codex compares a matcher of only letters, digits, `_` and `|` with the WHOLE tool name; any
 * other character turns it into a regular expression that may match part of a name (0.179.0,
 * source). A name with a hyphen would therefore loosen the whole matcher without a warning.
 *
 * `apply_patch` is written out although `Edit` and `Write` match it, because
 * `evals/agent/harness_preflight.py` accepts an edit hook only if its matcher names the tool.
 *
 * @param leaveOut names from Claude's matcher this entry deliberately does not check on Codex
 */
export function toCodexMatcher(
  claudeMatcher: string | undefined,
  leaveOut: readonly string[] = []
): CodexMatcher {
  const parsed = parseClaudeMatcher(claudeMatcher);
  if (parsed.form === "none") return { matcher: undefined, dropped: [] };
  if (parsed.form === "star") return { matcher: "*", dropped: [] };
  if (parsed.form === "unreadable") {
    throw new Error(`cannot read the matcher "${parsed.matcher}" as a list of tool names`);
  }
  for (const name of leaveOut) {
    if (!parsed.names.includes(name)) {
      throw new Error(`"${name}" is to be left out of a matcher that does not name it`);
    }
  }
  const codexNames: string[] = [];
  const dropped: string[] = [];
  let editsFiles = false;
  for (const name of parsed.names) {
    if (leaveOut.includes(name)) continue;
    const tool = classifyToolName(name);
    if (tool.kind === "unknown") {
      throw new Error(`the Codex contract has no row for the tool name "${name}"`);
    }
    if (tool.kind === "no-codex-tool") {
      dropped.push(name);
      continue;
    }
    if (name === "Edit" || name === "Write") editsFiles = true;
    codexNames.push(tool.codexName);
  }
  if (codexNames.length === 0) {
    throw new Error(`Codex has no tool for any name in the matcher "${claudeMatcher}"`);
  }
  if (editsFiles) codexNames.unshift(CODEX_EDIT_TOOL);
  return { matcher: codexNames.join("|"), dropped };
}
