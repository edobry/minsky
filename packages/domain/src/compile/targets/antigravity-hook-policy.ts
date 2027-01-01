/**
 * Which of Claude's hook entries run in Google's Antigravity.
 *
 * The choice is made per event and script. The scripts turned on for Codex run here too, so that
 * one turned on there arrives by itself; {@link ANTIGRAVITY_ADDED} names the ones that only work
 * here. A script then runs for all of its entries in Claude's list, with Claude's matchers and
 * time limits: Antigravity ties no approval to an entry, and the translator speaks in Claude's
 * tool names, so nothing has to be narrowed as for Codex.
 *
 * Every entry of `PreToolUse` needs a choice, because a check that refuses calls may be among
 * them: a test fails for one that neither runs nor has a reason in {@link ANTIGRAVITY_LEFT_OUT}.
 * For the other events the compile names what is undecided.
 *
 * @see docs/architecture/antigravity.md
 */

import type { ClaudeHookEntry } from "./codex-hook-manifest";
import { CODEX_TURNED_ON } from "./codex-hook-policy";

const PRE = "PreToolUse";
const POST = "PostToolUse";
const PROMPT = "UserPromptSubmit";
const STOP = "Stop";

export interface HookChoice {
  event: string;
  script: string;
}

export interface LeftOutChoice extends HookChoice {
  /** Only the entry with this matcher. Absent: every entry of the script on this event. */
  claudeMatcher?: string;
  reason: string;
}

const on = (event: string, scripts: readonly string[]): HookChoice[] =>
  scripts.map((script) => ({ event, script }));

/** Run in Antigravity in addition to the scripts turned on for Codex. */
export const ANTIGRAVITY_ADDED: readonly HookChoice[] = [
  ...on(PRE, [
    // The guard dispatcher, with the checks on secret files, guessed paths and process kills.
    "dispatch-pretooluse",
    "dispatch-intent-write-gate",
    "check-prompt-watermark",
    "warn-bare-prohibition-dispatch",
    "inject-success-criteria",
    "warn-main-workspace-mutation",
    "warn-peer-task-activity",
    "warn-stale-forward-reference",
    "gate-walk-provenance",
  ]),
  ...on(POST, [
    "warn-main-workspace-mutation",
    "warn-stale-forward-reference",
    "duplicate-check-result",
    "drive-ready-to-implementation",
    "new-repository-branch-protection",
    "pr-wait-by-timer",
  ]),
  // The guard dispatcher for the end of a turn, with the checks on the closing message.
  ...on(STOP, ["dispatch-stop"]),
];

/**
 * The scripts that read the chat's own record. The translator opens it only for them, because it
 * makes a copy of the chat each time.
 */
const READS_THE_CHAT: ReadonlySet<string> = new Set([
  "check-task-spec-read",
  "dispatch-pretooluse",
  "dispatch-stop",
  "pr-wait-by-timer",
]);

const NEEDS_THE_PROMPT =
  "it counts from the moment the person sent a message, and only the memory lookup gets that yet";
const CLAUDE_WORKERS =
  "it closes the record of a Claude worker's start, and a helper's start is not recorded here";
const COCKPIT_STATE = "it reports a Claude chat's state to the Cockpit, which lists no others";

/** Not run in Antigravity, and why. */
export const ANTIGRAVITY_LEFT_OUT: readonly LeftOutChoice[] = [
  { event: PRE, script: "compose-step", reason: NEEDS_THE_PROMPT },
  {
    event: PRE,
    script: "dispatch-pretooluse",
    claudeMatcher: "Agent",
    reason: "its one check records the start of a Claude worker, under Claude's id for the call",
  },
  {
    event: PRE,
    script: "block-nested-fork-dispatch",
    reason: "it looks for the worker type `fork`, which Antigravity does not have",
  },
  {
    event: PRE,
    script: "loop-preflight-pr-merge-check",
    reason: "it looks for the tool `Skill`. Antigravity reads a skill's file without such a call",
  },
  {
    event: PRE,
    script: "ask-permission-bridge",
    reason: "it answers Claude Code's own permission question",
  },
  {
    event: PRE,
    script: "cloud-key-tool",
    reason: "it prepares the cloud machine of a Claude chat",
  },
  {
    event: PRE,
    script: "record-connector-call",
    reason: "it only records, for calls through the Claude app's connector",
  },
  {
    event: PRE,
    script: "coverage-claim-path-detector",
    reason: "it only records, for a study of Claude chats",
  },
  { event: PRE, script: "record-conversation-run-state", reason: COCKPIT_STATE },
  { event: POST, script: "record-conversation-run-state", reason: COCKPIT_STATE },
  {
    event: POST,
    script: "handoff-at-work-boundary",
    reason: "it only records, for a study of how full a Claude chat is when work ends",
  },
  { event: POST, script: "record-agent-launch", reason: CLAUDE_WORKERS },
  {
    event: POST,
    script: "verify-subagent-model",
    reason: "it compares the model names of Claude workers",
  },
  {
    event: POST,
    script: "stamp-ask-conversation",
    reason: "it ties an Ask to a Claude chat",
  },
  {
    event: POST,
    script: "unowned-finding-scan",
    reason: "it only records, for a study of finished tasks",
  },
  {
    event: POST,
    script: "cloud-key-tool",
    reason: "it prepares the cloud machine of a Claude chat",
  },
  {
    event: "SessionStart",
    script: "ensure-compiled",
    reason: "it repairs missing generated files, and the list that would start it is one of them",
  },
  {
    event: PROMPT,
    script: "dispatch-userpromptsubmit",
    reason:
      "its memory lookup runs by itself (antigravity-own-checks.ts), and nobody has decided about " +
      "its other notes",
  },
  { event: PROMPT, script: "compose-step", reason: NEEDS_THE_PROMPT },
  { event: PROMPT, script: "record-conversation-run-state", reason: COCKPIT_STATE },
  { event: STOP, script: "compose-step", reason: NEEDS_THE_PROMPT },
  { event: STOP, script: "record-conversation-run-state", reason: COCKPIT_STATE },
  { event: "SubagentStop", script: "record-subagent-invocation", reason: CLAUDE_WORKERS },
];

export interface AntigravityCheck {
  event: string;
  matcher?: string;
  script: string;
  /** Seconds. */
  timeout: number;
  /** The translator passes its text on in full. For a script that limits it by itself. */
  uncut?: boolean;
  /** It reads the chat's own record. */
  chat?: true;
}

export interface AntigravityChoices {
  checks: AntigravityCheck[];
  /** Entries on an event Antigravity has, for which nobody has decided. */
  undecided: ClaudeHookEntry[];
}

/** Claude Code's own limit for an entry without one. */
const DEFAULT_TIMEOUT_SECONDS = 60;

const matches = (entry: ClaudeHookEntry, choice: HookChoice & { claudeMatcher?: string }) =>
  entry.event === choice.event &&
  entry.script === choice.script &&
  (choice.claudeMatcher === undefined || entry.claudeMatcher === choice.claudeMatcher);

/**
 * The checks for Antigravity out of Claude's list.
 * @param events the events of Claude Code that Antigravity can express
 * @throws when a choice fits no entry of the list: a check would disappear without a word
 */
export function antigravityChecks(
  claude: readonly ClaudeHookEntry[],
  events: readonly string[],
  lists: { on: readonly HookChoice[]; leftOut: readonly LeftOutChoice[] } = {
    on: [...CODEX_TURNED_ON, ...ANTIGRAVITY_ADDED].map(({ event, script }) => ({ event, script })),
    leftOut: ANTIGRAVITY_LEFT_OUT,
  }
): AntigravityChoices {
  const stale = [...lists.on, ...lists.leftOut].filter(
    (choice) => !claude.some((entry) => matches(entry, choice))
  );
  if (stale.length > 0) {
    throw new Error(
      `The Antigravity hook list was not written. No longer in .claude/settings.json: ` +
        `${stale.map(({ event, script }) => `${event} / ${script}`).join(", ")}. Update ` +
        `antigravity-hook-policy.ts or codex-hook-policy.ts in ` +
        `packages/domain/src/compile/targets/ to match.`
    );
  }
  const possible = claude
    .filter((entry) => events.includes(entry.event))
    .filter((entry) => !lists.leftOut.some((choice) => matches(entry, choice)));
  const runs = (entry: ClaudeHookEntry) => lists.on.some((choice) => matches(entry, choice));
  return {
    checks: possible
      .filter(runs)
      .map(({ event, claudeMatcher, script, timeout = DEFAULT_TIMEOUT_SECONDS }) => ({
        event,
        ...(claudeMatcher === undefined ? {} : { matcher: claudeMatcher }),
        script,
        timeout,
        ...(READS_THE_CHAT.has(script) ? { chat: true as const } : {}),
      })),
    undecided: possible.filter((entry) => !runs(entry)),
  };
}
