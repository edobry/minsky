/* eslint-disable custom/no-real-fs-in-tests -- what is under test is what real git leaves in a real
   working tree and stash list, including under real lock files; git cannot read a mock fs. Every
   test works in its own copy under one mkdtemp directory that is removed at the end. */
import { afterAll, describe, expect, it } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runHook } from "./post-merge-pull";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

type ExecResult = { exitCode: number; stdout: string; stderr: string; timedOut?: boolean };

const OK: ExecResult = { exitCode: 0, stdout: "", stderr: "" };

/** Build a stub exec that answers by git subcommand; `head` lists successive HEAD values. */
function stubGit(answers: { head: string[]; pull: ExecResult; diff?: ExecResult }) {
  const heads = [...answers.head];
  return (cmd: string[], _opts?: { cwd?: string }): ExecResult => {
    if (cmd[1] === "rev-parse") return { ...OK, stdout: heads.shift() ?? "" };
    if (cmd[1] === "pull") return answers.pull;
    if (cmd[1] === "diff") return answers.diff ?? OK;
    return OK;
  };
}

const SHA_A = "abc1234567890";
const SHA_B = "def9876543210";

/** Stale-lock recovery hint substrings asserted across multiple stale-lock tests. */
const STALE_LOCK_HINT_PHRASE = "Stale `.git/index.lock`";
const STALE_LOCK_RM_HINT = "rm .git/index.lock";

// ---------------------------------------------------------------------------
// Failure cases
// ---------------------------------------------------------------------------

describe("runHook — stale-lock failure", () => {
  it("exits 1 and writes stale-lock recovery hint to stderr", () => {
    const staleLockStderr =
      "fatal: Unable to create '/path/to/project/.git/index.lock': File exists.\n\n" +
      "Another git process seems to be running in this repository, e.g.\n" +
      "an editor opened by 'git commit'. Please make sure all processes\n" +
      "are terminated then try again.";

    const stderrMessages: string[] = [];
    const exitCodes: number[] = [];

    const exec = stubGit({
      head: [SHA_A],
      pull: { exitCode: 1, stdout: "", stderr: staleLockStderr },
    });

    runHook(
      exec,
      "/fake/project",
      (msg) => stderrMessages.push(msg),
      (code) => exitCodes.push(code)
    );

    expect(exitCodes).toEqual([1]);
    const combinedStderr = stderrMessages.join("");
    expect(combinedStderr).toContain(STALE_LOCK_HINT_PHRASE);
    expect(combinedStderr).toContain(STALE_LOCK_RM_HINT);
  });
});

describe("runHook — stale-lock failure, single marker only (mt#2653)", () => {
  it("exits 1 and writes stale-lock recovery hint when stderr contains ONLY 'index.lock'", () => {
    // Realistic single-marker stderr: some git versions / truncated CI logs
    // emit only the fatal line without the "Another git process..."
    // elaboration paragraph. Before mt#2653, `.every()` required BOTH markers
    // to be present, so this case never classified as stale-lock.
    const singleMarkerStderr =
      "fatal: Unable to create '/path/to/project/.git/index.lock': File exists.";

    const stderrMessages: string[] = [];
    const exitCodes: number[] = [];

    const exec = stubGit({
      head: [SHA_A],
      pull: { exitCode: 1, stdout: "", stderr: singleMarkerStderr },
    });

    runHook(
      exec,
      "/fake/project",
      (msg) => stderrMessages.push(msg),
      (code) => exitCodes.push(code)
    );

    expect(exitCodes).toEqual([1]);
    const combinedStderr = stderrMessages.join("");
    expect(combinedStderr).toContain(STALE_LOCK_HINT_PHRASE);
    expect(combinedStderr).toContain(STALE_LOCK_RM_HINT);
  });

  it("exits 1 and writes stale-lock recovery hint when stderr contains ONLY 'Another git process'", () => {
    // The other single-marker direction: only the elaboration text, without
    // the literal "index.lock" substring (e.g. a wrapped/rephrased message).
    const singleMarkerStderr =
      "Another git process seems to be running in this repository, e.g. an editor.";

    const stderrMessages: string[] = [];
    const exitCodes: number[] = [];

    const exec = stubGit({
      head: [SHA_A],
      pull: { exitCode: 1, stdout: "", stderr: singleMarkerStderr },
    });

    runHook(
      exec,
      "/fake/project",
      (msg) => stderrMessages.push(msg),
      (code) => exitCodes.push(code)
    );

    expect(exitCodes).toEqual([1]);
    const combinedStderr = stderrMessages.join("");
    expect(combinedStderr).toContain(STALE_LOCK_HINT_PHRASE);
    expect(combinedStderr).toContain(STALE_LOCK_RM_HINT);
  });
});

describe("runHook — generic non-zero pull failure", () => {
  it("exits 1 and writes stderr output to stderr writer", () => {
    const genericStderr = "fatal: refusing to merge unrelated histories";

    const stderrMessages: string[] = [];
    const exitCodes: number[] = [];

    const exec = stubGit({
      head: [SHA_A],
      pull: { exitCode: 1, stdout: "", stderr: genericStderr },
    });

    runHook(
      exec,
      "/fake/project",
      (msg) => stderrMessages.push(msg),
      (code) => exitCodes.push(code)
    );

    expect(exitCodes).toEqual([1]);
    const combinedStderr = stderrMessages.join("");
    expect(combinedStderr).toContain("refusing to merge unrelated histories");
  });

  it("does NOT write stale-lock hint for generic failures", () => {
    const genericStderr = "fatal: refusing to merge unrelated histories";

    const stderrMessages: string[] = [];
    const exitCodes: number[] = [];

    const exec = stubGit({
      head: [SHA_A],
      pull: { exitCode: 1, stdout: "", stderr: genericStderr },
    });

    runHook(
      exec,
      "/fake/project",
      (msg) => stderrMessages.push(msg),
      (code) => exitCodes.push(code)
    );

    const combinedStderr = stderrMessages.join("");
    expect(combinedStderr).not.toContain("index.lock");
    expect(combinedStderr).not.toContain(STALE_LOCK_RM_HINT);
  });
});

describe("runHook — pull stopped at the hook's own time limit", () => {
  it("exits 1 and says so, although git printed nothing", () => {
    const stderrMessages: string[] = [];
    const exitCodes: number[] = [];

    runHook(
      stubGit({ head: [SHA_A], pull: { exitCode: 1, stdout: "", stderr: "", timedOut: true } }),
      "/fake/project",
      (msg) => stderrMessages.push(msg),
      (code) => exitCodes.push(code)
    );

    expect(exitCodes).toEqual([1]);
    expect(stderrMessages.join("")).toContain("did not finish within 17s");
  });
});

// ---------------------------------------------------------------------------
// Success cases — clean working tree (no stash needed)
// ---------------------------------------------------------------------------

describe("runHook — clean tree, already up to date", () => {
  it("exits 0 and does not write anything user-facing to stderr", () => {
    const stderrMessages: string[] = [];
    const exitCodes: number[] = [];

    const exec = stubGit({
      head: [SHA_A, SHA_A],
      pull: { exitCode: 0, stdout: "", stderr: "" },
    });

    runHook(
      exec,
      "/fake/project",
      (msg) => stderrMessages.push(msg),
      (code) => exitCodes.push(code)
    );

    expect(exitCodes).toEqual([0]);
    expect(stderrMessages).toHaveLength(0);
  });
});

describe("runHook — clean tree, src/ changed", () => {
  it("writes existing Minsky source code updated warning to stdout", () => {
    const stdoutMessages: string[] = [];
    const originalWrite = process.stdout.write.bind(process.stdout);

    process.stdout.write = (msg: string | Uint8Array) => {
      if (typeof msg === "string") {
        stdoutMessages.push(msg);
      }
      return true;
    };

    const exec = stubGit({
      head: [SHA_A, SHA_B],
      pull: { exitCode: 0, stdout: "", stderr: "" },
      diff: { exitCode: 0, stdout: "src/foo.ts\nsrc/bar.ts", stderr: "" },
    });

    runHook(
      exec,
      "/fake/project",
      (_msg) => {},
      (_code) => {}
    );

    process.stdout.write = originalWrite;

    const combinedStdout = stdoutMessages.join("");
    expect(combinedStdout).toContain("Minsky source code updated by this merge");
  });
});

describe("runHook — clean tree, no src/ changes", () => {
  it("does NOT write Minsky source code warning when only non-src files changed", () => {
    const stdoutMessages: string[] = [];
    const originalWrite = process.stdout.write.bind(process.stdout);

    process.stdout.write = (msg: string | Uint8Array) => {
      if (typeof msg === "string") {
        stdoutMessages.push(msg);
      }
      return true;
    };

    const exec = stubGit({
      head: [SHA_A, SHA_B],
      pull: { exitCode: 0, stdout: "", stderr: "" },
      diff: { exitCode: 0, stdout: "", stderr: "" },
    });

    runHook(
      exec,
      "/fake/project",
      (_msg) => {},
      (_code) => {}
    );

    process.stdout.write = originalWrite;

    const combinedStdout = stdoutMessages.join("");
    expect(combinedStdout).not.toContain("Minsky source code updated");
  });
});

// ---------------------------------------------------------------------------
// Local edits in the checkout — real git, in throwaway repositories (mt#5777)
// ---------------------------------------------------------------------------

const EDITED = "settings.json";
const LOCAL_EDIT = "LOCAL EDIT";
const UPSTREAM_CHANGE = "UPSTREAM CHANGE";
const AUTO_STASH = "post-merge-pull: auto-stash";

/** The time every run sees, and that every commit and stash entry is dated from. */
const NOW = Date.parse("2026-01-01T00:00:00Z");
const HOUR = 60 * 60 * 1000;

/**
 * Drop inherited GIT_* variables: under a git hook GIT_DIR points at the repository being
 * committed to, and would redirect every command below to it.
 */
const gitEnv = (dateMs: number) => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_COMMITTER_DATE: new Date(dateMs).toISOString(),
});

const root = mkdtempSync(join(tmpdir(), "mt5777-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function tryGit(cwd: string, args: string[], dateMs = NOW): ExecResult {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env: gitEnv(dateMs),
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode ?? 1,
    stdout: result.stdout.toString().trim(),
    stderr: result.stderr.toString().trim(),
  };
}

function git(cwd: string, ...args: string[]): string {
  const result = tryGit(cwd, args);
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

/** Edit notes.txt and stash that edit, as of `dateMs`. Returns the entry's commit id. */
function stashNotes(work: string, label: string, dateMs: number): string {
  writeFileSync(join(work, "notes.txt"), `${label}\n`);
  tryGit(work, ["stash", "push", "-q", "-m", label, "--", "notes.txt"], dateMs);
  return git(work, "rev-parse", "stash@{0}");
}

/** How the update waiting on the remote relates to the locally edited file. */
type Upstream = "unrelated" | "overlapping" | "conflicting";

const fileWith = (first: string, last: string) => `${[first, ..."bcdefgh", last].join("\n")}\n`;
const EDITED_LOCALLY = fileWith(LOCAL_EDIT, "z");
const EDITED_AND_UPDATED = fileWith(LOCAL_EDIT, UPSTREAM_CHANGE);

const UPSTREAM_FILES: Record<Upstream, [string, string]> = {
  unrelated: ["other.txt", UPSTREAM_CHANGE],
  overlapping: [EDITED, fileWith("a", UPSTREAM_CHANGE)],
  conflicting: [EDITED, fileWith(UPSTREAM_CHANGE, "z")],
};

/** A remote plus a clone of it that is one update behind and has month-old stash entries. */
function buildTemplate(upstream: Upstream): string {
  const dir = join(root, `template-${upstream}`);
  const [work, publisher] = [join(dir, "work"), join(dir, "publisher")];
  mkdirSync(dir);
  git(dir, "init", "-q", "--bare", "-b", "main", "remote.git");
  git(dir, "init", "-q", "-b", "main", "work");
  git(work, "remote", "add", "origin", "../remote.git");
  writeFileSync(join(work, EDITED), fileWith("a", "z"));
  writeFileSync(join(work, "other.txt"), "x\n");
  writeFileSync(join(work, "notes.txt"), "x\n");
  git(work, "add", "-A");
  git(work, "commit", "-qm", "base");
  git(work, "push", "-q", "origin", "main");
  for (const label of [AUTO_STASH, "someone's work", AUTO_STASH]) {
    stashNotes(work, label, NOW - 30 * 24 * HOUR);
  }
  git(dir, "clone", "-q", "remote.git", "publisher");
  const [file, content] = UPSTREAM_FILES[upstream];
  writeFileSync(join(publisher, file), content);
  writeFileSync(join(publisher, "added.txt"), "new upstream file\n");
  git(publisher, "add", "-A");
  git(publisher, "commit", "-qm", "update");
  git(publisher, "push", "-q", "origin", "main");
  return dir;
}

const templates = new Map<Upstream, string>();
let copies = 0;

/** A fresh checkout with an uncommitted edit in EDITED. */
function checkoutWithEdit(upstream: Upstream) {
  const template = templates.get(upstream) ?? buildTemplate(upstream);
  templates.set(upstream, template);
  const dir = join(root, `copy-${copies++}`);
  cpSync(template, dir, { recursive: true });
  const work = join(dir, "work");
  writeFileSync(join(work, EDITED), EDITED_LOCALLY);
  const text = () =>
    existsSync(join(work, EDITED)) ? readFileSync(join(work, EDITED), "utf8") : "";
  return {
    work,
    lock: join(work, ".git", "index.lock"),
    text,
    editInTree: () => text().includes(LOCAL_EDIT),
    stashes: () => git(work, "stash", "list", "--format=%H").split("\n"),
    status: () => git(work, "status", "--porcelain"),
    upToDate: () =>
      git(work, "rev-parse", "HEAD") === git(join(dir, "remote.git"), "rev-parse", "main"),
  };
}
type Checkout = ReturnType<typeof checkoutWithEdit>;

class Killed extends Error {}

interface RunOptions {
  before?: (cmd: string[]) => void;
  after?: (cmd: string[]) => void;
}

function run(checkout: Checkout, options: RunOptions = {}) {
  let stdout = "";
  let stderr = "";
  let exitCode: number | undefined;
  let killed = false;
  /** Commands that left the edit out of the tree. */
  const hidBy: string[] = [];
  const exec = (cmd: string[], opts?: { cwd?: string }): ExecResult => {
    options.before?.(cmd);
    const result = tryGit(opts?.cwd ?? checkout.work, cmd.slice(1));
    if (!checkout.editInTree()) hidBy.push(cmd.join(" "));
    options.after?.(cmd);
    return result;
  };
  try {
    runHook(
      exec,
      checkout.work,
      (msg) => (stderr += msg),
      (code) => (exitCode = code),
      { now: () => NOW, writeStdout: (text) => (stdout += text) }
    );
  } catch (err) {
    if (!(err instanceof Killed)) throw err;
    killed = true;
  }
  return { exitCode, stderr, visible: visibleMessage(exitCode, stdout), killed, hidBy };
}

/**
 * Claude Code shows a PostToolUse hook's message to the agent and the user only as JSON on
 * stdout with exit 0. Anything else is not a visible message.
 */
function visibleMessage(exitCode: number | undefined, stdout: string): string {
  if (exitCode !== 0 || !stdout.startsWith("{")) return "";
  const output = JSON.parse(stdout);
  expect(output.hookSpecificOutput.additionalContext).toBe(output.systemMessage);
  return output.systemMessage;
}

const QUIET_SUCCESS = { exitCode: 0, stderr: "", visible: "", killed: false, hidBy: [] };

/** Every git command a run issues when the update overlaps an edit, in order. */
const COMMANDS = [
  "stash",
  "rev-parse",
  "pull",
  "rev-parse",
  "stash",
  "merge-tree",
  "read-tree",
  "update-index",
  "read-tree",
  "update-ref",
  "reset",
  "rev-parse",
  "update-ref",
  "hook",
  "rev-parse",
  "diff",
];
const STEPS = COMMANDS.map((name, step) => [step, name] as const);
const FILE_MOVE = COMMANDS.lastIndexOf("read-tree");

/** Calls `action` once, before the run's command number `step`. */
function atStep(step: number, action: () => void) {
  let issued = 0;
  return () => {
    if (issued++ === step) action();
  };
}

const UNSTAGED = `M ${EDITED}`;
const STAGED = `M  ${EDITED}`;

/** The update and the edit are both in place, and the hook added no stash entry. */
function expectUpdatedWithEdit(checkout: Checkout, stashesBefore: string[], status = UNSTAGED) {
  expect(checkout.upToDate()).toBe(true);
  expect(checkout.text()).toBe(EDITED_AND_UPDATED);
  expect(checkout.status()).toBe(status);
  expect(checkout.stashes()).toEqual(stashesBefore);
}

describe("runHook — local edits, update touches other files", () => {
  it("fast-forwards without the edit ever leaving the tree", () => {
    const checkout = checkoutWithEdit("unrelated");
    const stashes = checkout.stashes();

    expect(run(checkout)).toEqual(QUIET_SUCCESS);

    expect(checkout.upToDate()).toBe(true);
    expect(checkout.text()).toBe(EDITED_LOCALLY);
    expect(checkout.stashes()).toEqual(stashes);
  });

  // The 2026-12-22 case: the pull and the restore both failed within 720 ms, and popping the
  // entry by hand four minutes later worked, so a lock was in the way rather than a conflict.
  it("keeps the edit when another git process holds the index lock throughout", () => {
    const checkout = checkoutWithEdit("unrelated");
    const stashes = checkout.stashes();
    const lock = (cmd: string[]) => {
      if (cmd[1] === "pull") writeFileSync(checkout.lock, "");
    };

    const result = run(checkout, { before: lock });
    rmSync(checkout.lock);

    expect(checkout.text()).toBe(EDITED_LOCALLY);
    expect(checkout.stashes()).toEqual(stashes);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(STALE_LOCK_HINT_PHRASE);
  });

  it("keeps the edit when the pull fails on a ref lock", () => {
    const checkout = checkoutWithEdit("unrelated");
    const stashes = checkout.stashes();
    writeFileSync(join(checkout.work, ".git/refs/remotes/origin/main.lock"), "");

    const result = run(checkout);

    expect(checkout.text()).toBe(EDITED_LOCALLY);
    expect(checkout.stashes()).toEqual(stashes);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).not.toBe("");
  });

  it("does not take someone else's stash entry for its own", () => {
    const checkout = checkoutWithEdit("unrelated");
    const stashes = checkout.stashes();
    let theirs = "";
    const stashMeanwhile = (cmd: string[]) => {
      if (cmd[1] === "pull") theirs = stashNotes(checkout.work, "theirs", NOW);
    };

    run(checkout, { after: stashMeanwhile });

    expect(checkout.text()).toBe(EDITED_LOCALLY);
    expect(checkout.stashes()).toEqual([theirs, ...stashes]);
  });
});

describe("runHook — local edits, update touches the same file", () => {
  it("ends with both the update and the edit, which never left the tree", () => {
    const checkout = checkoutWithEdit("overlapping");
    const stashes = checkout.stashes();
    const issued: string[] = [];

    const result = run(checkout, { before: (cmd) => issued.push(cmd[1] ?? "") });

    expect(result).toEqual(QUIET_SUCCESS);
    expectUpdatedWithEdit(checkout, stashes);
    // The step-by-step tests below rely on this list being complete.
    expect(issued).toEqual(COMMANDS);
  });

  it("leaves a conflicting edit exactly as it was and says which file", () => {
    const checkout = checkoutWithEdit("conflicting");
    const stashes = checkout.stashes();

    const result = run(checkout);

    expect(result.hidBy).toEqual([]);
    expect(checkout.text()).toBe(EDITED_LOCALLY);
    expect(checkout.status()).toBe(UNSTAGED);
    expect(checkout.stashes()).toEqual(stashes);
    expect(checkout.upToDate()).toBe(false);
    expect(result.visible).toContain(`conflict in: ${EDITED}`);
  });

  it("does not overwrite a file that changes while the hook runs", () => {
    const checkout = checkoutWithEdit("overlapping");
    const newer = fileWith(`${LOCAL_EDIT}, newer`, "z");
    const edit = () => writeFileSync(join(checkout.work, EDITED), newer);

    const result = run(checkout, { before: atStep(FILE_MOVE, edit) });

    expect(checkout.text()).toBe(newer);
    expect(checkout.status()).toBe(UNSTAGED);
    expect(result.visible).toContain("not updated");
    expect(run(checkout)).toEqual(QUIET_SUCCESS);
    expect(checkout.text()).toBe(fileWith(`${LOCAL_EDIT}, newer`, UPSTREAM_CHANGE));
  });

  it("puts the files back when the branch moves while the hook runs", () => {
    const checkout = checkoutWithEdit("overlapping");
    let theirs = "";
    const moveBranch = () => {
      theirs = git(checkout.work, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "theirs");
      git(checkout.work, "update-ref", "HEAD", theirs);
    };

    const result = run(checkout, { before: atStep(FILE_MOVE + 1, moveBranch) });

    expect(git(checkout.work, "rev-parse", "HEAD")).toBe(theirs);
    expect(checkout.text()).toBe(EDITED_LOCALLY);
    expect(checkout.status()).toBe(UNSTAGED);
    expect(result.visible).toContain("not updated");
  });

  it("keeps a newly added file tracked", () => {
    const checkout = checkoutWithEdit("overlapping");
    writeFileSync(join(checkout.work, "mine.txt"), "mine\n");
    git(checkout.work, "add", "mine.txt");

    expect(run(checkout)).toEqual(QUIET_SUCCESS);

    expect(readFileSync(join(checkout.work, "mine.txt"), "utf8")).toBe("mine\n");
    expect(git(checkout.work, "ls-files", "mine.txt")).toBe("mine.txt");
    expect(checkout.text()).toBe(EDITED_AND_UPDATED);
  });

  it("runs the repository's post-merge hook with the edit and the update in place", () => {
    const checkout = checkoutWithEdit("overlapping");
    const log = join(checkout.work, "..", "post-merge.log");
    const hook = `#!/bin/sh\ncat ${EDITED} > '${log}'\ngit diff --name-only ORIG_HEAD HEAD >> '${log}'\n`;
    writeFileSync(join(checkout.work, ".git/hooks/post-merge"), hook, { mode: 0o755 });

    run(checkout);

    expect(readFileSync(log, "utf8")).toBe(`${EDITED_AND_UPDATED}added.txt\n${EDITED}\n`);
  });
});

describe("runHook — interrupted or overlapped while moving an edit", () => {
  it.each(STEPS)("killed before command %i (%s): the next run finishes", (step, name) => {
    const checkout = checkoutWithEdit("overlapping");
    const stashes = checkout.stashes();
    const kill = () => {
      throw new Killed();
    };

    const first = run(checkout, { before: atStep(step, kill) });
    expect(first.killed).toBe(true);
    expect(first.hidBy).toEqual([]);
    expect(checkout.editInTree()).toBe(true);

    expect(run(checkout)).toEqual(QUIET_SUCCESS);
    // By the reset only unstaging is left to do, and an up-to-date checkout gets no second pass.
    expectUpdatedWithEdit(checkout, stashes, name === "reset" ? STAGED : UNSTAGED);
  });

  it.each(STEPS)("second run before command %i (%s): the edit is there once", (step) => {
    const checkout = checkoutWithEdit("overlapping");
    const stashes = checkout.stashes();
    const runs: ReturnType<typeof run>[] = [];

    runs.push(run(checkout, { before: atStep(step, () => runs.push(run(checkout))) }));

    expect(runs).toEqual([QUIET_SUCCESS, QUIET_SUCCESS]);
    expectUpdatedWithEdit(checkout, stashes);
  });

  it.each(STEPS.filter(([, name]) => ["stash", "read-tree", "reset"].includes(name)))(
    "index lock taken before command %i (%s): the edit stays and a later run finishes",
    (step) => {
      const checkout = checkoutWithEdit("overlapping");
      const stashes = checkout.stashes();

      const first = run(checkout, {
        before: atStep(step, () => writeFileSync(checkout.lock, "")),
      });
      rmSync(checkout.lock);

      expect(first.hidBy).toEqual([]);
      expect(run(checkout).visible).toBe("");
      expect(checkout.upToDate()).toBe(true);
      expect(checkout.text()).toBe(EDITED_AND_UPDATED);
      expect(checkout.stashes()).toEqual(stashes);
    }
  );
});

describe("runHook — entry left by the version of this hook that stashed", () => {
  it("names a recent one, stays quiet about old ones, and touches none", () => {
    const checkout = checkoutWithEdit("unrelated");
    const old = checkout.stashes();
    const recent = stashNotes(checkout.work, AUTO_STASH, NOW - HOUR);

    const result = run(checkout);

    expect(result.visible).toContain(recent);
    expect(result.visible).toContain("notes.txt");
    for (const sha of old) expect(result.visible).not.toContain(sha);
    expect(checkout.stashes()).toEqual([recent, ...old]);
    expect(checkout.upToDate()).toBe(true);
  });
});

describe("post-merge-pull.ts as its own process", () => {
  it("prints one JSON object when an edit blocks the update", () => {
    const checkout = checkoutWithEdit("conflicting");

    const result = Bun.spawnSync(["bun", join(import.meta.dir, "post-merge-pull.ts")], {
      env: { ...gitEnv(NOW), CLAUDE_PROJECT_DIR: checkout.work },
    });

    expect(visibleMessage(result.exitCode, result.stdout.toString())).toContain(EDITED);
    expect(checkout.text()).toBe(EDITED_LOCALLY);
  });
});
