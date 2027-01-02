/**
 * Builds the Codex hook list from Claude's (mt#4431)
 *
 * A pure function from the `hooks` block of `.claude/settings.json`, the list of turned-on entries
 * (`codex-hook-policy.ts`) and the contract (`codex-hook-contract.ts`) to the text of two files:
 *
 * - `.codex/hooks.json`: what Codex runs;
 * - `.codex/hooks.withheld.md`: every other entry of Claude's list, with the reason.
 *
 * Claude's own list has no source above it: `.claude/settings.json` is tracked and edited by hand.
 */

import {
  classifyClaudeMatcher,
  classifyCodexEvent,
  CODEX_SCHEMA_VERSION,
  CODEX_EVENTS,
  CODEX_SESSION_END_MAX_SECONDS,
  CODEX_MCP_TOOLS,
  CODEX_TOOLS,
  toCodexMatcher,
  type CodexFact,
  type CodexToolFact,
} from "./codex-hook-contract";
import {
  CODEX_LEFT_OUT,
  CODEX_REGISTRATIONS,
  fromClaude,
  isCodexStopEntry,
  isCodexToolEntry,
  type CodexRegistration,
  type CodexStopEntry,
  type CodexToolEntry,
  type ClaudeEntryKey,
  type LeftOutEntry,
  type TurnedOnEntry,
} from "./codex-hook-policy";

const SESSION_END = "SessionEnd";

/** The `hooks` block of `.claude/settings.json`. */
export type ClaudeHooksBlock = Record<
  string,
  {
    matcher?: string;
    hooks: { command?: string; timeout?: number; statusMessage?: string }[];
  }[]
>;

export interface ClaudeHookEntry extends ClaudeEntryKey {
  timeout?: number;
  statusMessage?: string;
}

/**
 * `emitted`: written to `hooks.json`. `left-out`: was on the hand-made list, cannot do its job.
 * `never`: Codex rejects the event. `cannot-run`: the matcher names only tools Codex lacks.
 * `not-turned-on`: everything else, so also every entry added to Claude's list later.
 */
export type CodexEntryClass = "emitted" | "left-out" | "never" | "cannot-run" | "not-turned-on";

export interface ClassifiedEntry extends ClaudeHookEntry {
  class: CodexEntryClass;
  reason?: string;
  needs?: string;
}

export interface ManifestDiagnostic {
  kind: "rejected-event" | "unknown-event" | "unknown-tool" | "differs-from-claude";
  text: string;
}

export interface CodexHookManifest {
  kind: "manifest";
  /** `.codex/hooks.json` */
  json: string;
  /** `.codex/hooks.withheld.md` */
  withheld: string;
  /** One line for the compile output. */
  summary: string;
  counts: Record<CodexEntryClass, number>;
  entries: ClassifiedEntry[];
  diagnostics: ManifestDiagnostic[];
}

export const NOT_TURNED_ON_REASON = "nobody has decided to run this on Codex";
const FIRING_NOT_KNOWN = "whether its matcher fires on Codex is not known";

/**
 * The command Codex runs for a script.
 *
 * In a linked git worktree Codex reads `hooks.json` from the MAIN checkout, while
 * `git rev-parse --show-toplevel` names the worktree, whose scripts may be missing or from an
 * older branch; a hook that fails to start does not block. The folder that holds the shared
 * `.git` is the main checkout there and the clone's own root everywhere else, so list and
 * scripts always come from the same place.
 */
export function codexHookCommand(script: string): string {
  return `"$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")/.codex/hooks/${script}.ts"`;
}

const PROMPT_DISPATCHER = "$CLAUDE_PROJECT_DIR/.claude/hooks/dispatch-userpromptsubmit.ts";

/** The prompt marker belongs to the Claude command alone. Never strip arbitrary arguments. */
export function claudeHookScript(event: string, command: string): string {
  return event === "UserPromptSubmit" && command === `${PROMPT_DISPATCHER} --minsky-claude-entry`
    ? PROMPT_DISPATCHER
    : command;
}

export function claudeHookFile(event: string, command: string): string {
  const script = claudeHookScript(event, command);
  return script.slice(script.lastIndexOf("/") + 1);
}

/** Claude's list, one item per command, in file order. */
export function claudeHookEntries(hooks: ClaudeHooksBlock): ClaudeHookEntry[] {
  return Object.entries(hooks).flatMap(([event, groups]) =>
    groups.flatMap((group) =>
      group.hooks.map((hook) => ({
        event,
        claudeMatcher: group.matcher,
        // Only the file name: a command may hold a path on somebody's machine.
        script: claudeHookFile(event, hook.command ?? "(no command)").replace(/\.ts$/, ""),
        timeout: hook.timeout,
        statusMessage: hook.statusMessage,
      }))
    )
  );
}

function sameEntry(a: ClaudeEntryKey, b: ClaudeEntryKey): boolean {
  return a.event === b.event && a.script === b.script && a.claudeMatcher === b.claudeMatcher;
}

function describeKey(key: ClaudeEntryKey): string {
  const matcher = key.claudeMatcher === undefined ? "no matcher" : `matcher "${key.claudeMatcher}"`;
  return `${key.event} / ${key.script} (${matcher})`;
}

/**
 * Refuse to write a list from which a check has silently disappeared.
 * @returns false when NO turned-on entry is found: the list belongs to another project
 */
function assertTurnedOnEntriesFound(
  claude: readonly ClaudeHookEntry[],
  turnedOn: readonly TurnedOnEntry[]
): boolean {
  const found = turnedOn.map((key) => ({
    key,
    count: claude.filter((e) => sameEntry(e, key)).length,
  }));
  if (found.every(({ count }) => count === 0)) return false;
  const wrong = found.filter(({ count }) => count !== 1);
  if (wrong.length > 0) {
    throw new Error(
      `The Codex hook list was not written: ${wrong
        .map(({ key, count }) =>
          count === 0
            ? `${describeKey(key)} is no longer in .claude/settings.json`
            : `${describeKey(key)} was found ${count} times in .claude/settings.json`
        )
        .join("; ")}. Update packages/domain/src/compile/targets/codex-hook-policy.ts to match.`
    );
  }
  return true;
}

function classify(entry: ClaudeHookEntry, leftOut: readonly LeftOutEntry[]): ClassifiedEntry {
  if (classifyCodexEvent(entry.event)?.status === "rejected") {
    return {
      ...entry,
      class: "never",
      reason: `Codex rejects the event \`${entry.event}\` as an unknown configuration field`,
    };
  }
  const known = leftOut.find((e) => sameEntry(e, entry));
  if (known) return { ...entry, class: "left-out", reason: known.reason, needs: known.needs };
  const fires = classifyClaudeMatcher(entry.claudeMatcher);
  if (fires === "cannot-fire") {
    return { ...entry, class: "cannot-run", reason: "the matcher names only tools Codex lacks" };
  }
  const open = fires === "not-known" ? `; ${FIRING_NOT_KNOWN}` : "";
  return { ...entry, class: "not-turned-on", reason: `${NOT_TURNED_ON_REASON}${open}` };
}

function diagnose(
  claude: readonly ClaudeHookEntry[],
  turnedOn: readonly TurnedOnEntry[]
): ManifestDiagnostic[] {
  const out: ManifestDiagnostic[] = [];
  for (const event of new Set(claude.map((e) => e.event))) {
    const fact = classifyCodexEvent(event);
    if (fact?.status === "rejected") {
      out.push({
        kind: "rejected-event",
        text: `Codex rejects the event ${event}: its entries are never written`,
      });
    } else if (!fact) {
      out.push({
        kind: "unknown-event",
        text: `the Codex contract has no row for the event ${event}: its entries are not written`,
      });
    }
  }
  for (const matcher of new Set(claude.map((e) => e.claudeMatcher))) {
    if (classifyClaudeMatcher(matcher) === "unknown") {
      out.push({
        kind: "unknown-tool",
        text: `the Codex contract cannot classify the matcher "${matcher}": its entries are not written`,
      });
    }
  }
  // A split matcher shares the Claude key. Keep distinct values from either step.
  const differences = new Set<string>();
  for (const key of turnedOn) {
    const entry = claude.find((e) => sameEntry(e, key));
    if (!entry) continue;
    for (const field of ["timeout", "statusMessage"] as const) {
      if (entry[field] !== key[field]) {
        differences.add(
          `${describeKey(key)}: ${field} is ${JSON.stringify(entry[field])} for Claude and stays ${JSON.stringify(key[field])} for Codex`
        );
      }
    }
  }
  for (const text of differences) out.push({ kind: "differs-from-claude", text });
  return out;
}

interface CodexGroup {
  matcher?: string;
  hooks: { type: "command"; command: string; timeout?: number; statusMessage?: string }[];
}

/** A bare list matches exact names. Empty matchers and expressions could select unrelated tools. */
function literalMatcher(entry: CodexToolEntry, seen: Set<string>): string {
  const tools = entry.codexTools;
  if (
    (entry.event !== "PreToolUse" && entry.event !== "PostToolUse") ||
    "claudeMatcher" in entry ||
    "leaveOut" in entry ||
    !/^[a-z0-9-]+$/.test(entry.script) ||
    !Array.isArray(tools) ||
    tools.length === 0
  ) {
    throw new Error(`Invalid Codex-only registration for ${entry.script}`);
  }
  for (const tool of tools) {
    const key = `${entry.event} ${entry.script} ${tool}`;
    if (typeof tool !== "string" || !/^[A-Za-z0-9_]+$/.test(tool) || seen.has(key)) {
      throw new Error(`Invalid or repeated Codex-only tool for ${entry.script}`);
    }
    seen.add(key);
  }
  return tools.join("|");
}

/** One group with one handler per entry, so that a new entry adds one trust key and moves none. */
function codexGroup(entry: CodexRegistration, seen: Set<string>): CodexGroup {
  if (classifyCodexEvent(entry.event)?.status !== "measured") {
    throw new Error(
      `${describeKey(entry)} is turned on, but Codex has not been seen to fire ${entry.event}`
    );
  }
  let { timeout } = entry;
  if (entry.event === SESSION_END) {
    if (!entry.finishesWithinSessionEndLimit) {
      throw new Error(
        `${describeKey(entry)}: Codex kills a SessionEnd hook after ${CODEX_SESSION_END_MAX_SECONDS} seconds, and the entry is not marked as finishing within them`
      );
    }
    timeout = Math.min(timeout ?? CODEX_SESSION_END_MAX_SECONDS, CODEX_SESSION_END_MAX_SECONDS);
  }
  let matcher: string | undefined;
  if (fromClaude(entry)) matcher = toCodexMatcher(entry.claudeMatcher, entry.leaveOut).matcher;
  else if (isCodexStopEntry(entry)) matcher = undefined;
  else if (isCodexToolEntry(entry)) matcher = literalMatcher(entry, seen);
  else throw new Error("Invalid Codex-only registration");
  return {
    ...(matcher === undefined ? {} : { matcher }),
    hooks: [
      {
        type: "command",
        command: codexHookCommand(entry.script),
        ...(timeout === undefined ? {} : { timeout }),
        ...(entry.statusMessage === undefined ? {} : { statusMessage: entry.statusMessage }),
      },
    ],
  };
}

/** `description` is the one top-level field besides `hooks`; an unknown one voids the file. */
export const CODEX_HOOK_LIST_DESCRIPTION =
  "Generated by minsky compile. Do not edit directly. Made from .claude/settings.json and " +
  "packages/domain/src/compile/targets/codex-hook-policy.ts; what is left out, and why: " +
  ".codex/hooks.withheld.md";

function renderJson(turnedOn: readonly CodexRegistration[]): string {
  const seen = new Set<string>();
  const hooks: Record<string, CodexGroup[]> = {};
  for (const entry of turnedOn) (hooks[entry.event] ??= []).push(codexGroup(entry, seen));
  return `${JSON.stringify({ description: CODEX_HOOK_LIST_DESCRIPTION, hooks }, null, 2)}\n`;
}

/** Line 1 of `.codex/hooks.withheld.md`. With the description above, how a later run knows its own two files. */
export const CODEX_HOOK_WITHHELD_BANNER =
  "<!-- Generated by minsky compile. Do not edit directly. -->";

/** `mcp__.+__session_exec` reads better as `session_exec` in prose. */
function toolLabel(name: string): string {
  return `\`${name.replace(/^mcp__(?:\.\+|minsky)__/, "")}\``;
}

function matcherLabel(entry: ClaudeEntryKey): string {
  if (entry.claudeMatcher === undefined) return "";
  const names = entry.claudeMatcher
    .replace(/^\^\(\?:|^\^/, "")
    .replace(/\)\$$|\$$/, "")
    .split("|");
  return ` on ${names.map(toolLabel).join(", ")}`;
}

function entryLine(entry: ClaudeEntryKey): string {
  return `- ${entry.event}: \`${entry.script}\`${matcherLabel(entry)}`;
}

/**
 * One item for each entry of Claude's list. Where it is turned on in several steps, a tool is
 * left out only if every step leaves it out.
 */
function joinSteps(turnedOn: readonly TurnedOnEntry[]): TurnedOnEntry[] {
  const joined: TurnedOnEntry[] = [];
  for (const entry of turnedOn) {
    const at = joined.findIndex((other) => sameEntry(other, entry));
    const first = joined[at];
    if (!first) {
      joined.push(entry);
      continue;
    }
    const leaveOut = (first.leaveOut ?? []).filter((name) => entry.leaveOut?.includes(name));
    joined[at] = { ...first, leaveOut };
  }
  return joined;
}

function narrowerLines(turnedOn: readonly TurnedOnEntry[]): string[] {
  return joinSteps(turnedOn).flatMap((entry) => {
    const notes: string[] = [];
    if (entry.leaveOut?.length) {
      notes.push(`not turned on for ${entry.leaveOut.map(toolLabel).join(", ")}`);
    }
    const { dropped } = toCodexMatcher(entry.claudeMatcher, entry.leaveOut);
    if (dropped.length > 0) {
      notes.push(`Codex has no tool named ${dropped.map(toolLabel).join(", ")}`);
    }
    return notes.length > 0 ? [`- ${entry.event}: \`${entry.script}\`: ${notes.join("; ")}`] : [];
  });
}

const TOOL_LABELS: Record<CodexToolFact["kind"], string> = {
  fires: "fires",
  "not-known": "not known whether it fires",
  "no-codex-tool": "no such Codex tool known",
};

function basisLabel({ basis, codexVersion }: CodexFact): string {
  return codexVersion === undefined ? `${basis}, never measured` : `${basis}, ${codexVersion}`;
}

function renderWithheld(
  entries: readonly ClassifiedEntry[],
  turnedOn: readonly TurnedOnEntry[],
  counts: Record<CodexEntryClass, number>,
  diagnostics: readonly ManifestDiagnostic[],
  native: readonly (CodexToolEntry | CodexStopEntry)[]
): string {
  const of = (c: CodexEntryClass) => entries.filter((e) => e.class === c);
  const list = (lines: string[]) => (lines.length > 0 ? lines : ["None."]);
  const reported = diagnostics.filter((d) => d.kind !== "rejected-event");

  return `${[
    CODEX_HOOK_WITHHELD_BANNER,
    "",
    "# Claude hook entries that Codex does not run",
    "",
    `\`.claude/settings.json\` has ${entries.length} hook entries. \`.codex/hooks.json\` has ${counts.emitted} of them.`,
    `The Codex list has ${turnedOn.length + native.length} registrations. Some checks use several tool matchers.`,
    ...(native.length
      ? [
          `This includes ${native.length} Codex-only registration${native.length === 1 ? "" : "s"} outside the Claude count.`,
          ...native.map((e) =>
            isCodexStopEntry(e)
              ? `- ${e.event} · \`${e.script}\` · no tool matcher`
              : `- ${e.event} · \`${e.script}\` · ${e.codexTools.map(toolLabel).join(", ")}`
          ),
          "",
        ]
      : []),
    "Listing is separate from trust. Review new entries in Codex with `/hooks`.",
    "The rest are below. Codex does not read this file.",
    "",
    "To turn an entry on for Codex, add it to",
    "`packages/domain/src/compile/targets/codex-hook-policy.ts`, after checking that its script does",
    "its job with what Codex sends.",
    "",
    "## Left out of the earlier hand-made list",
    "",
    "These were on. They cannot do their job on Codex, so no check is lost.",
    "",
    ...list(
      of("left-out").flatMap((e) => [
        entryLine(e),
        `  - Why: ${e.reason}`,
        `  - What it needs: ${e.needs}`,
      ])
    ),
    "",
    "## Never",
    "",
    "Codex rejects these events as unknown configuration fields.",
    "",
    ...list(of("never").map(entryLine)),
    "",
    "## Cannot run as written",
    "",
    "The matcher names only tools that Codex is not known to have.",
    "",
    ...list(of("cannot-run").map(entryLine)),
    "",
    "## Not turned on",
    "",
    `For each of these: ${NOT_TURNED_ON_REASON}. An entry added to Claude's list lands here.`,
    "",
    ...list(
      of("not-turned-on").map((e) =>
        e.reason === NOT_TURNED_ON_REASON ? entryLine(e) : `${entryLine(e)} (${FIRING_NOT_KNOWN})`
      )
    ),
    "",
    "## Narrower than Claude",
    "",
    "These entries cover fewer tools or checks. The list alone cannot establish enforcement.",
    "",
    ...(turnedOn.some((e) => e.script === "dispatch-pretooluse")
      ? [
          "- `dispatch-pretooluse` selects seven reviewed checks for Codex. Sharing a matcher with",
          "  one of them does not turn on any of the other dispatcher checks.",
        ]
      : []),
    ...(turnedOn.some((e) => e.script === "dispatch-intent-write-gate")
      ? [
          "- The write gate needs a worker identity field, a resolvable workspace and a current",
          "  declaration. It does not authenticate the worker or constrain arbitrary shell writes.",
        ]
      : []),
    "",
    ...list(narrowerLines(turnedOn)),
    "",
    "Not run, so not certain:",
    "",
    "- `session_edit_file` and `session_edit-file`: Codex turns `-` into `_`, and when two names",
    "  become equal it can add a suffix to both. The generated-file and worker checks accept",
    "  twelve hexadecimal digits after `session_edit_file_`. Other checks may miss these names.",
    "- With a model name Codex does not know, file edits go through the shell. Hooks see `Bash`, and",
    "  no edit hook runs.",
    "- The `mcp__github__` matchers match only where a server named `github` is configured.",
    "",
    "## Reported by the compile",
    "",
    ...list(reported.map((d) => `- ${d.text}`)),
    "",
    "## What this rests on",
    "",
    "Each line names the Codex version it was measured on. The measurements are in",
    "`docs/architecture/codex-hook-runtime.md`.",
    "",
    "Events. `measured`: seen firing; `documented`: exists, never seen firing; `rejected`: a",
    `configuration error. That each name exists, or does not, was read from the schema of ${CODEX_SCHEMA_VERSION}.`,
    "",
    ...Object.entries(CODEX_EVENTS).map(
      ([name, fact]) => `- \`${name}\`: ${fact.status} (${basisLabel(fact)})`
    ),
    "",
    "Tools a Claude matcher can name:",
    "",
    ...Object.entries(CODEX_TOOLS).map(
      ([name, fact]) => `- \`${name}\`: ${TOOL_LABELS[fact.kind]} (${basisLabel(fact)})`
    ),
    `- \`mcp__<server>__<tool>\`: ${TOOL_LABELS[CODEX_MCP_TOOLS.kind]} (${basisLabel(CODEX_MCP_TOOLS)}), with other servers than Minsky's: \`evals/feasibility/asp_workspace/\`, \`evals/feasibility/generic/\``,
  ].join("\n")}\n`;
}

/** `a, b (3)`: names in first-seen order, with a count where one repeats. */
function namesWithCounts(entries: readonly ClassifiedEntry[]): string {
  const counts = new Map<string, number>();
  for (const { script } of entries) counts.set(script, (counts.get(script) ?? 0) + 1);
  return [...counts].map(([name, n]) => (n > 1 ? `${name} (${n})` : name)).join(", ");
}

/**
 * @throws when a turned-on entry is missing from Claude's list or found twice, or cannot work on
 *   Codex by the contract. Nothing may be written then: a check would disappear without a word.
 */
export function buildCodexHookManifest(
  hooks: ClaudeHooksBlock,
  lists: { turnedOn: readonly CodexRegistration[]; leftOut: readonly LeftOutEntry[] } = {
    turnedOn: CODEX_REGISTRATIONS,
    leftOut: CODEX_LEFT_OUT,
  }
): CodexHookManifest | { kind: "none"; reason: string } {
  const { turnedOn: registrations, leftOut } = lists;
  const turnedOn = registrations.filter(fromClaude);
  const claude = claudeHookEntries(hooks);
  if (!assertTurnedOnEntriesFound(claude, turnedOn)) {
    return {
      kind: "none",
      reason: "none of the hook entries turned on for Codex is in .claude/settings.json",
    };
  }

  const json = renderJson(registrations);
  const native = registrations.filter((e): e is CodexToolEntry | CodexStopEntry => !fromClaude(e));
  const entries = claude.map(
    (entry): ClassifiedEntry =>
      turnedOn.some((key) => sameEntry(key, entry))
        ? { ...entry, class: "emitted" }
        : classify(entry, leftOut)
  );
  const counts: Record<CodexEntryClass, number> = {
    emitted: 0,
    "left-out": 0,
    never: 0,
    "cannot-run": 0,
    "not-turned-on": 0,
  };
  for (const entry of entries) counts[entry.class]++;
  const diagnostics = diagnose(claude, turnedOn);

  const summary =
    `Codex hook list: ${counts.emitted} of ${entries.length} Claude entries written; ` +
    `${counts["left-out"]} left out, ${counts.never} on events Codex rejects, ` +
    `${counts["cannot-run"]} on tools Codex lacks, ${counts["not-turned-on"]} not turned on` +
    `${counts["not-turned-on"] > 0 ? `: ${namesWithCounts(entries.filter((e) => e.class === "not-turned-on"))}` : ""}. ` +
    `${native.length ? `${native.length} Codex-only. ` : ""}Reasons: .codex/hooks.withheld.md`;

  return {
    kind: "manifest",
    json,
    withheld: renderWithheld(entries, turnedOn, counts, diagnostics, native),
    summary,
    counts,
    entries,
    diagnostics,
  };
}
