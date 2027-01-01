/**
 * Pre-commit check: no NEW task-ID citation (`mt#NNNN`) in a reader-facing
 * documentation file.
 *
 * Reader-facing docs describe how things work now. A task ID in one cannot be
 * followed by a reader setting up or operating a component, and it usually
 * marks a sentence that narrates how the thing got that way. The history lives
 * in git and the task record.
 *
 * What counts as reader-facing (`isReaderFacingDocPath`):
 *  - every `README.md` and `DEPLOY.md` in the repo, and
 *  - every Markdown file under `docs/`,
 * with no exclusions by document type: ADRs, rationale, incident, evidence,
 * research and spike docs are covered like any other. Dependency and generated
 * output directories are never scanned.
 *
 * The check reads only the ADDED lines of the staged diff, so it blocks a new
 * citation without failing on a pre-existing one in a file that is edited for
 * another reason. It is a literal-pattern check and does not look for
 * change-history narrative, which needs a reader's judgment.
 *
 * A rename is read as a delete plus an add, so IDs a file carries into scope
 * (for example by moving into `docs/`) are checked too.
 *
 * In a MERGE commit, "added" means added relative to BOTH parents. `--cached`
 * compares the index to HEAD, the first parent only, so every line the merged-in
 * branch brings with it would otherwise read as new: merging `main` into a task
 * branch was blocked whenever main had gained a docs line citing a task ID. When
 * `MERGE_HEAD` exists the index is also diffed against it, and a line is reported
 * only if both diffs add it. A line written while resolving a conflict is in
 * neither parent, so it is still caught.
 *
 * Override: `MINSKY_HOOK_OVERRIDE=doc-task-id-check` (or `all`), the canonical
 * form shared with the hook dispatcher.
 */

import { log } from "@minsky/shared/logger";
import { scanPatchText, scanStagedPatch } from "./staged-patch";

export { keepViolationsAddedVsBothParents, readMergeHead } from "./staged-patch";

export const DOC_TASK_ID_CHECK_GUARD_NAME = "doc-task-id-check";
export const DOC_TASK_ID_CHECK_OVERRIDE_ENV = "MINSKY_HOOK_OVERRIDE";

const TASK_ID_RE = /mt#\d+/g;

const SKIPPED_DIR_SEGMENTS: readonly string[] = [
  "node_modules",
  "dist",
  "build",
  ".astro",
  ".next",
  "generated",
];

/** True when `filePath` (repo-relative, forward slashes) is a reader-facing doc. */
export function isReaderFacingDocPath(filePath: string): boolean {
  const segments = filePath.split("/");
  if (segments.some((s) => SKIPPED_DIR_SEGMENTS.includes(s))) return false;
  const base = segments[segments.length - 1] ?? "";
  if (base === "README.md" || base === "DEPLOY.md") return true;
  return filePath.startsWith("docs/") && base.endsWith(".md");
}

export interface DocTaskIdViolation {
  filePath: string;
  /** 1-based line number in the new version of the file. */
  line: number;
  ids: string[];
}

/** Whether `MINSKY_HOOK_OVERRIDE` names this guard, or `all`. */
export function isDocTaskIdCheckOverridden(envValue: string | undefined): boolean {
  if (!envValue) return false;
  return envValue
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .some((s) => s === DOC_TASK_ID_CHECK_GUARD_NAME || s === "all");
}

function addedTaskIds(filePath: string, line: number, text: string): DocTaskIdViolation[] {
  if (!isReaderFacingDocPath(filePath)) return [];
  const ids = text.match(TASK_ID_RE);
  return ids ? [{ filePath, line, ids }] : [];
}

/** Pure: scan a zero-context unified diff for new task IDs in reader-facing docs. */
export function findAddedTaskIds(diffText: string): DocTaskIdViolation[] {
  return scanPatchText(diffText, addedTaskIds);
}

export interface DocTaskIdCheckResult {
  success: boolean;
  message: string;
  exitCode: number;
  overridden?: boolean;
}

/** Pre-commit runner: reads the staged diff and blocks on a new task ID. */
export async function runDocTaskIdCheck(projectRoot: string): Promise<DocTaskIdCheckResult> {
  if (isDocTaskIdCheckOverridden(process.env[DOC_TASK_ID_CHECK_OVERRIDE_ENV])) {
    log.cli(
      `[pre-commit:${DOC_TASK_ID_CHECK_GUARD_NAME}] override ${DOC_TASK_ID_CHECK_OVERRIDE_ENV} set, skipped`
    );
    return {
      success: true,
      message: "Doc task-ID check skipped via override",
      exitCode: 0,
      overridden: true,
    };
  }

  try {
    const violations = await scanStagedPatch(projectRoot, addedTaskIds, ["*.md"]);
    if (violations.length === 0) {
      return { success: true, message: "Doc task-ID check passed", exitCode: 0 };
    }

    log.cli(
      `${violations.length} added line(s) cite a task ID in a reader-facing doc. Commit blocked.`
    );
    for (const v of violations) {
      log.cli(`   ${v.filePath}:${v.line}  ${v.ids.join(", ")}`);
    }
    log.cli(
      "READMEs, DEPLOY.md files and docs/ describe how things work now; a task ID in them " +
        "cannot be followed by a reader. State the current behavior in plain prose instead. " +
        `Override: ${DOC_TASK_ID_CHECK_OVERRIDE_ENV}=${DOC_TASK_ID_CHECK_GUARD_NAME}`
    );
    return {
      success: false,
      message: `Doc task-ID check failed: ${violations.length} added line(s) cite a task ID`,
      exitCode: 1,
    };
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    log.error(`Doc task-ID check failed: ${errorMsg}`);
    return {
      success: false,
      message: `Doc task-ID check failed: ${errorMsg}`,
      exitCode: 1,
    };
  }
}
