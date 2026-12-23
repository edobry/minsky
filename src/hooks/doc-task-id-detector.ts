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

import { execGitWithTimeout } from "@minsky/domain/utils/git-exec";
import { log } from "@minsky/shared/logger";
import { readFile } from "fs/promises";
import { isAbsolute, join } from "path";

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

/**
 * Pure: scan a zero-context unified diff for added lines that carry a task ID
 * in a reader-facing doc file.
 */
export function findAddedTaskIds(diffText: string): DocTaskIdViolation[] {
  const violations: DocTaskIdViolation[] = [];
  let currentPath: string | null = null;
  let newLine = 0;
  let inHunk = false;
  for (const raw of diffText.split("\n")) {
    if (raw.startsWith("diff --git")) {
      inHunk = false;
      continue;
    }
    if (!inHunk && raw.startsWith("+++ ")) {
      const target = raw.slice(4).trim();
      currentPath = target === "/dev/null" ? null : target.replace(/^b\//, "");
      continue;
    }
    if (!inHunk && raw.startsWith("--- ")) continue;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      newLine = Number(hunk[1]);
      inHunk = true;
      continue;
    }
    if (raw.startsWith("+")) {
      if (currentPath !== null && isReaderFacingDocPath(currentPath)) {
        const ids = raw.slice(1).match(TASK_ID_RE);
        if (ids) violations.push({ filePath: currentPath, line: newLine, ids });
      }
      newLine += 1;
    } else if (inHunk && raw.startsWith(" ")) {
      // A context line: present in both versions. `-U0` emits none by default,
      // but `diff.interHunkContext` makes git join nearby hunks with context.
      newLine += 1;
    }
  }
  return violations;
}

/**
 * Pure: keep only the violations that are also present in `otherParent` — the
 * same file and the same line of the new (index) version. Both inputs diff the
 * same index, so the new-side line numbers are directly comparable.
 */
export function keepViolationsAddedVsBothParents<T extends { filePath: string; line: number }>(
  vsHead: T[],
  vsMergeHead: ReadonlyArray<{ filePath: string; line: number }>
): T[] {
  const alsoNew = new Set(vsMergeHead.map((v) => `${v.filePath}:${v.line}`));
  return vsHead.filter((v) => alsoNew.has(`${v.filePath}:${v.line}`));
}

const DOC_DIFF_ARGS =
  "-U0 --no-color --no-renames --diff-filter=ACMR --src-prefix=a/ --dst-prefix=b/ -- '*.md'";

/**
 * The commit being merged in, or null when no merge is in progress.
 *
 * Read from the `MERGE_HEAD` FILE in the git directory, never by resolving the
 * name `MERGE_HEAD` as a revision: a branch or tag of that name would resolve
 * too, and an ordinary commit would then be judged as a merge against it.
 */
export async function readMergeHead(projectRoot: string): Promise<string | null> {
  const gitPath = await execGitWithTimeout("rev-parse", "rev-parse --git-path MERGE_HEAD", {
    workdir: projectRoot,
    timeout: 15000,
  });
  const relative = gitPath.stdout.toString().trim();
  const file = isAbsolute(relative) ? relative : join(projectRoot, relative);
  let content: string;
  try {
    content = String(await readFile(file, "utf-8"));
  } catch {
    // intentional-swallow: no MERGE_HEAD file is the ordinary non-merge commit,
    // which keeps the stricter HEAD-only check.
    return null;
  }
  const sha = content.split("\n")[0]?.trim() ?? "";
  return /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha) ? sha : null;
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
    const diff = await execGitWithTimeout("diff", `diff --cached ${DOC_DIFF_ARGS}`, {
      workdir: projectRoot,
      timeout: 15000,
    });
    let violations = findAddedTaskIds(diff.stdout.toString());
    const mergeHead = violations.length > 0 ? await readMergeHead(projectRoot) : null;
    if (mergeHead) {
      const vsMergeHead = await execGitWithTimeout(
        "diff",
        `diff --cached ${mergeHead} ${DOC_DIFF_ARGS}`,
        { workdir: projectRoot, timeout: 15000 }
      );
      violations = keepViolationsAddedVsBothParents(
        violations,
        findAddedTaskIds(vsMergeHead.stdout.toString())
      );
    }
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
