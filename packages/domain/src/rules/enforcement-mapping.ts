/**
 * Which automatic checks exist, and which agent rules each one backs.
 * Used for defense-in-depth: agent instructions (prevention) + linting (detection).
 *
 * Rule names in `backs` are file names (without .mdc) in .minsky/rules/ or in the
 * shipped set at ./corpus/. A name present in both must be backed in both texts. The lint
 * checks live in ./enforcement-lint-mappings.ts. Checks are sourced from:
 *   - eslint.config.js (custom/* and standard ESLint rules)
 *   - eslint-rules/ (custom ESLint rule implementations)
 *   - .husky/pre-commit → src/hooks/pre-commit.ts
 *   - .husky/commit-msg → src/hooks/commit-msg.ts
 *   - .husky/pre-push
 *   - .github/workflows/ci.yml
 *   - scripts/ (standalone validation scripts)
 *   - .claude/settings.json (Claude Code hooks)
 *   - src/adapters/mcp/ (MCP tool handler validation)
 *
 * Git hook propagation (empirically verified 2026-04-23 in session daa49e7c):
 *   - .git/config sets core.hooksPath = .husky/_
 *   - .husky/_/ contains executable hook scripts (rwxr-xr-x) for all git events
 *   - Active project hooks in .husky/: commit-msg, post-commit, post-merge, pre-commit, pre-push
 *   - `bun install` runs `husky` via the `prepare` script → hooks are installed in clones
 *   - Empirical test: `session_commit` on a file with `const x: number = "not a number"`
 *     → pre-commit hook ran tsgo, detected TS2322, and blocked the commit
 *   - Conclusion: git hooks fire correctly in session clones via `session_commit`
 */

import { LINT_MAPPINGS } from "./enforcement-lint-mappings";
import type {
  EnforcementMapping,
  EnforcementMechanism,
  NonEnforcementHook,
} from "./enforcement-types";

export type { EnforcementMapping, LintMechanism } from "./enforcement-types";
export { SET_ASIDE_LINT_RULES } from "./enforcement-lint-mappings";

/** Git hooks and CI jobs that are not single lint rules. */
const PIPELINE_MAPPINGS: EnforcementMapping[] = [
  {
    id: "staged-formatting",
    backs: { rules: ["code-style"] },
    mechanisms: [
      {
        type: "git-hook",
        name: "pre-commit: format",
        description:
          "Pre-commit hook runs lint-staged: Prettier on staged .ts, .tsx, .js, .json and .md, and `eslint --fix` on .ts and .js with its failures ignored",
        configPath: "src/hooks/pre-commit.ts",
        portability: "portable",
      },
      {
        type: "ci-check",
        name: "CI: format:check",
        description: "CI runs `bun run format:check` on pushes and PRs to main",
        configPath: ".github/workflows/ci.yml",
        portability: "portable",
      },
    ],
  },
  {
    id: "secret-scanning",
    backs: { none: "no rule file states that secrets must not be committed" },
    mechanisms: [
      {
        type: "git-hook",
        name: "pre-commit: gitleaks",
        description: "Pre-commit hook runs gitleaks over staged changes and blocks on a finding",
        configPath: "src/hooks/pre-commit.ts",
        portability: "portable",
      },
    ],
  },
  // One step of the pre-commit pipeline. `pipelineStep` is the name the pipeline
  // file gives the step; whether the pipeline still has it is read from that file.
  {
    id: "doc-task-id-check",
    backs: { rules: ["work-completion"] },
    mechanisms: [
      {
        type: "git-hook",
        name: "pre-commit: doc-task-id-check",
        description:
          "Pre-commit step that blocks a commit whose staged diff adds a line with a task ID to a README.md, a DEPLOY.md or a Markdown file under docs/; MINSKY_HOOK_OVERRIDE=doc-task-id-check skips it",
        notCovered:
          "only added lines are checked; a task ID already in a file, and one written in another form than the project's own, pass",
        configPath: "src/hooks/pre-commit.ts",
        pipelineStep: "doc-task-id-check",
        portability: "portable",
      },
    ],
  },
  {
    id: "temporary-mechanism-check",
    backs: { rules: ["work-completion"] },
    mechanisms: [
      {
        type: "git-hook",
        name: "pre-commit: temporary-mechanism-check",
        description:
          "Warn-only pre-commit step that reports added code comments calling a mechanism temporary without naming both a retiring task ID and an escalation limit (count or time window); logs decision=warn and never blocks",
        notCovered:
          "only warns and never refuses; only newly added JS/TS comments are checked (old comments, moved lines, and prose in rules/skills/specs/memories are out of scope)",
        configPath: "src/hooks/pre-commit.ts",
        pipelineStep: "temporary-mechanism-check",
        portability: "portable",
      },
    ],
  },
  {
    id: "testing-standards",
    backs: { rules: ["testing-standards", "tests"] },
    mechanisms: [
      {
        type: "git-hook",
        name: "pre-commit: related tests",
        description:
          "Pre-commit hook runs only the tests related to the staged files (scripts/run-related-tests.ts), not the full suite; none related passes, and an override env var skips it",
        configPath: "src/hooks/pre-commit.ts",
        portability: "portable",
      },
      {
        type: "git-hook",
        name: "pre-push: change-scoped tests",
        description:
          "Pre-push hook runs scripts/run-tests-gated.ts: main-suite tests affected by the branch's changes; the whole suite if no merge base resolves or MINSKY_PREPUSH_FULL_SUITE=1. MINSKY_SKIP_PREPUSH_TESTS=1 skips it",
        configPath: ".husky/pre-push",
        portability: "portable",
      },
      {
        type: "ci-check",
        name: "CI: test",
        description:
          "CI runs the sharded main suite (`bun run test:sharded`) and separate steps for the reviewer service, hooks, Cockpit components and ESLint rules",
        configPath: ".github/workflows/ci.yml",
        portability: "portable",
      },
    ],
  },
  {
    id: "dont-ignore-errors",
    backs: { rules: ["dont-ignore-errors", "user-preferences"] },
    mechanisms: [
      {
        type: "git-hook",
        name: "pre-commit: ESLint validation",
        description:
          "Pre-commit hook runs ESLint over staged JavaScript and TypeScript files and blocks on any error or warning; a commit with none skips it",
        configPath: "src/hooks/pre-commit.ts",
        portability: "portable",
      },
      {
        type: "ci-check",
        name: "CI: lint",
        description:
          "CI runs `bun run lint:strict` over the whole repo, with prettier/prettier turned off",
        configPath: ".github/workflows/ci.yml",
        portability: "portable",
      },
    ],
  },
];

/** Claude Code hooks and MCP command logic. */
const GUARD_MAPPINGS: EnforcementMapping[] = [
  // ── Claude Code hooks ──────────────────────────────────────────────────────

  // PreToolUse: prompt watermark gate
  {
    id: "prompt-watermark-enforcement",
    backs: { rules: ["subagent-routing"] },
    mechanisms: [
      {
        type: "claude-code-hook",
        name: "PreToolUse[Agent]: check-prompt-watermark.ts",
        description:
          "For workspace paths and write tools, requires the session_generate_prompt marker and a matching prompt hash. Read-only subagent types are exempt.",
        enforces: "refuses a subagent dispatch whose prompt was not generated for it",
        configPath: ".claude/hooks/check-prompt-watermark.ts",
        portability: "harness-trapped",
      },
    ],
  },

  // PreToolUse: block raw git/gh CLI
  {
    id: "mcp-tool-preference",
    backs: { none: "no rule file requires MCP tools over the git and gh CLIs" },
    mechanisms: [
      {
        type: "claude-code-hook",
        name: "PreToolUse[Bash|session_exec]: block-git-gh-cli.ts",
        description:
          "Denies git and gh CLI invocations in Bash and session_exec when a purpose-built MCP tool exists; git status, reset, stash and restore are allowed through session_exec. MINSKY_HOOK_OVERRIDE is the documented override",
        configPath: ".claude/hooks/block-git-gh-cli.ts",
        portability: "harness-trapped",
      },
    ],
  },

  // PreToolUse: require review before merge
  {
    id: "review-before-merge",
    backs: { rules: ["task-lifecycle-verification", "minsky-session-workflow"] },
    mechanisms: [
      {
        type: "claude-code-hook",
        name: "PreToolUse[session_pr_merge]: require-review-before-merge.ts",
        description:
          "Denies session_pr_merge without a review on the current head covering spec verification and documentation impact, with blocking findings or a failed smoke test, or when CI did not run, bundle-boot smoke or typecheck-infra failed, or required checks did not pass. Separate MINSKY_SKIP_* variables and an operator-approved grant can override parts of it. Not covered: it accepts a review with no blocking findings, not only an approval, and it does not see merges run with the minsky command line",
        enforces: "refuses a merge without a review of the latest commit and passing checks",
        notCovered:
          "a review with no blocking findings is accepted, not only an approval, and merges run with the minsky command line are not checked",
        configPath: ".claude/hooks/require-review-before-merge.ts",
        portability: "harness-trapped",
      },
    ],
  },

  // PreToolUse: block GitHub MCP PR writes
  {
    id: "pr-identity-provenance",
    backs: { none: "no rule file states that PR writes must not use the GitHub MCP tools" },
    mechanisms: [
      {
        type: "claude-code-hook",
        name: "PreToolUse[mcp__github__*_pull_request*]: block-github-mcp-pr-writes.ts",
        description:
          "Blocks direct GitHub MCP PR-write operations (create, update, merge, review_write) in favor of Minsky session equivalents; ensures PR provenance is tracked",
        configPath: ".claude/hooks/block-github-mcp-pr-writes.ts",
        portability: "harness-trapped",
      },
    ],
  },

  // PostToolUse: incremental typecheck on file edits
  {
    id: "incremental-typecheck",
    backs: { rules: ["dont-ignore-errors"] },
    mechanisms: [
      {
        type: "claude-code-hook",
        name: "PostToolUse[Write|Edit|session_*_file|session_search_replace]: typecheck-on-edit.ts",
        description:
          "Runs tsgo (native TypeScript compiler) after every file write or edit; surfaces type errors immediately without waiting for pre-commit",
        enforces: "type-checks after each file edit",
        configPath: ".claude/hooks/typecheck-on-edit.ts",
        portability: "harness-trapped",
      },
    ],
  },

  // PreToolUse: validate task spec structure before creation
  {
    id: "task-spec-validation",
    backs: {
      none: "key-workflows only names the sections /create-task writes; no rule file requires them",
    },
    mechanisms: [
      {
        type: "claude-code-hook",
        name: "PreToolUse[tasks_create]: validate-task-spec.ts",
        description:
          "Denies tasks_create when a spec of 100 characters or more lacks a '## Success Criteria' or '## Acceptance Tests' section; kind work-package is exempt",
        configPath: ".claude/hooks/validate-task-spec.ts",
        portability: "harness-trapped",
      },
    ],
  },

  // PostToolUse: pull main after merge
  {
    id: "post-merge-sync",
    backs: { none: "no rule file asks for main to be pulled after a merge" },
    mechanisms: [
      {
        type: "claude-code-hook",
        name: "PostToolUse[session_pr_merge|merge_pull_request]: post-merge-pull.ts",
        description:
          "Pulls the latest main branch into the local workspace after a PR merge; keeps the main workspace current without manual git pull",
        configPath: ".claude/hooks/post-merge-pull.ts",
        portability: "harness-trapped",
      },
    ],
  },

  // Stop/SubagentStop: typecheck gate before completion
  {
    id: "typecheck-gate",
    backs: { rules: ["dont-ignore-errors"] },
    mechanisms: [
      {
        type: "claude-code-hook",
        name: "Stop/SubagentStop: typecheck-on-stop.ts",
        description:
          "Runs tsgo on Stop and SubagentStop events; blocks task/subagent completion if TypeScript errors are present, ensuring no type regressions are left behind. After 3 consecutive identical checks with no change (mt#5424) it ends the turn as UNRESOLVED (continue:false + stopReason) instead of blocking again — never a pass",
        enforces: "stops the agent from finishing while there are type errors",
        configPath: ".claude/hooks/typecheck-on-stop.ts",
        portability: "harness-trapped",
      },
    ],
  },

  // ── Claude Code merge gates (PreToolUse[session_pr_merge]) ─────────────────
  // mt#975: this block + the two below were added to give the bidirectional
  // parity test (see enforcement-mapping.test.ts "settings.json parity") full
  // coverage of every hook registered in .claude/settings.json — the exact
  // defect class that let require-acceptance-tests-before-done.ts sit
  // unregistered and undetected until this task deleted it.

  {
    id: "subagent-merge-capability",
    backs: {
      none: "only the guard index (hook-files) describes it, and no rule file tells an agent to do this",
    },
    mechanisms: [
      {
        type: "claude-code-hook",
        name: "PreToolUse[session_pr_merge]: block-subagent-merge-without-grant.ts",
        description:
          "Blocks a subagent from calling session_pr_merge unless the main agent has granted merge capability for that session; prevents subagents from merging on their own authority",
        configPath: ".claude/hooks/block-subagent-merge-without-grant.ts",
        portability: "harness-trapped",
      },
    ],
  },

  {
    id: "execution-evidence-gate",
    backs: {
      none: "only the guard index (hook-files) describes it, and no rule file tells an agent to do this",
    },
    mechanisms: [
      {
        type: "claude-code-hook",
        name: "PreToolUse[session_pr_merge]: require-execution-evidence-before-merge.ts",
        description:
          "Denies session_pr_merge when a PR newly adds .ts/.tsx test files or scripts/*.ts and its body has no filled-in 'Execution evidence:' block, unless the title carries [unverified-tests]. The per-acceptance-test and per-criterion cross-references only warn",
        configPath: ".claude/hooks/require-execution-evidence-before-merge.ts",
        portability: "harness-trapped",
      },
    ],
  },

  {
    id: "success-criteria-injection",
    backs: { rules: ["work-completion"] },
    mechanisms: [
      {
        type: "claude-code-hook",
        name: "PreToolUse[session_pr_create]: inject-success-criteria.ts",
        description:
          "Surfaces the bound task's '## Success Criteria' verbatim at PR-creation time, so they are confronted at the moment of shipping rather than recalled from having written them (mt#3350; mem#736 R2). Paired with the merge-time success-criteria cross-reference inside require-execution-evidence-before-merge.ts, which warns when a mechanically-executable criterion's output is absent from the 'Execution evidence:' block and carries no '[scN-deferred: mt#NNNN]' marker. Both halves are log-only per the mt#2263 calibration ladder; MINSKY_SKIP_SC_COVERAGE is the documented override for the merge-time half. Exists because the prose tier for this class (/implement-task §7 item 5) has a measured 14x recurrence across 13 PRs.",
        enforces: "shows the task success criteria when a pull request is created",
        configPath: ".claude/hooks/inject-success-criteria.ts",
        portability: "harness-trapped",
      },
    ],
  },

  {
    id: "deploy-verification-gate",
    backs: {
      none: "only the guard index (hook-files) describes it, and no rule file tells an agent to do this",
    },
    mechanisms: [
      {
        type: "claude-code-hook",
        name: "PreToolUse[session_pr_merge]: require-deploy-verification-before-merge.ts",
        description:
          "Blocks session_pr_merge on deploy/infra PRs and tray usability-claim PRs that lack a deploy-verification commitment. MINSKY_SKIP_DEPLOY_VERIFY / MINSKY_SKIP_USABILITY_CLAIM_CHECK are the documented overrides.",
        configPath: ".claude/hooks/require-deploy-verification-before-merge.ts",
        portability: "harness-trapped",
      },
    ],
  },

  {
    id: "growth-justification-gate",
    backs: { rules: ["key-architecture"] },
    mechanisms: [
      {
        type: "claude-code-hook",
        name: "PreToolUse[session_pr_merge]: require-growth-justification-before-merge.ts",
        description:
          "Denies session_pr_merge for a PR touching .minsky/rules/ whose body has no filled-in 'Size-budget justification:' section, in two cases: a rule it touched is over the per-rule size ceiling, even if it was already over before the PR, or CLAUDE.md grows by more than 2000 bytes. MINSKY_SKIP_SIZE_JUSTIFICATION is the documented override",
        enforces: "refuses a merge that grows the rule text without a stated reason",
        configPath: ".claude/hooks/require-growth-justification-before-merge.ts",
        portability: "harness-trapped",
      },
    ],
  },

  {
    id: "out-of-band-merge-guard",
    backs: {
      none: "only the guard index (hook-files) describes it, and no rule file tells an agent to do this",
    },
    mechanisms: [
      {
        type: "claude-code-hook",
        name: "PreToolUse[session_pr_merge|Bash|session_exec]: block-out-of-band-merge.ts",
        description:
          "Denies a merge whose PR body describes an unconfirmed out-of-band step. MINSKY_ACK_OOB_MERGE is the documented override",
        configPath: ".claude/hooks/block-out-of-band-merge.ts",
        portability: "harness-trapped",
      },
    ],
  },

  // ── Claude Code dispatch/session gates ──────────────────────────────────────

  {
    id: "nested-fork-dispatch-guard",
    backs: { rules: ["subagent-routing"] },
    mechanisms: [
      {
        type: "claude-code-hook",
        name: "PreToolUse[Agent]: block-nested-fork-dispatch.ts",
        description:
          "Denies a nested fork-type Agent dispatch (a subagent dispatching another fork) unless a live dispatch-intent declaration already covers the calling session. MINSKY_ALLOW_NESTED_FORK is the documented override (mt#3045).",
        enforces: "refuses a subagent that forks another subagent",
        configPath: ".claude/hooks/block-nested-fork-dispatch.ts",
        portability: "harness-trapped",
      },
    ],
  },

  {
    id: "bypass-merge-guard",
    backs: { rules: ["task-lifecycle-verification"] },
    mechanisms: [
      {
        type: "claude-code-hook",
        name: "PreToolUse[Bash|session_exec]: block-subagent-bypass-merge.ts",
        description:
          "Denies `gh api PUT .../merge` from any agent. A subagent has no override; the main agent can use MINSKY_FORCE_BYPASS",
        enforces: "refuses a merge that skips review",
        configPath: ".claude/hooks/block-subagent-bypass-merge.ts",
        portability: "harness-trapped",
      },
    ],
  },

  {
    id: "required-checks-guard",
    backs: { rules: ["tests"] },
    mechanisms: [
      {
        type: "claude-code-hook",
        name: "PreToolUse[Bash|session_exec]: require-checks-on-bypass-merge.ts",
        description:
          "Denies a bypass-merge unless the base branch's required status checks have succeeded. MINSKY_SKIP_REQUIRED_CHECKS is the documented override",
        enforces: "refuses a review-skipping merge while required checks are failing",
        configPath: ".claude/hooks/require-checks-on-bypass-merge.ts",
        portability: "harness-trapped",
      },
    ],
  },

  {
    id: "standing-goal",
    backs: { rules: ["work-completion"] },
    mechanisms: [
      {
        type: "claude-code-hook",
        name: "PreToolUse[session_start|tasks_dispatch|Agent|Task]: standing-goal.ts",
        description:
          "After confirmed delivery, pauses one unrelated start in the chat that still holds an unanswered main goal. PostToolUse checks delivery.",
        enforces: "brings the outstanding goal back before starting other work",
        configPath: ".claude/hooks/standing-goal.ts",
        portability: "harness-trapped",
      },
    ],
  },

  {
    id: "parallel-work-guard",
    backs: { rules: ["user-preferences"] },
    mechanisms: [
      {
        type: "claude-code-hook",
        name: "PreToolUse[session_start|tasks_dispatch|tasks_create]: parallel-work-guard.ts",
        description:
          "Blocks starting parallel work on a task another actor already has an open PR/session for, and blocks creating a duplicate sibling task. MINSKY_FORCE_PARALLEL / MINSKY_FORCE_DUPLICATE_OK are the documented overrides.",
        enforces: "refuses to start work someone else already has open",
        configPath: ".claude/hooks/parallel-work-guard.ts",
        portability: "harness-trapped",
      },
    ],
  },

  {
    id: "spec-read-gate",
    backs: {
      none: "only the guard index (hook-files) describes it, and no rule file tells an agent to do this",
    },
    mechanisms: [
      {
        type: "claude-code-hook",
        name: "PreToolUse[tasks_status_set|session_start|tasks_dispatch|asks_create|asks_edit]: check-task-spec-read.ts",
        description:
          "Blocks a status-transition or session-binding operation on a task whose spec was not read this conversation. On the ask surfaces (asks_create/asks_edit, mt#4551) the same check ADVISES instead of blocking: an ask recommends a task rather than acting on one, and denying one can strand an escalation. MINSKY_SKIP_SPEC_READ_CHECK is the documented override for both legs.",
        configPath: ".claude/hooks/check-task-spec-read.ts",
        portability: "harness-trapped",
      },
    ],
  },

  {
    id: "branch-freshness-gate",
    backs: {
      none: "only the guard index (hook-files) describes it, and no rule file tells an agent to do this",
    },
    mechanisms: [
      {
        type: "claude-code-hook",
        name: "PreToolUse[session_commit|session_pr_create|session_pr_edit]: check-branch-fresh.ts",
        description:
          "Denies a commit or PR operation when new commits on main overlap the branch's diff, or the overlap check cannot decide. MINSKY_SKIP_FRESHNESS is the documented override",
        configPath: ".claude/hooks/check-branch-fresh.ts",
        portability: "harness-trapped",
      },
    ],
  },

  {
    id: "generated-file-edit-guard",
    backs: { rules: ["hook-files", "skill-authoring", "minsky-rule-selection"] },
    mechanisms: [
      {
        type: "claude-code-hook",
        name: "PreToolUse[Edit|Write|session_*_file]: check-generated-file-edit.ts",
        description:
          "Blocks direct edits to generated files (e.g. .claude/hooks/* compiled from .minsky/hooks/*), and moving, renaming or deleting them through a session tool. A generated file whose source is gone may be deleted. MINSKY_FORCE_EDIT_GENERATED is the documented override.",
        enforces: "refuses edits to generated files",
        notCovered: "edits made by shell commands are not checked",
        configPath: ".claude/hooks/check-generated-file-edit.ts",
        portability: "harness-trapped",
      },
    ],
  },

  {
    id: "dispatch-intent-write-gate",
    backs: { rules: ["subagent-routing"] },
    mechanisms: [
      {
        type: "claude-code-hook",
        name: "PreToolUse[session_*]: dispatch-intent-write-gate.ts",
        description:
          "Denies a subagent the session tools that change files, commits, the session or its pull request, on a session under a declared read-only dispatch intent, whichever agent_id calls them (mt#2865). Posting a review stays allowed; the hook lists its exceptions with a reason.",
        enforces:
          "refuses session tools that change something to a subagent declared read-only, except posting a review",
        notCovered: "shell, git, task and memory changes are not checked",
        configPath: ".claude/hooks/dispatch-intent-write-gate.ts",
        portability: "harness-trapped",
      },
    ],
  },

  {
    id: "task-status-workflow-protocol",
    backs: { rules: ["task-status-workflow-protocol", "minsky-session-workflow"] },
    mechanisms: [
      {
        type: "claude-code-hook",
        name: "PreToolUse[tasks_status_set]: tasks-status-set-guard.ts",
        description:
          "Denies a tasks_status_set transition that the status state machine does not allow for the task's kind; allows the call if the task cannot be read. Not covered: DONE set by hand from IN-REVIEW or READY, IN-REVIEW set while code is still being written, and status changes made with the minsky command line",
        enforces: "refuses task status changes the workflow does not allow",
        notCovered:
          "it allows setting DONE from IN-REVIEW or READY by hand, and IN-REVIEW while code is still being written, and status changes made with the minsky command line are not checked",
        configPath: ".claude/hooks/tasks-status-set-guard.ts",
        portability: "harness-trapped",
      },
    ],
  },

  {
    id: "ask-permission-bridge",
    backs: {
      none: "only the guard index (hook-files) describes it, and no rule file tells an agent to do this",
    },
    mechanisms: [
      {
        type: "claude-code-hook",
        name: "PreToolUse[Bash|session_exec]: ask-permission-bridge.ts",
        description:
          "For the main agent only, allows a command covered by a live grant tied to an operator-approved Ask. Another hook's deny still outranks the allow",
        configPath: ".claude/hooks/ask-permission-bridge.ts",
        portability: "harness-trapped",
      },
    ],
  },

  {
    id: "cloud-key-tool",
    backs: {
      none: "a part of connecting a Claude cloud machine, and no rule file tells an agent to do this",
    },
    mechanisms: [
      {
        type: "claude-code-hook",
        name: "PreToolUse and PostToolUse[session_tailnet_key]: cloud-key-tool.ts",
        description:
          "Refuses the key tool on a connected machine and outside Claude cloud sessions; allows it only for a connector's server, then joins the machine with the key while replacing the answer; for another server it decides nothing before the call and does not join after it",
        configPath: ".claude/hooks/cloud-key-tool.ts",
        portability: "harness-trapped",
      },
    ],
  },

  {
    id: "main-workspace-edit-guard",
    backs: { rules: ["user-preferences", "minsky-session-workflow"] },
    mechanisms: [
      {
        type: "claude-code-hook",
        name: "PreToolUse[Edit|Write|NotebookEdit]: require-session-for-main-workspace-edits.ts",
        description:
          "Blocks Edit/Write/NotebookEdit against files inside the main workspace outside any session workspace; enforces that all code edits happen in a session (mt#1099).",
        enforces: "refuses edits to the main checkout",
        notCovered: "edits made by shell commands are not checked",
        configPath: ".claude/hooks/require-session-for-main-workspace-edits.ts",
        portability: "harness-trapped",
      },
    ],
  },

  // ── Guards that run through the PreToolUse guard dispatcher ────────────────
  // Their script is not a settings command. `configPath` names the dispatcher and
  // `dispatcherGuard` the guard's name in the dispatcher's table; whether the table
  // names the guard is read from the table itself (./guard-tables.ts).
  {
    id: "secret-print-guard",
    backs: { rules: ["terminal-command-best-practices"] },
    mechanisms: [
      {
        type: "claude-code-hook",
        name: "PreToolUse[Bash|mcp__minsky__session_exec|Read|Grep|mcp__minsky__session_read_file|mcp__minsky__session_grep_search|mcp__minsky__repo_read_file|mcp__minsky__repo_search]: block-secret-file-read (a guard of dispatch-pretooluse.ts)",
        description:
          "Denies a shell command that prints a file from its lists of secret-bearing files, runs scripts/drizzle-config-loader.ts directly, lists processes with their arguments, lists Railway variables, or dumps the environment; and a Read of the protected config folder, the key files or a listed file name, a content Grep of those files, and a read or content search of them through Minsky's file tools. MINSKY_ALLOW_SECRET_FILE_READ=1 lets all of it through",
        enforces: "refuses a command that would print a known secret file or secret listing",
        notCovered:
          "only fixed file names, one script, process listings, Railway variables and env/printenv dumps are matched; other output that holds a secret is not checked",
        configPath: ".claude/hooks/dispatch-pretooluse.ts",
        dispatcherGuard: "block-secret-file-read",
        portability: "harness-trapped",
      },
    ],
  },
  {
    id: "live-cluster-deletion-guard",
    backs: { rules: ["operational-safety-dry-run-first"] },
    mechanisms: [
      {
        type: "claude-code-hook",
        name: "PreToolUse[Bash|mcp__minsky__session_exec|mcp__terminal__run_in_terminal|Monitor]: block-live-cluster-deletion (a guard of dispatch-pretooluse.ts)",
        description:
          "Denies a command that deletes the cluster local-minsky or all clusters, a minikube delete without a profile, removing or stopping the cluster's, the backup's or the old database containers and volumes, the system, volume and container prunes, and stopping the backup's compose project",
        enforces: "refuses a command that would delete the live cluster or its data",
        notCovered:
          "only the command text is read: a script that calls minikube or docker itself, a name held in a variable given to docker, kubectl commands and a person's own terminal are not checked",
        configPath: ".claude/hooks/dispatch-pretooluse.ts",
        dispatcherGuard: "block-live-cluster-deletion",
        portability: "harness-trapped",
      },
    ],
  },
  {
    id: "codex-app-open-guard",
    backs: { none: "no rule file states that agents must not raise an app on a person's Mac" },
    mechanisms: [
      {
        type: "claude-code-hook",
        name: "PreToolUse[Bash|mcp__minsky__session_exec|mcp__terminal__run_in_terminal|Monitor]: block-codex-app-open (a guard of dispatch-pretooluse.ts)",
        description:
          "Denies `open` with a codex: address or the ChatGPT app's name, id or path, and an osascript that activates, launches or opens the app",
        enforces: "refuses a command that raises the ChatGPT app and takes the operator's keyboard",
        notCovered:
          "only the command text is read: a script or another language that calls open, a script file given to osascript, an address held in a variable and Codex chats are not checked",
        configPath: ".claude/hooks/dispatch-pretooluse.ts",
        dispatcherGuard: "block-codex-app-open",
        portability: "harness-trapped",
      },
    ],
  },
  {
    id: "guessed-workspace-path-guard",
    backs: { rules: ["sequence-dependent-tool-calls"] },
    mechanisms: [
      {
        type: "claude-code-hook",
        name: "PreToolUse[Bash|mcp__minsky__session_exec]: check-guessed-session-path (a guard of dispatch-pretooluse.ts)",
        description:
          "Denies a shell command that names an absolute path through state/minsky/sessions/<id> whose folder does not exist. MINSKY_SKIP_SESSION_PATH_CHECK=1 lets it through",
        enforces: "refuses a shell command on a workspace folder that does not exist",
        notCovered:
          "only absolute workspace paths in shell commands are checked; a guessed session id given to a tool, a guessed pull request number and a relative path are not",
        configPath: ".claude/hooks/dispatch-pretooluse.ts",
        dispatcherGuard: "check-guessed-session-path",
        portability: "harness-trapped",
      },
    ],
  },

  {
    id: "loop-preflight-check",
    backs: { none: "no rule file states anything about /loop on a closed PR or task" },
    mechanisms: [
      {
        type: "claude-code-hook",
        name: "PreToolUse[Skill]: loop-preflight-pr-merge-check.ts",
        description:
          "Blocks invoking the /loop skill against a PR or task already in a terminal (merged/closed/done) state, preventing hours of orphan-commit iteration on a closed branch (mt#1496).",
        configPath: ".claude/hooks/loop-preflight-pr-merge-check.ts",
        portability: "harness-trapped",
      },
    ],
  },

  // ── Claude Code operational hooks (not enforcement — UX/automation) ────────
  // See NON_ENFORCEMENT_CLAUDE_HOOKS below for the full, test-checked list of
  // settings.json-registered hooks (dispatchers, observers, operational
  // automation) deliberately excluded from this array.

  // ── MCP tool-level enforcement ─────────────────────────────────────────────

  // guardProjectSetup(): config presence gate
  {
    id: "project-setup-guard",
    backs: { none: "no rule file states that commands need an initialized project" },
    mechanisms: [
      {
        type: "mcp-tool-logic",
        name: "guardProjectSetup()",
        description:
          "Rejects non-exempt MCP and CLI commands when the project configuration is absent. In hosted mode it instead rejects commands that need local git or a workspace",
        configPath: "packages/domain/src/configuration/guard.ts",
        portability: "portable",
      },
    ],
  },

  // validateNoPrExists(): duplicate PR prevention
  {
    id: "duplicate-pr-prevention",
    backs: { none: "no rule file states anything about creating a second PR" },
    mechanisms: [
      {
        type: "mcp-tool-logic",
        name: "validateNoPrExists()",
        description:
          "Refuses session_pr_create when the session record already carries a PR, and names the edit command; proceeds if the session cannot be looked up",
        configPath: "src/adapters/shared/commands/session/pr-create-command.ts",
        portability: "portable",
      },
    ],
  },

  // command.validate() pipeline
  {
    id: "command-validation",
    backs: { none: "no rule file states anything about command input validation" },
    mechanisms: [
      {
        type: "mcp-tool-logic",
        name: "command.validate() pipeline",
        description:
          "Runs a command's optional validate() step before its execute() on the MCP path",
        configPath: "src/adapters/mcp/shared-command-integration.ts",
        portability: "portable",
      },
    ],
  },
];

/**
 * Claude Code hooks registered in .claude/settings.json that are deliberately NOT
 * enforcement mechanisms: guard-dispatcher entrypoints that fan out to
 * individually-registered GUARD_REGISTRY sub-guards (not 1:1 with a single rule),
 * observers/recorders that make no permission decision, calibration-mode
 * detectors that default to log-only, and pure UX/operational automation.
 *
 * mt#975: this list exists so the settings.json parity test (see
 * enforcement-mapping.test.ts) can require every registered hook to be
 * EXPLICITLY triaged into either ENFORCEMENT_MAPPINGS or here — closing the
 * gap that let require-acceptance-tests-before-done.ts sit in the tree,
 * unregistered in settings.json AND untracked in enforcement-mapping.ts,
 * until this task found and deleted it. A hook landing in neither place now
 * fails the test instead of rotting silently.
 */
export const NON_ENFORCEMENT_CLAUDE_HOOKS: NonEnforcementHook[] = [
  {
    configPath: ".claude/hooks/handoff-at-work-boundary.ts",
    reason:
      "PostToolUse recorder (mt#5042); at a work boundary — a merge, a PR landing, a tasks_status_set to DONE — records the session's context fill and whether a trigger at the pre-registered 650K threshold would have fired. Enforces no rule: it returns a reading to its own caller, writes an empty hook output, and neither denies nor injects. The rule it would eventually enforce (work-completion.mdc's category-(c) amendment, drafted in mt#2531 §Authorization) is deliberately NOT landed — v1 acts on nothing, so there is nothing to authorize yet, and the threshold is the least-grounded part of the design",
  },
  {
    configPath: ".claude/hooks/coverage-claim-path-detector.ts",
    reason:
      "PreToolUse recorder (mt#4426); on a write to a TS-ish file, records comments that claim coverage/convention/precedent at a path which does not resolve. Enforces no rule: it returns null on every path, emits no hook output, and ships log-only per the ADR-024 ladder — a flip to live is a separate disposition through /calibration-review's Ask path. Its measured precision (21 of 22 corpus fires real) is the input to that decision, not a substitute for it",
  },
  {
    configPath: ".claude/hooks/warn-main-workspace-mutation.ts",
    reason:
      "PostToolUse observer (mt#2358); injects an advisory naming tracked MAIN-workspace files that became modified during a Bash call, and records a fire-log entry. Enforces no rule — it cannot block a write that already happened, and it ships advisory because a deliberate main-workspace edit is an unmeasured false-positive class",
  },
  // ── Guard-dispatcher entrypoints (ADR-028): fan out to GUARD_REGISTRY, not 1:1 with a rule ──
  {
    configPath: ".claude/hooks/dispatch-pretooluse.ts",
    reason:
      "PreToolUse guard-dispatcher; routes to individually-registered GUARD_REGISTRY sub-guards (e.g. check-guessed-session-path), not itself one rule's mechanism",
  },
  {
    configPath: ".claude/hooks/dispatch-stop.ts",
    reason:
      "Stop guard-dispatcher; routes to GUARD_REGISTRY Stop-event sub-guards (e.g. turn-end-retro-scan)",
  },
  {
    configPath: ".claude/hooks/dispatch-userpromptsubmit.ts",
    reason:
      "UserPromptSubmit guard-dispatcher; routes to 20+ GUARD_REGISTRY sub-guards (detectors, injectors, calibration-review cadence)",
  },

  // ── Display transforms: rewrite what is shown, decide nothing ──
  {
    configPath: ".claude/hooks/linkify-message-display.ts",
    reason:
      "MessageDisplay text transform (mt#2565); rewrites bare mt#NNNN / PR #N into deeplinks as a message is displayed and enforces no rule — it never denies, never injects context, and leaves the stored transcript untouched",
  },

  // ── Calibration-mode detectors: default to log-only, not yet graduated to blocking ──
  {
    configPath: ".claude/hooks/warn-bare-prohibition-dispatch.ts",
    reason:
      "Calibration-first observer (mt#3162); graduation to blocking is tracked separately at mt#3167 per hook-observers.mdc",
  },

  // ── Pure observers/recorders: no permission decision, fail-open ──
  {
    configPath: ".claude/hooks/record-conversation-run-state.ts",
    reason:
      "mt#3161 run-state writer; explicitly an observer per its own settings.json annotations, fail-open on every event",
  },
  {
    configPath: ".claude/hooks/pr-wait-by-timer.ts",
    reason:
      "mt#6293 timer-wait observer: a PostToolUse advisory and record when a pull request wait is done with a sleep or a tiny timeout; no permission decision, fail-open (hook-observers.mdc)",
  },
  {
    configPath: ".claude/hooks/new-repository-branch-protection.ts",
    reason:
      "mt#6327 new-repository observer: a PostToolUse advisory naming the command that previews and applies the default-branch standard after a repository is created; no permission decision, fail-open (hook-observers.mdc)",
  },
  {
    configPath: ".claude/hooks/verify-subagent-model.ts",
    reason:
      "mt#3257 subagent model-tier verification — PostToolUse observer that warns on requested-vs-resolved mismatch; no permission decision, fail-open (hook-observers.mdc)",
  },
  {
    configPath: ".claude/hooks/warn-peer-task-activity.ts",
    reason:
      "mt#4494 peer-activity advisory — reads the task event ledger on tasks_status_set and injects additionalContext naming any session.started / recent status change; never denies, fail-open on a degraded DB path. Deliberately advisory rather than blocking: denying is the prevention side of the substrate RFC's Open question 4 (Notion 367937f0, Draft), a principal-level design-philosophy question this hook must not settle as a side effect",
  },
  {
    configPath: ".claude/hooks/visible-chat-claim.ts",
    reason:
      "mt#7031 record-check advisory — after successful tasks_spec_patch, tasks_spec_search_replace, tasks_edit, memory_create or memory_patch, compares chat-delivery claim sentences against visible assistant transcript text in the preceding ten minutes; injects additionalContext with the quoted sentence when unsupported; never denies",
  },
  {
    configPath: ".claude/hooks/warn-stale-forward-reference.ts",
    reason:
      "mt#4535 stale-forward-reference advisory — on a DONE transition only, scans the ADR and rule corpus for paragraphs that describe this task's deliverable as future work and injects them as reconciliation candidates; never denies, fails open on a degraded DB path or an unreadable corpus. Log-only by design: the description-path match is a title-token heuristic whose false-positive rate against the corpus is unmeasured, so the calibration record ships before any enforcement",
  },
  {
    configPath: ".claude/hooks/compose-step.ts",
    reason:
      "mt#6182 — counts a turn's tool calls, gives one note to compose the closing message, and logs at the end of the turn whether it was composed; advisory and recording, denies nothing (hook-observers.mdc)",
  },
  {
    configPath: ".claude/hooks/duplicate-check-result.ts",
    reason:
      "mt#4336 adds an advisory to the matching successful create after a skipped standalone duplicate check. This observer never denies or approves a call.",
  },
  {
    configPath: ".claude/hooks/record-connector-call.ts",
    reason:
      "mt#5989 — records a worker-starting connector call for the server to use once; recording, denies nothing",
  },
  {
    configPath: ".claude/hooks/record-agent-launch.ts",
    reason:
      "mt#5792 — stores which Agent call launched which worker, after the launch; recording, denies nothing (hook-observers.mdc)",
  },
  {
    configPath: ".claude/hooks/record-subagent-invocation.ts",
    reason:
      "SubagentStop recording — writes dispatch-row columns, makes no permission decision (hook-observers.mdc)",
  },
  {
    configPath: ".claude/hooks/transcript-ingest-on-session-end.ts",
    reason:
      "Ingests the finished transcript at SessionEnd — recording, not enforcement (hook-observers.mdc)",
  },
  {
    configPath: ".claude/hooks/release-work-package-claims-on-session-end.ts",
    reason:
      "mt#5132 — releases the ending conversation's work-package claims at SessionEnd via one CLI call; a state repair with no permission decision, and the correctness layer is the minsky-ops package-lifecycle sweep, not this hook (hook-observers.mdc)",
  },
  {
    configPath: ".claude/hooks/guard-events-ingest-on-session-end.ts",
    reason:
      "mt#4035 guard/calibration exhaust ingest push at SessionEnd — recording, not enforcement; the correctness layer is the cockpit sweep, not this hook (hook-observers.mdc)",
  },
  {
    configPath: ".claude/hooks/post-merge-unasked-direction-scan.ts",
    reason: "Post-merge scanner for unasked directions — detector, log-only (hook-observers.mdc)",
  },
  {
    configPath: ".claude/hooks/deploy-verification-after-merge.ts",
    reason:
      "Post-merge companion reminder to require-deploy-verification-before-merge.ts; no deny logic — the merge it would gate has already happened",
  },
  {
    configPath: ".claude/hooks/stamp-session-creator-link.ts",
    reason:
      "Stamps the workspace<->conversation link at session_start — recording, not enforcement (hook-observers.mdc)",
  },
  {
    configPath: ".claude/hooks/drive-pr-to-convergence.ts",
    reason:
      "Reminds the agent to watch for bot review — advisory, no permission decision (hook-observers.mdc)",
  },
  {
    configPath: ".claude/hooks/drive-ready-to-implementation.ts",
    reason:
      "Reminds the agent to walk READY -> /implement-task — advisory, no permission decision (hook-observers.mdc)",
  },
  {
    configPath: ".claude/hooks/gate-walk-provenance.ts",
    reason:
      'Merge-seam recorder (mt#1880): reads whether the bound task has a task.status_changed → READY row and writes one calibration record. Record-only by ADR-042 §Posture — never denies, never injects, and its fire-log decision is the literal type "allow" — so it is not any rule\'s enforcement mechanism. Registered at BOTH merge surfaces (session_pr_merge and the gh-api bypass) because the bypass is where an ungated task most plausibly reaches main; a posture flip is operator-reserved, and this entry moves to ENFORCEMENT_MAPPINGS if that ever happens',
  },
  {
    configPath: ".claude/hooks/unowned-finding-scan.ts",
    reason:
      "Records findings-section items with no declared owner at the DONE transition — log-only calibration, no permission decision (mt#4246, hook-observers.mdc)",
  },
  {
    configPath: ".claude/hooks/stamp-pr-author-link.ts",
    reason:
      "Stamps the workspace<->conversation link at session_pr_create — recording, not enforcement (hook-observers.mdc)",
  },
  {
    configPath: ".claude/hooks/stamp-ask-conversation.ts",
    reason:
      "Stamps the ask<->conversation attribution at asks_create (mt#3564) — recording, not enforcement; writes one local JSON file and denies nothing (hook-observers.mdc)",
  },
  {
    configPath: ".claude/hooks/bridge-memory-retirement.ts",
    reason: "Retires stale bridge memories post-merge — housekeeping automation, no deny logic",
  },
  {
    configPath: ".claude/hooks/two-strikes-record.ts",
    reason:
      "Records tool-error streak data for the 2-strikes rule; the rule itself is agent-followed discipline, not hook-enforced",
  },

  // ── Pure UX/operational automation ──
  {
    configPath: ".claude/hooks/session-start.ts",
    reason:
      "Records the conversation's identity, hands a chat its note's goal and limits after a compaction, and bootstraps remote session environments (bun install, gitleaks) — operational and advisory, it denies nothing",
  },
  {
    configPath: ".claude/hooks/post-session-start.ts",
    reason: "Sets the iTerm2 tab color/label from task info — UX automation, not enforcement",
  },
];

export const ENFORCEMENT_MAPPINGS: EnforcementMapping[] = [
  ...LINT_MAPPINGS,
  ...PIPELINE_MAPPINGS,
  ...GUARD_MAPPINGS,
];

/** One entry by its id. */
export function getEnforcement(id: string): EnforcementMapping | undefined {
  return ENFORCEMENT_MAPPINGS.find((m) => m.id === id);
}

/** Every check that backs the named rule, across all entries. */
export function getChecksForRule(rule: string): EnforcementMechanism[] {
  return ENFORCEMENT_MAPPINGS.filter((m) => m.backs.rules?.includes(rule)).flatMap(
    (m) => m.mechanisms
  );
}

/** Names of the rules that at least one check backs. */
export function getEnforcedRules(): string[] {
  return [...new Set(ENFORCEMENT_MAPPINGS.flatMap((m) => m.backs.rules ?? []))];
}

/**
 * Return the subset of allRuleIds that no check backs.
 * These are candidates for adding lint rules or hooks.
 */
export function getUnenforced(allRuleIds: string[]): string[] {
  const enforced = new Set(getEnforcedRules());
  return allRuleIds.filter((id) => !enforced.has(id));
}
