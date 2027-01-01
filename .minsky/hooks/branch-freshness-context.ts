// Workspace selection and messages for check-branch-fresh. The caller owns the time budget.
import {
  deriveHookRepoRoot,
  execWithPath,
  findRepoRoot,
  isRepoRootCandidate,
  type ToolHookInput,
} from "./types";
import { sessionWorkspaceDir } from "./merge-gate-task-resolution";

export interface BranchFreshnessResult {
  blocked: boolean;
  /** Number of commits origin/main is ahead of origin/<branch> */
  aheadCount: number;
  /** First 10 commit subjects on main not reachable from branch */
  aheadSubjects: string[];
  /** Human-readable reason for allow/block decision */
  reason: string;
  /**
   * The default-branch ref that the comparison was computed against
   * (e.g. `"origin/main"` or `"origin/master"`). Set whenever the check
   * actually ran a comparison (blocked or up-to-date); undefined when the
   * check returned early (detached HEAD, fresh branch, undetectable default).
   *
   * Returned so the hook entrypoint can render the denial message against
   * the SAME ref the comparison used, preventing the round-2 inconsistency
   * where re-detection could disagree with the original detection.
   */
  mainRef?: string;
  /**
   * The current HEAD branch name as detected by `detectCurrentBranch`. Set
   * whenever a branch was detected (regardless of allow/block); undefined
   * for detached HEAD or when budget was exhausted before detection.
   *
   * Returned so the entrypoint does not need to call `detectCurrentBranch`
   * separately (which would run outside the budget guard) — the round-5
   * BLOCKING fix.
   */
  currentBranch?: string;
  /**
   * True for paths that are explicitly silent per the Behavioral Contract:
   * branch-even-with-main, fresh branch, detached HEAD, undetectable default.
   * The entrypoint emits no stdout or additionalContext for the result's
   * `reason` when `silent === true`. Warnings still emit regardless of silent
   * (see header comment for the carve-out rationale).
   */
  silent?: boolean;
  /**
   * True iff the commits-ahead comparison (`listCommitsAhead`) actually ran
   * to completion. Required to gate the mt#1522 CAS marker write — we must
   * not capture a SHA when the budget-exhausted-before-comparison path
   * returned with `mainRef` set but no real freshness validation. PR #963
   * R1 BLOCKING #6 fix.
   */
  comparisonRan?: boolean;
  /**
   * The EXACT branch ref the commits-ahead comparison used as the left side
   * of the `branchRef..mainRef` range (e.g. `"origin/task/mt-2700"`). Set
   * only when the comparison ran. The entrypoint derives the denial
   * message's branch name from THIS value (via `denialBranchName`) rather
   * than re-deriving from `currentBranch`, so the message can never name a
   * ref other than the one the ahead-count was computed against (PR #1851
   * R1 BLOCKING #1).
   */
  branchRef?: string;
  /**
   * The diff-overlap verdict (mt#3484), set whenever the overlap probe ran —
   * on BOTH the block path (it found overlap, or could not determine it) and
   * the allow-despite-behind path (it found none). Undefined when the probe
   * never ran: the comparison returned early, or the budget was exhausted and
   * the check fell back to blocking on ahead-count alone.
   */
  overlap?: DiffOverlapResult;
  /**
   * Why `overlap` is absent on a path that WOULD otherwise have computed it
   * (mt#3484, PR #2536 R1 BLOCKING #2). Set only on the budget-exhausted deny
   * path, so a consumer can tell "the probe was skipped, and here is why" from
   * "this result never reached the probe at all" — without inferring either
   * from a bare `undefined`.
   *
   * Deliberately NOT a synthesized `DiffOverlapResult`: the probe did not run,
   * so there is no verdict, and manufacturing `overlaps: true/false` here would
   * put a fabricated finding on a field whose whole contract is that it reports
   * what was measured.
   */
  overlapSkipped?: "budget-exhausted";
}
export interface DiffOverlapResult {
  /** True when the guard should still block: a real overlap, or an undetermined probe. */
  overlaps: boolean;
  /** The intersecting paths, sorted. Empty when `overlaps` is false, or when `undetermined` is set. */
  sharedFiles: string[];
  /** Set when a probe failed; the value names which one. `overlaps` is forced true. */
  undetermined?: string;
}

/** Cap on how many shared paths the denial message enumerates. */
export const MAX_SHARED_FILES_SHOWN = 10;

// ---------------------------------------------------------------------------
// A merge of main that is only local (mt#6396)
// ---------------------------------------------------------------------------
//
// The hook does not push. It runs inside the check of a tool call, with seconds where a push with
// its pre-push tests takes minutes, and a push from here would go around the mass-deletion gate:
// `session_commit` and `session_update` run that gate before their own pushes, and the hook does
// not. So every message about such a merge says that the remote is unchanged and which call
// publishes it.

/**
 * What publishes the local branch, for the call that the hook is checking. `fetched` is false when
 * the hook's `git fetch --prune` failed: then `origin/<branch>` may be gone from the remote, as
 * after a merged pull request, and a push would bring it back.
 */
function publishingCall(
  toolName: string,
  sessionId: unknown,
  branch: string,
  fetched: boolean
): string {
  if (toolName === "mcp__minsky__session_commit") {
    return (
      "This session_commit's push publishes it. If the commit is refused or the result lacks " +
      "`pushed: true`, treat it as unpushed."
    );
  }
  if (toolName === "mcp__minsky__session_pr_create") {
    return "session_pr_create's push publishes it. If the create fails, it may still be unpushed.";
  }
  const session =
    typeof sessionId === "string" && WORKSPACE_NAME_PATTERN.test(sessionId)
      ? `with session "${sessionId}"`
      : "for this workspace";
  if (!fetched) {
    return (
      `This call pushes nothing, and the fetch failed, so origin/${branch} may be gone: check for ` +
      `a merged or closed pull request before mcp__minsky__git_push ${session}.`
    );
  }
  return `This call pushes nothing: call mcp__minsky__git_push ${session} to publish it.`;
}

/** The note for the merge this call made, or for one that an earlier call left unpushed. */
export function formatLocalMergeNote(
  merged: { commits: number } | "earlier",
  mainRef: string,
  branch: string,
  toolName: string,
  sessionId: unknown,
  fetched = true
): string {
  const happened =
    merged === "earlier"
      ? `local merge of ${mainRef} not yet pushed: the local branch ${branch} has it, and origin/${branch} is unchanged.`
      : `auto-merged ${merged.commits > 0 ? `${merged.commits} commit(s) from ` : ""}${mainRef} into the local branch ${branch} (clean tree, no conflicts). ` +
        `The merge is NOT pushed: origin/${branch} is unchanged.`;
  const publishing = publishingCall(toolName, sessionId, branch, fetched);
  return `[check-branch-fresh] ${happened} ${publishing}`;
}

// ---------------------------------------------------------------------------
// Message formatting
// ---------------------------------------------------------------------------

/**
 * Derive the branch NAME the denial message should render, from the EXACT
 * ref the comparison used (`result.branchRef`), falling back to
 * `currentBranch` only for results that never reached the comparison.
 * Centralized so the message can never drift from the compared ref
 * (PR #1851 R1 BLOCKING #1). The entrypoint always calls
 * `checkBranchFreshness` with `branch: undefined` (detection inside the
 * budget guard — round-5 fix); this helper keeps the message honest even
 * if a future caller passes an override.
 */
export function denialBranchName(result: BranchFreshnessResult): string {
  const ref = result.branchRef ?? `origin/${result.currentBranch ?? "unknown"}`;
  return ref.replace(/^origin\//, "");
}

export function formatBlockMessage(
  branch: string,
  mainRef: string,
  aheadCount: number,
  subjects: string[],
  overlap?: DiffOverlapResult,
  localHasMain?: boolean | null,
  fetched = true,
  integrationFailure?: string
): string {
  // Derive the branch name from the ref so guidance reflects the actual default
  // branch (e.g. "origin/master" → "master") rather than hardcoding "main".
  const mainBranch = mainRef.replace(/^origin\//, "");
  const lines: string[] = [];

  // mt#3484: lead with WHY this blocked. Post-mt#3484 the guard only blocks on
  // real diff overlap (or an overlap probe that could not run), so the count
  // alone is no longer the reason and must not be presented as one.
  if (overlap?.undetermined) {
    lines.push(
      `Branch-freshness guard: blocked — could not determine whether ${mainRef}'s new commits overlap this branch (${overlap.undetermined}).`
    );
    lines.push("");
    lines.push(
      "This is the fail-closed path: the guard blocks when it cannot establish that the change is safe, rather than assuming it is."
    );
  } else if (overlap && overlap.sharedFiles.length > 0) {
    const shown = overlap.sharedFiles.slice(0, MAX_SHARED_FILES_SHOWN);
    lines.push(
      `Branch-freshness guard: blocked — ${overlap.sharedFiles.length} file(s) changed by ${mainRef} are also changed by this branch.`
    );
    lines.push("");
    lines.push(
      `Overlapping file(s)${overlap.sharedFiles.length > shown.length ? ` (first ${shown.length} of ${overlap.sharedFiles.length})` : ""}:`
    );
    for (const file of shown) {
      lines.push(`  ${file}`);
    }
  } else {
    // Budget-exhausted fallback: the overlap probe never ran, so the pre-mt#3484
    // ahead-count wording is the honest description of what was actually checked.
    // On a BLOCK, `overlap === undefined` has exactly one cause — the hook ran
    // out of wall-clock budget before the probe — so the message can name it
    // rather than leaving the reader to infer it from an absence (PR #2536 R1).
    lines.push(
      `Branch-freshness guard: blocked — ${mainRef} is ${aheadCount} commit(s) ahead of origin/${branch}.`
    );
    lines.push("");
    lines.push(
      "The overlap check did NOT run (the hook exhausted its time budget first), so this block is on commit count alone — it does NOT mean an overlap was found. Retrying usually gets a real answer."
    );
  }

  lines.push("");
  lines.push(
    `New commits on ${mainRef} not in this branch (first ${Math.min(subjects.length, 10)} of ${aheadCount}):`
  );
  for (const subject of subjects.slice(0, 10)) {
    lines.push(`  ${subject}`);
  }

  lines.push("");
  lines.push(
    `Review the new commits on ${mainBranch} before continuing — they may subsume or conflict with this PR.`
  );
  lines.push("");

  // mt#3484 criterion 5: name the state, because the remedies differ (publish, or merge main) and
  // nothing else the agent can call distinguishes the two.
  lines.push("Recommended actions:");
  if (integrationFailure) {
    lines.push(`  1. Keep the edits local. ${integrationFailure}`);
    lines.push("     Recheck the named workspace and both remote branches before publishing.");
  } else if (localHasMain === true) {
    lines.push(
      `  1. PUSH. Your LOCAL branch already contains ${mainBranch} — only origin/${branch} is behind.`
    );
    lines.push(
      fetched
        ? "     Run git_push."
        : `     The fetch failed, so origin/${branch} may be gone: check for a merged or closed ` +
            "pull request, then git_push."
    );
  } else {
    lines.push(`  1. RUN session_update to merge current ${mainBranch} into this branch.`);
  }
  lines.push("  2. REVIEW the overlapping files above for a sibling fix that subsumes this work.");
  lines.push("  3. If a sibling PR already fixed the same issue, consider closing this one.");
  lines.push("");
  // Plain "Override:", matching the house form used by the other 23 override
  // lines in this tree (mt#4416). This one used to open with an alarm word, and
  // was the only one that did — for a routine, audit-logged escape hatch listed
  // alongside a dozen peers in `hook-files.mdc`. It cost a real false alarm: the
  // principal saw the string in unrelated grep output and asked whether
  // something had actually gone wrong. Nothing had; the guard had not even
  // fired. Same scarcity argument `docs/design-system.md` §5.1 makes for red —
  // an alarm word spent on a non-alarm stops being a signal.
  //
  // The literal old text is deliberately not quoted here: the acceptance grep
  // for it should stay a clean zero, and a comment naming it would keep the
  // phrase alive in the tree it was removed from.
  lines.push("Override: set MINSKY_SKIP_FRESHNESS=1 in your environment and retry.");
  lines.push("  (The override is audit-logged.)");

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Which workspace a call is about (mt#6347)
// ---------------------------------------------------------------------------

export type CallWorkspace =
  | { kind: "named"; repoDir: string }
  /** The call names none; `repoDir` is the shell's folder, which must not be merged into. */
  | { kind: "unnamed"; repoDir: string }
  | { kind: "not-found"; named: string; why: string };

/** Ids and `ws#12` / `mt#12` forms. Keeps paths and option-like text out of a command line. */
const WORKSPACE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._#-]*$/;

const NO_REPOSITORY = "the lookup named no repository on this machine";

/** Run a `minsky session` command and read its JSON answer. */
function askMinsky(
  args: string[],
  timeout: number
): { answer: Record<string, unknown> } | { why: string } {
  // The CLI finds its project by its folder, and the shell can stand anywhere.
  const cwd = deriveHookRepoRoot();
  const command = ["minsky", "session", ...args];
  const result = execWithPath(command, { cwd, timeout });
  if (result.timedOut) return { why: `the lookup took longer than ${timeout} ms` };
  if (result.exitCode !== 0) {
    return { why: `\`minsky session ${args[0]}\` ended with exit code ${result.exitCode}` };
  }
  try {
    const answer: unknown = JSON.parse(result.stdout);
    if (answer && typeof answer === "object") return { answer: { ...answer } };
  } catch {
    // intentional-swallow: unreadable output is reported below as a lookup without an answer.
  }
  return { why: NO_REPOSITORY };
}

function asRepoDir(folder: unknown): { repoDir: string } | { why: string } {
  return typeof folder === "string" && isRepoRootCandidate(folder)
    ? { repoDir: folder }
    : { why: NO_REPOSITORY };
}

/** The folder of a `ws#N` or a partial id. */
function lookUpById(sessionId: string, timeout: number): { repoDir: string } | { why: string } {
  const found = askMinsky(["dir", "--json", sessionId], timeout);
  return "why" in found ? found : asRepoDir(found.answer["directory"]);
}

/**
 * The folder of a task's workspace, only if the task has exactly one. `session dir --task` picks
 * one of several without saying so, while `session_commit` refuses such a call, so the list is read.
 */
function lookUpByTask(task: string, timeout: number): { repoDir: string } | { why: string } {
  const found = askMinsky(["list", "--json", "--task", task], timeout);
  if ("why" in found) return found;
  const sessions = found.answer["sessions"];
  if (!Array.isArray(sessions)) return { why: NO_REPOSITORY };
  if (sessions.length === 0) return { why: "no workspace was found for this task" };
  if (sessions.length > 1) {
    return {
      why: `${sessions.length} workspaces exist for this task, so it does not say which one. Pass \`sessionId\``,
    };
  }
  const id: unknown = sessions[0]?.sessionId;
  return asRepoDir(typeof id === "string" ? sessionWorkspaceDir(id) : null);
}

/**
 * The workspace a guarded call acts on. `sessionId` goes before `task`, and an empty one counts as
 * absent, because the three tools read them that way. `repo` is not read: on these tools it does
 * not choose the workspace.
 */
export function workspaceForCall(input: ToolHookInput, timeout: number): CallWorkspace {
  for (const field of ["sessionId", "task"]) {
    const value = input.tool_input?.[field];
    if (value === undefined || value === null || value === "") continue;
    const named = `\`${field}\` ${JSON.stringify(value).slice(0, 80)}`;
    if (typeof value !== "string" || !WORKSPACE_NAME_PATTERN.test(value)) {
      return { kind: "not-found", named, why: "that is not the form of an id" };
    }
    const folder = field === "sessionId" ? sessionWorkspaceDir(value) : null;
    if (folder && isRepoRootCandidate(folder)) return { kind: "named", repoDir: folder };
    const found = field === "task" ? lookUpByTask(value, timeout) : lookUpById(value, timeout);
    return "why" in found ? { kind: "not-found", named, ...found } : { kind: "named", ...found };
  }
  return { kind: "unnamed", repoDir: findRepoRoot(input.cwd) };
}

export function formatNotFoundNote(workspace: CallWorkspace & { kind: "not-found" }): string {
  return [
    "[check-branch-fresh] Branch freshness was NOT checked: the workspace of this call was not found.",
    `  - ${workspace.named}: ${workspace.why}`,
    "Nothing was merged, in any folder.",
    "If the call succeeds, run session_update for that workspace before you build on this commit. " +
      "If the call fails because the id is wrong, correct the id instead.",
  ].join("\n");
}
