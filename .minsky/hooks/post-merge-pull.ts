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
//
// Several chats share the checkout, so another git process often holds a lock for a moment. The
// hook waits for it and tries again. Whatever still fails is reported to the agent and the user
// (mt#5840; it used to give up at once and report to stderr, which nobody sees).

import { execSync } from "./types";

type GitResult = ReturnType<typeof execSync>;

const projectDir = process.env.CLAUDE_PROJECT_DIR || ".";

/** Another process holds a lock file. Git may print only one of these (mt#2653). */
const LOCK_HELD = /\.lock': File exists|Another git process/;

/**
 * Another process moved a ref in the meantime. A pull settles that by starting over. For this
 * hook's own `update-ref` it means that the branch is no longer where the update began.
 */
const REF_MOVED = /cannot lock ref '[^']+': is at \S+ but expected/;

/** Dirty-tree signature — git pull refuses when local changes would be overwritten. */
const DIRTY_TREE_STDERR_MARKER = "Your local changes to the following files would be overwritten";

/** What step 1's pull fetched. Not FETCH_HEAD, which any other fetch overwrites. */
const FETCHED_MAIN = "refs/remotes/origin/main";

/**
 * Inside this hook's 20 s `timeout` in .claude/settings.json, so that a slow pull ends here,
 * with a report, instead of with the harness killing the hook.
 */
const TIME_LIMIT_MS = 17_000;

/**
 * No attempt starts later than this, so that the last one can finish within the limit. Recorded
 * runs that met a lock took up to 1.4 s.
 */
const LAST_ATTEMPT_MS = 14_000;
const FIRST_PAUSE_MS = 100;
const LONGEST_PAUSE_MS = 2_000;

/** The message on entries left by the version of this hook that stashed. */
const OLD_ENTRY_LABEL = "post-merge-pull: auto-stash";
/** Older ones are known and numerous; naming them on every merge would bury a new one. */
const OLD_ENTRY_NAMED_FOR_MS = 24 * 60 * 60 * 1000;

/** Injectable for tests; production passes none of these. */
export interface HookDeps {
  now?: () => number;
  sleep?: (ms: number) => void;
  writeStdout?: (text: string) => void;
}

/**
 * Core hook logic, parameterized for testability. See the file header for the strategy.
 */
export function runHook(exec: typeof execSync, cwd: string, deps: HookDeps = {}): void {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? Bun.sleepSync;
  const writeStdout = deps.writeStdout ?? ((text: string) => process.stdout.write(text));

  const startedAt = now();
  const elapsed = () => now() - startedAt;

  /** Tries again, after short pauses, for as long as another process is in the way. */
  const patiently = (attempt: () => GitResult, inTheWay: RegExp[]): GitResult => {
    for (let pause = FIRST_PAUSE_MS; ; pause = Math.min(pause * 2, LONGEST_PAUSE_MS)) {
      const result = attempt();
      const blocked = result.exitCode !== 0 && inTheWay.some((sign) => sign.test(result.stderr));
      if (!blocked || elapsed() + pause > LAST_ATTEMPT_MS) return result;
      sleep(pause);
    }
  };
  // Git takes a lock before it changes anything, so a command that met one can simply run again.
  const git = (...args: string[]) => patiently(() => exec(["git", ...args], { cwd }), [LOCK_HELD]);
  const gitWithinLimit = (...args: string[]) =>
    exec(["git", ...args], { cwd, timeout: Math.max(1, TIME_LIMIT_MS - elapsed()) });
  const head = () => {
    const result = git("rev-parse", "HEAD");
    return result.exitCode === 0 ? result.stdout : "unknown";
  };

  /** Messages for the agent and the user. */
  const notices: string[] = [];

  const updateCommand = `run \`git pull --ff-only origin main\` in ${cwd} (agents: \`mcp__minsky__git_pull\`)`;

  /** Says that the checkout is behind, why, and what to do. `failure` is git's text. */
  const reportBehind = (failure: string, cause: string, advice: string) => {
    const lockFile = failure.match(/'([^'\n]+\.lock)': File exists/)?.[1] ?? "git did not name it";
    // Git's own text about a lock can suggest deleting it, so only the file name is passed on.
    const [why, detail, next] = LOCK_HELD.test(failure)
      ? [
          "a git lock blocked the update",
          `still there after ${Math.round(elapsed() / 1000)}s: ${lockFile}`,
          "Local edits are unchanged. Another git process may be using the lock, so do not delete " +
            `it. When it is gone, ${updateCommand}. If it stays, tell the user.`,
        ]
      : [cause, failure.trim().replaceAll("\n", "\n    "), advice];
    notices.push(
      `[post-merge-pull] The main checkout was not updated and is behind \`main\`: ${why}.\n` +
        `  - ${detail}\n${next}`
    );
  };

  /** Git's post-merge hook installs dependencies and rebuilds the CLI bundle, which takes a while. */
  const reportCutOffHook = () => {
    notices.push(
      "[post-merge-pull] The main checkout was updated, but its post-merge git hook was still " +
        `running after ${TIME_LIMIT_MS / 1000}s and may have been cut off.\n` +
        "Dependencies or the CLI bundle may be out of date. " +
        `To finish, run \`sh .husky/post-merge\` in ${cwd}.`
    );
  };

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
      reportBehind(
        why,
        "local edits overlap the update",
        "The edits are still in the files. If they are yours, commit or revert them, then " +
          `${updateCommand}. If not, leave them alone and tell the user.`
      );
      return false;
    };

    // A commit of the tracked files as they are now. This changes no file and no stash entry.
    const snapshot = git("stash", "create");
    const edited = snapshot.stdout;
    if (!edited) {
      return leaveInPlace(snapshot.stderr || "could not read the edits, or they just changed");
    }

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
    // Without -q, which would hide a held lock.
    git("update-index", "--refresh");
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
    if (gitWithinLimit("hook", "run", "--ignore-missing", "post-merge", "--", "0").timedOut) {
      reportCutOffHook();
    }
    return true;
  };

  /** What to do about a failed pull. True if the checkout is up to date after all. */
  const settleFailedPull = (base: string, pull: GitResult, filesAhead: boolean): boolean => {
    const reached = head();
    if (reached !== base && reached === git("rev-parse", FETCHED_MAIN).stdout) {
      // Another run made the same update, or this pull was stopped after making it.
      if (pull.timedOut) reportCutOffHook();
      return true;
    }
    if (filesAhead) git("read-tree", "-m", "-u", FETCHED_MAIN, "HEAD");
    const stopped = pull.timedOut && `did not finish within ${TIME_LIMIT_MS / 1000}s`;
    reportBehind(
      [stopped, pull.stderr, pull.stdout].filter(Boolean).join("\n") || "git gave no reason",
      "the pull failed",
      `Local edits are unchanged. Fix the cause if you can, then ${updateCommand}. ` +
        "If you cannot, tell the user."
    );
    return false;
  };

  nameOldEntries();
  const before = head();
  // Git moves the files before the branch, so a lock on the branch leaves them ahead of it until
  // a later attempt succeeds.
  let filesAhead = false;
  const pullOnce = () => {
    const attempt = gitWithinLimit("pull", "--ff-only", "origin", "main");
    filesAhead ||= attempt.stderr.includes("cannot lock ref 'HEAD'");
    return attempt;
  };
  const pull = patiently(pullOnce, [LOCK_HELD, REF_MOVED]);
  const overlaps = pull.exitCode !== 0 && pull.stderr.includes(DIRTY_TREE_STDERR_MARKER);
  const updated =
    pull.exitCode === 0 ||
    (overlaps ? updateUnderEdits(before) : settleFailedPull(before, pull, filesAhead));

  let report = "";
  if (updated) {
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

  if (notices.length === 0) {
    if (report) writeStdout(report);
    return;
  }
  // Plain stdout, and stderr with exit code 0 or 1, never reach the agent. JSON on stdout does.
  // Exit code 0 is the documented one for it, so a failed pull is reported here and not by code.
  const message = [...notices, report.trim()].filter(Boolean).join("\n\n");
  writeStdout(
    JSON.stringify({
      systemMessage: message,
      hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: message },
    })
  );
}

// Main entrypoint — only runs when executed directly, not when imported by tests
if (import.meta.main) {
  runHook(execSync, projectDir);
}
