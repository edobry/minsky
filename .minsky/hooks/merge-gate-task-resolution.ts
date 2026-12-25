// Shared task-id resolution for `session_pr_merge` PreToolUse merge gates — mt#3355.
//
// `session_pr_merge` accepts TWO optional selectors, `task` and `sessionId`. Five merge
// gates read only `tool_input.task` and exited `allow` the moment it was empty, so a merge
// invoked by `sessionId` — a documented, first-class way to call the tool — bypassed all of
// them at once, emitting no warning. Measured over 316-318 recorded invocations per gate:
// 36 real merges (11.4-11.6%) were evaluated by no gate at all. An `allow` from a gate that
// evaluated the PR and an `allow` from a gate that never fetched it were byte-identical in
// the fire log except for `durationMs`.
//
// This module lifts the resolver that `block-subagent-merge-without-grant.ts` already had
// (its doc comment recorded the binding constraint quoted below) into one place, and adds
// the piece none of the gates had: a report of WHICH source produced the id, so a
// non-evaluation is distinguishable from a clean pass.
//
// **What the call names decides (mt#5999).** The shell's folder counts only when the call names
// nothing. mt#3380 tried the folder's branch before `sessionId`, as the more direct evidence.
// That holds for a shell in the main checkout or in the same workspace. The desktop app leaves a
// shell in the workspace it last worked in, so the merge of PR 4339 by `sessionId` had its checks
// look at the task of that other workspace. The answer is one whole target: the task, the head
// branch of its pull request and the folder that names the repository. A check that works out one
// of the three for itself can judge another pull request than the one being merged.
//
// **DB-free by construction.** Branches are read with `git rev-parse --abbrev-ref HEAD` rather
// than looking the session up by id, deliberately NOT the DB-backed lookup
// `record-subagent-invocation.ts` uses: a DB read from a hook process costs 3.3–5.5s per fire and
// fails OPEN silently when it fails, per mt#3090/mt#3019. `sessionId` names a directory under the
// sessions root, so its branch is one `git rev-parse` away (mt#3380).
//
// **What does NOT resolve, and why the source is reported.** A `sessionId` naming a workspace that
// is no longer on disk — the post-merge cleanup removes it, and a stale or mistyped id never had
// one — resolves to `unresolved`, and so does a form only the database can map (`ws#12`, a hex
// prefix). Falling back to the shell's folder there would name a task the call did not. The
// reported `TaskIdResolutionSource` is what keeps a recovered merge distinguishable from a
// merely-warned one in the fire log (mt#3355 Success Criterion 6), the signal mt#3350 depends on.
//
// Dependency-free per `.minsky/hooks/SPEC.md`'s invariant: the siblings `./types` and
// `./pr-context` plus node builtins (the same latitude `check-guessed-session-path.ts` takes).
//
// @see mt#3355 — the warn-instead-of-allow fix this module shipped with
// @see mt#3380 — the `sessionId` channel
// @see mt#5999 — the call before the shell's folder, and the refusal when `task` and `sessionId`
//   are not known to match
// @see .minsky/hooks/block-subagent-merge-without-grant.ts — the resolver's original home
// @see .minsky/hooks/fire-log.ts — `FireLogEntry.taskResolutionSource`, where the source lands
// @see .minsky/hooks/merge-gate-fire-log.ts — `MergeGateFireLogContext`, how gates report it

import { join, sep } from "node:path";
import { deriveRepoFromGit, parseGitHubRemoteUrl } from "./pr-context";
import { execSync, ignoresHarnessFolder } from "./types";
import type { HookOutput, ToolHookInput } from "./types";
import type { TaskResolutionSource } from "./fire-log";

/**
 * Which channel produced the task id for this merge-gate invocation.
 *
 * - `tool_input` — the caller passed `task` directly (the common form).
 * - `session-workspace-branch` — `task` was absent; the id came from the canonical or Codex
 *   branch of the workspace named by `sessionId`.
 * - `branch-fallback` — the call named nothing; the id came from the `task/mt-<id>` branch
 *   checked out in `cwd`.
 * - `unresolved` — no source yielded an id, or the call names two things that are not known to
 *   match. The gate cannot evaluate the PR, and MUST say so rather than exiting `allow`.
 *
 * Aliased from `fire-log.ts`'s persisted-schema type rather than redeclared: these values
 * are written to the fire log verbatim, so a second declaration could drift from the one
 * readers of the log actually parse.
 */
export type TaskIdResolutionSource = TaskResolutionSource;

/** The one task and the one pull request a merge call is about. */
export interface ResolvedMergeTarget {
  /** e.g. `mt#3355`. */
  taskId: string;
  source: Exclude<TaskIdResolutionSource, "unresolved">;
  /** Head branch of the pull request to judge. */
  headBranch: string;
  /**
   * Folder whose `origin` names the repository, and the one to run commands in: the named
   * workspace, else the shell's folder. Its files are the pull request's only where
   * {@link checkedOutFolder} says so.
   */
  repoDir: string;
}

/** Two things the call names that are not known to match, so the merge has to be refused. */
export type SelectorConflict =
  /** `workspaceTask` is null when the workspace cannot be read; `reason` then says why. */
  | { kind: "workspace"; task: string; sessionId: string; workspaceTask: string | null }
  | { kind: "repository"; task: string; repo: string; judgedRepo: string | null };

export interface UnresolvedMergeTarget {
  taskId: null;
  source: "unresolved";
  reason?: "unrecognized branch" | "workspace unavailable";
  conflict?: SelectorConflict;
}

export type TaskIdResolution = ResolvedMergeTarget | UnresolvedMergeTarget;

/** Matches a session workspace's branch, the `task/mt-<id>` convention `session_start` creates. */
const TASK_BRANCH_PATTERN = /^task\/mt[-#](\d+)$/;

/**
 * Root directory session workspaces live under, or `null` when it cannot be determined.
 *
 * Mirrors the resolution order the domain layer already uses
 * (`packages/domain/src/session/dispatch-intent-writer.ts`, `src/cockpit/prod-state-cache.ts`):
 * `MINSKY_STATE_DIR`, else `XDG_STATE_HOME`, else `$HOME/.local/state`. Re-derived here rather
 * than imported because this module may not import from the domain layer
 * (`.minsky/hooks/SPEC.md`); if the domain's order ever changes, this must change with it or
 * the `sessionId` channel silently stops resolving (and degrades to a warning, not a bad id).
 *
 * Returns `null` rather than a relative path when every source is unset or empty — a bare
 * `join("", ".local", ...)` would resolve against the process cwd and read a branch from
 * whatever repo happens to be there (PR #2431 R1, non-blocking finding).
 */
function sessionsRoot(): string | null {
  const explicit = process.env["MINSKY_STATE_DIR"];
  if (explicit) return join(explicit, "sessions");

  const xdg = process.env["XDG_STATE_HOME"];
  if (xdg) return join(xdg, "minsky", "sessions");

  const home = process.env["HOME"];
  if (!home) return null;
  return join(home, ".local", "state", "minsky", "sessions");
}

/**
 * A session id safe to use as a single path segment under the sessions root.
 *
 * `sessionId` arrives as opaque caller-supplied text, and it is joined into a filesystem
 * path — so `../../..`, an absolute path, or an embedded separator would escape the sessions
 * root and make the resolver read some unrelated repository's branch. For a merge gate a
 * CONFIDENTLY WRONG task id is worse than no id at all (the gate would evaluate the wrong
 * PR and report a clean pass), so this fails closed: anything that is not a plain, dot-free
 * single segment is rejected and the channel declines to resolve. Session ids minted by
 * `session_start` are UUIDs, well inside this charset (PR #2431 R1, blocking finding).
 */
const SAFE_SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function isSafeSessionSegment(candidate: string): boolean {
  return SAFE_SESSION_ID_PATTERN.test(candidate) && !candidate.includes("..");
}

// Only accept a complete numeric id and optional hyphen-separated slug, and only in the
// workspace that the call names.
const CODEX_BRANCH_PATTERN = /^codex\/mt-(\d+)(?:-[a-zA-Z0-9]+)*$/;

/** The workspace directory `sessionId` names, or null if it cannot be derived safely. */
export function sessionWorkspaceDir(sessionId: string): string | null {
  const root = sessionsRoot();
  if (!root || !isSafeSessionSegment(sessionId)) return null;
  const dir = join(root, sessionId);
  // Defense in depth: even a segment that passed the charset guard must land under the root.
  return dir.startsWith(`${root}${sep}`) ? dir : null;
}

/** Read `dir`'s checked-out branch. Never throws. */
function branchAt(dir: string): string | null {
  try {
    const result = execSync(["git", "rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: dir,
      timeout: 3000,
    });
    if (result.exitCode !== 0) return null;
    return result.stdout.trim() || null;
  } catch {
    return null;
  }
}

type WorkspaceReading =
  | Pick<ResolvedMergeTarget, "taskId" | "headBranch" | "repoDir">
  | Pick<UnresolvedMergeTarget, "taskId" | "reason">;

/** Read which task the workspace named by `sessionId` is on, from its checked-out branch. */
function readWorkspace(sessionId: string): WorkspaceReading {
  const repoDir = sessionWorkspaceDir(sessionId);
  if (!repoDir) return { taskId: null };
  const headBranch = branchAt(repoDir);
  if (!headBranch) return { taskId: null, reason: "workspace unavailable" };
  const match = headBranch.match(TASK_BRANCH_PATTERN) ?? headBranch.match(CODEX_BRANCH_PATTERN);
  if (!match) return { taskId: null, reason: "unrecognized branch" };
  return { taskId: `mt#${match[1]}`, headBranch, repoDir };
}

/** A selector's text, or null when the call does not carry it. */
function readSelector(input: ToolHookInput, name: "task" | "sessionId" | "repo"): string | null {
  const value = input.tool_input?.[name];
  return typeof value === "string" ? value.trim() || null : null;
}

/** The branch `session_start` creates for a task. */
function ownBranch(task: string): string {
  return `task/${task.replace("#", "-")}`;
}

/** `mt#12` for every way of writing it that callers use; other text is returned unchanged. */
function canonicalTaskId(task: string): string {
  const match = task.match(/^(?:mt)?[#-]?(\d+)$/i);
  return match ? `mt#${match[1]}` : task;
}

/**
 * Resolve what a `session_pr_merge` call is about, reporting which source said so.
 *
 * What the call names decides. `cwd` is read only when it names nothing. When it names both, the
 * workspace supplies the branch, so a Codex branch is found, but only if it is on the named task.
 * A workspace on another task, or one that cannot be read, is a `conflict`, and neither is picked:
 * the merge itself follows `sessionId` and ignores `task`, so picking `task` could judge a pull
 * request that is not the one being merged.
 *
 * `repo` is the third thing a call can name. The merge looks for the pull request's number there
 * instead of in the session's repository, so it has to be the repository that is judged.
 *
 * Never throws: a nonexistent `cwd` or session workspace, a non-git directory, or any other
 * spawn-level failure resolves to `unresolved` rather than propagating. A gate's job on
 * `unresolved` is {@link unresolvedMergeOutcome} — swallowing the failure into a bare `allow` is
 * the defect this module exists to remove, so callers must not reintroduce it.
 */
export function resolveMergeGateTaskId(input: ToolHookInput): TaskIdResolution {
  const target = resolveTarget(input);
  const repo = readSelector(input, "repo");
  if (!repo || target.taskId === null) return target;

  const judgedRepo = deriveRepoFromGit(target.repoDir);
  const namedRepo = parseGitHubRemoteUrl(repo) ?? deriveRepoFromGit(repo);
  if (judgedRepo && namedRepo?.toLowerCase() === judgedRepo.toLowerCase()) return target;
  const conflict = { kind: "repository", task: target.taskId, repo, judgedRepo } as const;
  return { taskId: null, source: "unresolved", conflict };
}

/** {@link resolveMergeGateTaskId} without regard to `repo`. */
function resolveTarget(input: ToolHookInput): TaskIdResolution {
  const namedTask = readSelector(input, "task");
  const task = namedTask && canonicalTaskId(namedTask);
  const sessionId = readSelector(input, "sessionId");

  if (sessionId) {
    const workspace = readWorkspace(sessionId);
    if (task && task !== workspace.taskId) {
      const workspaceTask = workspace.taskId;
      const conflict = { kind: "workspace", task, sessionId, workspaceTask } as const;
      const reason = workspace.taskId === null ? workspace.reason : undefined;
      return { taskId: null, source: "unresolved", reason, conflict };
    }
    if (workspace.taskId === null) return { ...workspace, source: "unresolved" };
    return { ...workspace, source: task ? "tool_input" : "session-workspace-branch" };
  }

  if (task) {
    return {
      taskId: task,
      source: "tool_input",
      headBranch: ownBranch(task),
      repoDir: input.cwd,
    };
  }

  // A terminal or `Monitor` command need not stand in the harness's folder, nor on its branch.
  const folder = ignoresHarnessFolder(input.tool_name ?? "") ? "" : input.cwd;
  const headBranch = folder ? branchAt(folder) : null;
  const match = headBranch?.match(TASK_BRANCH_PATTERN);
  if (!headBranch || !match) return { taskId: null, source: "unresolved" };
  return {
    taskId: `mt#${match[1]}`,
    source: "branch-fallback",
    headBranch,
    repoDir: input.cwd,
  };
}

/**
 * The folder that has the pull request's branch checked out, or null when none is known. A check
 * that reads files has to read them there. With `task` alone, the shell's folder qualifies only if
 * it happens to be on that branch.
 */
export function checkedOutFolder(target: ResolvedMergeTarget): string | null {
  return branchAt(target.repoDir) === target.headBranch ? target.repoDir : null;
}

/**
 * The task a call is about, for hooks that only advise and judge no pull request. A workspace that
 * cannot be read does not silence them: after a merge the cleanup has removed it, and the checks
 * before the merge have already compared the two. Of two different tasks, neither is picked.
 */
export function taskIdForAdvice(resolution: TaskIdResolution): string | null {
  if (resolution.taskId !== null) return resolution.taskId;
  const { conflict } = resolution;
  if (!conflict) return null;
  return conflict.kind === "workspace" && conflict.workspaceTask !== null ? null : conflict.task;
}

/**
 * The operator-visible warning a gate emits when no task id is resolvable.
 *
 * Every gate emits the SAME text (parameterized by guard name) on purpose: the point of
 * mt#3355 is that a non-evaluation is legible as such wherever it appears, and five gates
 * each phrasing it differently would put that legibility back in the reader's head.
 */
export function unresolvedTaskWarning(
  guardName: string,
  reason?: UnresolvedMergeTarget["reason"]
): string {
  const detail = reason ?? "no usable workspace selector";
  return (
    `[${guardName}] Could not resolve a task id for this merge (${detail}). ` +
    `This gate did NOT evaluate the pull request. This is NOT a clean pass. ` +
    `Re-invoke session_pr_merge with an explicit task and verify the target PR.`
  );
}

/** Why the merge is refused, and the way out. */
function describeConflict(conflict: SelectorConflict, reason: UnresolvedMergeTarget["reason"]) {
  const { task } = conflict;
  if (conflict.kind === "repository") {
    return (
      `\`repo\` is ${conflict.repo}, but the pull request of ${task} is judged in ` +
      `${conflict.judgedRepo ?? "a repository that could not be read"}. The merge would follow ` +
      `\`repo\`. Call session_pr_merge again without \`repo\`.`
    );
  }
  const { sessionId, workspaceTask } = conflict;
  if (workspaceTask !== null) {
    return (
      `the call names two different tasks. \`task\` is ${task}, but the workspace in ` +
      `\`sessionId\` is on a branch of ${workspaceTask}. The merge would follow \`sessionId\`. ` +
      `Call session_pr_merge again with only the one you mean.`
    );
  }
  const otherwise =
    reason === "unrecognized branch"
      ? "The checks find it on no other branch."
      : "Otherwise name its workspace by the full session id.";
  return (
    `\`task\` is ${task}, but the workspace in \`sessionId\` (${sessionId}) could not be read: ` +
    `${reason ?? "not the name of a workspace folder"}. The merge would follow \`sessionId\`, and ` +
    `this check cannot tell whether that is the same task. Call session_pr_merge again with only ` +
    `\`task\` if the pull request is on ${ownBranch(task)}. ${otherwise}`
  );
}

/**
 * What a gate writes and records when it has no pull request to judge: a refusal when the call
 * names two things that are not known to match, a warning otherwise. One function, so the five
 * gates cannot come to treat the same call differently. A gate calls it before anything else that
 * can end the run.
 */
export function unresolvedMergeOutcome(
  guardName: string,
  { reason, conflict }: UnresolvedMergeTarget
): { decision: "warn" | "deny"; output: HookOutput } {
  if (!conflict) {
    const additionalContext = `⚠️ ${unresolvedTaskWarning(guardName, reason)}`;
    return {
      decision: "warn",
      output: { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext } },
    };
  }
  return {
    decision: "deny",
    output: {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `[${guardName}] Merge refused: ${describeConflict(conflict, reason)}`,
      },
    },
  };
}
