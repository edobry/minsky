/**
 * What has to be checked when two sides come together: the pull request, and what the base branch
 * got since the pull request last had all of it.
 *
 * Each side has passed all checks alone. So a check can only fail now if both sides take part in
 * it, and everything else need not run again.
 */
import { hasUnresolvedIdentifierImport } from "../find-related-tests";
import { TEST_FILE, type Dependencies } from "./dependencies";

export interface Sides {
  /** Files that the pull request adds, changes or deletes. */
  pullRequest: readonly string[];
  /** The same for the base branch. */
  base: readonly string[];
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

/** Tests that need more than this check has: a database, Docker, their own packages. */
export const NOT_HERE = [
  "tests/integration/",
  "evals/",
  "infra/",
  "deploy/",
  "cockpit-android/",
  "cockpit-tray/",
  // Compiled copies of `.minsky/hooks`.
  ".claude/",
  ".codex/",
];

/**
 * Tests that look at a whole folder, for example "every command has a description". They have to
 * hold for files that they never heard of, and no import leads from those files to them.
 *
 * Most are found by {@link looksAtFolders}. These list files through a helper. They were found by
 * recording which folders of the repository each of the 314 tests that list files, or import
 * something that does, really opened (2026-12-22).
 */
export const FOLDER_TESTS_BY_HELPER: readonly string[] = [
  ".minsky/hooks/warn-stale-forward-reference.test.ts",
  "packages/domain/src/deployment/deploy-surface-workflow-drift.test.ts",
  "packages/domain/src/doctor/project-checks.test.ts",
  "packages/domain/src/init-backend-selection.test.ts",
  "packages/domain/src/project/read-scope-census.test.ts",
  "packages/domain/src/rules/operations/config-operations.test.ts",
  "scripts/check-service-env-docs.test.ts",
  "scripts/lib/stream-manifest-coverage.test.ts",
  "scripts/run-tests-hooks.test.ts",
  "scripts/run-tests-main.test.ts",
  "scripts/run-tests-main-sharded.test.ts",
  "src/adapters/shared/commands/init.test.ts",
  "src/adapters/shared/commands/long-wait-progress.test.ts",
  "src/adapters/shared/tool-effect-coverage.test.ts",
  "src/cockpit/cockpit.test.ts",
  "src/cockpit/scope-census.test.ts",
  "src/hooks/pre-commit-typecheck.test.ts",
  "src/mcp/drift-gate.test.ts",
  "tests/adapters/mcp/staleness-detector.test.ts",
];

/** Slow tests that list only files which they made themselves, by the same recording. */
export const OWN_FOLDERS_ONLY: readonly string[] = [
  ".minsky/hooks/post-merge-pull.test.ts",
  "scripts/refresh-claude-usage.test.ts",
];

const LISTS_FILES =
  /readdir(Sync)?\(|new (Bun\.)?Glob\(|ls-files|discoverTestFiles\(|collectAllProjectFiles\(/;
const KNOWS_THE_REPOSITORY =
  /import\.meta\.(dir|url|path)|__dirname|process\.cwd\(\)|REPO_ROOT|repoRoot/;

export function looksAtFolders(file: string, text: string): boolean {
  if (OWN_FOLDERS_ONLY.includes(file)) return false;
  if (file.startsWith("tests/architecture/") || FOLDER_TESTS_BY_HELPER.includes(file)) return true;
  return LISTS_FILES.test(text) && KNOWS_THE_REPOSITORY.test(text);
}

/** Tests that run whatever has changed. */
export function runsAlways(file: string, text: string): boolean {
  // It imports something, and nobody can tell what.
  return looksAtFolders(file, text) || hasUnresolvedIdentifierImport(text);
}

export function selectTests(
  files: readonly string[],
  sides: Sides,
  dependencies: Dependencies,
  read: (file: string) => string
): string[] {
  const byPullRequest = dependencies.reachedFrom(sides.pullRequest);
  const byBase = dependencies.reachedFrom(sides.base);
  return files.filter(
    (file) =>
      TEST_FILE.test(file) &&
      !NOT_HERE.some((folder) => file.startsWith(folder)) &&
      ((byPullRequest.has(file) && byBase.has(file)) || runsAlways(file, read(file)))
  );
}

// ---------------------------------------------------------------------------
// Lint
// ---------------------------------------------------------------------------

/** What the result for every file depends on. The same list is in the cache key of the lint job. */
const LINT_RULES = [
  /^eslint-rules\//,
  /^eslint\.config\./,
  /^(package\.json|bun\.lock)$/,
  /^packages\/domain\/src\/configuration\/sources\/environment\.ts$/,
];
const FORMAT_RULES = [/(^|\/)\.prettierrc/, /^\.prettierignore$/, /^(package\.json|bun\.lock)$/];

const LINTED = /\.(ts|tsx|js)$/;
const FORMATTED = /\.(ts|tsx|js|json|md)$/;

/**
 * The files of both sides, because a new rule and a file that breaks it can come from either. All
 * files, said as undefined, when a rule itself has changed.
 */
function selectByRules(
  files: readonly string[],
  { pullRequest, base }: Sides,
  rules: readonly RegExp[],
  checked: RegExp
): string[] | undefined {
  const changed = new Set([...pullRequest, ...base]);
  if ([...changed].some((file) => rules.some((rule) => rule.test(file)))) return undefined;
  return files.filter((file) => changed.has(file) && checked.test(file));
}

export function selectForLint(files: readonly string[], sides: Sides): string[] | undefined {
  return selectByRules(files, sides, LINT_RULES, LINTED);
}

export function selectForFormat(files: readonly string[], sides: Sides): string[] | undefined {
  return selectByRules(files, sides, FORMAT_RULES, FORMATTED);
}
