/**
 * Which of Claude's hook entries run in Google's Antigravity.
 *
 * The base is the Codex list, so that an entry turned on there reaches Antigravity by itself.
 * Two things differ. Antigravity ties no approval to an entry, so each one runs for all of
 * Claude's tool names: what Codex leaves out for its own reasons is not left out here. And
 * Antigravity has a tool of its own for reading a file, so the dispatcher's checks are named
 * here for it whether or not Codex runs them.
 *
 * @see docs/architecture/antigravity.md
 */

import { CODEX_TURNED_ON, type ClaudeEntryKey } from "./codex-hook-policy";
import type { ClaudeHookEntry } from "./codex-hook-manifest";

const DISPATCHER = { event: "PreToolUse", script: "dispatch-pretooluse" } as const;

/** Runs in Antigravity in addition to the Codex list. An entry that is in both runs once. */
export const ANTIGRAVITY_ADDED: readonly ClaudeEntryKey[] = [
  { ...DISPATCHER, claudeMatcher: "^(?:Bash|mcp__.+__session_exec)$" },
  { ...DISPATCHER, claudeMatcher: "^mcp__.+__tasks_create$" },
  {
    ...DISPATCHER,
    claudeMatcher:
      "^(?:Read|Grep|mcp__.+__session_read_file|mcp__.+__session_grep_search|mcp__.+__repo_read_file|mcp__.+__repo_search)$",
  },
];

/** On the Codex list, but not run in Antigravity. */
export const ANTIGRAVITY_LEFT_OUT: readonly { script: string; reason: string }[] = [
  {
    script: "check-task-spec-read",
    reason: "it reads the chat's own record, and no reader for Antigravity's exists yet",
  },
  {
    script: "record-subagent-invocation",
    reason: "it counts a helper's steps in the chat's own record, which it cannot read yet",
  },
];

export interface AntigravityCheck {
  event: string;
  matcher?: string;
  script: string;
  /** Seconds. */
  timeout: number;
}

/** Claude Code's own limit for an entry without one. */
const DEFAULT_TIMEOUT_SECONDS = 60;

const keyOf = ({ event, script, claudeMatcher }: ClaudeEntryKey) =>
  JSON.stringify([event, script, claudeMatcher ?? null]);

/**
 * The checks for Antigravity, with the time limits of Claude's list.
 * @throws when an entry is not in Claude's list: a check would disappear without a word
 */
export function antigravityChecks(
  claude: readonly ClaudeHookEntry[],
  lists: {
    base: readonly ClaudeEntryKey[];
    added: readonly ClaudeEntryKey[];
    leftOut: readonly { script: string }[];
  } = { base: CODEX_TURNED_ON, added: ANTIGRAVITY_ADDED, leftOut: ANTIGRAVITY_LEFT_OUT }
): AntigravityCheck[] {
  const leftOut = new Set(lists.leftOut.map((entry) => entry.script));
  const wanted = new Map(
    [...lists.base, ...lists.added]
      .filter((entry) => !leftOut.has(entry.script))
      .map((entry) => [keyOf(entry), entry])
  );
  const known = new Map(claude.map((entry) => [keyOf(entry), entry]));

  const missing = [...wanted.keys()].filter((key) => !known.has(key));
  if (missing.length > 0) {
    throw new Error(
      `The Antigravity hook list was not written. No longer in .claude/settings.json: ` +
        `${missing.join("; ")}. Update antigravity-hook-policy.ts or codex-hook-policy.ts in ` +
        `packages/domain/src/compile/targets/ to match.`
    );
  }
  return [...wanted].map(([key, { event, script, claudeMatcher }]) => ({
    event,
    ...(claudeMatcher === undefined ? {} : { matcher: claudeMatcher }),
    script,
    timeout: known.get(key)?.timeout ?? DEFAULT_TIMEOUT_SECONDS,
  }));
}
