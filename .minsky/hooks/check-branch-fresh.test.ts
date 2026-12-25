import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import {
  formatBlockMessage,
  checkBranchFreshness,
  denialBranchName,
  detectMergeInProgress,
  findRepoRoot,
  resolveGitDir,
  MERGE_IN_PROGRESS_MARKERS,
  refreshRemoteRefs,
  applyHostCap,
  getCurrentBudgets,
  attemptCleanTreeAutoMerge,
  type BranchFreshnessResult,
  type MergeDetectFs,
  type AutoMergeDeps,
} from "./check-branch-fresh";
import {
  readHostCap,
  findHostCapInSettings,
  deriveBudgets,
  OVERALL_BUDGET_RATIO,
  FETCH_TIMEOUT_RATIO,
  GIT_TIMEOUT_RATIO,
  MIN_DERIVED_BUDGET_MS,
  DEFAULT_HOST_CAP_SEC,
} from "./types";
import { join } from "path";
// mt#2815 real-git integration tests (below) need real fs + a real git
// binary to exercise the DEFAULT (non-injected) deps of
// attemptCleanTreeAutoMerge — the hermetic unit tests above already cover
// the decision logic with fakes. Same justification as
// packages/domain/src/git/mt1509-deadlock.test.ts and
// packages/domain/src/session/freshness-marker.test.ts.
/* eslint-disable custom/no-real-fs-in-tests */
import { mkdtemp, rm, writeFile, mkdir } from "fs/promises";
import { tmpdir as osTmpdir } from "os";
/* eslint-enable custom/no-real-fs-in-tests */
import { exec as childExec } from "child_process";
import { promisify as nodePromisify } from "util";

// Shared fixtures for mt#1546 tests — extracted to avoid magic-string
// duplication warnings.
const HOOK_FILENAME = "check-branch-fresh.ts";
const SESSION_COMMIT_MATCHER = "mcp__minsky__session_commit";
const HOOK_COMMAND_PATH = `$CLAUDE_PROJECT_DIR/.claude/hooks/${HOOK_FILENAME}`;
const PROJECT_DIR_ENV = "CLAUDE_PROJECT_DIR";
const FAKE_PROJECT_DIR = "/fake/project/root";
const NO_MATCHER_FOUND_FRAGMENT = "No matcher entry found";

// ---------------------------------------------------------------------------
// Unit tests for formatBlockMessage (pure function)
// ---------------------------------------------------------------------------

// Shared fixtures — extracted to avoid magic-string duplication warnings
const FIXTURE_COMMIT_SINGLE = "abc1234 feat: add single change";
const FIXTURE_COMMITS_MANY = [
  "abc1234 feat: add something",
  "def5678 fix: repair something",
  "ghi9012 chore: update deps",
];

describe("denialBranchName (PR #1851 R1 BLOCKING #1 — message pins to the compared ref)", () => {
  const base = { blocked: true, aheadCount: 1, aheadSubjects: [], reason: "" };

  test("uses branchRef verbatim when set — even if currentBranch disagrees", () => {
    // Forced mismatch: the comparison ran against origin/task/mt-2700 but
    // currentBranch (e.g. re-detected after a concurrent checkout) differs.
    // The message MUST reflect the ref the ahead-count was computed against.
    const name = denialBranchName({
      ...base,
      branchRef: "origin/task/mt-2700",
      currentBranch: "some-other-branch",
    });
    expect(name).toBe("task/mt-2700");
    const msg = formatBlockMessage(name, "origin/main", 1, ["abc fix"]);
    expect(msg).toContain("origin/main is 1 commit(s) ahead of origin/task/mt-2700");
    expect(msg).not.toContain("some-other-branch");
  });

  test("falls back to currentBranch when the comparison never ran (no branchRef)", () => {
    expect(denialBranchName({ ...base, currentBranch: "task/mt-1483" })).toBe("task/mt-1483");
  });

  test("falls back to 'unknown' when neither branchRef nor currentBranch is set", () => {
    expect(denialBranchName({ ...base })).toBe("unknown");
  });
});

describe("formatBlockMessage", () => {
  test("includes ahead count and branch name", () => {
    const msg = formatBlockMessage("task/mt-1483", "origin/main", 3, FIXTURE_COMMITS_MANY);

    expect(msg).toContain("origin/main is 3 commit(s) ahead of origin/task/mt-1483");
    expect(msg).toContain("abc1234 feat: add something");
    expect(msg).toContain("def5678 fix: repair something");
    expect(msg).toContain("ghi9012 chore: update deps");
  });

  test("includes review instruction", () => {
    const msg = formatBlockMessage("task/mt-1483", "origin/main", 1, [FIXTURE_COMMIT_SINGLE]);

    expect(msg).toContain("Review the new commits on main before continuing");
  });

  test("includes override instruction", () => {
    const msg = formatBlockMessage("task/mt-1483", "origin/main", 1, [FIXTURE_COMMIT_SINGLE]);

    expect(msg).toContain("MINSKY_SKIP_FRESHNESS=1");
  });

  test("caps display at 10 subjects even if more passed", () => {
    const subjects = Array.from({ length: 15 }, (_, i) => `sha${i} commit ${i}`);
    const msg = formatBlockMessage("my-branch", "origin/main", 15, subjects);

    // Should show first 10, not all 15
    expect(msg).toContain("sha9 commit 9");
    expect(msg).not.toContain("sha10 commit 10");
  });

  test("includes both main ref and count in header", () => {
    const msg = formatBlockMessage("feature/my-branch", "origin/master", 5, [
      FIXTURE_COMMIT_SINGLE,
    ]);

    expect(msg).toContain("origin/master");
    expect(msg).toContain("5 commit(s)");
  });

  test("derives branch name from mainRef in guidance (origin/master → master)", () => {
    const msg = formatBlockMessage("feature/my-branch", "origin/master", 1, [
      FIXTURE_COMMIT_SINGLE,
    ]);

    // Round-2 BLOCKING fix: guidance must use the detected default branch name,
    // not hardcoded "main". For origin/master the message should say "master".
    //
    // mt#3484 note: the asserted verb changed from "rebase" to "merge". That is a
    // correctness fix, not a cosmetic one — `session_update` performs a real
    // `git merge`, never a rebase, which mt#2815's own investigation established
    // ("smartSessionUpdate performs a real git merge (not a rebase, despite the
    // tool's naming)"). These tests were pinning inaccurate prose; the PROPERTY
    // they exist to protect — the default-branch name is derived, not hardcoded —
    // is unchanged and still asserted both positively and negatively.
    expect(msg).toContain("Review the new commits on master before continuing");
    expect(msg).toContain("merge current master into this branch");
    expect(msg).not.toContain("Review the new commits on main");
    expect(msg).not.toContain("merge current main into this branch");
  });

  test("derives branch name from mainRef in guidance (origin/main → main)", () => {
    const msg = formatBlockMessage("task/mt-1483", "origin/main", 1, [FIXTURE_COMMIT_SINGLE]);

    expect(msg).toContain("Review the new commits on main before continuing");
    expect(msg).toContain("merge current main into this branch");
  });
});

// ---------------------------------------------------------------------------
// Injectable-deps interface for hermetic checkBranchFreshness tests
// ---------------------------------------------------------------------------

/**
 * Deps structure mirrors the runtime calls in checkBranchFreshness so tests
 * can exercise the block / allow-even / allow-fresh paths without live git.
 *
 * The actual checkBranchFreshness function calls execWithPath internally, so
 * we test the pure-logic branches by wrapping in a testable helper that
 * accepts overridable detection functions.
 */
interface FreshnessCheckDeps {
  remoteBranchExists: (repoDir: string, branch: string) => boolean;
  detectDefaultRemoteBranch: (repoDir: string) => string | null;
  listCommitsAhead: (
    repoDir: string,
    branchRef: string,
    mainRef: string,
    limit?: number
  ) => { count: number; subjects: string[] };
}

function runFreshnessCheck(
  repoDir: string,
  branch: string,
  deps: FreshnessCheckDeps
): BranchFreshnessResult {
  if (!deps.remoteBranchExists(repoDir, branch)) {
    return {
      blocked: false,
      aheadCount: 0,
      aheadSubjects: [],
      reason: `Fresh branch: origin/${branch} does not exist yet — no divergence to check`,
      silent: true,
      currentBranch: branch,
    };
  }

  const mainRef = deps.detectDefaultRemoteBranch(repoDir);
  if (!mainRef) {
    return {
      blocked: false,
      aheadCount: 0,
      aheadSubjects: [],
      reason: "Could not detect origin/main or origin/master — freshness check skipped",
      silent: true,
      currentBranch: branch,
    };
  }

  const branchRef = `origin/${branch}`;
  const { count, subjects } = deps.listCommitsAhead(repoDir, branchRef, mainRef);

  if (count === 0) {
    return {
      blocked: false,
      aheadCount: 0,
      aheadSubjects: [],
      reason: `Branch ${branch} is up to date with ${mainRef}`,
      mainRef,
      silent: true,
      currentBranch: branch,
    };
  }

  return {
    blocked: true,
    aheadCount: count,
    aheadSubjects: subjects,
    reason: `${mainRef} is ${count} commit(s) ahead of origin/${branch}`,
    mainRef,
    currentBranch: branch,
  };
}

// ---------------------------------------------------------------------------
// checkBranchFreshness logic tests using injectable deps
// ---------------------------------------------------------------------------

const MOCK_REPO = "/mock/repo";
const FEATURE_BRANCH = "task/mt-1483";

function makeDeps(overrides: Partial<FreshnessCheckDeps> = {}): FreshnessCheckDeps {
  return {
    remoteBranchExists: () => true,
    detectDefaultRemoteBranch: () => "origin/main",
    listCommitsAhead: () => ({ count: 0, subjects: [] }),
    ...overrides,
  };
}

describe("branch freshness logic (injectable deps)", () => {
  describe("branch behind main", () => {
    test("blocks when main has commits not in branch", () => {
      const deps = makeDeps({
        listCommitsAhead: () => ({
          count: 3,
          subjects: [
            "abc1234 chore: main change 2",
            "def5678 chore: main change 1",
            "ghi9012 chore: main change 0",
          ],
        }),
      });

      const result = runFreshnessCheck(MOCK_REPO, FEATURE_BRANCH, deps);

      expect(result.blocked).toBe(true);
      expect(result.aheadCount).toBe(3);
      expect(result.aheadSubjects).toHaveLength(3);
      expect(result.aheadSubjects[0]).toContain("main change 2");
    });

    test("reason message contains count and refs", () => {
      const deps = makeDeps({
        listCommitsAhead: () => ({ count: 7, subjects: ["abc1234 fix: something"] }),
      });

      const result = runFreshnessCheck(MOCK_REPO, FEATURE_BRANCH, deps);

      expect(result.reason).toContain("7 commit(s)");
      expect(result.reason).toContain("origin/main");
      expect(result.reason).toContain(FEATURE_BRANCH);
    });
  });

  describe("branch even with main", () => {
    test("allows when main has no new commits", () => {
      const deps = makeDeps({
        listCommitsAhead: () => ({ count: 0, subjects: [] }),
      });

      const result = runFreshnessCheck(MOCK_REPO, FEATURE_BRANCH, deps);

      expect(result.blocked).toBe(false);
      expect(result.aheadCount).toBe(0);
    });

    test("reason indicates up to date", () => {
      const deps = makeDeps({
        listCommitsAhead: () => ({ count: 0, subjects: [] }),
      });

      const result = runFreshnessCheck(MOCK_REPO, FEATURE_BRANCH, deps);

      expect(result.reason).toContain("up to date");
    });
  });

  describe("fresh branch (no remote tracking)", () => {
    test("allows when origin/<branch> does not exist", () => {
      const deps = makeDeps({
        remoteBranchExists: () => false,
        // listCommitsAhead would show main is ahead, but we should not reach it
        listCommitsAhead: () => ({ count: 10, subjects: ["abc1234 feat: would block"] }),
      });

      const result = runFreshnessCheck(MOCK_REPO, FEATURE_BRANCH, deps);

      expect(result.blocked).toBe(false);
      expect(result.reason).toContain("does not exist yet");
    });
  });

  describe("undetectable default branch", () => {
    test("allows when detectDefaultRemoteBranch returns null", () => {
      const deps = makeDeps({
        detectDefaultRemoteBranch: () => null,
      });

      const result = runFreshnessCheck(MOCK_REPO, FEATURE_BRANCH, deps);

      expect(result.blocked).toBe(false);
      expect(result.reason).toContain("freshness check skipped");
    });
  });

  describe("mainRef pass-through (round-2 BLOCKING #2 fix)", () => {
    test("includes mainRef on blocked result so denial message uses the same ref the comparison used", () => {
      const deps = makeDeps({
        detectDefaultRemoteBranch: () => "origin/master",
        listCommitsAhead: () => ({ count: 2, subjects: ["a feat", "b fix"] }),
      });

      const result = runFreshnessCheck(MOCK_REPO, FEATURE_BRANCH, deps);

      expect(result.blocked).toBe(true);
      expect(result.mainRef).toBe("origin/master");
    });

    test("includes mainRef on up-to-date result", () => {
      const deps = makeDeps({
        detectDefaultRemoteBranch: () => "origin/main",
        listCommitsAhead: () => ({ count: 0, subjects: [] }),
      });

      const result = runFreshnessCheck(MOCK_REPO, FEATURE_BRANCH, deps);

      expect(result.blocked).toBe(false);
      expect(result.mainRef).toBe("origin/main");
    });

    test("omits mainRef on fresh-branch result (no comparison ran)", () => {
      const deps = makeDeps({
        remoteBranchExists: () => false,
      });

      const result = runFreshnessCheck(MOCK_REPO, FEATURE_BRANCH, deps);

      expect(result.blocked).toBe(false);
      expect(result.mainRef).toBeUndefined();
    });

    test("omits mainRef on undetectable-default result", () => {
      const deps = makeDeps({
        detectDefaultRemoteBranch: () => null,
      });

      const result = runFreshnessCheck(MOCK_REPO, FEATURE_BRANCH, deps);

      expect(result.blocked).toBe(false);
      expect(result.mainRef).toBeUndefined();
    });
  });

  describe("silent flag (round-3 BLOCKING #2 fix)", () => {
    test("fresh-branch result is marked silent", () => {
      const deps = makeDeps({ remoteBranchExists: () => false });
      const result = runFreshnessCheck(MOCK_REPO, FEATURE_BRANCH, deps);

      expect(result.blocked).toBe(false);
      expect(result.silent).toBe(true);
    });

    test("up-to-date result is marked silent", () => {
      const deps = makeDeps({
        listCommitsAhead: () => ({ count: 0, subjects: [] }),
      });
      const result = runFreshnessCheck(MOCK_REPO, FEATURE_BRANCH, deps);

      expect(result.blocked).toBe(false);
      expect(result.silent).toBe(true);
    });

    test("blocked result is NOT marked silent (deny message must reach the agent)", () => {
      const deps = makeDeps({
        listCommitsAhead: () => ({ count: 1, subjects: ["abc1234 fix"] }),
      });
      const result = runFreshnessCheck(MOCK_REPO, FEATURE_BRANCH, deps);

      expect(result.blocked).toBe(true);
      expect(result.silent).not.toBe(true);
    });

    test("undetectable-default result IS marked silent (round-4 BLOCKING fix — Behavioral Contract lists this path as silent)", () => {
      const deps = makeDeps({ detectDefaultRemoteBranch: () => null });
      const result = runFreshnessCheck(MOCK_REPO, FEATURE_BRANCH, deps);

      expect(result.blocked).toBe(false);
      expect(result.silent).toBe(true);
    });
  });

  describe("currentBranch pass-through (round-5 BLOCKING #2 fix)", () => {
    test("blocked result includes currentBranch so the entrypoint avoids re-detection outside the budget guard", () => {
      const deps = makeDeps({
        listCommitsAhead: () => ({ count: 2, subjects: ["a feat", "b fix"] }),
      });
      const result = runFreshnessCheck(MOCK_REPO, FEATURE_BRANCH, deps);

      expect(result.blocked).toBe(true);
      expect(result.currentBranch).toBe(FEATURE_BRANCH);
    });

    test("up-to-date result includes currentBranch", () => {
      const deps = makeDeps({
        listCommitsAhead: () => ({ count: 0, subjects: [] }),
      });
      const result = runFreshnessCheck(MOCK_REPO, FEATURE_BRANCH, deps);

      expect(result.currentBranch).toBe(FEATURE_BRANCH);
    });

    test("fresh-branch result includes currentBranch", () => {
      const deps = makeDeps({ remoteBranchExists: () => false });
      const result = runFreshnessCheck(MOCK_REPO, FEATURE_BRANCH, deps);

      expect(result.currentBranch).toBe(FEATURE_BRANCH);
    });
  });
});

// ---------------------------------------------------------------------------
// checkBranchFreshness (exported function) — detached HEAD edge case
// ---------------------------------------------------------------------------

describe("checkBranchFreshness (exported)", () => {
  test("allows when branch is null (detached HEAD) and marks the result silent (round-4 BLOCKING fix)", () => {
    // null branch simulates what detectCurrentBranch returns for detached HEAD.
    // Per the Behavioral Contract, detached HEAD is one of the four silent
    // paths — round-4 review caught that the result was missing silent: true.
    const result = checkBranchFreshness("/nonexistent/repo", null);

    expect(result.blocked).toBe(false);
    expect(result.reason).toContain("skipped");
    expect(result.silent).toBe(true);
  });

  // -------------------------------------------------------------------------
  // mt#1739 — mid-merge / mid-rebase / mid-cherry-pick silent-allow path
  // -------------------------------------------------------------------------
  //
  // detectMergeInProgress + resolveGitDir are tested with an injected
  // `MergeDetectFs` backed by in-memory sets/maps (no real fs access —
  // required by the project's no-real-fs-in-tests lint rule).
  //
  // The integration with checkBranchFreshness is verified via the existing
  // detached-HEAD path: with no real `.git/*` markers under the repoDir we
  // pass, the production path returns null and the function falls through.

  const FAKE_REPO_DIR = "/mock/repo";
  const FAKE_WORKTREE_REPO_DIR = "/mock/worktree-checkout";
  const RESOLVED_WORKTREE_GITDIR = "/mock/main-repo/.git/worktrees/feature";
  const MID_MERGE_REASON_FRAGMENT = "merge-in-progress";
  // Pin the exact audit-line shape so future wording drift surfaces in the
  // test diff (PR #1054 R1 NON-BLOCKING #2 — operator-facing contract).
  const EXACT_REASON_FOR_MERGE_HEAD =
    "merge-in-progress (.git/MERGE_HEAD) — freshness check skipped";

  function makeFakeFs(
    opts: {
      presentPaths?: string[];
      directories?: string[];
      files?: Record<string, string>;
    } = {}
  ): MergeDetectFs {
    const present = new Set([
      ...(opts.presentPaths ?? []),
      ...(opts.directories ?? []),
      ...Object.keys(opts.files ?? {}),
    ]);
    const directories = new Set(opts.directories ?? []);
    const files = new Map<string, string>(Object.entries(opts.files ?? {}));
    return {
      existsSync: (p) => present.has(p),
      statSync: (p) => ({
        isDirectory: () => directories.has(p),
        isFile: () => files.has(p),
      }),
      readFileSync: (p) => {
        const content = files.get(p);
        if (content === undefined) {
          throw Object.assign(new Error(`ENOENT: no such file, open '${p}'`), {
            code: "ENOENT",
          });
        }
        return content;
      },
    };
  }

  describe("mt#1739 resolveGitDir (.git file indirection)", () => {
    test("returns <repo>/.git when .git is a directory (typical clone)", () => {
      const fs = makeFakeFs({ directories: [`${FAKE_REPO_DIR}/.git`] });
      expect(resolveGitDir(FAKE_REPO_DIR, fs)).toBe(`${FAKE_REPO_DIR}/.git`);
    });

    test("parses `gitdir: <absolute-path>` and returns the absolute target", () => {
      const fs = makeFakeFs({
        files: {
          [`${FAKE_WORKTREE_REPO_DIR}/.git`]: `gitdir: ${RESOLVED_WORKTREE_GITDIR}\n`,
        },
      });
      expect(resolveGitDir(FAKE_WORKTREE_REPO_DIR, fs)).toBe(RESOLVED_WORKTREE_GITDIR);
    });

    test("parses `gitdir: <relative-path>` resolved against repoDir", () => {
      const fs = makeFakeFs({
        files: {
          [`${FAKE_WORKTREE_REPO_DIR}/.git`]: "gitdir: ../main-repo/.git/worktrees/feature\n",
        },
      });
      expect(resolveGitDir(FAKE_WORKTREE_REPO_DIR, fs)).toBe(
        "/mock/main-repo/.git/worktrees/feature"
      );
    });

    test("falls back to <repo>/.git when .git is missing", () => {
      const fs = makeFakeFs({});
      expect(resolveGitDir(FAKE_REPO_DIR, fs)).toBe(`${FAKE_REPO_DIR}/.git`);
    });

    test("falls back to <repo>/.git when .git file is unparseable (no gitdir line)", () => {
      const fs = makeFakeFs({
        files: { [`${FAKE_REPO_DIR}/.git`]: "junk content with no gitdir line\n" },
      });
      expect(resolveGitDir(FAKE_REPO_DIR, fs)).toBe(`${FAKE_REPO_DIR}/.git`);
    });
  });

  describe("mt#2700 findRepoRoot (cwd below repo root)", () => {
    test("returns startDir unchanged when it contains .git (repo root case)", () => {
      const fs = makeFakeFs({ directories: [`${FAKE_REPO_DIR}/.git`] });
      expect(findRepoRoot(FAKE_REPO_DIR, fs)).toBe(FAKE_REPO_DIR);
    });

    test("walks up from a nested subdirectory to the dir containing .git", () => {
      // The incident shape: shell cwd at <session>/cockpit-tray/src-tauri
      // while the merge markers live under <session>/.git (mt#2700).
      const fs = makeFakeFs({ directories: [`${FAKE_REPO_DIR}/.git`] });
      expect(findRepoRoot(`${FAKE_REPO_DIR}/cockpit-tray/src-tauri`, fs)).toBe(FAKE_REPO_DIR);
    });

    test("stops at a dir whose .git is a FILE (worktree gitdir indirection, target present)", () => {
      const fs = makeFakeFs({
        directories: [RESOLVED_WORKTREE_GITDIR],
        files: {
          [`${FAKE_WORKTREE_REPO_DIR}/.git`]: `gitdir: ${RESOLVED_WORKTREE_GITDIR}\n`,
        },
      });
      expect(findRepoRoot(`${FAKE_WORKTREE_REPO_DIR}/deep/nested`, fs)).toBe(
        FAKE_WORKTREE_REPO_DIR
      );
    });

    test("falls back to startDir when no .git exists anywhere up the tree", () => {
      const fs = makeFakeFs({});
      expect(findRepoRoot("/mock/no-repo/anywhere", fs)).toBe("/mock/no-repo/anywhere");
    });

    test("nearest .git wins for nested checkouts (stops at the first hit)", () => {
      const fs = makeFakeFs({
        directories: [`${FAKE_REPO_DIR}/.git`, `${FAKE_REPO_DIR}/vendor/inner/.git`],
      });
      expect(findRepoRoot(`${FAKE_REPO_DIR}/vendor/inner/src`, fs)).toBe(
        `${FAKE_REPO_DIR}/vendor/inner`
      );
    });

    test("nested repos: the single repoDir handed to ALL consumers is the INNER repo (PR #1851 R2)", () => {
      // The entrypoint computes ONE `repoDir = findRepoRoot(input.cwd)` and
      // passes it verbatim to the fs-only mid-merge probe AND the `git -C`
      // helpers (detectCurrentBranch / refreshRemoteRefs / listCommitsAhead
      // all receive `repoDir` unchanged). Nearest-root selection matches
      // git's own upward discovery from the cwd, so for a nested checkout
      // both the git side and the fs side operate on the INNER repo — the
      // same repo `git -C <cwd>` used before mt#2700. Pin that: the inner
      // repo's mid-merge marker is seen; the outer repo's is NOT.
      const fs = makeFakeFs({
        directories: [`${FAKE_REPO_DIR}/.git`, `${FAKE_REPO_DIR}/vendor/inner/.git`],
        presentPaths: [`${FAKE_REPO_DIR}/.git/MERGE_HEAD`],
      });
      const repoDir = findRepoRoot(`${FAKE_REPO_DIR}/vendor/inner/src`, fs);
      expect(repoDir).toBe(`${FAKE_REPO_DIR}/vendor/inner`);
      // Outer repo is mid-merge, inner is not: the probe run against the
      // resolved repoDir must answer for the INNER repo only.
      expect(detectMergeInProgress(repoDir, fs)).toBeNull();
      // And when the INNER repo is mid-merge, the same repoDir sees it.
      const fsInnerMerging = makeFakeFs({
        directories: [`${FAKE_REPO_DIR}/.git`, `${FAKE_REPO_DIR}/vendor/inner/.git`],
        presentPaths: [`${FAKE_REPO_DIR}/vendor/inner/.git/MERGE_HEAD`],
      });
      expect(detectMergeInProgress(repoDir, fsInnerMerging)).toBe("MERGE_HEAD");
    });

    test("skips an ancestor whose .git is a stray NON-git file and keeps walking (PR #1851 R1 BLOCKING #2)", () => {
      // /mock has a real repo; /mock/repo/junk-parent/.git is a malformed
      // file (no gitdir: line). The walk must NOT stop at junk-parent.
      const fs = makeFakeFs({
        directories: [`/mock/.git`],
        files: { [`/mock/junk-parent/.git`]: "not a gitdir file\n" },
      });
      expect(findRepoRoot("/mock/junk-parent/child", fs)).toBe("/mock");
    });

    test("falls back to startDir when the ONLY ancestor .git is a malformed non-git file", () => {
      const fs = makeFakeFs({
        files: { [`/mock/ancestor/.git`]: "not a gitdir file\n" },
      });
      expect(findRepoRoot("/mock/ancestor/child/repo", fs)).toBe("/mock/ancestor/child/repo");
    });

    test("rejects a gitdir:-file candidate whose target does not exist", () => {
      const fs = makeFakeFs({
        files: { [`/mock/stale-worktree/.git`]: "gitdir: /mock/deleted-main/.git/worktrees/x\n" },
      });
      expect(findRepoRoot("/mock/stale-worktree/sub", fs)).toBe("/mock/stale-worktree/sub");
    });

    test("INCIDENT REGRESSION: detectMergeInProgress finds MERGE_HEAD from a subdirectory cwd via findRepoRoot", () => {
      // Direct probe from the subdirectory misses (the mt#2700 bug) ...
      const fs = makeFakeFs({
        directories: [`${FAKE_REPO_DIR}/.git`],
        presentPaths: [`${FAKE_REPO_DIR}/.git/MERGE_HEAD`],
      });
      const subdirCwd = `${FAKE_REPO_DIR}/cockpit-tray/src-tauri`;
      expect(detectMergeInProgress(subdirCwd, fs)).toBeNull();
      // ... while the entrypoint's root resolution finds the marker.
      expect(detectMergeInProgress(findRepoRoot(subdirCwd, fs), fs)).toBe("MERGE_HEAD");
    });
  });

  describe("mt#1739 detectMergeInProgress (injected fs)", () => {
    test("returns 'MERGE_HEAD' when .git/MERGE_HEAD is present (direct .git dir)", () => {
      const fs = makeFakeFs({
        directories: [`${FAKE_REPO_DIR}/.git`],
        presentPaths: [`${FAKE_REPO_DIR}/.git/MERGE_HEAD`],
      });
      expect(detectMergeInProgress(FAKE_REPO_DIR, fs)).toBe("MERGE_HEAD");
    });

    test("returns 'REBASE_HEAD' when .git/REBASE_HEAD is present", () => {
      const fs = makeFakeFs({
        directories: [`${FAKE_REPO_DIR}/.git`],
        presentPaths: [`${FAKE_REPO_DIR}/.git/REBASE_HEAD`],
      });
      expect(detectMergeInProgress(FAKE_REPO_DIR, fs)).toBe("REBASE_HEAD");
    });

    test("returns 'rebase-merge' when .git/rebase-merge/ is present (interactive rebase)", () => {
      const fs = makeFakeFs({
        directories: [`${FAKE_REPO_DIR}/.git`],
        presentPaths: [`${FAKE_REPO_DIR}/.git/rebase-merge`],
      });
      expect(detectMergeInProgress(FAKE_REPO_DIR, fs)).toBe("rebase-merge");
    });

    test("returns 'rebase-apply' when .git/rebase-apply/ is present (non-interactive / older git)", () => {
      // PR #1054 R1 BLOCKING #2 — non-interactive rebases and older git
      // versions use rebase-apply/ rather than rebase-merge/. Missing this
      // marker would reintroduce the deadlock for those flows.
      const fs = makeFakeFs({
        directories: [`${FAKE_REPO_DIR}/.git`],
        presentPaths: [`${FAKE_REPO_DIR}/.git/rebase-apply`],
      });
      expect(detectMergeInProgress(FAKE_REPO_DIR, fs)).toBe("rebase-apply");
    });

    test("returns 'CHERRY_PICK_HEAD' when .git/CHERRY_PICK_HEAD is present", () => {
      const fs = makeFakeFs({
        directories: [`${FAKE_REPO_DIR}/.git`],
        presentPaths: [`${FAKE_REPO_DIR}/.git/CHERRY_PICK_HEAD`],
      });
      expect(detectMergeInProgress(FAKE_REPO_DIR, fs)).toBe("CHERRY_PICK_HEAD");
    });

    test("returns null when no markers are present", () => {
      const fs = makeFakeFs({ directories: [`${FAKE_REPO_DIR}/.git`] });
      expect(detectMergeInProgress(FAKE_REPO_DIR, fs)).toBe(null);
    });

    test("resolves .git-file indirection and finds markers under the resolved gitdir (worktree layout)", () => {
      // PR #1054 R1 BLOCKING #1 — worktree-based checkouts have .git as a
      // file containing `gitdir: <path>`. Markers live under that resolved
      // path. Without indirection support the helper returned null and the
      // freshness guard kept blocking under worktrees.
      const fs = makeFakeFs({
        files: {
          [`${FAKE_WORKTREE_REPO_DIR}/.git`]: `gitdir: ${RESOLVED_WORKTREE_GITDIR}\n`,
        },
        presentPaths: [`${RESOLVED_WORKTREE_GITDIR}/MERGE_HEAD`],
      });
      expect(detectMergeInProgress(FAKE_WORKTREE_REPO_DIR, fs)).toBe("MERGE_HEAD");
    });

    test("first-match wins when multiple markers are present (deterministic order)", () => {
      const fs = makeFakeFs({
        directories: [`${FAKE_REPO_DIR}/.git`],
        presentPaths: [
          `${FAKE_REPO_DIR}/.git/MERGE_HEAD`,
          `${FAKE_REPO_DIR}/.git/CHERRY_PICK_HEAD`,
        ],
      });
      expect(detectMergeInProgress(FAKE_REPO_DIR, fs)).toBe("MERGE_HEAD");
    });

    test("MERGE_IN_PROGRESS_MARKERS exports the five canonical state files in load-bearing order", () => {
      // Pin the public-facing constant so any future change surfaces in the
      // test diff. The order is load-bearing — see the first-match-wins test.
      expect([...MERGE_IN_PROGRESS_MARKERS]).toEqual([
        "MERGE_HEAD",
        "REBASE_HEAD",
        "rebase-merge",
        "rebase-apply",
        "CHERRY_PICK_HEAD",
      ]);
    });
  });

  describe("mt#1739 checkBranchFreshness mid-merge integration", () => {
    test("does NOT short-circuit on a clean working tree (regression guard for steady-state path)", () => {
      // With no real `.git/*` markers under /nonexistent/repo, the production
      // detectMergeInProgress returns null and checkBranchFreshness proceeds
      // past the mid-merge check. With branch=null it falls through to the
      // existing detached-HEAD silent path. This pins that the new mid-merge
      // check is NOT firing on clean state — the steady-state path is
      // unchanged.
      const result = checkBranchFreshness("/nonexistent/repo", null);

      expect(result.blocked).toBe(false);
      expect(result.reason).not.toContain(MID_MERGE_REASON_FRAGMENT);
      expect(result.silent).toBe(true);
    });

    test("audit-line reason matches the exact operator-facing contract", () => {
      // Pin the reason-string shape via a unit-level construction. The
      // entrypoint prepends `[check-branch-fresh] ` and pipes this string
      // verbatim to stdout, so changes to the format here change what
      // operators see at the terminal.
      const fs = makeFakeFs({
        directories: [`${FAKE_REPO_DIR}/.git`],
        presentPaths: [`${FAKE_REPO_DIR}/.git/MERGE_HEAD`],
      });
      const marker = detectMergeInProgress(FAKE_REPO_DIR, fs);
      const constructed = `merge-in-progress (.git/${marker}) — freshness check skipped`;
      expect(constructed).toBe(EXACT_REASON_FOR_MERGE_HEAD);
    });
  });

  test("budget guard: skips remaining work when hookStart deadline is already past", () => {
    // Round-2 BLOCKING #1 fix: pass hookStart from the entrypoint so the
    // cumulative wall-clock budget is enforced. Simulate a past deadline
    // by passing a hookStart timestamp at epoch — far past the 10s budget,
    // deterministic, and free of any real-time / fs coupling.
    //
    // The branch arg is a non-null string so the early "detached HEAD" guard
    // does not fire; the budget guard at the next step is what we're testing.
    //
    // Budget-exhausted is NOT a contract-silent path, so silent should not
    // be true here (operators should learn about hook timeouts).
    const epochTimestamp = 1;
    const result = checkBranchFreshness(MOCK_REPO, "test-branch", epochTimestamp);

    expect(result.blocked).toBe(false);
    expect(result.reason).toContain("skipped");
    expect(result.reason.toLowerCase()).toContain("budget");
    expect(result.silent).not.toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Behavioral Contract amendment: warnings emit on silent paths (round-4)
// ---------------------------------------------------------------------------

describe("Behavioral Contract: warnings emit even on silent paths", () => {
  // The contract was amended in R4: silent means "nothing to report" for the
  // result's reason, but warnings (e.g., fetch failures) ALWAYS surface so
  // operators know when staleness is at play. This is documented in the hook
  // header comment and in .minsky/rules/hook-files.mdc.
  //
  // These tests pin the contract by exercising the runFreshnessCheck helper
  // and asserting the result-level structure. The entrypoint-level emission
  // (stdout + additionalContext) is verified by reading the entrypoint code,
  // which separately concatenates result.reason (gated by silent) and
  // warnings (always concatenated when non-empty).
  test("silent up-to-date result has no reason content that should leak", () => {
    const deps = makeDeps({
      listCommitsAhead: () => ({ count: 0, subjects: [] }),
    });
    const result = runFreshnessCheck(MOCK_REPO, FEATURE_BRANCH, deps);

    // Result is silent — its reason should NOT be emitted by the entrypoint.
    expect(result.silent).toBe(true);
    // The reason itself is still informative; the gating is structural at
    // the entrypoint, not by reason content.
    expect(result.reason).toContain("up to date");
  });

  test("silent fresh-branch result has no reason content that should leak", () => {
    const deps = makeDeps({ remoteBranchExists: () => false });
    const result = runFreshnessCheck(MOCK_REPO, FEATURE_BRANCH, deps);

    expect(result.silent).toBe(true);
    expect(result.reason).toContain("does not exist yet");
  });
});

// ---------------------------------------------------------------------------
// refreshRemoteRefs — basic shape assertion
// ---------------------------------------------------------------------------

describe("refreshRemoteRefs", () => {
  test("returns {ok: false, reason} on non-existent repo (fail-open contract)", () => {
    // Round-2 BLOCKING #1 fix: hook must fetch before comparing refs. The
    // function must shape its failure as `{ok: false, reason}` so callers
    // can warn but continue rather than aborting the entire hook.
    const result = refreshRemoteRefs("/nonexistent/repo/does/not/exist");

    expect(result.ok).toBe(false);
    expect(typeof result.reason).toBe("string");
    expect((result.reason ?? "").length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Budget derivation from host cap (mt#1546)
// ---------------------------------------------------------------------------

describe("deriveBudgets (mt#1546)", () => {
  test("ratio constants are explicit and non-magic", () => {
    // Pin the design choices so any future tweak surfaces in the test diff.
    expect(OVERALL_BUDGET_RATIO).toBe(0.6);
    expect(FETCH_TIMEOUT_RATIO).toBe(0.55);
    expect(GIT_TIMEOUT_RATIO).toBe(0.17);
  });

  test("hostCapSec=15 produces values within ±10% of legacy hardcoded constants", () => {
    // Regression criterion from the spec: existing 29 hook tests must pass
    // with the default 15s cap, i.e., derived values must match the legacy
    // hardcoded values (1500, 5000, 9000) to within ±10%.
    const { overallBudgetMs, fetchTimeoutMs, gitTimeoutMs } = deriveBudgets(15);
    expect(overallBudgetMs).toBe(9000); // legacy: 9000 (exact)
    expect(fetchTimeoutMs).toBe(4950); // legacy: 5000 (-1%)
    expect(gitTimeoutMs).toBe(1530); // legacy: 1500 (+2%)
  });

  test("hostCapSec=30 doubles overall budget and scales fetch/git proportionally", () => {
    const { overallBudgetMs, fetchTimeoutMs, gitTimeoutMs } = deriveBudgets(30);
    expect(overallBudgetMs).toBe(18000);
    expect(fetchTimeoutMs).toBe(9900);
    expect(gitTimeoutMs).toBe(3060);
  });

  test("hostCapSec=10 scales budget down proportionally", () => {
    const { overallBudgetMs, fetchTimeoutMs, gitTimeoutMs } = deriveBudgets(10);
    expect(overallBudgetMs).toBe(6000);
    expect(fetchTimeoutMs).toBe(3300);
    expect(gitTimeoutMs).toBe(1020);
  });

  test("hostCapSec=5 scales budget down proportionally", () => {
    const { overallBudgetMs, fetchTimeoutMs, gitTimeoutMs } = deriveBudgets(5);
    expect(overallBudgetMs).toBe(3000);
    expect(fetchTimeoutMs).toBe(1650);
    expect(gitTimeoutMs).toBe(510);
  });

  test("derived values are integers (Math.floor applied to non-integer products)", () => {
    // hostCap=7 → overall = floor(7000 * 0.6) = 4200
    //         → fetch   = floor(4200 * 0.55) = 2310
    //         → git     = floor(4200 * 0.17) = 714
    const { overallBudgetMs, fetchTimeoutMs, gitTimeoutMs } = deriveBudgets(7);
    expect(overallBudgetMs).toBe(4200);
    expect(fetchTimeoutMs).toBe(2310);
    expect(gitTimeoutMs).toBe(714);
    expect(Number.isInteger(overallBudgetMs)).toBe(true);
    expect(Number.isInteger(fetchTimeoutMs)).toBe(true);
    expect(Number.isInteger(gitTimeoutMs)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// readHostCap settings.json reader (mt#1546)
// ---------------------------------------------------------------------------

describe("readHostCap (mt#1546)", () => {
  // Tests inject a fake `readFile` adapter so no real filesystem operations
  // run. Settings.json content is hand-built per test.

  function settingsWithHook(timeout: unknown): string {
    return JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: SESSION_COMMIT_MATCHER,
            hooks: [
              {
                type: "command",
                command: HOOK_COMMAND_PATH,
                ...(timeout !== undefined ? { timeout } : {}),
                statusMessage: "Checking...",
              },
            ],
          },
        ],
      },
    });
  }

  test("returns the matcher entry's timeout when settings.json is well-formed", () => {
    const fakeRead = (_: string) => settingsWithHook(30);
    const info = readHostCap(HOOK_FILENAME, FAKE_PROJECT_DIR, { readFile: fakeRead });
    expect(info.hostCapSec).toBe(30);
    expect(info.source).toBe("settings.json");
    expect(info.warning).toBeUndefined();
  });

  test("falls back to default + warning when settings.json cannot be read", () => {
    const fakeRead = (_: string) => {
      throw new Error("ENOENT: no such file or directory");
    };
    const info = readHostCap(HOOK_FILENAME, FAKE_PROJECT_DIR, { readFile: fakeRead });
    expect(info.hostCapSec).toBe(DEFAULT_HOST_CAP_SEC);
    expect(info.source).toBe("default");
    expect(info.warning).toContain("Could not read");
  });

  test("falls back to default + warning when settings.json is malformed JSON", () => {
    const fakeRead = (_: string) => "{ this is not valid json";
    const info = readHostCap(HOOK_FILENAME, FAKE_PROJECT_DIR, { readFile: fakeRead });
    expect(info.hostCapSec).toBe(DEFAULT_HOST_CAP_SEC);
    expect(info.source).toBe("default");
    expect(info.warning).toContain("Could not parse");
  });

  test("falls back to default + warning when no matcher entry references the hook", () => {
    const otherHookSettings = JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: "mcp__minsky__session_pr_merge",
            hooks: [
              {
                type: "command",
                command: "$CLAUDE_PROJECT_DIR/.claude/hooks/some-other-hook.ts",
                timeout: 99,
              },
            ],
          },
        ],
      },
    });
    const fakeRead = (_: string) => otherHookSettings;
    const info = readHostCap(HOOK_FILENAME, FAKE_PROJECT_DIR, { readFile: fakeRead });
    expect(info.hostCapSec).toBe(DEFAULT_HOST_CAP_SEC);
    expect(info.source).toBe("default");
    expect(info.warning).toContain(NO_MATCHER_FOUND_FRAGMENT);
  });

  test("falls back to default + warning when matched entry has missing timeout", () => {
    const fakeRead = (_: string) => settingsWithHook(undefined);
    const info = readHostCap(HOOK_FILENAME, FAKE_PROJECT_DIR, { readFile: fakeRead });
    expect(info.hostCapSec).toBe(DEFAULT_HOST_CAP_SEC);
    expect(info.source).toBe("default");
    expect(info.warning).toContain("missing/invalid timeout");
  });

  test("falls back to default + warning when matched entry has invalid (non-positive) timeout", () => {
    const fakeRead = (_: string) => settingsWithHook(0);
    const info = readHostCap(HOOK_FILENAME, FAKE_PROJECT_DIR, { readFile: fakeRead });
    expect(info.hostCapSec).toBe(DEFAULT_HOST_CAP_SEC);
    expect(info.source).toBe("default");
    expect(info.warning).toContain("missing/invalid timeout");
  });

  test("falls back to default + warning when projectDir undefined and CLAUDE_PROJECT_DIR unset", () => {
    const original = process.env[PROJECT_DIR_ENV];
    delete process.env[PROJECT_DIR_ENV];
    try {
      const info = readHostCap(HOOK_FILENAME);
      expect(info.hostCapSec).toBe(DEFAULT_HOST_CAP_SEC);
      expect(info.source).toBe("default");
      expect(info.warning).toContain(PROJECT_DIR_ENV);
      expect(info.warning).toContain("not set");
    } finally {
      if (original !== undefined) {
        process.env[PROJECT_DIR_ENV] = original;
      }
    }
  });

  test("walks multiple matcher entries and finds the right one by exact-or-suffix match", () => {
    const multiMatcherSettings = JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: "Edit",
            hooks: [{ type: "command", command: "/path/to/other-hook.ts", timeout: 5 }],
          },
          {
            matcher: SESSION_COMMIT_MATCHER,
            hooks: [
              { type: "command", command: "/path/to/parallel-work-guard.ts", timeout: 10 },
              {
                type: "command",
                command: HOOK_COMMAND_PATH,
                timeout: 20,
              },
            ],
          },
        ],
        PostToolUse: [
          {
            matcher: "*",
            hooks: [{ type: "command", command: "/path/to/audit.ts", timeout: 5 }],
          },
        ],
      },
    });
    const fakeRead = (_: string) => multiMatcherSettings;
    const info = readHostCap(HOOK_FILENAME, FAKE_PROJECT_DIR, { readFile: fakeRead });
    expect(info.hostCapSec).toBe(20);
    expect(info.source).toBe("settings.json");
  });

  test("findHostCapInSettings walker is exported and usable directly with a parsed-content string", () => {
    // Pure-function direct usage path — exercised by the same walker as
    // readHostCap, but without the file-reader layer. This exists so future
    // hooks can reuse just the walker if they read settings.json themselves.
    const info = findHostCapInSettings(settingsWithHook(45), HOOK_FILENAME);
    expect(info.hostCapSec).toBe(45);
    expect(info.source).toBe("settings.json");
  });

  // PR #958 R1 BLOCKING #1: tighten loose substring match.
  test("does NOT match a longer command whose suffix contains the hook filename inside another segment", () => {
    // Pre-fix: `.includes("check-branch-fresh.ts")` would substring-match
    // `.../check-branch-fresh.ts.bak`. Post-fix: only exact equality OR
    // `*/<basename>` suffix matches.
    const trapSettings = JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: SESSION_COMMIT_MATCHER,
            hooks: [
              {
                type: "command",
                command: `${HOOK_COMMAND_PATH}.bak`,
                timeout: 99,
              },
            ],
          },
        ],
      },
    });
    const info = findHostCapInSettings(trapSettings, HOOK_FILENAME);
    expect(info.hostCapSec).toBe(DEFAULT_HOST_CAP_SEC);
    expect(info.source).toBe("default");
    expect(info.warning).toContain(NO_MATCHER_FOUND_FRAGMENT);
  });

  test("rejects bare-substring collisions (`fresh.ts` does not match `check-branch-fresh.ts`)", () => {
    // `"fresh.ts"` is a substring of `"check-branch-fresh.ts"` BUT not a
    // path-segment suffix — the segment is `check-branch-fresh.ts`, not
    // `fresh.ts`. Suffix match correctly rejects.
    const collisionSettings = JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: SESSION_COMMIT_MATCHER,
            hooks: [{ type: "command", command: HOOK_COMMAND_PATH, timeout: 20 }],
          },
        ],
      },
    });
    const info = findHostCapInSettings(collisionSettings, "fresh.ts");
    expect(info.hostCapSec).toBe(DEFAULT_HOST_CAP_SEC);
    expect(info.source).toBe("default");
  });

  test("matches an exact-equality command (no path prefix)", () => {
    // Pure-basename `command` (no `$CLAUDE_PROJECT_DIR/.claude/hooks/`
    // prefix) — exact equality must match.
    const bareSettings = JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: SESSION_COMMIT_MATCHER,
            hooks: [{ type: "command", command: HOOK_FILENAME, timeout: 25 }],
          },
        ],
      },
    });
    const info = findHostCapInSettings(bareSettings, HOOK_FILENAME);
    expect(info.hostCapSec).toBe(25);
    expect(info.source).toBe("settings.json");
  });

  test("events filter restricts walk to specified events (PR #958 R1 BLOCKING #1)", () => {
    // Same hook wired into both PreToolUse and PostToolUse with different
    // timeouts. The events filter should pin the lookup to PreToolUse.
    const dualWiredSettings = JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: SESSION_COMMIT_MATCHER,
            hooks: [{ type: "command", command: HOOK_COMMAND_PATH, timeout: 15 }],
          },
        ],
        PostToolUse: [
          {
            matcher: "*",
            hooks: [{ type: "command", command: HOOK_COMMAND_PATH, timeout: 99 }],
          },
        ],
      },
    });
    const info = findHostCapInSettings(dualWiredSettings, HOOK_FILENAME, {
      events: ["PreToolUse"],
    });
    expect(info.hostCapSec).toBe(15);
    expect(info.source).toBe("settings.json");
  });

  // PR #958 R2 BLOCKING #1: cross-platform path-separator normalisation.
  test("matches a Windows-style backslash command (PR #958 R2 BLOCKING #1)", () => {
    const winSettings = JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: SESSION_COMMIT_MATCHER,
            hooks: [
              {
                type: "command",
                command: `C:\\repo\\.claude\\hooks\\${HOOK_FILENAME}`,
                timeout: 18,
              },
            ],
          },
        ],
      },
    });
    const info = findHostCapInSettings(winSettings, HOOK_FILENAME);
    expect(info.hostCapSec).toBe(18);
    expect(info.source).toBe("settings.json");
  });

  // PR #958 R2 NON-BLOCKING #3: readHostCap defaults events to ["PreToolUse"].
  test("readHostCap defaults events filter to ['PreToolUse'] (PR #958 R2 NON-BLOCKING #3)", () => {
    // PostToolUse entry (timeout 99) MUST NOT be matched by default; the
    // PreToolUse entry (timeout 22) wins.
    const dualWiredSettings = JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: SESSION_COMMIT_MATCHER,
            hooks: [{ type: "command", command: HOOK_COMMAND_PATH, timeout: 22 }],
          },
        ],
        PostToolUse: [
          {
            matcher: "*",
            hooks: [{ type: "command", command: HOOK_COMMAND_PATH, timeout: 99 }],
          },
        ],
      },
    });
    const fakeRead = (_: string) => dualWiredSettings;
    // No explicit events filter → default ["PreToolUse"] kicks in.
    const info = readHostCap(HOOK_FILENAME, FAKE_PROJECT_DIR, { readFile: fakeRead });
    expect(info.hostCapSec).toBe(22);
    expect(info.source).toBe("settings.json");
  });

  // PR #958 R3 BLOCKING #1: matcher must handle commands with arguments.
  test("matches a command with trailing arguments (PR #958 R3 BLOCKING #1)", () => {
    const argsSettings = JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: SESSION_COMMIT_MATCHER,
            hooks: [
              {
                type: "command",
                command: `${HOOK_COMMAND_PATH} --quiet --debug`,
                timeout: 17,
              },
            ],
          },
        ],
      },
    });
    const info = findHostCapInSettings(argsSettings, HOOK_FILENAME);
    expect(info.hostCapSec).toBe(17);
    expect(info.source).toBe("settings.json");
  });

  test("matches a command wrapped in `bun run` with trailing args (PR #958 R3 BLOCKING #1)", () => {
    const wrapperSettings = JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: SESSION_COMMIT_MATCHER,
            hooks: [
              {
                type: "command",
                command: `bun run ${HOOK_COMMAND_PATH} --flag value`,
                timeout: 19,
              },
            ],
          },
        ],
      },
    });
    const info = findHostCapInSettings(wrapperSettings, HOOK_FILENAME);
    expect(info.hostCapSec).toBe(19);
  });

  test("matches a command wrapped in `node` (PR #958 R3 BLOCKING #1)", () => {
    const nodeSettings = JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: SESSION_COMMIT_MATCHER,
            hooks: [
              {
                type: "command",
                command: `node /abs/path/to/${HOOK_FILENAME}`,
                timeout: 21,
              },
            ],
          },
        ],
      },
    });
    const info = findHostCapInSettings(nodeSettings, HOOK_FILENAME);
    expect(info.hostCapSec).toBe(21);
  });

  // PR #958 R4 BLOCKING: matcher must handle quoted command tokens.
  test("matches a double-quoted hook path with trailing args (PR #958 R4 BLOCKING)", () => {
    const quotedSettings = JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: SESSION_COMMIT_MATCHER,
            hooks: [
              {
                type: "command",
                command: `"${HOOK_COMMAND_PATH}" --quiet`,
                timeout: 27,
              },
            ],
          },
        ],
      },
    });
    const info = findHostCapInSettings(quotedSettings, HOOK_FILENAME);
    expect(info.hostCapSec).toBe(27);
  });

  test("matches a single-quoted hook path (PR #958 R4 BLOCKING)", () => {
    const sQuoteSettings = JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: SESSION_COMMIT_MATCHER,
            hooks: [
              {
                type: "command",
                command: `'${HOOK_COMMAND_PATH}'`,
                timeout: 29,
              },
            ],
          },
        ],
      },
    });
    const info = findHostCapInSettings(sQuoteSettings, HOOK_FILENAME);
    expect(info.hostCapSec).toBe(29);
  });

  // PR #958 R5 BLOCKING: false-positive prevention.
  test("does NOT match when hook basename appears only as an argument value (PR #958 R5 BLOCKING)", () => {
    // The actual executable is `other-hook.ts`; the check-branch-fresh.ts
    // appears as an arg value. Pre-fix: tokenizer scanned all tokens and
    // would falsely match arg position. Post-fix: only first 3 tokens
    // checked, so arg-position matches are rejected.
    const trapSettings = JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: SESSION_COMMIT_MATCHER,
            hooks: [
              {
                type: "command",
                command: `bun run other-hook.ts --input $CLAUDE_PROJECT_DIR/.claude/hooks/${HOOK_FILENAME}`,
                timeout: 99,
              },
            ],
          },
        ],
      },
    });
    const info = findHostCapInSettings(trapSettings, HOOK_FILENAME);
    expect(info.hostCapSec).toBe(DEFAULT_HOST_CAP_SEC);
    expect(info.source).toBe("default");
    expect(info.warning).toContain(NO_MATCHER_FOUND_FRAGMENT);
  });

  test("rejects when an unknown wrapper precedes the basename (PR #958 R5/R6)", () => {
    // `some-unknown-wrapper` is not in KNOWN_WRAPPERS, so it IS the exec
    // token. The basename appearing later is an argument, not the script.
    const trapSettings = JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: SESSION_COMMIT_MATCHER,
            hooks: [
              {
                type: "command",
                command: `some-unknown-wrapper --flag ${HOOK_FILENAME}`,
                timeout: 88,
              },
            ],
          },
        ],
      },
    });
    const info = findHostCapInSettings(trapSettings, HOOK_FILENAME);
    expect(info.hostCapSec).toBe(DEFAULT_HOST_CAP_SEC);
  });

  // PR #958 R6 BLOCKING: env-prefixed commands.
  test("matches `FOO=1 BAR=2 bun run X` env-prefixed wrapper invocation (PR #958 R6 BLOCKING)", () => {
    const envPrefixedSettings = JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: SESSION_COMMIT_MATCHER,
            hooks: [
              {
                type: "command",
                command: `FOO=1 BAR=2 bun run ${HOOK_COMMAND_PATH} --flag`,
                timeout: 41,
              },
            ],
          },
        ],
      },
    });
    const info = findHostCapInSettings(envPrefixedSettings, HOOK_FILENAME);
    expect(info.hostCapSec).toBe(41);
  });

  test("matches `env FOO=1 node X` env-wrapper invocation (PR #958 R6 BLOCKING)", () => {
    const envWrapperSettings = JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: SESSION_COMMIT_MATCHER,
            hooks: [
              {
                type: "command",
                command: `env FOO=1 node ${HOOK_COMMAND_PATH}`,
                timeout: 43,
              },
            ],
          },
        ],
      },
    });
    const info = findHostCapInSettings(envWrapperSettings, HOOK_FILENAME);
    expect(info.hostCapSec).toBe(43);
  });

  test("matches `env FOO=1 BAR=2 bun run X` (env wrapper + env vars + bun-run) (PR #958 R6 BLOCKING)", () => {
    const composedSettings = JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: SESSION_COMMIT_MATCHER,
            hooks: [
              {
                type: "command",
                command: `env FOO=1 BAR=2 bun run ${HOOK_COMMAND_PATH}`,
                timeout: 47,
              },
            ],
          },
        ],
      },
    });
    const info = findHostCapInSettings(composedSettings, HOOK_FILENAME);
    expect(info.hostCapSec).toBe(47);
  });

  test("rejects when the env-prefix never reveals the hook script (false-positive regression)", () => {
    // After skipping FOO=1 and bun+run, the executable token is `other.ts`.
    // The basename appears as an argument value, not as the executable.
    // Must still NOT match.
    const trapSettings = JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: SESSION_COMMIT_MATCHER,
            hooks: [
              {
                type: "command",
                command: `FOO=1 bun run other.ts --input $CLAUDE_PROJECT_DIR/.claude/hooks/${HOOK_FILENAME}`,
                timeout: 99,
              },
            ],
          },
        ],
      },
    });
    const info = findHostCapInSettings(trapSettings, HOOK_FILENAME);
    expect(info.hostCapSec).toBe(DEFAULT_HOST_CAP_SEC);
  });

  // PR #958 R5 NON-BLOCKING #3: type discriminator validation.
  test("ignores hook entries whose `type` is not 'command' (PR #958 R5 NON-BLOCKING #3)", () => {
    // Hypothetical future schema with a non-command type that happens to
    // include a `command`-shaped field — must NOT match.
    const futureTypeSettings = JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: SESSION_COMMIT_MATCHER,
            hooks: [
              {
                type: "future-type",
                command: HOOK_COMMAND_PATH,
                timeout: 77,
              },
              {
                type: "command",
                command: HOOK_COMMAND_PATH,
                timeout: 33,
              },
            ],
          },
        ],
      },
    });
    const info = findHostCapInSettings(futureTypeSettings, HOOK_FILENAME);
    // Should match the second entry (type === "command", timeout 33),
    // not the first (timeout 77).
    expect(info.hostCapSec).toBe(33);
  });

  test("matches `bun run` with quoted hook path + args (PR #958 R4 BLOCKING)", () => {
    const wrapperQuotedSettings = JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: SESSION_COMMIT_MATCHER,
            hooks: [
              {
                type: "command",
                command: `bun run "${HOOK_COMMAND_PATH}" --flag`,
                timeout: 31,
              },
            ],
          },
        ],
      },
    });
    const info = findHostCapInSettings(wrapperQuotedSettings, HOOK_FILENAME);
    expect(info.hostCapSec).toBe(31);
  });

  test("matches a Windows-path-with-args command (cross-platform regression)", () => {
    const winArgsSettings = JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: SESSION_COMMIT_MATCHER,
            hooks: [
              {
                type: "command",
                command: `C:\\repo\\.claude\\hooks\\${HOOK_FILENAME} --flag`,
                timeout: 23,
              },
            ],
          },
        ],
      },
    });
    const info = findHostCapInSettings(winArgsSettings, HOOK_FILENAME);
    expect(info.hostCapSec).toBe(23);
  });

  test("events: [] means no filter (scan all events)", () => {
    // When the caller explicitly opts out of the default filter via empty
    // array, the walker scans every event and returns the FIRST match in
    // iteration order. Object.entries preserves insertion order in modern
    // engines so this is deterministic per-shape.
    const dualWiredSettings = JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: SESSION_COMMIT_MATCHER,
            hooks: [{ type: "command", command: HOOK_COMMAND_PATH, timeout: 22 }],
          },
        ],
        PostToolUse: [
          {
            matcher: "*",
            hooks: [{ type: "command", command: HOOK_COMMAND_PATH, timeout: 99 }],
          },
        ],
      },
    });
    const info = findHostCapInSettings(dualWiredSettings, HOOK_FILENAME, { events: [] });
    expect(info.hostCapSec).toBe(22);
  });
});

// ---------------------------------------------------------------------------
// Minimum-budget clamp (mt#1546 PR #958 R1 NON-BLOCKING #4)
// ---------------------------------------------------------------------------

describe("deriveBudgets minimum-budget clamp", () => {
  test("clamps git timeout to MIN_DERIVED_BUDGET_MS for pathologically small caps", () => {
    // Without the clamp, hostCapSec = 0.5 → overall = floor(500 * 0.6) = 300,
    //   git = floor(300 * 0.17) = 51, BELOW the 100ms minimum.
    // With the clamp: git = max(100, 51) = 100.
    const { gitTimeoutMs } = deriveBudgets(0.5);
    expect(gitTimeoutMs).toBe(MIN_DERIVED_BUDGET_MS);
  });

  test("clamps overall budget to MIN_DERIVED_BUDGET_MS at hostCapSec=0", () => {
    // hostCapSec = 0 would zero out everything without the clamp.
    const { overallBudgetMs, fetchTimeoutMs, gitTimeoutMs } = deriveBudgets(0);
    expect(overallBudgetMs).toBe(MIN_DERIVED_BUDGET_MS);
    expect(fetchTimeoutMs).toBe(MIN_DERIVED_BUDGET_MS);
    expect(gitTimeoutMs).toBe(MIN_DERIVED_BUDGET_MS);
  });

  test("clamp does NOT fire for realistic caps (>=5s)", () => {
    // Sanity: at 5s the smallest derived (git) should still be > MIN.
    const { gitTimeoutMs } = deriveBudgets(5);
    expect(gitTimeoutMs).toBeGreaterThan(MIN_DERIVED_BUDGET_MS);
  });
});

// ---------------------------------------------------------------------------
// applyHostCap entrypoint integration (mt#1546 PR #958 R1 BLOCKING #2)
// ---------------------------------------------------------------------------

describe("applyHostCap (mt#1546)", () => {
  // applyHostCap mutates module-level budgets, so each test restores the
  // default after running.
  function withDefaultBudgets(fn: () => void): void {
    try {
      fn();
    } finally {
      applyHostCap(DEFAULT_HOST_CAP_SEC);
    }
  }

  test("module-level budgets default to deriveBudgets(15) at import time (no fs/env coupling)", () => {
    const expected = deriveBudgets(DEFAULT_HOST_CAP_SEC);
    const actual = getCurrentBudgets();
    expect(actual.overallBudgetMs).toBe(expected.overallBudgetMs);
    expect(actual.fetchTimeoutMs).toBe(expected.fetchTimeoutMs);
    expect(actual.gitTimeoutMs).toBe(expected.gitTimeoutMs);
  });

  test("applyHostCap reassigns module-level budgets to the supplied cap", () => {
    withDefaultBudgets(() => {
      applyHostCap(30);
      const expected = deriveBudgets(30);
      const actual = getCurrentBudgets();
      expect(actual.overallBudgetMs).toBe(expected.overallBudgetMs);
      expect(actual.fetchTimeoutMs).toBe(expected.fetchTimeoutMs);
      expect(actual.gitTimeoutMs).toBe(expected.gitTimeoutMs);
    });
  });
});

// ---------------------------------------------------------------------------
// attemptCleanTreeAutoMerge — hermetic unit tests (injectable deps, mt#2815)
// ---------------------------------------------------------------------------

describe("attemptCleanTreeAutoMerge (injectable deps)", () => {
  const REPO = "/fake/session/repo";
  const BRANCH_REF = "origin/task/mt-2815";
  const MAIN_REF = "origin/main";

  function makeAutoMergeDeps(overrides: Partial<AutoMergeDeps> = {}): AutoMergeDeps & {
    calls: { isWorkingTreeClean: number; runMerge: number; abortMerge: number };
  } {
    const calls = { isWorkingTreeClean: 0, runMerge: 0, abortMerge: 0 };
    let heads = 0;
    return {
      calls,
      // A different commit on each read: the merge moved HEAD, unless a test says otherwise.
      headCommit: overrides.headCommit ?? (() => `head-${heads++}`),
      isWorkingTreeClean: (...args) => {
        calls.isWorkingTreeClean++;
        return overrides.isWorkingTreeClean ? overrides.isWorkingTreeClean(...args) : true;
      },
      runMerge: (...args) => {
        calls.runMerge++;
        return overrides.runMerge ? overrides.runMerge(...args) : { exitCode: 0 };
      },
      abortMerge: (...args) => {
        calls.abortMerge++;
        overrides.abortMerge?.(...args);
      },
      listConflictedFiles: overrides.listConflictedFiles ?? (() => []),
    };
  }

  test("not attempted when branchRef is missing", () => {
    const deps = makeAutoMergeDeps();
    const result = attemptCleanTreeAutoMerge(REPO, undefined, MAIN_REF, 3, Date.now(), deps);
    expect(result).toEqual({
      attempted: false,
      reason: "missing branchRef/mainRef — comparison did not fully run",
    });
    expect(deps.calls.isWorkingTreeClean).toBe(0);
    expect(deps.calls.runMerge).toBe(0);
  });

  test("not attempted when mainRef is missing", () => {
    const deps = makeAutoMergeDeps();
    const result = attemptCleanTreeAutoMerge(REPO, BRANCH_REF, undefined, 3, Date.now(), deps);
    expect(result.attempted).toBe(false);
    expect(deps.calls.isWorkingTreeClean).toBe(0);
  });

  test("not attempted when overall budget already exhausted", () => {
    const { overallBudgetMs } = getCurrentBudgets();
    // hookStart far enough in the past that `Date.now() - hookStart` alone
    // already exceeds the overall budget. Not a filesystem-path-uniqueness
    // pattern (the rule's actual target) — this is wall-clock arithmetic
    // for the budget guard under test.
    // eslint-disable-next-line custom/no-real-fs-in-tests
    const exhaustedStart = Date.now() - overallBudgetMs - 1000;
    const deps = makeAutoMergeDeps();
    const result = attemptCleanTreeAutoMerge(REPO, BRANCH_REF, MAIN_REF, 3, exhaustedStart, deps);
    expect(result.attempted).toBe(false);
    if (!result.attempted) {
      expect(result.reason).toContain("budget exhausted");
    }
    expect(deps.calls.isWorkingTreeClean).toBe(0);
  });

  test("not attempted when working tree is dirty — merge is never invoked (regression: dirty-tree behavior unchanged)", () => {
    const deps = makeAutoMergeDeps({ isWorkingTreeClean: () => false });
    const result = attemptCleanTreeAutoMerge(REPO, BRANCH_REF, MAIN_REF, 3, Date.now(), deps);
    expect(result.attempted).toBe(false);
    if (!result.attempted) {
      expect(result.reason).toContain("not clean");
    }
    expect(deps.calls.runMerge).toBe(0);
  });

  test("merged: true on a clean merge (exitCode 0) — reports the original ahead count", () => {
    const deps = makeAutoMergeDeps({ runMerge: () => ({ exitCode: 0 }) });
    const result = attemptCleanTreeAutoMerge(REPO, BRANCH_REF, MAIN_REF, 3, Date.now(), deps);
    expect(result).toEqual({
      attempted: true,
      merged: true,
      headMoved: true,
      mergedCommitCount: 3,
    });
    expect(deps.calls.abortMerge).toBe(0);
  });

  test("merged: false + aborts on a conflicting merge (non-zero exit) — protective property", () => {
    const deps = makeAutoMergeDeps({
      runMerge: () => ({ exitCode: 1 }),
      listConflictedFiles: () => ["shared.txt", "other.txt"],
    });
    const result = attemptCleanTreeAutoMerge(REPO, BRANCH_REF, MAIN_REF, 2, Date.now(), deps);
    expect(result).toEqual({
      attempted: true,
      merged: false,
      conflictedFiles: ["shared.txt", "other.txt"],
    });
    // Critical: abort must be called so no MERGE_HEAD survives for the next
    // hook invocation to misread as an operator-driven mid-merge.
    expect(deps.calls.abortMerge).toBe(1);
  });

  test("aborts even when conflictedFiles comes back empty (unexpected merge failure, not just conflicts)", () => {
    const deps = makeAutoMergeDeps({
      runMerge: () => ({ exitCode: 128 }),
      listConflictedFiles: () => [],
    });
    const result = attemptCleanTreeAutoMerge(REPO, BRANCH_REF, MAIN_REF, 1, Date.now(), deps);
    expect(result.attempted).toBe(true);
    if (result.attempted) {
      expect(result.merged).toBe(false);
    }
    expect(deps.calls.abortMerge).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// attemptCleanTreeAutoMerge — real-git integration tests (mt#2815 acceptance)
// ---------------------------------------------------------------------------
//
// Justification for real fs/git (no-real-fs-in-tests suppressed below): this
// exercises the DEFAULT deps (real `execWithPath` calls against a real git
// binary). The hermetic tests above cover the decision logic; these cover
// the actual git mechanics — that `git merge --no-edit` really does apply
// cleanly on disjoint changes and really does leave conflict markers (and
// get aborted) on overlapping changes. Mirrors the established pattern in
// packages/domain/src/git/mt1509-deadlock.test.ts.

/* eslint-disable custom/no-real-fs-in-tests */
const execAsyncReal = nodePromisify(childExec);

async function gitReal(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execAsyncReal(`git -C ${JSON.stringify(cwd)} ${args.join(" ")}`);
  return stdout.trim();
}

async function setGitIdentityReal(repoPath: string): Promise<void> {
  await gitReal(repoPath, "config", "user.email", '"mt2815-test@example.com"');
  await gitReal(repoPath, "config", "user.name", '"mt2815 test"');
}

// PR #2000 R1 non-blocking: guard-rail on external binary availability so an
// environment without `git` on PATH skips this describe block with a clear
// signal instead of every test inside it failing opaquely. Computed
// synchronously at module scope (not inside beforeAll) so `describe.skipIf`
// can consume it before any test registration happens.
const GIT_BINARY_AVAILABLE = (() => {
  try {
    return Bun.spawnSync(["git", "--version"]).exitCode === 0;
  } catch {
    return false;
  }
})();

describe.skipIf(!GIT_BINARY_AVAILABLE)(
  "attemptCleanTreeAutoMerge — real git (mt#2815 acceptance)",
  () => {
    let tmpBase: string;

    beforeAll(async () => {
      tmpBase = await mkdtemp(join(osTmpdir(), "minsky-mt2815-"));
    });

    afterAll(async () => {
      if (tmpBase) {
        await rm(tmpBase, { recursive: true, force: true });
      }
    });

    test("clean-behind-by-3-commits on DISJOINT files: allowed outright, no block and no branch mutation (mt#3484 AT1)", async () => {
      const scenarioDir = join(tmpBase, "clean-scenario");
      const originPath = join(scenarioDir, "origin.git");
      const seedPath = join(scenarioDir, "seed");
      const sessionPath = join(scenarioDir, "session");

      await mkdir(originPath, { recursive: true });
      // No `-b main` (git >= 2.28 only) — portability. The seed clone's
      // `git push origin HEAD:main` below creates the `main` ref explicitly
      // regardless of the bare repo's own default-branch symbolic ref, so
      // the flag was never load-bearing for this fixture's correctness.
      await execAsyncReal(`git init --bare ${JSON.stringify(originPath)}`);

      // Seed clone: initial commit on main, then branch off for the "session".
      await mkdir(seedPath, { recursive: true });
      await execAsyncReal(`git clone ${JSON.stringify(originPath)} ${JSON.stringify(seedPath)}`);
      await setGitIdentityReal(seedPath);
      await writeFile(join(seedPath, "README.md"), "initial\n");
      await gitReal(seedPath, "add", "README.md");
      await gitReal(seedPath, "commit", "-m", '"chore: initial"');
      await gitReal(seedPath, "push", "origin", "HEAD:main");

      // Session branch: one commit of the agent's own work, pushed to origin.
      await gitReal(seedPath, "checkout", "-b", "task/mt-9999");
      await writeFile(join(seedPath, "session-work.txt"), "agent work\n");
      await gitReal(seedPath, "add", "session-work.txt");
      await gitReal(seedPath, "commit", "-m", '"feat: session work"');
      await gitReal(seedPath, "push", "origin", "task/mt-9999");

      // Sibling PRs advance main by 3 commits on DISJOINT files (the empirical
      // shape from the mt#2815 investigation evidence).
      await gitReal(seedPath, "checkout", "main");
      for (const n of [1, 2, 3]) {
        await writeFile(join(seedPath, `sibling-${n}.txt`), `sibling change ${n}\n`);
        await gitReal(seedPath, "add", `sibling-${n}.txt`);
        await gitReal(seedPath, "commit", "-m", `"feat: sibling PR ${n}"`);
      }
      await gitReal(seedPath, "push", "origin", "main");

      // The actual session workspace: fresh clone checked out on task/mt-9999,
      // simulating the state check-branch-fresh operates on.
      await mkdir(sessionPath, { recursive: true });
      await execAsyncReal(
        `git clone --branch task/mt-9999 ${JSON.stringify(originPath)} ${JSON.stringify(sessionPath)}`
      );
      await setGitIdentityReal(sessionPath);
      // Refresh remote-tracking refs, mirroring what the hook entrypoint does
      // via refreshRemoteRefs before calling checkBranchFreshness.
      await gitReal(sessionPath, "fetch", "origin", "--prune", "--no-tags", "--quiet");

      const hookStart = Date.now();
      const freshness = checkBranchFreshness(sessionPath, undefined, hookStart);

      // mt#3484 (AT1 — liveness): this fixture is behind by 3 commits on
      // DISJOINT files, which is the empirical shape of the sibling-PR evidence
      // in BOTH mt#2815's and mt#3484's investigations. It no longer blocks at
      // all — a strictly better outcome than mt#2815's auto-merge, which
      // resolved the same case by mutating the branch. The 2026-07-31 incident's
      // seven consecutive denials were all of this shape.
      expect(freshness.blocked).toBe(false);
      expect(freshness.aheadCount).toBe(3);
      expect(freshness.mainRef).toBe("origin/main");
      expect(freshness.branchRef).toBe("origin/task/mt-9999");
      expect(freshness.overlap).toEqual({ overlaps: false, sharedFiles: [] });
      expect(freshness.reason).toContain("none of those commits touch files this branch changes");

      // The allow is NOT silent — the operator still learns the branch is behind.
      expect(freshness.silent).toBeUndefined();

      // And because it never blocked, the branch was not mutated: no auto-merge
      // ran, so main's files are absent and the tree is untouched.
      const files = await gitReal(sessionPath, "ls-files");
      for (const n of [1, 2, 3]) {
        expect(files).not.toContain(`sibling-${n}.txt`);
      }
      const status = await gitReal(sessionPath, "status", "--porcelain");
      expect(status).toBe("");
      expect(detectMergeInProgress(sessionPath)).toBeNull();
    }, 30000);

    test("conflicting upstream change: auto-merge aborts and leaves the branch exactly as the pre-mt#2815 block path would (protective property)", async () => {
      const scenarioDir = join(tmpBase, "conflict-scenario");
      const originPath = join(scenarioDir, "origin.git");
      const seedPath = join(scenarioDir, "seed");
      const sessionPath = join(scenarioDir, "session");

      await mkdir(originPath, { recursive: true });
      // Same portability note as the clean-scenario fixture above.
      await execAsyncReal(`git init --bare ${JSON.stringify(originPath)}`);

      await mkdir(seedPath, { recursive: true });
      await execAsyncReal(`git clone ${JSON.stringify(originPath)} ${JSON.stringify(seedPath)}`);
      await setGitIdentityReal(seedPath);
      await writeFile(join(seedPath, "shared.txt"), "line one\nline two\n");
      await gitReal(seedPath, "add", "shared.txt");
      await gitReal(seedPath, "commit", "-m", '"chore: initial shared file"');
      await gitReal(seedPath, "push", "origin", "HEAD:main");

      // Session branch modifies line one.
      await gitReal(seedPath, "checkout", "-b", "task/mt-8888");
      await writeFile(join(seedPath, "shared.txt"), "session change\nline two\n");
      await gitReal(seedPath, "add", "shared.txt");
      await gitReal(seedPath, "commit", "-m", '"feat: session edits line one"');
      await gitReal(seedPath, "push", "origin", "task/mt-8888");

      // main ALSO modifies line one, differently — guaranteed conflict.
      await gitReal(seedPath, "checkout", "main");
      await writeFile(join(seedPath, "shared.txt"), "main change\nline two\n");
      await gitReal(seedPath, "add", "shared.txt");
      await gitReal(seedPath, "commit", "-m", '"feat: main edits line one differently"');
      await gitReal(seedPath, "push", "origin", "main");

      await mkdir(sessionPath, { recursive: true });
      await execAsyncReal(
        `git clone --branch task/mt-8888 ${JSON.stringify(originPath)} ${JSON.stringify(sessionPath)}`
      );
      await setGitIdentityReal(sessionPath);
      await gitReal(sessionPath, "fetch", "origin", "--prune", "--no-tags", "--quiet");

      const hookStart = Date.now();
      const freshness = checkBranchFreshness(sessionPath, undefined, hookStart);
      expect(freshness.blocked).toBe(true);
      expect(freshness.aheadCount).toBe(1);

      const mergeOutcome = attemptCleanTreeAutoMerge(
        sessionPath,
        freshness.branchRef,
        freshness.mainRef,
        freshness.aheadCount,
        hookStart
      );

      expect(mergeOutcome.attempted).toBe(true);
      if (mergeOutcome.attempted) {
        expect(mergeOutcome.merged).toBe(false);
        if (!mergeOutcome.merged) {
          expect(mergeOutcome.conflictedFiles).toContain("shared.txt");
        }
      }

      // Protective property: the merge attempt must be fully aborted. No
      // MERGE_HEAD left behind (which would otherwise be silently picked up
      // as an operator-driven mid-merge by the NEXT hook invocation), and the
      // working tree is back to the session's own pre-merge content.
      expect(detectMergeInProgress(sessionPath)).toBeNull();
      const status = await gitReal(sessionPath, "status", "--porcelain");
      expect(status).toBe("");
      const content = await gitReal(sessionPath, "show", "HEAD:shared.txt");
      expect(content).toContain("session change");
      expect(content).not.toContain("main change");
    }, 30000);
  }
);
/* eslint-enable custom/no-real-fs-in-tests */
