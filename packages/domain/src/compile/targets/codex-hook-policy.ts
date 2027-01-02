/**
 * Which of Claude's hook entries run on Codex (mt#4431)
 *
 * `.codex/hooks.json` holds exactly the entries in {@link CODEX_REGISTRATIONS}. An entry of
 * `.claude/settings.json` that is in neither list here is NOT given to Codex; the compile reports
 * it as "not turned on". To turn one on, add it here after checking that its script does its job
 * with what Codex sends.
 *
 * ADD AT THE END OF ITS EVENT. Codex stores the person's trust under the entry's position in the
 * file, so an entry put in the middle, taken out, or moved switches the later entries of that
 * event off until the person reviews them again. So to widen an entry that is turned on, add a
 * second one for the new tools at the end of its event and leave the first as it is.
 *
 * Timeout and status text are stored here instead of being copied from Claude's list at every
 * compile, because Codex's trust covers both: a reworded status line for Claude would otherwise
 * switch a merge gate off on Codex. A test fails when a timeout differs from Claude's, so taking
 * the new one over is a decision. A different status text is only reported.
 */

/** Finds one entry in Claude's list. */
export interface ClaudeEntryKey {
  event: string;
  /** Script name without folder or extension. */
  script: string;
  /** Claude's matcher, character for character. Absent where Claude's entry has none. */
  claudeMatcher?: string;
}

export interface TurnedOnEntry extends ClaudeEntryKey {
  /** Seconds. */
  timeout?: number;
  statusMessage?: string;
  /** Names in Claude's matcher that this entry does not check on Codex. */
  leaveOut?: readonly string[];
  /**
   * For an entry on file edits. `reads-path`: the script needs the edited paths, which Codex puts
   * only in the patch text, so it must read them through `.minsky/hooks/edited-file-paths.ts`.
   */
  edits?: "reads-path" | "no-path";
  /** Required for a SessionEnd entry: Codex kills those after 3 seconds. */
  finishesWithinSessionEndLimit?: true;
}

/** A literal Codex matcher. It has no counterpart in Claude's tool list. */
export interface CodexToolEntry
  extends Pick<TurnedOnEntry, "script" | "timeout" | "statusMessage"> {
  event: "PreToolUse" | "PostToolUse";
  codexTools: readonly [string, ...string[]];
  claudeMatcher?: never;
  leaveOut?: never;
}

/** A Stop entry that only Codex runs. Stop has no tool matcher. */
export interface CodexStopEntry
  extends Pick<TurnedOnEntry, "script" | "timeout" | "statusMessage"> {
  event: "Stop";
  codexOnly: true;
  claudeMatcher?: never;
  leaveOut?: never;
  codexTools?: never;
}

export type CodexRegistration = TurnedOnEntry | CodexToolEntry | CodexStopEntry;

export function fromClaude(entry: CodexRegistration): entry is TurnedOnEntry {
  return !("codexTools" in entry) && !("codexOnly" in entry);
}

export function isCodexToolEntry(entry: CodexRegistration): entry is CodexToolEntry {
  return "codexTools" in entry;
}

export function isCodexStopEntry(entry: CodexRegistration): entry is CodexStopEntry {
  return "codexOnly" in entry;
}

export interface LeftOutEntry extends ClaudeEntryKey {
  reason: string;
  /** What would have to exist for the entry to work on Codex. */
  needs: string;
}

const PRE = "PreToolUse";
const POST = "PostToolUse";

const PR_MERGE = "^mcp__.+__session_pr_merge$";
const PR_MERGE_ANY = "^(?:mcp__.+__session_pr_merge|mcp__github__merge_pull_request)$";
const PR_CREATE = "^mcp__.+__session_pr_create$";
const SHELL = "^(?:Bash|mcp__.+__session_exec)$";
const TASKS_CREATE = "^mcp__.+__tasks_create$";
const SESSION_START = "^mcp__.+__session_start$";

/** In the order they are written. See the note above before changing it. */
export const CODEX_REGISTRATIONS: readonly CodexRegistration[] = [
  {
    event: PRE,
    script: "block-subagent-merge-without-grant",
    claudeMatcher: PR_MERGE,
    timeout: 10,
    statusMessage: "Checking subagent merge-capability grant...",
  },
  {
    event: PRE,
    script: "require-review-before-merge",
    claudeMatcher: PR_MERGE,
    timeout: 15,
    statusMessage: "Checking for PR review...",
  },
  {
    event: PRE,
    script: "require-execution-evidence-before-merge",
    claudeMatcher: PR_MERGE,
    timeout: 60,
    statusMessage: "Checking for execution evidence on new test files...",
  },
  {
    event: PRE,
    script: "require-deploy-verification-before-merge",
    claudeMatcher: PR_MERGE,
    timeout: 60,
    statusMessage: "Checking for deploy-verification commitment on deploy/infra PRs...",
  },
  {
    event: PRE,
    script: "require-growth-justification-before-merge",
    claudeMatcher: PR_MERGE,
    timeout: 90,
    statusMessage:
      "Checking for size-budget justification on rules-touching PRs that grow CLAUDE.md...",
  },
  {
    event: PRE,
    script: "block-out-of-band-merge",
    claudeMatcher: PR_MERGE,
    timeout: 15,
    statusMessage: "Checking for coupled out-of-band steps in PR body...",
  },
  {
    event: PRE,
    script: "block-subagent-bypass-merge",
    claudeMatcher: SHELL,
    timeout: 30,
    statusMessage: "Checking for subagent bypass-merge...",
  },
  {
    event: PRE,
    script: "require-checks-on-bypass-merge",
    claudeMatcher: SHELL,
    timeout: 30,
    statusMessage: "Checking required CI status before bypass-merge...",
  },
  {
    event: PRE,
    script: "block-git-gh-cli",
    claudeMatcher: SHELL,
    timeout: 30,
    statusMessage: "Checking for git/gh CLI...",
  },
  {
    event: PRE,
    script: "block-out-of-band-merge",
    claudeMatcher: SHELL,
    timeout: 15,
    statusMessage: "Checking for coupled out-of-band steps in PR body...",
  },
  {
    event: PRE,
    script: "block-github-mcp-pr-writes",
    claudeMatcher:
      "mcp__github__create_pull_request|mcp__github__update_pull_request|mcp__github__merge_pull_request|mcp__github__pull_request_review_write",
    timeout: 30,
    statusMessage: "Checking GitHub MCP PR-write ban...",
  },
  {
    event: PRE,
    script: "require-session-for-main-workspace-edits",
    claudeMatcher: "Edit|Write|NotebookEdit",
    timeout: 30,
    statusMessage: "Checking main-workspace edit guard...",
    edits: "reads-path",
  },
  {
    event: PRE,
    script: "parallel-work-guard",
    claudeMatcher: "^(?:mcp__.+__session_start|mcp__.+__tasks_dispatch)$",
    timeout: 30,
    statusMessage: "Checking for parallel work...",
  },
  {
    event: PRE,
    script: "parallel-work-guard",
    claudeMatcher: TASKS_CREATE,
    timeout: 30,
    statusMessage: "Checking for duplicate sibling task...",
  },
  {
    event: PRE,
    script: "validate-task-spec",
    claudeMatcher: TASKS_CREATE,
    timeout: 30,
    statusMessage: "Validating task spec structure...",
  },
  {
    event: PRE,
    script: "tasks-status-set-guard",
    claudeMatcher: "^mcp__.+__tasks_status_set$",
    timeout: 10,
    statusMessage: "Validating task status transition...",
  },
  {
    event: PRE,
    script: "check-task-spec-read",
    claudeMatcher:
      "^(?:mcp__.+__tasks_status_set|mcp__.+__session_start|mcp__.+__tasks_dispatch|mcp__.+__asks_create|mcp__.+__asks_edit)$",
    leaveOut: ["mcp__.+__asks_create", "mcp__.+__asks_edit"],
    timeout: 10,
    statusMessage: "Checking the task spec was read before advancing/binding/recommending...",
  },
  {
    event: PRE,
    script: "check-branch-fresh",
    claudeMatcher:
      "^(?:mcp__.+__session_commit|mcp__.+__session_pr_create|mcp__.+__session_pr_edit)$",
    timeout: 15,
    statusMessage: "Checking branch freshness...",
  },
  {
    event: PRE,
    script: "check-generated-file-edit",
    claudeMatcher:
      "^(?:mcp__.+__session_search_replace|mcp__.+__session_edit_file|mcp__.+__session_edit-file|mcp__.+__session_write_file|mcp__.+__session_move_file|mcp__.+__session_rename_file|mcp__.+__session_delete_file|Edit|Write)$",
    leaveOut: [
      "mcp__.+__session_edit-file",
      "mcp__.+__session_move_file",
      "mcp__.+__session_rename_file",
      "mcp__.+__session_delete_file",
    ],
    timeout: 10,
    statusMessage: "Checking for generated file edit...",
    edits: "reads-path",
  },
  // The ask tools, which the entry for `check-task-spec-read` above leaves out. An entry of its
  // own: a changed matcher on that one would switch its refusals off until it is reviewed again.
  {
    event: PRE,
    script: "check-task-spec-read",
    claudeMatcher:
      "^(?:mcp__.+__tasks_status_set|mcp__.+__session_start|mcp__.+__tasks_dispatch|mcp__.+__asks_create|mcp__.+__asks_edit)$",
    leaveOut: ["mcp__.+__tasks_status_set", "mcp__.+__session_start", "mcp__.+__tasks_dispatch"],
    timeout: 10,
    statusMessage: "Checking the task spec was read before advancing/binding/recommending...",
  },
  {
    event: PRE,
    script: "standing-goal",
    claudeMatcher: "^(?:mcp__.+__session_start|mcp__.+__tasks_dispatch|Agent|Task)$",
    // An opaque Codex agent prompt cannot tell us which task is starting.
    leaveOut: ["Agent", "Task"],
    timeout: 30,
    statusMessage: "Checking for an unanswered main goal...",
  },
  // Only the seven reviewed refusals run in the Codex dispatcher. Its other checks share
  // these Claude matchers but depend on different inputs or send advisory text.
  {
    event: PRE,
    script: "dispatch-pretooluse",
    claudeMatcher: SHELL,
    timeout: 46,
    statusMessage: "Running guard dispatcher (PreToolUse)...",
  },
  {
    event: PRE,
    script: "dispatch-pretooluse",
    claudeMatcher: TASKS_CREATE,
    timeout: 70,
    statusMessage: "Running guard dispatcher (PreToolUse)...",
  },
  {
    event: PRE,
    script: "dispatch-pretooluse",
    claudeMatcher:
      "^(?:Read|Grep|mcp__.+__session_read_file|mcp__.+__session_grep_search|mcp__.+__repo_read_file|mcp__.+__repo_search)$",
    timeout: 10,
    statusMessage: "Checking for a read of a key file...",
  },
  // The original generated-file entry already covers patch, replace, edit and write.
  {
    event: PRE,
    script: "check-generated-file-edit",
    claudeMatcher:
      "^(?:mcp__.+__session_search_replace|mcp__.+__session_edit_file|mcp__.+__session_edit-file|mcp__.+__session_write_file|mcp__.+__session_move_file|mcp__.+__session_rename_file|mcp__.+__session_delete_file|Edit|Write)$",
    leaveOut: [
      "mcp__.+__session_search_replace",
      "mcp__.+__session_edit_file",
      "mcp__.+__session_write_file",
      "Edit",
      "Write",
    ],
    timeout: 10,
    statusMessage: "Checking for generated file edit...",
    edits: "reads-path",
  },
  // This gate can check a known worker's declared intent on a resolved workspace.
  // It cannot authenticate a caller or constrain a shell.
  {
    event: PRE,
    script: "dispatch-intent-write-gate",
    claudeMatcher:
      "^(?:mcp__.+__session_apply_post_merge_state_sync|mcp__.+__session_cleanup|mcp__.+__session_commit|mcp__.+__session_delete|mcp__.+__session_edit-file|mcp__.+__session_migrate|mcp__.+__session_migrate-backend|mcp__.+__session_repair|mcp__.+__session_start|mcp__.+__session_update|mcp__.+__session_pr_approve|mcp__.+__session_pr_check_run_submit|mcp__.+__session_pr_close|mcp__.+__session_pr_create|mcp__.+__session_pr_edit|mcp__.+__session_pr_review_dismiss|mcp__.+__session_pr_review_thread_resolve|mcp__.+__session_write_file|mcp__.+__session_delete_file|mcp__.+__session_create_directory|mcp__.+__session_edit_file|mcp__.+__session_search_replace|mcp__.+__session_move_file|mcp__.+__session_rename_file)$",
    timeout: 30,
    statusMessage: "Checking dispatch-intent write gate...",
  },
  // Codex gets the local refusal only. The cloud join belongs to Claude.
  {
    event: PRE,
    script: "cloud-key-tool",
    claudeMatcher: "^mcp__.+__session_tailnet_key$",
    timeout: 15,
    statusMessage: "Checking a cloud key call...",
  },
  // The Codex GitHub connector names its own tools. Keep the existing GitHub
  // server matcher at its original position, even when the script is shared.
  {
    event: PRE,
    script: "block-github-mcp-pr-writes",
    codexTools: [
      "mcp__codex_apps__github__create_pull_request",
      "mcp__codex_apps__github__convert_pull_request_to_draft",
      "mcp__codex_apps__github__update_pull_request",
      "mcp__codex_apps__github__merge_pull_request",
      "mcp__codex_apps__github__add_review_to_pr",
    ],
    timeout: 30,
    statusMessage: "Checking GitHub connector pull request writes...",
  },
  // Codex message tools, appended after every earlier PreToolUse entry.
  {
    event: PRE,
    script: "handed-back-work-check",
    codexTools: ["request_user_input_async", "send_message_to_user_async", "request_user_input"],
    timeout: 15,
    statusMessage: "Checking for work handed back...",
  },
  {
    event: POST,
    script: "typecheck-on-edit",
    claudeMatcher:
      "^(?:Write|Edit|mcp__.+__session_write_file|mcp__.+__session_edit_file|mcp__.+__session_search_replace)$",
    timeout: 30,
    statusMessage: "Type checking...",
    edits: "reads-path",
  },
  {
    event: POST,
    script: "post-merge-pull",
    claudeMatcher: PR_MERGE_ANY,
    timeout: 20,
    statusMessage: "Pulling latest main...",
  },
  {
    event: POST,
    script: "post-merge-unasked-direction-scan",
    claudeMatcher: PR_MERGE_ANY,
    timeout: 60,
    statusMessage: "Scanning for unasked directions...",
  },
  {
    event: POST,
    script: "deploy-verification-after-merge",
    claudeMatcher: PR_MERGE_ANY,
    timeout: 30,
    statusMessage: "Checking for deploy-surface changes needing post-merge verification...",
  },
  {
    event: POST,
    script: "post-session-start",
    claudeMatcher: SESSION_START,
    timeout: 10,
    statusMessage: "Labeling session...",
  },
  {
    event: POST,
    script: "stamp-session-creator-link",
    claudeMatcher: SESSION_START,
    timeout: 20,
    statusMessage: "Recording the creating conversation for this workspace...",
  },
  {
    event: POST,
    script: "drive-pr-to-convergence",
    claudeMatcher: PR_CREATE,
    timeout: 5,
    statusMessage: "Reminding agent to drive PR to convergence...",
  },
  {
    event: POST,
    script: "stamp-pr-author-link",
    claudeMatcher: PR_CREATE,
    timeout: 20,
    statusMessage: "Recording the authoring conversation for this PR...",
  },
  {
    event: POST,
    script: "bridge-memory-retirement",
    claudeMatcher: "^(?:mcp__.+__session_pr_merge|mcp__.+__tasks_status_set)$",
    timeout: 10,
    statusMessage: "Checking for bridge memories to retire...",
  },
  {
    event: POST,
    script: "two-strikes-record",
    claudeMatcher: "Bash|Edit|Write|Read|Grep|Glob|mcp__.*",
    timeout: 5,
    statusMessage: "Recording 2-strikes streak...",
    edits: "no-path",
  },
  {
    event: POST,
    script: "standing-goal",
    claudeMatcher: "mcp__.*",
    timeout: 30,
    statusMessage: "Checking for a main goal notice...",
  },
  { event: "SessionStart", script: "session-start" },
  {
    event: "SubagentStop",
    script: "typecheck-on-stop",
    timeout: 60,
    statusMessage: "Subagent type check...",
  },
  {
    event: "SubagentStop",
    script: "record-subagent-invocation",
    timeout: 30,
    statusMessage: "Recording subagent invocation...",
  },
  {
    event: "Stop",
    script: "typecheck-on-stop",
    timeout: 60,
    statusMessage: "Final type check...",
  },
  // Stop has no tool. This entry is Codex-only and stays after the type check.
  {
    event: "Stop",
    script: "handed-back-work-check",
    timeout: 15,
    statusMessage: "Checking for work handed back...",
    codexOnly: true,
  },
];

/** The Claude-backed subset. Antigravity inherits only these event/script pairs. */
export const CODEX_TURNED_ON: readonly TurnedOnEntry[] = CODEX_REGISTRATIONS.filter(fromClaude);

const AGENT_REASON =
  "Whether an `Agent` matcher fires when Codex starts a subagent is not known. If it does, the " +
  "script can check nothing: Codex sends the prompt encrypted and no `subagent_type`, and those " +
  "are the two fields it reads.";
const AGENT_NEEDS =
  "A Codex event for a subagent start that carries a readable prompt and the kind of subagent.";

/** Entries of the earlier hand-made Codex list that cannot do their job there. */
export const CODEX_LEFT_OUT: readonly LeftOutEntry[] = [
  {
    event: POST,
    script: "cloud-key-tool",
    claudeMatcher: "^mcp__.+__session_tailnet_key$",
    reason:
      "Only a Claude cloud machine uses the reply. Codex must refuse the call before it runs.",
    needs: "A cloud environment with a verified way to keep the key out of the conversation.",
  },
  ...["check-prompt-watermark", "block-nested-fork-dispatch", "warn-bare-prohibition-dispatch"].map(
    (script) => ({
      event: PRE,
      script,
      claudeMatcher: "Agent",
      reason: AGENT_REASON,
      needs: AGENT_NEEDS,
    })
  ),
  {
    event: PRE,
    script: "loop-preflight-pr-merge-check",
    claudeMatcher: "Skill",
    reason: "No Codex tool named `Skill` is known. Codex reads a skill's file without such a call.",
    needs: "A tool call, or another event, when Codex starts a skill.",
  },
  {
    event: PRE,
    script: "dispatch-pretooluse",
    claudeMatcher: "AskUserQuestion",
    reason: "No Codex tool named `AskUserQuestion` is known.",
    needs: "The name hooks see when Codex asks the person a question, and that call's fields.",
  },
  {
    event: "SessionEnd",
    script: "transcript-ingest-on-session-end",
    reason:
      "The worker it starts finds nothing: transcript ingest reads only Claude Code conversations.",
    needs: "Transcript ingest that reads Codex conversations.",
  },
];
