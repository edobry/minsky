#!/usr/bin/env bun
// PostToolUse hook: pull latest main and warn if MCP server code changed
// Called by PostToolUse hook on session_pr_merge
//
// The main checkout is live and shared, so it can hold someone's uncommitted edit, and this
// process can be killed at any point by its hook timeout. The rule that follows from both
// (mt#5777): an edit is either in the working tree or in a commit that a later run will name.
//
//   1. Pull with the edits in place. Git fast-forwards around edits to files the update does
//      not touch, so in the common case nothing is hidden.
//   2. Only when git refuses because the edited files overlap: snapshot the edits into a
//      commit, pin it at HELD_REF, clear the tree, fast-forward to what step 1 already
//      fetched, and apply the snapshot by commit id. No network call and no post-merge hook
//      runs while the edits are out of the tree.
//   3. If they cannot be put back, or an earlier run left HELD_REF behind, add the snapshot to
//      the stash list and say so where both the agent and the operator see it.
//
// This hook never pops or drops a stash entry. `git stash drop` takes a position, and in a
// shared checkout a position can name someone else's entry by the time it runs.

import { execSync } from "./types";

type GitResult = ReturnType<typeof execSync>;

const projectDir = process.env.CLAUDE_PROJECT_DIR || ".";

/** Lock-contention signature strings — matched against stderr. */
const STALE_LOCK_STDERR_MARKERS = ["index.lock", "Another git process"];

/** Dirty-tree signature — git pull refuses when local changes would be overwritten. */
const DIRTY_TREE_STDERR_MARKER = "Your local changes to the following files would be overwritten";

/**
 * Pins the snapshot while a run has edits out of the tree. Creating it fails if it exists, so
 * it is also the lock between overlapping runs, and finding it with no live owner is how an
 * interrupted run is noticed.
 */
const HELD_REF = "refs/post-merge-pull/held";

/** What step 1's pull fetched. Not FETCH_HEAD, which any other fetch overwrites. */
const FETCHED_MAIN = "refs/remotes/origin/main";

/** This hook's `timeout` in .claude/settings.json. The two limits below are inside it. */
const HOOK_TIMEOUT_MS = 20_000;
/** Do not start hiding edits later than this into the run; leave them in place instead. */
const LATEST_HIDE_MS = 12_000;
/** Stop waiting for locks at this point, so there is still time to report. */
const LATEST_RETRY_MS = 17_000;
const RETRY_INTERVAL_MS = 100;

/** Injectable for tests; production passes none of these. */
export interface HookDeps {
  now?: () => number;
  sleep?: (ms: number) => void;
  /** Identifies this run as the owner of the snapshot it takes. */
  pid?: number;
  writeStdout?: (text: string) => void;
}

function isLockFailure(result: GitResult): boolean {
  // mt#2653: git emits ONE of these markers per failure, not both.
  return STALE_LOCK_STDERR_MARKERS.some((marker) => result.stderr.includes(marker));
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to another user.
    return (err as { code?: string }).code === "EPERM";
  }
}

function describePullFailure(pull: GitResult): string {
  if (isLockFailure(pull)) {
    return (
      "Stale `.git/index.lock` blocking pull. " +
      "If no git process is running, remove it manually: `rm .git/index.lock`\n"
    );
  }
  if (pull.stderr.includes(DIRTY_TREE_STDERR_MARKER)) {
    return (
      "Post-merge pull failed: local changes conflict even after stash attempt.\n" +
      "Run `git pull --ff-only origin main` manually after resolving.\n"
    );
  }
  return [pull.stderr, pull.stdout]
    .filter(Boolean)
    .map((text) => `${text}\n`)
    .join("");
}

/**
 * Core hook logic, parameterized for testability. See the file header for the strategy.
 */
export function runHook(
  exec: typeof execSync,
  cwd: string,
  writeStderr: (msg: string) => void,
  exit: (code: number) => void,
  deps: HookDeps = {}
): void {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? Bun.sleepSync;
  const pid = deps.pid ?? process.pid;
  const writeStdout = deps.writeStdout ?? ((text: string) => process.stdout.write(text));

  const startedAt = now();
  const elapsed = () => now() - startedAt;
  const git = (...args: string[]) => exec(["git", ...args], { cwd });
  const head = () => {
    const result = git("rev-parse", "HEAD");
    return result.exitCode === 0 ? result.stdout : "unknown";
  };

  /** Messages about edits that are not in the working tree. */
  const notices: string[] = [];

  const release = (sha: string) => git("update-ref", "-d", HELD_REF, sha);

  /** Put a snapshot in the stash list, name it in a notice, and only then unpin it. */
  const surface = (sha: string, what: string, remedy: string) => {
    const position = () => git("stash", "list", "--format=%H").stdout.split("\n").indexOf(sha);
    if (position() < 0) {
      git("stash", "store", "-m", "post-merge-pull: edits not put back", sha);
    }
    const index = position();
    const files = git("diff", "--name-only", `${sha}^1`, sha).stdout.split("\n").join(", ");
    const where = index < 0 ? `commit ${sha}` : `stash entry stash@{${index}}, commit ${sha}`;
    notices.push(
      `[post-merge-pull] ${what}\n  - files: ${files}\n  - saved in: ${where}\n${remedy}`
    );
    if (index >= 0) release(sha);
  };

  const surfaceInterruptedRun = () => {
    const held = git("log", "-1", "--format=%H %ct %s", HELD_REF, "--");
    const match = held.stdout.match(/^([0-9a-f]+) (\d+) .*\(pid (\d+)\)$/);
    if (held.exitCode !== 0 || !match) return;
    const [, sha = "", takenAt, owner] = match;
    // The age check covers a dead owner's pid having been reused.
    const recent = now() - Number(takenAt) * 1000 < 3 * HOOK_TIMEOUT_MS;
    if (recent && isProcessAlive(Number(owner))) return;
    surface(
      sha,
      "An earlier run was stopped while it had local edits out of the main checkout.",
      "Check those files. If the edits are missing, pop that stash entry; if they are there, " +
        "nothing is lost and the entry is a spare copy."
    );
  };

  /** Step 2 in the file header. Returns the result of the fast-forward. */
  const fastForwardUnderEdits = (): GitResult => {
    const leaveInPlace = (why: string): GitResult => ({
      exitCode: 1,
      stdout: "",
      stderr:
        `Main checkout not updated: local edits overlap the update and were left in place (${why}).\n` +
        "Run `git pull --ff-only origin main` after committing or stashing them.",
    });

    let sha: string;
    for (;;) {
      if (elapsed() > LATEST_HIDE_MS) return leaveInPlace("no safe moment to move them");

      const snapshot = git("stash", "create", `post-merge-pull: auto-stash (pid ${pid})`);
      sha = snapshot.stdout;
      if (snapshot.exitCode === 0 && !sha) {
        // No edits any more: another run is carrying them, or their owner reverted them.
        return git("merge", "--ff-only", FETCHED_MAIN);
      }
      if (snapshot.exitCode !== 0 && !isLockFailure(snapshot)) {
        return leaveInPlace(snapshot.stderr);
      }
      if (snapshot.exitCode === 0 && git("update-ref", HELD_REF, sha, "").exitCode === 0) {
        // Clear the tree only if it still holds exactly what the snapshot holds.
        const holdsSnapshot = () => git("diff", "--quiet", sha, "--").exitCode === 0;
        if (holdsSnapshot()) {
          if (git("reset", "--hard", "--quiet").exitCode === 0) break;
          // A lock stops the reset before it touches a file. Anything else may have cleared
          // some files, so carry on to the restore, which reports what it cannot put back.
          if (!holdsSnapshot()) break;
        }
        release(sha);
      }
      sleep(RETRY_INTERVAL_MS);
    }

    // The repo's post-merge hook can run a full build, so hold it until the edits are back.
    const merged = git("-c", "core.hooksPath=/dev/null", "merge", "--ff-only", FETCHED_MAIN);

    let restored = git("stash", "apply", sha);
    while (restored.exitCode !== 0 && isLockFailure(restored) && elapsed() < LATEST_RETRY_MS) {
      sleep(RETRY_INTERVAL_MS);
      restored = git("stash", "apply", sha);
    }

    if (restored.exitCode === 0) {
      release(sha);
    } else if (git("ls-files", "--unmerged").stdout) {
      surface(
        sha,
        "Local edits in the main checkout conflict with the update just pulled.",
        "The files now hold conflict markers. Resolve them, then drop that stash entry."
      );
    } else {
      surface(
        sha,
        `Local edits were NOT put back in the main checkout: ${restored.stderr}`,
        "Pop that stash entry to put them back."
      );
    }

    if (merged.exitCode === 0) {
      exec(["git", "hook", "run", "--ignore-missing", "post-merge", "--", "0"], {
        cwd,
        timeout: Math.max(1, LATEST_RETRY_MS - elapsed()),
      });
    }
    return merged;
  };

  const before = head();
  let pull = git("pull", "--ff-only", "origin", "main");
  surfaceInterruptedRun();
  if (pull.exitCode !== 0 && pull.stderr.includes(DIRTY_TREE_STDERR_MARKER)) {
    pull = fastForwardUnderEdits();
  }

  let report = "";
  if (pull.exitCode !== 0) {
    report = describePullFailure(pull);
  } else {
    // If HEAD changed, check if src/ files were modified
    const after = head();
    if (before !== after && before !== "unknown") {
      if (git("diff", "--name-only", before, after, "--", "src/").stdout) {
        report =
          "\n⚠️  Minsky source code updated by this merge.\n" +
          "   The running MCP server is using stale code.\n" +
          "   Run: /mcp then reconnect minsky\n\n";
      }
    }
  }

  if (notices.length > 0) {
    // Plain stdout, and stderr with exit 0 or 1, never reach the agent. JSON does, and it is
    // only read on exit 0, so a failed pull is reported inside it instead of by exit code.
    const message = [...notices, report.trim()].filter(Boolean).join("\n\n");
    writeStdout(
      JSON.stringify({
        systemMessage: message,
        hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: message },
      })
    );
    exit(0);
    return;
  }

  if (pull.exitCode !== 0) {
    writeStderr(report);
    exit(1);
    return;
  }

  if (report) writeStdout(report);
  exit(0);
}

// Main entrypoint — only runs when executed directly, not when imported by tests
if (import.meta.main) {
  runHook(execSync, projectDir, (s) => process.stderr.write(s), process.exit.bind(process));
}
