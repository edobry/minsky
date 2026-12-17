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
 * except the categories whose purpose is to record why and when something was
 * decided: ADRs (`docs/architecture/adr-*.md`), `docs/rules-rationale/`,
 * `docs/architecture/hooks/`, `docs/evidence/`, `docs/incidents/`,
 * `docs/research/`, `docs/spikes/`. Dependency and generated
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
 * The three held-out subtrees beyond the ADR/rationale/hooks/evidence set
 * (`docs/incidents/`, `docs/research/`, `docs/spikes/`) are excluded pending the
 * principal's ruling on whether history-recording docs count as reader-facing.
 *
 * Override: `MINSKY_HOOK_OVERRIDE=doc-task-id-check` (or `all`), the canonical
 * form shared with the hook dispatcher.
 */

import { execGitWithTimeout } from "@minsky/domain/utils/git-exec";
import { log } from "@minsky/shared/logger";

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

const HELD_OUT_PREFIXES: readonly string[] = [
  "docs/rules-rationale/",
  "docs/architecture/hooks/",
  "docs/evidence/",
  "docs/incidents/",
  "docs/research/",
  "docs/spikes/",
];

const ADR_RE = /^docs\/architecture\/adr-[^/]*\.md$/;

/** True when `filePath` (repo-relative, forward slashes) is a reader-facing doc. */
export function isReaderFacingDocPath(filePath: string): boolean {
  const segments = filePath.split("/");
  if (segments.some((s) => SKIPPED_DIR_SEGMENTS.includes(s))) return false;
  if (HELD_OUT_PREFIXES.some((p) => filePath.startsWith(p))) return false;
  if (ADR_RE.test(filePath)) return false;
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
    }
  }
  return violations;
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
    const diff = await execGitWithTimeout(
      "diff",
      "diff --cached -U0 --no-color --no-renames --diff-filter=ACMR --src-prefix=a/ --dst-prefix=b/ -- '*.md'",
      { workdir: projectRoot, timeout: 15000 }
    );
    const violations = findAddedTaskIds(diff.stdout.toString());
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
