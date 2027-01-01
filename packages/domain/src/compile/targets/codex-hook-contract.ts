/**
 * What Codex does with a hook entry written for Claude Code (mt#4431)
 *
 * Two tables, events and tool names, each row with its basis, plus the functions that read a
 * matcher from `.claude/settings.json` and write the Codex one. The measurements behind the rows
 * are in `docs/architecture/codex-hook-runtime.md`.
 *
 * Each row carries the Codex version it was measured on. The versions differ, because the rows come
 * from different runs. Bases: `live` = a real Codex CLI ran, on some rows with a scripted model;
 * `doc` = only the vendor's hooks page and the generated schema name it; `not-observed` = no such
 * tool is known, and none was seen.
 *
 * To record a change in Codex, edit the row and its version. Nothing here notices one by itself:
 * `scripts/codex-hook-trust-status.ts` prints {@link contractVersionNotice} for the installed Codex.
 */

/**
 * The Codex version whose list of event names the event table was compared with: `HookEventName`
 * in the output of `codex app-server generate-json-schema`. It says which events exist, not
 * whether they fire.
 */
export const CODEX_SCHEMA_VERSION = "0.179.0";

const OLDER_RUNS = "0.177.4";
const PROBES = "0.179.0";

export interface CodexFact {
  basis: "live" | "doc" | "not-observed";
  /** The version it was measured on; absent when it never was. */
  codexVersion?: string;
}

export interface CodexEventFact extends CodexFact {
  /** `measured`: seen firing. `documented`: exists, never seen firing. `rejected`: a config error. */
  status: "measured" | "documented" | "rejected";
}

const measuredOn = (codexVersion: string): CodexEventFact => ({
  status: "measured",
  basis: "live",
  codexVersion,
});
const DOCUMENTED: CodexEventFact = { status: "documented", basis: "doc" };
const REJECTED: CodexEventFact = { status: "rejected", basis: "live", codexVersion: OLDER_RUNS };

export const CODEX_EVENTS: Readonly<Record<string, CodexEventFact>> = {
  PreToolUse: measuredOn(PROBES),
  PostToolUse: measuredOn(PROBES),
  UserPromptSubmit: measuredOn(OLDER_RUNS),
  Stop: measuredOn(PROBES),
  SubagentStop: measuredOn(OLDER_RUNS),
  SessionStart: measuredOn(PROBES),
  SessionEnd: measuredOn(PROBES),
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

// The cloud key must never reach Codex, whatever the server is called.
const KEY_ON_ANY_SERVER = "mcp__.+__session_tailnet_key";

export interface CodexToolFact extends CodexFact {
  /** `not-known`: the sources disagree and no run settles it. */
  kind: "fires" | "not-known" | "no-codex-tool";
}

const FIRES: CodexToolFact = { kind: "fires", basis: "live", codexVersion: OLDER_RUNS };
const NO_CODEX_TOOL: CodexToolFact = {
  kind: "no-codex-tool",
  basis: "not-observed",
  codexVersion: OLDER_RUNS,
};

/**
 * MCP tools, by the name rule `mcp__<server>__<tool>`. Measured with other servers than Minsky's:
 * `evals/feasibility/asp_workspace/` (PreToolUse, a refusal included) and
 * `evals/feasibility/generic/` (PostToolUse).
 */
export const CODEX_MCP_TOOLS: CodexToolFact = {
  kind: "fires",
  basis: "live",
  codexVersion: PROBES,
};

/** Claude Code's own tools. */
export const CODEX_TOOLS: Readonly<Record<string, CodexToolFact>> = {
  Bash: FIRES,
  Edit: FIRES,
  Write: FIRES,
  NotebookEdit: NO_CODEX_TOOL,
  Read: NO_CODEX_TOOL,
  Grep: NO_CODEX_TOOL,
  Glob: NO_CODEX_TOOL,
  Skill: NO_CODEX_TOOL,
  AskUserQuestion: NO_CODEX_TOOL,
  // The vendor page says a subagent start matches `Agent`. The one captured start arrived as
  // `collaborationspawn_agent`, in a run with only `*` matchers, so no run tried an `Agent` matcher.
  Agent: { kind: "not-known", basis: "doc" },
  Task: NO_CODEX_TOOL,
};

/** What to tell somebody who has `installed`: which rows were measured on another version. */
export function contractVersionNotice(installed: string | null): string[] {
  if (installed === null) return ["The version of the installed Codex is not known."];
  const lines: string[] = [];
  if (installed !== CODEX_SCHEMA_VERSION) {
    lines.push(
      `Installed Codex: ${installed}. The event names were compared with ${CODEX_SCHEMA_VERSION}.`
    );
  }
  const byVersion = new Map<string, string[]>();
  for (const [name, { codexVersion }] of [
    ...Object.entries(CODEX_EVENTS),
    ...Object.entries(CODEX_TOOLS),
    ["mcp__<server>__<tool>", CODEX_MCP_TOOLS] as const,
  ]) {
    if (codexVersion === undefined || codexVersion === installed) continue;
    byVersion.set(codexVersion, [...(byVersion.get(codexVersion) ?? []), name]);
  }
  for (const [version, names] of byVersion) {
    lines.push(
      `Whether these fire was last measured on Codex ${version}, not on ${installed}: ${names.join(", ")}.`
    );
  }
  return lines;
}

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
  | { kind: "not-known" }
  | { kind: "no-codex-tool" }
  /** No row in the contract. */
  | { kind: "unknown" };

/** What Codex does with one tool name from a Claude matcher. */
export function classifyToolName(name: string): ToolClass {
  const fact = Object.hasOwn(CODEX_TOOLS, name) ? CODEX_TOOLS[name] : undefined;
  if (fact) return fact.kind === "fires" ? { kind: "fires", codexName: name } : { kind: fact.kind };
  if (name === KEY_ON_ANY_SERVER) return { kind: "fires", codexName: name };
  const anyServer = ANY_SERVER_TOOL.exec(name)?.[1];
  if (anyServer) return { kind: "fires", codexName: `mcp__${CODEX_MINSKY_SERVER}__${anyServer}` };
  if (name === ANY_MCP_TOOL || /^mcp__[A-Za-z0-9-]+__[A-Za-z0-9_-]+$/.test(name)) {
    return { kind: "fires", codexName: name };
  }
  return { kind: "unknown" };
}

/** `not-known`: the contract has the names, and the answer is open. `unknown`: it lacks one. */
export type MatcherClass = "fires" | "not-known" | "cannot-fire" | "unknown";

/** Whether a Claude matcher names at least one tool Codex has. */
export function classifyClaudeMatcher(matcher: string | undefined): MatcherClass {
  const parsed = parseClaudeMatcher(matcher);
  if (parsed.form === "unreadable") return "unknown";
  if (parsed.form !== "names") return "fires";
  const kinds = parsed.names.map((n) => classifyToolName(n).kind);
  if (kinds.includes("fires")) return "fires";
  if (kinds.includes("unknown")) return "unknown";
  return kinds.includes("not-known") ? "not-known" : "cannot-fire";
}

export interface CodexMatcher {
  matcher: string | undefined;
  /** Names in Claude's matcher that Codex has no tool for. */
  dropped: string[];
}

/**
 * Write a plain list where possible. Anchor hyphenated names and the server pattern on the key tool.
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
    if (tool.kind === "not-known") {
      throw new Error(`it is not known whether a matcher "${name}" fires on Codex`);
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
  // Codex can disambiguate colliding MCP names with a twelve-hex suffix. Include
  // those aliases with the hyphenated command, leaving the trusted underscore entry alone.
  const prefix = `mcp__${CODEX_MINSKY_SERVER}__session_`;
  if (codexNames.includes(`${prefix}edit-file`)) codexNames.push(`${prefix}edit_file_[0-9a-f]{12}`);
  if (codexNames.includes(`${prefix}migrate-backend`)) codexNames.push(`${prefix}migrate_backend`);
  const matcher = codexNames.join("|");
  const anchor = matcher.includes("-") || codexNames.includes(KEY_ON_ANY_SERVER);
  return { matcher: anchor ? `^(?:${matcher})$` : matcher, dropped };
}
