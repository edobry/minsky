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
const HELD_REF = "refs/post-merge-pull/held";

/**
 * Drop inherited GIT_* variables: under a git hook GIT_DIR points at the repository being
 * committed to, and would redirect every command below to it.
 */
const GIT_ENV = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

const root = mkdtempSync(join(tmpdir(), "mt5777-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function tryGit(cwd: string, args: string[]): ExecResult {
  const result = Bun.spawnSync(["git", ...args], { cwd, env: GIT_ENV });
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

/** How the update waiting on the remote relates to the locally edited file. */
type Upstream = "unrelated" | "overlapping" | "conflicting";

const fileWith = (first: string, last: string) => `${[first, ..."bcdefgh", last].join("\n")}\n`;

const UPSTREAM_FILES: Record<Upstream, [string, string]> = {
  unrelated: ["other.txt", UPSTREAM_CHANGE],
  overlapping: [EDITED, fileWith("a", UPSTREAM_CHANGE)],
  conflicting: [EDITED, fileWith(UPSTREAM_CHANGE, "z")],
};

/** A remote plus a clone of it that is one update behind and has three old stash entries. */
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
  for (const label of [
    "post-merge-pull: auto-stash",
    "someone's work",
    "post-merge-pull: auto-stash",
  ]) {
    writeFileSync(join(work, "notes.txt"), `${label}\n`);
    git(work, "stash", "push", "-q", "-m", label);
  }
  git(dir, "clone", "-q", "remote.git", "publisher");
  const [file, content] = UPSTREAM_FILES[upstream];
  writeFileSync(join(publisher, file), content);
  git(publisher, "commit", "-qam", "update");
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
  writeFileSync(join(work, EDITED), fileWith(LOCAL_EDIT, "z"));
  const stashes = () => git(work, "stash", "list", "--format=%H").split("\n");
  const oldStashes = stashes();
  return {
    work,
    lock: join(work, ".git", "index.lock"),
    text: () => (existsSync(join(work, EDITED)) ? readFileSync(join(work, EDITED), "utf8") : ""),
    editInTree() {
      return this.text().includes(LOCAL_EDIT);
    },
    upToDate: () =>
      git(work, "rev-parse", "HEAD") === git(work, "ls-remote", "origin", "main").split("\t")[0],
    /** Entries added since setup; throws if any entry that was there before is gone. */
    newStashes() {
      const current = stashes();
      expect(oldStashes.filter((sha) => !current.includes(sha))).toEqual([]);
      return current.filter((sha) => !oldStashes.includes(sha));
    },
    held: () => tryGit(work, ["rev-parse", "--verify", "--quiet", HELD_REF]).stdout,
  };
}
type Checkout = ReturnType<typeof checkoutWithEdit>;

class Killed extends Error {}

interface RunOptions {
  pid?: number;
  before?: (cmd: string[]) => void;
  after?: (cmd: string[]) => void;
  onSleep?: () => void;
  /** Fake milliseconds the pull takes. */
  pullMs?: number;
}

/** Run the hook against a checkout, on a fake clock that only sleeping and pulling advance. */
function run(checkout: Checkout, options: RunOptions = {}) {
  let clock = Date.now();
  let stdout = "";
  let stderr = "";
  let exitCode: number | undefined;
  let killed = false;
  const exec = (cmd: string[], opts?: { cwd?: string }): ExecResult => {
    options.before?.(cmd);
    const result = tryGit(opts?.cwd ?? checkout.work, cmd.slice(1));
    if (cmd[1] === "pull") clock += options.pullMs ?? 0;
    options.after?.(cmd);
    return result;
  };
  try {
    runHook(
      exec,
      checkout.work,
      (msg) => (stderr += msg),
      (code) => (exitCode = code),
      {
        now: () => clock,
        // Each wait counts as a second, so a run that waits to its limit stays cheap here.
        sleep: () => {
          clock += 1_000;
          options.onSleep?.();
        },
        ...(options.pid === undefined ? {} : { pid: options.pid }),
        writeStdout: (text) => (stdout += text),
      }
    );
  } catch (err) {
    if (!(err instanceof Killed)) throw err;
    killed = true;
  }
  // Claude Code shows a PostToolUse hook's message to the agent and the user only as JSON on
  // stdout with exit 0. Anything else is not a visible message.
  let visible = "";
  if (exitCode === 0 && stdout.startsWith("{")) {
    const output = JSON.parse(stdout);
    expect(output.hookSpecificOutput.additionalContext).toBe(output.systemMessage);
    visible = output.systemMessage;
  }
  return { exitCode, stderr, visible, killed };
}

/** Calls `action` once, before the first command issued while the edit is out of the tree. */
function onceHidden(checkout: Checkout, action: () => void) {
  let done = false;
  return () => {
    if (done || checkout.editInTree()) return;
    done = true;
    action();
  };
}

/** Every git command a run issues when it has to move an edit, in order. */
const COMMANDS = [
  "rev-parse",
  "pull",
  "log",
  "stash create",
  "update-ref",
  "diff",
  "reset",
  "merge",
  "stash apply",
  "update-ref",
  "hook",
  "rev-parse",
  "diff",
];

function commandName([, ...args]: string[]): string {
  const [name = "", next = ""] = args[0] === "-c" ? args.slice(2) : args;
  return name === "stash" ? `stash ${next}` : name;
}

/** Calls `action` once, before the run's command number `step`. */
function atStep(step: number, action: () => void) {
  let issued = 0;
  return () => {
    if (issued++ === step) action();
  };
}

/** The id of a process that has already exited, for a run that was killed. */
function deadPid(): number {
  return Number(Bun.spawnSync(["sh", "-c", "echo $$"]).stdout.toString());
}

function expectEditBack(checkout: Checkout) {
  expect(checkout.text().split(LOCAL_EDIT)).toHaveLength(2);
  expect(checkout.newStashes()).toEqual([]);
  expect(checkout.held()).toBe("");
}

/** The edit is out of the tree, and a visible message names the stash entry that holds it. */
function expectEditNamed(checkout: Checkout, visible: string) {
  const [sha = "none", ...others] = checkout.newStashes();
  expect(others).toEqual([]);
  expect(visible).toContain(sha);
  expect(visible).toContain("stash@{0}");
  expect(visible).toContain(EDITED);
  expect(git(checkout.work, "show", `${sha}:${EDITED}`)).toContain(LOCAL_EDIT);
  expect(checkout.held()).toBe("");
}

describe("runHook — local edits, update touches other files", () => {
  it("fast-forwards without the edit ever leaving the tree", () => {
    const checkout = checkoutWithEdit("unrelated");
    let hiddenAt: string | undefined;
    const check = (cmd: string[]) => {
      if (!checkout.editInTree()) hiddenAt ??= cmd.join(" ");
    };

    const result = run(checkout, { before: check, after: check });

    expect(hiddenAt).toBeUndefined();
    expect(result).toEqual({ exitCode: 0, stderr: "", visible: "", killed: false });
    expect(checkout.upToDate()).toBe(true);
    expectEditBack(checkout);
  });

  // The 2026-12-22 case: the pull and the restore both failed within 720 ms, and popping the
  // entry by hand four minutes later worked, so a lock was in the way rather than a conflict.
  it("keeps the edit when another git process holds the index lock throughout", () => {
    const checkout = checkoutWithEdit("unrelated");
    const lockOnce = (cmd: string[]) => {
      if (cmd[1] === "pull") writeFileSync(checkout.lock, "");
    };

    const result = run(checkout, { before: lockOnce });
    rmSync(checkout.lock);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(STALE_LOCK_HINT_PHRASE);
    expectEditBack(checkout);
  });

  it("keeps the edit when the pull fails on a ref lock", () => {
    const checkout = checkoutWithEdit("unrelated");
    writeFileSync(join(checkout.work, ".git/refs/remotes/origin/main.lock"), "");

    const result = run(checkout);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).not.toBe("");
    expectEditBack(checkout);
  });
});

describe("runHook — local edits, update touches the same file", () => {
  it("updates the checkout and puts the edit back", () => {
    const checkout = checkoutWithEdit("overlapping");

    const result = run(checkout);

    expect(result).toEqual({ exitCode: 0, stderr: "", visible: "", killed: false });
    expect(checkout.upToDate()).toBe(true);
    expect(checkout.text()).toBe(fileWith(LOCAL_EDIT, UPSTREAM_CHANGE));
    expectEditBack(checkout);
  });

  it("waits out a short index lock instead of stranding the edit", () => {
    const checkout = checkoutWithEdit("overlapping");
    let sleeps = 0;

    const result = run(checkout, {
      before: onceHidden(checkout, () => writeFileSync(checkout.lock, "")),
      onSleep: () => {
        if (++sleeps === 3) rmSync(checkout.lock);
      },
    });
    rmSync(checkout.lock, { force: true });

    expect(sleeps).toBe(3);
    expect(result.exitCode).toBe(1);
    expectEditBack(checkout);
  });

  it("names the entry holding the edit when the lock never clears", () => {
    const checkout = checkoutWithEdit("overlapping");

    const result = run(checkout, {
      before: onceHidden(checkout, () => writeFileSync(checkout.lock, "")),
    });
    rmSync(checkout.lock);

    expect(checkout.editInTree()).toBe(false);
    expectEditNamed(checkout, result.visible);
    git(checkout.work, "stash", "pop", "stash@{0}");
    expect(checkout.editInTree()).toBe(true);
  });

  it("names the entry when putting the edit back conflicts, with main advanced", () => {
    const checkout = checkoutWithEdit("conflicting");

    const result = run(checkout);

    expect(result.exitCode).toBe(0);
    expect(checkout.upToDate()).toBe(true);
    expect(checkout.text()).toContain("<<<<<<<");
    expect(result.visible).toContain("conflict");
    expectEditNamed(checkout, result.visible);
  });

  it("restores its own edit when someone else stashes in the meantime", () => {
    const checkout = checkoutWithEdit("overlapping");
    const stashNotes = () => {
      writeFileSync(join(checkout.work, "notes.txt"), "theirs\n");
      git(checkout.work, "stash", "push", "-q", "-m", "theirs");
    };

    run(checkout, { before: onceHidden(checkout, stashNotes) });

    expect(checkout.editInTree()).toBe(true);
    expect(checkout.newStashes()).toHaveLength(1);
    expect(git(checkout.work, "log", "-1", "--format=%s", "stash@{0}")).toContain("theirs");
  });

  it("leaves the edit in place when the pull used up the time to move it safely", () => {
    const checkout = checkoutWithEdit("overlapping");

    const result = run(checkout, { pullMs: 13_000 });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("left in place");
    expect(checkout.text()).toBe(fileWith(LOCAL_EDIT, "z"));
    expectEditBack(checkout);
  });

  it("runs the repository's post-merge hook only after the edit is back", () => {
    const checkout = checkoutWithEdit("overlapping");
    const log = join(checkout.work, "..", "post-merge.log");
    const hook = `#!/bin/sh\ngrep -c '${LOCAL_EDIT}' ${EDITED} >> '${log}'\ngit diff --name-only ORIG_HEAD HEAD >> '${log}'\n`;
    writeFileSync(join(checkout.work, ".git/hooks/post-merge"), hook, { mode: 0o755 });

    run(checkout);

    expect(readFileSync(log, "utf8")).toBe(`1\n${EDITED}\n`);
  });
});

describe("post-merge-pull.ts as its own process", () => {
  it("prints one JSON object naming the entry when the edit conflicts", () => {
    const checkout = checkoutWithEdit("conflicting");

    const result = Bun.spawnSync(["bun", join(import.meta.dir, "post-merge-pull.ts")], {
      env: { ...GIT_ENV, CLAUDE_PROJECT_DIR: checkout.work },
    });

    expect(result.exitCode).toBe(0);
    const output = JSON.parse(result.stdout.toString());
    expectEditNamed(checkout, output.systemMessage);
    expect(output.hookSpecificOutput.additionalContext).toBe(output.systemMessage);
  });
});

describe("runHook — stopped partway", () => {
  it("names the stranded entry on the next run when killed while the edit is hidden", () => {
    const checkout = checkoutWithEdit("overlapping");
    const kill = () => {
      throw new Killed();
    };

    const first = run(checkout, { pid: deadPid(), before: onceHidden(checkout, kill) });
    expect(first.killed).toBe(true);
    expect(checkout.editInTree()).toBe(false);
    const next = run(checkout);

    expectEditNamed(checkout, next.visible);
    expect(run(checkout).visible).toBe("");
  });

  it("has a kill point below for every git command a full run issues", () => {
    const issued: string[] = [];
    run(checkoutWithEdit("overlapping"), { before: (cmd) => issued.push(commandName(cmd)) });
    expect(issued).toEqual(COMMANDS);
  });

  it.each(COMMANDS.map((name, step) => [step, name] as const))(
    "keeps or names the edit when killed before command %i (%s)",
    (step) => {
      const checkout = checkoutWithEdit("overlapping");
      const kill = () => {
        throw new Killed();
      };

      const first = run(checkout, { pid: deadPid(), before: atStep(step, kill) });
      expect(first.killed).toBe(true);
      const next = run(checkout);

      // A kill after the snapshot is pinned leaves a named entry even if the edit is also back.
      if (next.visible) expectEditNamed(checkout, next.visible);
      else expectEditBack(checkout);
    }
  );
});

describe("runHook — two runs overlapping", () => {
  it.each(COMMANDS.map((name, step) => [step, name] as const))(
    "leaves the edit present once when a second run lands before command %i (%s)",
    (step) => {
      const checkout = checkoutWithEdit("overlapping");
      const runs: ReturnType<typeof run>[] = [];

      runs.push(run(checkout, { before: atStep(step, () => runs.push(run(checkout))) }));

      expect(runs.map(({ visible }) => visible)).toEqual(["", ""]);
      expect(checkout.upToDate()).toBe(true);
      expectEditBack(checkout);
    }
  );
});
