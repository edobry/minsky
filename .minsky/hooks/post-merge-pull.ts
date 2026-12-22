#!/usr/bin/env bun
// PostToolUse hook: pull latest main and warn if MCP server code changed
// Called by PostToolUse hook on session_pr_merge
//
// The main checkout is live and shared, so it can hold someone's uncommitted edit, and this
// process can be killed at any point. So it never takes an edit out of the working tree
// (mt#5777; it used to stash edits for the length of the pull and sometimes left them there):
//
//   1. Pull with the edits in place. Git fast-forwards around edits to files the update does
//      not touch.
//   2. If git refuses because the edited files overlap, work out "new main plus the edits" as
//      a tree object, then move the files from their current state straight to that one.
//   3. If the edits conflict with the update, change nothing and say so.
//
// It creates no stash entries and never applies, pops or drops one.

import { execSync } from "./types";

type GitResult = ReturnType<typeof execSync>;

const projectDir = process.env.CLAUDE_PROJECT_DIR || ".";

/** Stale-lock signature strings — matched against stderr to detect index.lock contention. */
const STALE_LOCK_STDERR_MARKERS = ["index.lock", "Another git process"];

/** Dirty-tree signature — git pull refuses when local changes would be overwritten. */
const DIRTY_TREE_STDERR_MARKER = "Your local changes to the following files would be overwritten";

/** What step 1's pull fetched. Not FETCH_HEAD, which any other fetch overwrites. */
const FETCHED_MAIN = "refs/remotes/origin/main";

/**
 * Inside this hook's 20 s `timeout` in .claude/settings.json, so that a slow pull ends here,
 * with a report, instead of with the harness killing the hook.
 */
const TIME_LIMIT_MS = 17_000;

/** The message on entries left by the version of this hook that stashed. */
const OLD_ENTRY_LABEL = "post-merge-pull: auto-stash";
/** Older ones are known and numerous; naming them on every merge would bury a new one. */
const OLD_ENTRY_NAMED_FOR_MS = 24 * 60 * 60 * 1000;

/** Injectable for tests; production passes none of these. */
export interface HookDeps {
  now?: () => number;
  writeStdout?: (text: string) => void;
}

function describePullFailure(pull: GitResult): string {
  if (pull.timedOut) {
    return `Post-merge pull did not finish within ${TIME_LIMIT_MS / 1000}s and was stopped.\n`;
  }
  // mt#2653: git emits ONE of these markers per failure, not both.
  if (STALE_LOCK_STDERR_MARKERS.some((marker) => pull.stderr.includes(marker))) {
    return (
      "Stale `.git/index.lock` blocking pull. " +
      "If no git process is running, remove it manually: `rm .git/index.lock`\n"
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
  const writeStdout = deps.writeStdout ?? ((text: string) => process.stdout.write(text));

  const startedAt = now();
  const git = (...args: string[]) => exec(["git", ...args], { cwd });
  const gitWithinLimit = (...args: string[]) =>
    exec(["git", ...args], { cwd, timeout: Math.max(1, TIME_LIMIT_MS - (now() - startedAt)) });
  const head = () => {
    const result = git("rev-parse", "HEAD");
    return result.exitCode === 0 ? result.stdout : "unknown";
  };

  /** Messages about local edits, for the agent and the user. */
  const notices: string[] = [];

  /** Name entries the stashing version of this hook left behind recently. Read-only. */
  const nameOldEntries = () => {
    for (const line of git("stash", "list", "--format=%H %ct %gs").stdout.split("\n")) {
      const [sha = "", takenAt, ...message] = line.split(" ");
      if (!message.join(" ").endsWith(OLD_ENTRY_LABEL)) continue;
      if (now() - Number(takenAt) * 1000 > OLD_ENTRY_NAMED_FOR_MS) continue;
      const files = git("diff", "--name-only", `${sha}^1`, sha).stdout.split("\n").join(", ");
      notices.push(
        "[post-merge-pull] An earlier run left local edits in the stash list.\n" +
          `  - files: ${files}\n  - saved in: stash entry with commit ${sha}\n` +
          `If those files are missing the edits, run \`git stash apply ${sha}\`. ` +
          "If they already have them, leave the entry alone."
      );
    }
  };

  /** Step 2 in the file header. True if the checkout is on the fetched main afterwards. */
  const updateUnderEdits = (base: string): boolean => {
    const target = git("rev-parse", FETCHED_MAIN).stdout;
    const leaveInPlace = (why: string) => {
      // Another run may have finished the same update in the meantime.
      if (head() === target) return true;
      notices.push(
        "[post-merge-pull] The main checkout was not updated: local edits overlap the update.\n" +
          `  - ${why}\n` +
          "The edits are still in the files. If they are yours, commit or revert them, then run " +
          "`git pull --ff-only origin main`. If not, leave them alone and tell the user."
      );
      return false;
    };

    // A commit of the tracked files as they are now. This changes no file and no stash entry.
    const edited = git("stash", "create").stdout;
    if (!edited) return leaveInPlace("could not read the edits, or they just changed");

    const merged = git(
      "merge-tree",
      "--write-tree",
      "--name-only",
      "--no-messages",
      target,
      edited
    );
    const [result = "", ...conflicts] = merged.stdout.split("\n");
    if (merged.exitCode !== 0) {
      return leaveInPlace(`conflict in: ${conflicts.join(", ") || merged.stderr}`);
    }

    // Tell the index about the edits, then let git move the files. Each step refuses, with
    // nothing changed, if the index or a file is no longer what `edited` recorded.
    const staged = git("read-tree", "-i", "-m", base, edited);
    if (staged.exitCode !== 0) return leaveInPlace(staged.stderr);
    git("update-index", "-q", "--refresh");
    const moved = git("read-tree", "-m", "-u", edited, result);
    // A run killed here leaves the update and the edits in the files. The next run merges that
    // state to this same result.
    let failure = moved.stderr;
    if (moved.exitCode === 0) {
      // Moves the branch only if nobody else has; if they have, put the files back.
      const advanced = git("update-ref", "-m", "post-merge-pull", "HEAD", target, base);
      if (advanced.exitCode !== 0 && head() !== target) {
        failure = advanced.stderr;
        git("read-tree", "-m", "-u", result, edited);
      }
    }
    // The edits go back to being unstaged; -N keeps newly added files tracked.
    git("reset", "--quiet", "-N");
    if (head() !== target) return leaveInPlace(failure);

    git("update-ref", "ORIG_HEAD", base);
    gitWithinLimit("hook", "run", "--ignore-missing", "post-merge", "--", "0");
    return true;
  };

  nameOldEntries();
  const before = head();
  const pull = gitWithinLimit("pull", "--ff-only", "origin", "main");
  const overlaps = pull.exitCode !== 0 && pull.stderr.includes(DIRTY_TREE_STDERR_MARKER);
  const updated = overlaps ? updateUnderEdits(before) : pull.exitCode === 0;

  let report = "";
  if (!updated) {
    // An overlap is already explained in its notice.
    report = overlaps ? "" : describePullFailure(pull);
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

  if (!updated) {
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
