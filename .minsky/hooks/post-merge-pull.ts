#!/usr/bin/env bun
// PostToolUse hook: pull latest main into the main checkout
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
//
// A second fetch at the same moment can write FETCH_HEAD, which `git pull` takes its commit from.
// The hook then fetches without writing that file and merges `origin/main` by name (mt#5851).
//
// It says nothing about changed server code: the MCP server restarts itself. For a stdio server,
// `mcp-daemon-staleness-detector` also tells the agent; over HTTP the client reconnects by itself.

import { existsSync } from "node:fs";
import { lastBuildProblem } from "../../packages/shared/src/last-build";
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

/** Another fetch wrote FETCH_HEAD while this pull was using it. Git has changed nothing yet. */
const FETCH_HEAD_CLOBBERED =
  /Cannot fast-forward to multiple branches|not something we can merge in \S*FETCH_HEAD/;

/** Git moves the files before the branch, so a pull that says this has moved the files. */
const BRANCH_NOT_MOVED = "cannot lock ref 'HEAD'";

/** Dirty-tree signature — git pull refuses when local changes would be overwritten. */
const DIRTY_TREE_STDERR_MARKER = "Your local changes to the following files would be overwritten";

/** What step 1's pull fetched. Not FETCH_HEAD, which any other fetch overwrites. */
const FETCHED_MAIN = "refs/remotes/origin/main";

/**
 * When the pull is stopped. Inside this hook's 20 s `timeout` in .claude/settings.json, so that a
 * slow pull ends here, with a report, instead of with the harness killing the hook.
 */
const TIME_LIMIT_MS = 17_000;
/** When every other git command is stopped: time to tidy up after the pull and still report. */
const TIDY_LIMIT_MS = 19_000;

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
  /** What went wrong with the last background build, or null. */
  buildProblem?: (cwd: string) => string | null;
  /** Whether a file is there: asked of this hook's generated copy before it is named. */
  exists?: (path: string) => boolean;
}

/** The generated folder this hook is run from, and the files of it a run needs. */
const GENERATED_HOOKS_DIR = ".claude/hooks";
const GENERATED_COPY = "post-merge-pull.ts";
const GENERATED_COPY_NEEDS = [GENERATED_COPY, "types.ts"];
/** Writes that folder from `.minsky/hooks` in a Minsky source checkout. */
const COMPILE_COMMAND = "bun run src/cli.ts compile";

/**
 * What to run after an overlapping update stopped halfway: this hook again, by its generated
 * copy. Where that copy is missing or incomplete the command alone would fail, so the compile
 * that writes it is named first. The hook only names the compile; it starts none.
 */
export function rerunInstruction(cwd: string, exists: (path: string) => boolean): string {
  const dir = `${cwd}/${GENERATED_HOOKS_DIR}`;
  const again = `run this hook again: \`CLAUDE_PROJECT_DIR=${cwd} ${dir}/${GENERATED_COPY}\``;
  const lacking = GENERATED_COPY_NEEDS.filter((file) => !exists(`${dir}/${file}`));
  if (lacking.length === 0) return again;
  return (
    `generate ${GENERATED_HOOKS_DIR} first, which is missing or incomplete ` +
    `(not there: ${lacking.join(", ")}): run \`${COMPILE_COMMAND}\` in ${cwd}. Then ${again}`
  );
}

/**
 * Core hook logic, parameterized for testability. See the file header for the strategy.
 */
export function runHook(exec: typeof execSync, cwd: string, deps: HookDeps = {}): void {
  // Never runs backwards, unlike Date.now.
  const now = deps.now ?? (() => Math.round(performance.timeOrigin + performance.now()));
  const sleep = deps.sleep ?? Bun.sleepSync;
  const writeStdout = deps.writeStdout ?? ((text: string) => process.stdout.write(text));

  const startedAt = now();
  const elapsed = () => now() - startedAt;

  /** Tries again, after short pauses, for as long as another process is in the way. */
  const patiently = (attempt: () => GitResult, inTheWay: (failed: GitResult) => boolean) => {
    for (let pause = FIRST_PAUSE_MS; ; pause = Math.min(pause * 2, LONGEST_PAUSE_MS)) {
      const result = attempt();
      const blocked = result.exitCode !== 0 && inTheWay(result);
      if (!blocked || elapsed() + pause > LAST_ATTEMPT_MS) return result;
      sleep(pause);
      // The machine may have slept for longer.
      if (elapsed() > LAST_ATTEMPT_MS) return result;
    }
  };
  const metLock = (failed: GitResult) => LOCK_HELD.test(failed.stderr);
  const gitUntil = (limitMs: number, args: string[]) =>
    exec(["git", ...args], { cwd, timeout: Math.max(1, limitMs - elapsed()) });
  const gitWithinLimit = (...args: string[]) => gitUntil(TIME_LIMIT_MS, args);
  // Git takes a lock before it changes anything, so a command that met one can simply run again.
  const git = (...args: string[]) => patiently(() => gitUntil(TIDY_LIMIT_MS, args), metLock);
  const head = () => {
    const result = git("rev-parse", "HEAD");
    return result.exitCode === 0 ? result.stdout : "unknown";
  };

  /** Messages for the agent and the user. */
  const notices: string[] = [];

  /** Git's own words, except about a lock: it can suggest deleting the file. */
  const reason = (failed: GitResult): string => {
    if (metLock(failed)) {
      const file = failed.stderr.match(/'([^'\n]+\.lock)': File exists/)?.[1];
      const seconds = Math.round(elapsed() / 1000);
      return `git lock still there after ${seconds}s: ${file ?? "git did not name it"}`;
    }
    const stopped = failed.timedOut && "git did not finish in time and was stopped";
    const said = [stopped, failed.stderr, failed.stdout].filter(Boolean).join("\n").trim();
    return said.replaceAll("\n", "\n    ") || "git gave no reason";
  };

  /** Files of the update may be in the checkout although the branch did not move. */
  let filesAhead = false;
  /** The commit they are from, if it is known. */
  let installed: string | undefined;
  const readInstalled = (pull: GitResult) => pull.stdout.match(/^Updating \w+\.\.(\w+)$/m)?.[1];

  /** Says that the checkout is behind, why, and what to do. */
  const reportBehind = (failed: GitResult | string, overlap: boolean) => {
    let update =
      `run \`git pull --ff-only origin main\` in ${cwd} ` + "(agents: `mcp__minsky__git_pull`)";
    // Git would take files that are ahead for local edits, so these come first or instead.
    if (filesAhead && overlap) {
      update = rerunInstruction(cwd, deps.exists ?? existsSync);
    } else if (filesAhead && installed) {
      // `block-git-gh-cli` refuses the merge to agents. The pull alone is enough unless a second
      // update has changed the same files; then git refuses it and changes nothing (mt#6067).
      update =
        `run \`git merge --ff-only ${installed}\` and then \`git pull --ff-only origin main\` ` +
        `in ${cwd} (agents: only \`mcp__minsky__git_pull\`; if it is refused, tell the user)`;
    }
    let why = "the pull failed";
    let next = `Fix the cause if you can, then ${update}. If you cannot, tell the user.`;
    if (typeof failed !== "string" && metLock(failed)) {
      why = "a git lock blocked the update";
      next =
        "Another git process may be using the lock, so do not delete it. " +
        `When it is gone, ${update}. If it stays, tell the user.`;
    } else if (overlap) {
      why = "local edits overlap the update";
      if (!filesAhead) {
        next =
          `If they are yours, commit or revert them, then ${update}. ` +
          "If not, leave them alone and tell the user.";
      }
    }
    const state = filesAhead
      ? "Files of the update may already be in the checkout, next to any local edits. Git then shows " +
        "them as local changes. Do not commit or revert those."
      : "Local edits are unchanged.";
    notices.push(
      `[post-merge-pull] The main checkout was not updated and is behind \`main\`: ${why}.\n` +
        `  - ${typeof failed === "string" ? failed : reason(failed)}\n${state} ${next}`
    );
  };

  /** For edits that the hook staged while updating and could not unstage again. */
  const reportStaged = (failed: GitResult, updated: boolean) => {
    const state = updated ? "The main checkout is updated. " : "";
    notices.push(
      `[post-merge-pull] ${state}Your local edits are safe, but they are left staged.\n` +
        `  - ${reason(failed)}\n` +
        `To unstage them, run \`git reset -N\` in ${cwd} (agents: \`mcp__minsky__git_reset\` with ` +
        "mode `mixed`, which keeps a newly added file but no longer tracks it; if it is refused, " +
        "tell the user)."
    );
  };

  /** For a pull that failed although the checkout has the update. */
  const reportUnfinished = (failed: GitResult) => {
    notices.push(
      "[post-merge-pull] The main checkout is updated, but the pull did not end cleanly.\n" +
        `  - ${reason(failed)}\n` +
        "Git's post-merge hook may not have finished, so dependencies or the build may be out " +
        `of date. To finish it, run \`sh .husky/post-merge\` in ${cwd}.`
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
          `If those files are missing the edits, run \`git stash apply ${sha}\` in ${cwd} (agents: tell the user, the git guard refuses it). ` +
          "If they already have them, leave the entry alone."
      );
    }
  };

  /** Nobody watches the build that runs after a merge, so a failed one is reported here. */
  const reportBuildProblem = () => {
    const problem = (deps.buildProblem ?? lastBuildProblem)(cwd);
    if (!problem) return;
    notices.push(
      "[post-merge-pull] The last build in the main checkout did not succeed, so the CLI and the " +
        `Cockpit page still run an older one.\n  - ${problem}\n` +
        "This merge may have started a new build already. If you see this again after the next " +
        `merge, fix the cause and run \`bun scripts/build-after-merge.ts\` in ${cwd}. If the ` +
        "cause is not yours to fix, tell the user."
    );
  };

  /** Step 2 in the file header. True if the checkout is on the fetched main afterwards. */
  const updateUnderEdits = (base: string): boolean => {
    let leftStaged: GitResult | undefined;
    const target = git("rev-parse", FETCHED_MAIN).stdout;
    const leaveInPlace = (failed: GitResult | string) => {
      // Another run may have finished the same update in the meantime.
      const updated = head() === target;
      if (!updated) reportBehind(failed, true);
      if (leftStaged) reportStaged(leftStaged, updated);
      return updated;
    };

    // A commit of the tracked files as they are now. This changes no file and no stash entry.
    const snapshot = git("stash", "create");
    if (snapshot.exitCode !== 0) return leaveInPlace(snapshot);
    const edited = snapshot.stdout;
    if (!edited) return leaveInPlace("the edits just changed");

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
      return leaveInPlace(conflicts.length ? `conflict in: ${conflicts.join(", ")}` : merged);
    }

    // Tell the index about the edits, then let git move the files. Each step refuses, with
    // nothing changed, if the index or a file is no longer what `edited` recorded.
    const staged = git("read-tree", "-i", "-m", base, edited);
    if (staged.exitCode !== 0) return leaveInPlace(staged);
    // Without -q, which would hide a held lock.
    git("update-index", "--refresh");
    const moved = git("read-tree", "-m", "-u", edited, result);
    // A run killed here leaves the update and the edits in the files. The next run merges that
    // state to this same result.
    let failed = moved;
    filesAhead = moved.timedOut === true;
    let onTarget = false;
    if (moved.exitCode === 0) {
      // Moves the branch only if nobody else has; if they have, put the files back.
      const advanced = git("update-ref", "-m", "post-merge-pull", "HEAD", target, base);
      onTarget = advanced.exitCode === 0 || head() === target;
      if (!onTarget) {
        failed = advanced;
        filesAhead = git("read-tree", "-m", "-u", result, edited).exitCode !== 0;
      }
    }
    // The edits go back to being unstaged; -N keeps newly added files tracked.
    const unstaged = git("reset", "--quiet", "-N");
    if (unstaged.exitCode !== 0) leftStaged = unstaged;
    if (!onTarget) return leaveInPlace(failed);
    if (leftStaged) reportStaged(leftStaged, true);

    git("update-ref", "ORIG_HEAD", base);
    const hook = gitWithinLimit("hook", "run", "--ignore-missing", "post-merge", "--", "0");
    if (hook.timedOut) reportUnfinished(hook);
    return true;
  };

  /** After a pull that moved only the files: finishes it. True if that worked. */
  const finishPull = (base: string, pull: GitResult): boolean => {
    // Merges the commit whose files these are, not whatever the remote has by now. Git checks the
    // files again, so this is safe even if someone has changed or restored them.
    const target = (installed = readInstalled(pull));
    if (!target) return settleFailedPull(base, pull);
    const merge = patiently(() => gitWithinLimit("merge", "--ff-only", target), metLock);
    return merge.exitCode === 0 || settleFailedPull(base, merge);
  };

  /** Reports a failed pull. True if the checkout has the update after all. */
  const settleFailedPull = (base: string, pull: GitResult): boolean => {
    const reached = head();
    if (reached !== base && reached === git("rev-parse", FETCHED_MAIN).stdout) {
      // Another run made the same update, or this pull failed only after making it.
      reportUnfinished(pull);
      return true;
    }
    // A stopped pull may have got as far as the files.
    if (pull.timedOut) {
      filesAhead = true;
      installed ??= readInstalled(pull);
    }
    reportBehind(pull, false);
    return false;
  };

  nameOldEntries();
  // Before the pull, which can start the next build.
  reportBuildProblem();
  const before = head();
  const movedOnlyFiles = (failed: GitResult) => failed.stderr.includes(BRANCH_NOT_MOVED);
  /** Set once another fetch got in the way: from then on the hook does not use FETCH_HEAD. */
  let byName = false;
  const pullOnce = () => {
    if (!byName) return gitWithinLimit("pull", "--ff-only", "origin", "main");
    const fetched = gitWithinLimit("fetch", "--no-write-fetch-head", "origin", "main");
    if (fetched.exitCode !== 0) return fetched;
    return gitWithinLimit("merge", "--ff-only", FETCHED_MAIN);
  };
  const pull = patiently(pullOnce, (failed) => {
    if (FETCH_HEAD_CLOBBERED.test(failed.stderr)) return (byName = true);
    // Another pull could bring a second update, and take the files of this one for local edits.
    return !movedOnlyFiles(failed) && (metLock(failed) || REF_MOVED.test(failed.stderr));
  });
  if (pull.exitCode !== 0) {
    filesAhead = movedOnlyFiles(pull);
    if (filesAhead) finishPull(before, pull);
    else if (pull.stderr.includes(DIRTY_TREE_STDERR_MARKER)) updateUnderEdits(before);
    else settleFailedPull(before, pull);
  }

  if (notices.length === 0) return;
  // Plain stdout, and stderr with exit code 0 or 1, never reach the agent. JSON on stdout does.
  // Exit code 0 is the documented one for it, so a failed pull is reported here and not by code.
  const message = notices.join("\n\n");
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
