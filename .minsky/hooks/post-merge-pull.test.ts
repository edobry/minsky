/* eslint-disable custom/no-real-fs-in-tests -- what is under test is what real git leaves in a real
   working tree and stash list, including under real lock files; git cannot read a mock fs. Every
   test works in its own copy under one mkdtemp directory that is removed at the end. */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkDenial, parseCommands } from "./block-git-gh-cli";
import { runHook } from "./post-merge-pull";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

type ExecResult = { exitCode: number; stdout: string; stderr: string; timedOut?: boolean };

const OK: ExecResult = { exitCode: 0, stdout: "", stderr: "" };

/** The time every run sees, and that every commit and stash entry is dated from. */
const NOW = Date.parse("2026-01-01T00:00:00Z");
const HOUR = 60 * 60 * 1000;

/** The hook stops its own pull at the first, any other git command at the second. */
const PULL_LIMIT_MS = 17_000;
const HOOK_LIMIT_MS = 19_000;
/** The longest recorded pull that met a lock. With no time per pull, many more would fit. */
const LOCKED_PULL_MS = 1_400;

interface ClockOptions {
  onPause?: (elapsedMs: number) => void;
  /** How long each git command takes. One that would outlast its timeout is stopped instead. */
  commandMs?: number;
}

/** Runs the hook on a clock that only its own pauses and `commandMs` move. */
function runOnFakeClock(
  exec: Parameters<typeof runHook>[0],
  cwd: string,
  { onPause = () => {}, commandMs = 0 }: ClockOptions = {}
) {
  let elapsedMs = 0;
  let stdout = "";
  const timedExec: typeof exec = (cmd, opts) => {
    const timeout = opts?.timeout ?? Infinity;
    elapsedMs += Math.min(commandMs, timeout);
    if (commandMs > timeout) return { exitCode: 1, stdout: "", stderr: "", timedOut: true };
    return exec(cmd, opts);
  };
  const sleep = (ms: number) => onPause((elapsedMs += ms));
  const deps = { now: () => NOW + elapsedMs, sleep, writeStdout: (s: string) => (stdout += s) };
  runHook(timedExec, cwd, deps);
  return { stdout, visible: visibleMessage(stdout), elapsedMs };
}

/**
 * Claude Code shows a PostToolUse hook's message to the agent and the user only as JSON on
 * stdout. Anything else is not a visible message.
 */
function visibleMessage(stdout: string): string {
  if (!stdout.startsWith("{")) return "";
  const output = JSON.parse(stdout);
  expect(output.hookSpecificOutput.hookEventName).toBe("PostToolUse");
  expect(output.hookSpecificOutput.additionalContext).toBe(output.systemMessage);
  return output.systemMessage;
}

const PROJECT = "/fake/project";
const UPDATE_COMMAND = "git pull --ff-only origin main";
const STOPPED = "git did not finish in time and was stopped";

/** Says that the checkout is behind, and names the command that updates it. */
function expectReportedBehind(
  message: string,
  cwd: string,
  command = `\`${UPDATE_COMMAND}\` in ${cwd}`
) {
  expect(message).toContain("[post-merge-pull] The main checkout was not updated and is behind");
  expect(message).toContain(command);
}

/** Says so because of a lock, without calling it stale or suggesting to delete it. */
function expectReportedLock(message: string, cwd: string, lockFile: string, command?: string) {
  expectReportedBehind(message, cwd, command);
  expect(message).toContain("a git lock blocked the update");
  expect(message).toContain(lockFile);
  expect(message).toContain("do not delete it");
  expect(message).not.toMatch(/stale|\brm\b|remove/i);
}

/** Tells agents what to do instead of `command`, without a command that our git guard refuses. */
function expectAgentAdvice(message: string, command: string, advice: string) {
  expect(parseCommands(command).map((parsed) => checkDenial(parsed, "bash"))).not.toContain(null);
  const forAgents = message.split(command)[1]?.match(/\(agents: ([^)]*)\)/)?.[1] ?? "";
  expect(forAgents).toContain(advice);
  expect(forAgents).toContain("tell the user");
  expect(forAgents).not.toMatch(/`git |MINSKY_HOOK_OVERRIDE/);
}

/** Says that the edit is safe but staged, and how to unstage it. */
function expectReportedStaged(message: string, cwd: string) {
  expect(message).toContain("Your local edits are safe, but they are left staged");
  expect(message).toContain(`\`git reset -N\` in ${cwd}`);
  expectAgentAdvice(message, "git reset -N", "mcp__minsky__git_reset");
}

/** The command for an overlapping update that stopped halfway. */
const hookCommand = (cwd: string) =>
  `\`CLAUDE_PROJECT_DIR=${cwd} ${cwd}/.claude/hooks/post-merge-pull.ts\``;

/** Says that the update's files may be there already, rather than that nothing changed. */
function expectReportedAhead(message: string) {
  expect(message).toContain("Files of the update may already be in the checkout");
  expect(message).toContain("Do not commit or revert those");
  expect(message).not.toContain("unchanged");
}

/** Says that the update is in although the pull failed, why, and how to finish. */
function expectReportedUnfinished(message: string, reason: string) {
  expect(message).toContain("The main checkout is updated, but the pull did not end cleanly");
  expect(message).toContain(reason);
  expect(message).toContain("sh .husky/post-merge");
  expect(message).not.toContain("behind");
}

/** Runs the hook on canned git answers; `head` lists successive HEAD values. */
function runStubbed(answers: { head: string[]; pull: ExecResult }) {
  const heads = [...answers.head];
  let pulls = 0;
  const exec = (cmd: string[], _opts?: { cwd?: string }): ExecResult => {
    if (cmd[1] === "rev-parse") {
      if (cmd[2] !== "HEAD") return { ...OK, stdout: SHA_B };
      return { ...OK, stdout: (heads.length > 1 ? heads.shift() : heads[0]) ?? "" };
    }
    if (cmd[1] === "pull") {
      pulls++;
      return answers.pull;
    }
    return OK;
  };
  return { ...runOnFakeClock(exec, PROJECT), pulls: () => pulls };
}

const SHA_A = "abc1234567890";
const SHA_B = "def9876543210";

const failedPull = (stderr: string): ExecResult => ({ exitCode: 1, stdout: "", stderr });

const LOCK_LINE = `fatal: Unable to create '${PROJECT}/.git/index.lock': File exists.`;
const ANOTHER_PROCESS = "Another git process seems to be running in this repository, e.g.";

// ---------------------------------------------------------------------------
// Failure cases
// ---------------------------------------------------------------------------

describe("runHook — pull fails on a held lock", () => {
  // mt#2653: some git versions and truncated logs carry only one of the two signs. The advice to
  // remove the file is what older git versions print.
  it.each([
    ["both signs", `${LOCK_LINE}\n\n${ANOTHER_PROCESS}\nremove the file manually to continue.`],
    ["only the lock file", LOCK_LINE],
    ["only the other process", ANOTHER_PROCESS],
  ])("tries again, then reports it (%s)", (_signs, stderr) => {
    const result = runStubbed({ head: [SHA_A], pull: failedPull(stderr) });

    const lockFile = stderr.includes(LOCK_LINE)
      ? `${PROJECT}/.git/index.lock`
      : "git did not name it";
    expectReportedLock(result.visible, PROJECT, lockFile);
    expect(result.pulls()).toBeGreaterThan(5);
    expect(result.elapsedMs).toBeGreaterThan(PULL_LIMIT_MS / 2);
    expect(result.elapsedMs).toBeLessThan(PULL_LIMIT_MS);
  });

  it("does not wait for a lock file that cannot be created for another reason", () => {
    const stderr = `fatal: Unable to create '${PROJECT}/.git/index.lock': Permission denied`;

    const result = runStubbed({ head: [SHA_A], pull: failedPull(stderr) });

    expect(result.pulls()).toBe(1);
    expectReportedBehind(result.visible, PROJECT);
    expect(result.visible).toContain("Permission denied");
  });
});

describe("runHook — generic non-zero pull failure", () => {
  it("reports git's reason at once and does not blame a lock", () => {
    const stderr = "fatal: refusing to merge unrelated histories";

    const result = runStubbed({ head: [SHA_A], pull: failedPull(stderr) });

    expect(result.pulls()).toBe(1);
    expect(result.elapsedMs).toBe(0);
    expectReportedBehind(result.visible, PROJECT);
    expect(result.visible).toContain(stderr);
    expect(result.visible).not.toContain("lock");
  });
});

describe("runHook — pull stopped at the hook's own time limit", () => {
  it("says so, although git printed nothing", () => {
    const pull = { exitCode: 1, stdout: "", stderr: "", timedOut: true };

    const result = runStubbed({ head: [SHA_A], pull });

    expect(result.pulls()).toBe(1);
    expectReportedBehind(result.visible, PROJECT);
    expect(result.visible).toContain(STOPPED);
    expectReportedAhead(result.visible);
  });
});

// ---------------------------------------------------------------------------
// Success cases — clean working tree
// ---------------------------------------------------------------------------

describe("runHook — clean tree", () => {
  it("prints nothing when already up to date", () => {
    expect(runStubbed({ head: [SHA_A], pull: OK }).stdout).toBe("");
  });

  it("reports a background build that did not succeed, as it was before this pull", () => {
    const problem = "the build of abc123456, started 10:00, was stopped before it was done";
    const calls: string[] = [];
    let stdout = "";
    runHook(
      (cmd) => {
        calls.push(cmd[1] ?? "");
        return { ...OK, stdout: cmd[1] === "rev-parse" ? SHA_A : "" };
      },
      PROJECT,
      {
        writeStdout: (text) => (stdout += text),
        buildProblem: (cwd) => {
          calls.push("build problem");
          return cwd === PROJECT ? problem : null;
        },
      }
    );
    expect(calls.indexOf("build problem")).toBeLessThan(calls.indexOf("pull"));
    expect(visibleMessage(stdout)).toContain(`- ${problem}`);
    expect(visibleMessage(stdout)).toContain("bun scripts/build-after-merge.ts");
  });

  // The server restarts itself when its source changes, so the hook has nothing to say about it.
  it("prints nothing after an update, also one that changes src/", () => {
    let head = SHA_A;
    const exec = (cmd: string[]): ExecResult => {
      if (cmd[1] === "pull") head = SHA_B;
      if (cmd[1] === "diff") return { ...OK, stdout: "src/foo.ts" };
      return { ...OK, stdout: cmd[1] === "rev-parse" ? head : "" };
    };

    expect(runOnFakeClock(exec, PROJECT).stdout).toBe("");
  });
});

// ---------------------------------------------------------------------------
// Local edits in the checkout — real git, in throwaway repositories (mt#5777)
// ---------------------------------------------------------------------------

const EDITED = "settings.json";
const LOCAL_EDIT = "LOCAL EDIT";
const UPSTREAM_CHANGE = "UPSTREAM CHANGE";
const AUTO_STASH = "post-merge-pull: auto-stash";

/**
 * Settings that only save real time. By default git itself waits 100 ms for a held branch lock on
 * every attempt; here a lock goes away when the simulated clock says so, never during that wait.
 * And every pull would check twice whether these few commits need maintenance.
 */
const GIT_SETTINGS = [
  ["core.filesRefLockTimeout", "0"],
  ["maintenance.auto", "false"],
];

/**
 * Drop inherited GIT_* variables: under a git hook GIT_DIR points at the repository being
 * committed to, and would redirect every command below to it.
 */
const gitEnv = (dateMs: number) => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_COUNT: String(GIT_SETTINGS.length),
  ...Object.fromEntries(
    GIT_SETTINGS.flatMap(([key, value], i) => [
      [`GIT_CONFIG_KEY_${i}`, key],
      [`GIT_CONFIG_VALUE_${i}`, value],
    ])
  ),
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_COMMITTER_DATE: new Date(dateMs).toISOString(),
});

const root = mkdtempSync(join(tmpdir(), "mt5777-"));
const removeRoot = () => rmSync(root, { recursive: true, force: true });

// Bun skips afterAll and exit on SIGTERM. Remove only this file's own fixture,
// then restore the signal's normal effect so the runner still sees termination.
function terminate() {
  try {
    removeRoot();
  } finally {
    process.kill(process.pid, "SIGTERM");
  }
}
process.once("exit", removeRoot);
process.once("SIGTERM", terminate);

afterAll(async () => {
  try {
    await lockedRun?.result; // a filtered run may get here while that one is still waiting
  } finally {
    process.off("SIGTERM", terminate);
    process.off("exit", removeRoot);
    removeRoot();
  }
});

interface CommandOutcome {
  order: number;
  command: string;
  exitCode: number | null;
  signal: string | null;
  elapsedMs: number;
  timeoutMs: number | null;
  timedOut: boolean;
  emptyStderr: boolean;
}

function spawnGit(
  cmd: string[],
  options: {
    cwd: string;
    env: ReturnType<typeof gitEnv>;
    timeout?: number;
    stdout: "pipe";
    stderr: "pipe";
  }
) {
  return Bun.spawnSync(cmd, options);
}

type CommandEvent =
  | { phase: "started"; order: number; command: string; timeoutMs: number | null }
  | { phase: "completed"; outcome: CommandOutcome };

function reportCommand(event: CommandEvent) {
  // The next synchronous spawn could stall before the event loop drains.
  writeSync(2, `[recording] ${JSON.stringify(event)}\n`);
}

interface GitProbe {
  spawn?: typeof spawnGit;
  trace?: CommandOutcome[];
  publish?: (event: CommandEvent) => void;
}

function tryGit(
  cwd: string,
  args: string[],
  dateMs = NOW,
  timeout?: number,
  probe: GitProbe = {}
): ExecResult {
  const spawn = probe.spawn ?? spawnGit;
  // CI may stop the test before spawn returns. Write the in-flight command
  // before starting it, only for the shared recording and only up to the
  // normal sequence plus the extra HEAD check on rollback.
  const name = args.find((arg) => !arg.startsWith("-")) ?? "";
  const command = KNOWN_COMMANDS.has(name) ? name : "other";
  const order = (probe.trace?.length ?? 0) + 1;
  const publish = order <= COMMANDS.length + 1 ? probe.publish : undefined;
  publish?.({ phase: "started", order, command, timeoutMs: timeout ?? null });
  const start = performance.now();
  const result = spawn(["git", ...args], {
    cwd,
    env: gitEnv(dateMs),
    timeout,
    stdout: "pipe",
    stderr: "pipe",
  });
  const elapsedMs = Math.round(performance.now() - start);
  // Only known command names can reach the failure report. Never include
  // arguments, repository paths or either output stream.
  const outcome: CommandOutcome = {
    order,
    command,
    exitCode: result.exitCode,
    signal: result.signalCode ?? null,
    elapsedMs,
    timeoutMs: timeout ?? null,
    timedOut: result.exitedDueToTimeout ?? false,
    emptyStderr: result.stderr.length === 0,
  };
  probe.trace?.push(outcome);
  publish?.({ phase: "completed", outcome });
  return {
    exitCode: result.exitCode ?? 1,
    stdout: result.stdout.toString().trim(),
    stderr: result.stderr.toString().trim(),
    // Match the hook's safeSpawnSync mapping. The trace distinguishes
    // external signals from a timeout enforced by Bun.
    timedOut: result.exitCode === null,
  };
}

function git(cwd: string, ...args: string[]): string {
  const trace: CommandOutcome[] = [];
  const result = tryGit(cwd, args, NOW, undefined, { trace });
  if (result.exitCode !== 0) throw new Error(`Fixture setup failed: ${JSON.stringify(trace)}`);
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

let copies = 0;

/** Copies a directory of repositories to a place of its own. */
function copyOf(dir: string): string {
  const copy = join(root, `copy-${copies++}`);
  cpSync(dir, copy, { recursive: true });
  return copy;
}

/** Commits every file of `dir/publisher` to the remote beside it. */
function publishAll(dir: string, message: string) {
  const toRemote = ["--git-dir=../remote.git", "--work-tree=."];
  git(join(dir, "publisher"), ...toRemote, "add", "-A");
  git(join(dir, "publisher"), ...toRemote, "commit", "-qm", message);
}

/** A remote plus a clone of it that has month-old stash entries. */
function buildBase(): string {
  const dir = join(root, "base");
  const [work, publisher] = [join(dir, "work"), join(dir, "publisher")];
  mkdirSync(publisher, { recursive: true });
  git(dir, "init", "-q", "--bare", "-b", "main", "remote.git");
  writeFileSync(join(publisher, EDITED), fileWith("a", "z"));
  writeFileSync(join(publisher, "other.txt"), "x\n");
  writeFileSync(join(publisher, "notes.txt"), "x\n");
  publishAll(dir, "base");
  git(dir, "clone", "-q", "remote.git", "work");
  git(work, "remote", "set-url", "origin", "../remote.git"); // so that copies are independent
  for (const label of [AUTO_STASH, "someone's work", AUTO_STASH]) {
    stashNotes(work, label, NOW - 30 * 24 * HOUR);
  }
  return dir;
}

let base: string | undefined;

/** The same, one update behind. */
function buildTemplate(upstream: Upstream): string {
  const dir = copyOf((base ??= buildBase()));
  const [file, content] = UPSTREAM_FILES[upstream];
  writeFileSync(join(dir, "publisher", file), content);
  writeFileSync(join(dir, "publisher", "added.txt"), "new upstream file\n");
  publishAll(dir, "update");
  return dir;
}

const templates = new Map<Upstream, string>();

/** What a file of a repository says, without starting git to ask. Throws if git packed it away. */
const readGitFile = (repository: string, name: string) =>
  readFileSync(join(repository, name), "utf8").trim();

/** A fresh checkout with an uncommitted edit in EDITED. */
function checkoutWithEdit(upstream: Upstream) {
  const template = templates.get(upstream) ?? buildTemplate(upstream);
  templates.set(upstream, template);
  const checkout = checkoutIn(copyOf(template));
  writeFileSync(join(checkout.work, EDITED), EDITED_LOCALLY);
  return checkout;
}

/** Gives tests access to the checkout in `dir`. */
function checkoutIn(dir: string) {
  const work = join(dir, "work");
  const text = () =>
    existsSync(join(work, EDITED)) ? readFileSync(join(work, EDITED), "utf8") : "";
  const remote = join(dir, "remote.git");
  const lockFile = (name: string) => join(work, ".git", name);
  const head = () => {
    const at = readGitFile(work, ".git/HEAD");
    return at.startsWith("ref: ") ? readGitFile(work, `.git/${at.slice("ref: ".length)}`) : at;
  };
  return {
    dir,
    work,
    remote,
    lockFile,
    lock: (...names: string[]) => names.forEach((name) => writeFileSync(lockFile(name), "")),
    unlock: (...names: string[]) => names.forEach((name) => rmSync(lockFile(name))),
    /** Another update reaches the remote. */
    publish: (file: string, content: string) => {
      writeFileSync(join(dir, "publisher", file), content);
      publishAll(dir, "another update");
    },
    head,
    text,
    editInTree: () => text().includes(LOCAL_EDIT),
    /** The commits of the entries, newest first. */
    stashes: () => {
      const log = readGitFile(work, ".git/logs/refs/stash").split("\n");
      return log.map((line) => line.split(" ")[1] ?? "").reverse();
    },
    status: () => git(work, "status", "--porcelain"),
    upToDate: () => head() === readGitFile(remote, "refs/heads/main"),
  };
}
type Checkout = ReturnType<typeof checkoutWithEdit>;

/** A command of a run, and what came of it. */
interface Issued {
  cmd: string[];
  result: ExecResult;
  /** It left the edit out of the tree. */
  hidEdit: boolean;
}

interface RunOptions extends ClockOptions, GitProbe {
  /**
   * The run's first commands, if the checkout already is as they left it. The hook gets the answers
   * they had, so it goes on from there as in the run they are from. All later commands are real.
   */
  earlier?: Issued[];
  before?: (cmd: string[]) => void;
  /** May return an answer to give the hook in place of git's. */
  after?: (cmd: string[], result: ExecResult) => ExecResult | void;
}

function run(checkout: Checkout, options: RunOptions = {}) {
  const earlier = [...(options.earlier ?? [])];
  /** Commands that left the edit out of the tree. */
  const hidBy: string[] = [];
  const exec: Parameters<typeof runHook>[0] = (cmd, opts) => {
    options.before?.(cmd);
    const issued = earlier.shift();
    if (issued) {
      expect(cmd).toEqual(issued.cmd);
      if (issued.hidEdit) hidBy.push(cmd.join(" "));
      return issued.result;
    }
    const result = tryGit(opts?.cwd ?? checkout.work, cmd.slice(1), NOW, opts?.timeout, options);
    if (!checkout.editInTree()) hidBy.push(cmd.join(" "));
    return options.after?.(cmd, result) ?? result;
  };
  return { ...runOnFakeClock(exec, checkout.work, options), hidBy };
}

const QUIET_SUCCESS = { stdout: "", visible: "", elapsedMs: 0, hidBy: [] };
/** Waited for a lock that was held for two seconds, and otherwise the same. */
const LATE_SUCCESS = { ...QUIET_SUCCESS, elapsedMs: expect.any(Number) };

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
  "update-ref",
  "hook",
];
const KNOWN_COMMANDS = new Set([
  ...COMMANDS,
  "init",
  "clone",
  "add",
  "commit",
  "remote",
  "status",
  "diff",
  "fetch",
  "merge",
]);
const PULL = COMMANDS.indexOf("pull");
const INDEX_LOCK = "index.lock";
const HEAD_LOCK = "HEAD.lock";
const STEPS = COMMANDS.map((name, step) => [step, name] as const);
const REFRESH = COMMANDS.indexOf("update-index");
const FILE_MOVE = COMMANDS.lastIndexOf("read-tree");

/** Calls `action` once, before the run's command number `step`. */
function atStep(step: number, action: () => void) {
  let issued = 0;
  return () => {
    if (issued++ === step) action();
  };
}

/** Someone else commits to the branch. Returns their commit id. */
function commitMeanwhile({ work }: Checkout): string {
  const theirs = git(work, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "theirs");
  git(work, "update-ref", "HEAD", theirs);
  return theirs;
}

const UNSTAGED = `M ${EDITED}`;
const STAGED = `M  ${EDITED}`;

/** Everything a run that could not update must leave as it was. */
const snapshot = (checkout: Checkout) => ({
  head: checkout.head(),
  text: checkout.text(),
  other: readFileSync(join(checkout.work, "other.txt"), "utf8"),
  status: checkout.status(),
  stashes: checkout.stashes(),
});

const progress = (checkout: Checkout) => ({
  upToDate: checkout.upToDate(),
  text: checkout.text(),
  status: checkout.status(),
  stashes: checkout.stashes(),
});

/** The update and the edit are both in place, and the hook added no stash entry. */
const updatedWithEdit = (stashesBefore: string[], status = UNSTAGED) => ({
  upToDate: true,
  text: EDITED_AND_UPDATED,
  status,
  stashes: stashesBefore,
});

/**
 * One run of an update that overlaps the edit, and a copy of the checkout from before each of its
 * commands. A test about command number N starts from that copy, which is also what the hook leaves
 * behind if it is killed there. So no test has to run the earlier commands again.
 */
function recordUpdate(
  spawn = spawnGit,
  publish: GitProbe["publish"] = spawn === spawnGit && process.env.CI === "true"
    ? reportCommand
    : undefined
) {
  const trace: CommandOutcome[] = [];
  const checkout = checkoutWithEdit("overlapping");
  const untouched = snapshot(checkout);
  const states: string[] = [];
  const issued: Issued[] = [];
  function checkOutcomes() {
    // The initial pull must refuse to overwrite the local edit. Keep it in
    // the trace, but distinguish it from a failed pull or later rollback.
    const first = trace.find(
      (entry, index) =>
        entry.exitCode !== 0 &&
        !(
          index === PULL &&
          entry.command === "pull" &&
          entry.exitCode !== null &&
          issued[index]?.result.stderr.includes(
            "Your local changes to the following files would be overwritten"
          )
        )
    );
    if (first) throw new RecordingFailure(first, trace);
  }
  const capture = () =>
    run(checkout, {
      spawn,
      trace,
      publish,
      before: () => states.push(copyOf(checkout.dir)),
      after: (cmd, answer) =>
        void issued.push({ cmd, result: answer, hidEdit: !checkout.editInTree() }),
    });
  let result: ReturnType<typeof run>;
  try {
    result = capture();
  } catch (error) {
    // A later snapshot or rollback may itself throw. Keep the first failure.
    checkOutcomes();
    throw error;
  }
  checkOutcomes();
  // A failed command can leave a rollback in the recording. Fail the case that
  // encountered it before recordedUpdate caches those steps for unrelated cases.
  expect(result).toEqual(QUIET_SUCCESS);
  expect(progress(checkout)).toEqual(updatedWithEdit(untouched.stashes));
  expect(issued.map(({ cmd }) => cmd[1])).toEqual(COMMANDS);
  return { checkout, untouched, states, issued, result };
}

class RecordingFailure extends Error {
  constructor(
    readonly first: CommandOutcome,
    readonly trace: CommandOutcome[]
  ) {
    super(`Failed update recording: ${JSON.stringify({ first, trace })}`);
  }
}

function cachedUpdate(capture: () => ReturnType<typeof recordUpdate> = recordUpdate) {
  let recorded: ReturnType<typeof recordUpdate> | undefined;
  return () => (recorded ??= capture());
}
const recordedUpdate = cachedUpdate();

describe("recording an update under local edits", () => {
  it("publishes the failed update before rollback and retains it if rollback throws", () => {
    const completed: CommandOutcome[] = [];
    let failed = false;
    let beforeRollback: CommandOutcome | undefined;
    const capture = () =>
      recordUpdate(
        (cmd, options) => {
          if (cmd[1] === "update-ref") {
            failed = true;
            return Bun.spawnSync(["sh", "-c", "exit 23"], options);
          }
          if (failed && cmd[1] === "read-tree") {
            beforeRollback = completed.find((entry) => entry.command === "update-ref");
            throw new Error("interrupted rollback");
          }
          return Bun.spawnSync(cmd, options);
        },
        (event) => {
          if (event.phase === "completed") completed.push(event.outcome);
        }
      );

    let failure: unknown;
    try {
      capture();
    } catch (error) {
      failure = error;
    }
    expect(beforeRollback).toMatchObject({ order: FILE_MOVE + 2, exitCode: 23, emptyStderr: true });
    expect(failure).toBeInstanceOf(RecordingFailure);
    if (!(failure instanceof RecordingFailure)) throw failure;
    expect(beforeRollback).toEqual(failure.first);
    expect(failure.trace.at(-1)?.command).toBe("rev-parse");
  });

  it.each([
    ["empty stderr", "exit 23", 23, null],
    ["signal", "kill -TERM $$", null, "SIGTERM"],
  ] as const)(
    "keeps the first failure through rollback and caches only a fresh update (%s)",
    (_label, script, exitCode, signal) => {
      let attempts = 0;
      const read = cachedUpdate(() => {
        attempts++;
        return recordUpdate((cmd, options) =>
          attempts === 1 && cmd[1] === "update-ref"
            ? Bun.spawnSync(["sh", "-c", script], options)
            : Bun.spawnSync(cmd, options)
        );
      });

      let failure: unknown;
      try {
        read();
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(RecordingFailure);
      if (!(failure instanceof RecordingFailure)) throw failure;
      expect(failure.first).toEqual({
        order: FILE_MOVE + 2,
        command: "update-ref",
        exitCode,
        signal,
        elapsedMs: expect.any(Number),
        timeoutMs: HOOK_LIMIT_MS,
        timedOut: false,
        emptyStderr: true,
      });
      expect(failure.trace.slice(FILE_MOVE + 2).map((entry) => entry.command)).toEqual([
        "rev-parse",
        "read-tree",
        "reset",
        "rev-parse",
      ]);

      const fresh = read();
      expect(fresh.result).toEqual(QUIET_SUCCESS);
      expect(progress(fresh.checkout)).toEqual(updatedWithEdit(fresh.untouched.stashes));
      expect(fresh.issued.map(({ cmd }) => cmd[1])).toEqual(COMMANDS);
      expect(read()).toBe(fresh);
      expect(attempts).toBe(2);
    }
  );
});

/** The recorded update when it is about to issue command number `step`. */
function updateAt(step: number) {
  const { untouched, states, issued } = recordedUpdate();
  const state = states[step];
  if (!state) throw new Error(`the update issued only ${states.length} commands`);
  const checkout = checkoutIn(copyOf(state));
  // Git tells an unchanged file by the times it noted at the refresh, and the copies have new ones.
  if (step > REFRESH) tryGit(checkout.work, ["update-index", "-q", "--refresh"]);
  return { checkout, earlier: issued.slice(0, step), untouched };
}

/** A second run that starts and ends inside the first one, which then goes on with that command. */
function overlapAt(step: number) {
  const { checkout, earlier, untouched } = updateAt(step);
  let second: { result: ReturnType<typeof run>; after: ReturnType<typeof progress> } | undefined;
  const startSecond = () => {
    second = { result: run(checkout), after: progress(checkout) };
  };
  const result = run(checkout, { earlier, before: atStep(step, startSecond) });
  return { earlier, untouched, second, first: { result, after: progress(checkout) } };
}

const overlaps = new Map<number, ReturnType<typeof overlapAt>>();

/** Two cases share it: the second run cannot tell if the first one was killed or is still going. */
function sharedOverlapAt(step: number) {
  const overlap = overlaps.get(step) ?? overlapAt(step);
  overlaps.set(step, overlap);
  return overlap;
}

describe("the repositories of these tests", () => {
  it("are read from their files as git reads them", () => {
    const { work, remote, head, stashes } = checkoutWithEdit("unrelated");
    const added = stashNotes(work, "new", NOW);
    git(work, "stash", "drop", "-q", "stash@{1}");

    expect(head()).toBe(git(work, "rev-parse", "HEAD"));
    expect(readGitFile(remote, "refs/heads/main")).toBe(git(remote, "rev-parse", "main"));
    expect(stashes()).toEqual(git(work, "stash", "list", "--format=%H").split("\n"));
    expect(stashes()).toEqual([added, expect.any(String), expect.any(String)]);
  });
});

describe("runHook — local edits, update touches other files", () => {
  it("fast-forwards without the edit ever leaving the tree", () => {
    const checkout = checkoutWithEdit("unrelated");
    const stashes = checkout.stashes();

    expect(run(checkout)).toEqual(QUIET_SUCCESS);

    expect(checkout.upToDate()).toBe(true);
    expect(checkout.text()).toBe(EDITED_LOCALLY);
    expect(checkout.stashes()).toEqual(stashes);
  });

  it("says nothing about an update that changes src/", () => {
    const checkout = checkoutWithEdit("unrelated");
    mkdirSync(join(checkout.dir, "publisher", "src"));
    checkout.publish("src/server.ts", "changed\n");

    expect(run(checkout)).toEqual(QUIET_SUCCESS);
    expect(checkout.upToDate()).toBe(true);
  });

  it("reports an unreachable remote", () => {
    const checkout = checkoutWithEdit("unrelated");
    const untouched = snapshot(checkout);
    rmSync(checkout.remote, { recursive: true });

    const result = run(checkout);

    expectReportedBehind(result.visible, checkout.work);
    expect(result.visible).toContain("does not appear to be a git repository");
    expect(result.elapsedMs).toBe(0);
    expect(snapshot(checkout)).toEqual(untouched);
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
    const { checkout, untouched, issued, result } = recordedUpdate();

    expect(result).toEqual(QUIET_SUCCESS);
    expect(progress(checkout)).toEqual(updatedWithEdit(untouched.stashes));
    // The step-by-step tests below rely on this list being complete.
    expect(issued.map(({ cmd }) => cmd[1])).toEqual(COMMANDS);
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
    const { checkout, earlier } = updateAt(FILE_MOVE);
    const newer = fileWith(`${LOCAL_EDIT}, newer`, "z");
    writeFileSync(join(checkout.work, EDITED), newer);

    const result = run(checkout, { earlier });

    expect(checkout.text()).toBe(newer);
    expect(checkout.status()).toBe(UNSTAGED);
    expect(result.visible).toContain("not updated");
    expect(run(checkout)).toEqual(QUIET_SUCCESS);
    expect(checkout.text()).toBe(fileWith(`${LOCAL_EDIT}, newer`, UPSTREAM_CHANGE));
  });

  it("finishes when an unrelated file changes while the hook runs", () => {
    const { checkout, earlier } = updateAt(REFRESH);
    const notes = join(checkout.work, "notes.txt");
    writeFileSync(notes, "theirs\n");

    const result = run(checkout, { earlier });

    expect(result).toEqual(QUIET_SUCCESS);
    expect(checkout.upToDate()).toBe(true);
    expect(checkout.text()).toBe(EDITED_AND_UPDATED);
    expect(readFileSync(notes, "utf8")).toBe("theirs\n");
  });

  it("puts the files back when the branch moves while the hook runs", () => {
    const { checkout, earlier } = updateAt(FILE_MOVE + 1);
    const theirs = commitMeanwhile(checkout);

    const result = run(checkout, { earlier });

    expect(result.elapsedMs).toBe(0);
    expect(checkout.head()).toBe(theirs);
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

  it.each([
    ["an overlapping edit", "overlapping", EDITED_AND_UPDATED, EDITED],
    ["a branch that was locked", "unrelated", EDITED_LOCALLY, "other.txt"],
  ] as const)(
    "runs the repository's post-merge hook after %s, with edit and update in place",
    (_what, upstream, text, updatedFile) => {
      const checkout = checkoutWithEdit(upstream);
      const log = join(checkout.work, "..", "post-merge.log");
      const hook = `#!/bin/sh\ncat ${EDITED} > '${log}'\ngit diff --name-only ORIG_HEAD HEAD >> '${log}'\n`;
      writeFileSync(join(checkout.work, ".git/hooks/post-merge"), hook, { mode: 0o755 });

      run(checkout, upstream === "unrelated" ? heldForTwoSeconds(checkout, PULL, HEAD_LOCK) : {});

      expect(readFileSync(log, "utf8")).toBe(`${text}added.txt\n${updatedFile}\n`);
    }
  );
});

describe("runHook — interrupted or overlapped while moving an edit", () => {
  it.each(STEPS)("killed before command %i (%s): the next run finishes", (step, name) => {
    const { earlier, second, untouched } = sharedOverlapAt(step);

    expect(earlier.filter(({ hidEdit }) => hidEdit)).toEqual([]);
    expect(second?.result).toEqual(QUIET_SUCCESS);
    // By the reset only unstaging is left to do, and an up-to-date checkout gets no second pass.
    const status = name === "reset" ? STAGED : UNSTAGED;
    expect(second?.after).toEqual(updatedWithEdit(untouched.stashes, status));
  });

  it.each(STEPS)("second run before command %i (%s): the edit is there once", (step) => {
    const { first, second, untouched } = sharedOverlapAt(step);

    expect([first.result, second?.result]).toEqual([QUIET_SUCCESS, QUIET_SUCCESS]);
    expect(first.after).toEqual(updatedWithEdit(untouched.stashes));
  });

  it("says that the edit is left staged when the last step meets a lock", () => {
    const { checkout, earlier, untouched } = updateAt(COMMANDS.indexOf("reset"));

    checkout.lock(INDEX_LOCK);
    const result = run(checkout, { earlier });
    checkout.unlock(INDEX_LOCK);

    expectReportedStaged(result.visible, checkout.work);
    expect(result.visible).toContain("The main checkout is updated");
    expect(progress(checkout)).toEqual(updatedWithEdit(untouched.stashes, STAGED));
    git(checkout.work, "reset", "--quiet", "-N");
    expect(checkout.status()).toBe(UNSTAGED);
    expect(checkout.text()).toBe(EDITED_AND_UPDATED);
  });

  it("says so as well when the branch reached the update although the files did not move", () => {
    const { checkout, earlier } = updateAt(FILE_MOVE);
    git(checkout.work, "update-ref", "HEAD", "refs/remotes/origin/main");
    checkout.lock(INDEX_LOCK);

    const result = run(checkout, { earlier });
    checkout.unlock(INDEX_LOCK);

    expectReportedStaged(result.visible, checkout.work);
    expect(result.visible).not.toContain("behind");
  });

  it.each(STEPS.filter(([, name]) => ["stash", "read-tree", "reset"].includes(name)))(
    "index lock taken before command %i (%s): the edit stays and a later run finishes",
    (step) => {
      const { checkout, earlier, untouched } = updateAt(step);

      checkout.lock(INDEX_LOCK);
      const first = run(checkout, { earlier });
      checkout.unlock(INDEX_LOCK);

      expect(first.hidBy).toEqual([]);
      expect(run(checkout).visible).toBe("");
      expect(checkout.upToDate()).toBe(true);
      expect(checkout.text()).toBe(EDITED_AND_UPDATED);
      expect(checkout.stashes()).toEqual(untouched.stashes);
    }
  );
});

// ---------------------------------------------------------------------------
// Another git process holds a lock (mt#5840)
// ---------------------------------------------------------------------------

/** One for each part of a pull: the fetch, moving the files, and moving the branch. */
const PULL_LOCKS = ["refs/remotes/origin/main.lock", INDEX_LOCK, HEAD_LOCK];

/** The commands that only read, or write nothing but new objects, and so meet no lock. */
const LOCKLESS = ["rev-parse", "merge-tree", "hook"];

/** Takes the locks before command number `step` and gives them back two seconds later. */
function heldForTwoSeconds(checkout: Checkout, step: number, ...locks: string[]): RunOptions {
  return {
    before: atStep(step, () => checkout.lock(...locks)),
    onPause: (elapsedMs) => {
      if (elapsedMs >= 2000 && existsSync(checkout.lockFile(locks[0] ?? ""))) {
        checkout.unlock(...locks);
      }
    },
  };
}

describe("runHook — lock held for two seconds", () => {
  it.each(PULL_LOCKS)("%s during the pull: updates and reports nothing", (name) => {
    const checkout = checkoutWithEdit("unrelated");
    const stashes = checkout.stashes();

    const result = run(checkout, heldForTwoSeconds(checkout, PULL, name));

    expect(result).toEqual(LATE_SUCCESS);
    expect(result.elapsedMs).toBeGreaterThanOrEqual(2000);
    expect(checkout.upToDate()).toBe(true);
    expect(checkout.text()).toBe(EDITED_LOCALLY);
    expect(checkout.status()).toBe(UNSTAGED);
    expect(checkout.stashes()).toEqual(stashes);
  });

  it.each(STEPS.filter(([step, name]) => step >= PULL && !LOCKLESS.includes(name)))(
    "before command %i (%s) of an overlapping update: waits and finishes it",
    (step) => {
      const { checkout, earlier, untouched } = updateAt(step);
      const locks = [INDEX_LOCK, HEAD_LOCK, "ORIG_HEAD.lock"];

      const result = run(checkout, { earlier, ...heldForTwoSeconds(checkout, step, ...locks) });

      expect(result).toEqual(LATE_SUCCESS);
      expect(result.elapsedMs).toBeGreaterThanOrEqual(2000);
      expect(progress(checkout)).toEqual(updatedWithEdit(untouched.stashes));
    }
  );
});

describe("runHook — lock held past the limit", () => {
  it.each(PULL_LOCKS.filter((name) => name !== HEAD_LOCK))(
    "%s during the pull: changes nothing and says so",
    (name) => {
      const checkout = checkoutWithEdit("unrelated");
      const untouched = snapshot(checkout);

      const result = run(checkout, {
        commandMs: LOCKED_PULL_MS,
        before: atStep(PULL, () => checkout.lock(name)),
      });
      checkout.unlock(name);

      expectReportedLock(result.visible, checkout.work, name);
      expect(result.visible).toContain("Local edits are unchanged");
      expect(result.elapsedMs).toBeLessThan(PULL_LIMIT_MS);
      expect(snapshot(checkout)).toEqual(untouched);
      expect(run(checkout)).toEqual(QUIET_SUCCESS);
      expect(checkout.upToDate()).toBe(true);
    }
  );

  it.each([
    [COMMANDS.indexOf("stash", PULL), INDEX_LOCK],
    [COMMANDS.indexOf("update-ref"), HEAD_LOCK],
  ])("before command %i of an overlapping update (%s): changes nothing", (step, name) => {
    const { checkout, earlier, untouched } = updateAt(step);

    checkout.lock(name);
    const result = run(checkout, { earlier });
    checkout.unlock(name);

    expectReportedLock(result.visible, checkout.work, name);
    expect(snapshot(checkout)).toEqual(untouched);
  });

  // Git has moved the files by then. Taking them back could take a local edit with them, such as
  // this staged one, which already has the content that the update brings.
  it("branch lock during the pull: keeps every edit and says that the files are ahead", () => {
    const checkout = checkoutWithEdit("unrelated");
    const { head, stashes } = snapshot(checkout);
    const other = join(checkout.work, "other.txt");
    writeFileSync(other, UPSTREAM_CHANGE);
    git(checkout.work, "add", "other.txt");

    const result = run(checkout, { before: atStep(PULL, () => checkout.lock(HEAD_LOCK)) });
    checkout.unlock(HEAD_LOCK);

    expectReportedLock(result.visible, checkout.work, HEAD_LOCK);
    expectReportedAhead(result.visible);
    expect(result.elapsedMs).toBeLessThan(PULL_LIMIT_MS);
    expect(checkout.head()).toBe(head);
    expect(checkout.text()).toBe(EDITED_LOCALLY);
    expect(readFileSync(other, "utf8")).toBe(UPSTREAM_CHANGE);

    // The commands that the message names work even if a second update changed the same line.
    checkout.publish("other.txt", "SECOND CHANGE");
    const installed = result.visible.match(/`git merge --ff-only (\w+)`/)?.[1] ?? "";
    expectAgentAdvice(result.visible, `git merge --ff-only ${installed}`, "mcp__minsky__git_pull");
    git(checkout.work, "merge", "--ff-only", installed);
    git(checkout.work, ...UPDATE_COMMAND.split(" ").slice(1));
    expect(checkout.upToDate()).toBe(true);
    expect(readFileSync(other, "utf8")).toBe("SECOND CHANGE");
    expect(checkout.text()).toBe(EDITED_LOCALLY);
    expect(checkout.status()).toBe(UNSTAGED);
    expect(checkout.stashes()).toEqual(stashes);
  });

  it.each([
    ["is enough when nothing else changed", false],
    ["is refused and changes nothing when a second update changed the same file", true],
  ])("the pull that agents are told to run alone %s", (_name, secondUpdate) => {
    const checkout = checkoutWithEdit("unrelated");
    run(checkout, { before: atStep(PULL, () => checkout.lock(HEAD_LOCK)) });
    checkout.unlock(HEAD_LOCK);
    if (secondUpdate) checkout.publish("other.txt", "SECOND CHANGE");
    const before = snapshot(checkout);

    const pull = tryGit(checkout.work, UPDATE_COMMAND.split(" ").slice(1));

    expect(pull.exitCode === 0).toBe(!secondUpdate);
    expect(checkout.upToDate()).toBe(!secondUpdate);
    expect(checkout.text()).toBe(EDITED_LOCALLY);
    if (secondUpdate) expect(snapshot(checkout)).toEqual(before);
  });

  it("two locks during an overlapping update: says that the files are ahead", () => {
    const { checkout, earlier, untouched } = updateAt(COMMANDS.indexOf("update-ref"));
    const locks = [HEAD_LOCK, INDEX_LOCK];

    checkout.lock(...locks);
    const result = run(checkout, { earlier });
    checkout.unlock(...locks);

    const { work } = checkout;
    expectReportedLock(result.visible, work, HEAD_LOCK, hookCommand(work));
    expectReportedAhead(result.visible);
    expectReportedStaged(result.visible, work);
    expect(checkout.head()).toBe(untouched.head);
    expect(checkout.text()).toBe(EDITED_AND_UPDATED);

    expect(run(checkout)).toEqual(QUIET_SUCCESS);
    expect(progress(checkout)).toEqual(updatedWithEdit(untouched.stashes));
  });

  it("pull stopped between moving the files and the branch: does not call them unchanged", () => {
    const checkout = checkoutWithEdit("unrelated");

    const result = run(checkout, {
      before: atStep(PULL, () => checkout.lock(HEAD_LOCK)),
      after: (cmd) => (cmd[1] === "pull" ? { ...failedPull(""), timedOut: true } : undefined),
    });
    checkout.unlock(HEAD_LOCK);

    expect(existsSync(join(checkout.work, "added.txt"))).toBe(true);
    expect(checkout.upToDate()).toBe(false);
    expectReportedBehind(result.visible, checkout.work);
    expectReportedAhead(result.visible);
    expect(run(checkout)).toEqual(QUIET_SUCCESS);
    expect(checkout.upToDate()).toBe(true);
    expect(checkout.status()).toBe(UNSTAGED);
  });

  it("still reports in time when git is slow and the lock goes late", () => {
    const { checkout, earlier } = updateAt(COMMANDS.indexOf("stash", PULL));

    checkout.lock(INDEX_LOCK);
    const result = run(checkout, {
      earlier,
      commandMs: 1500,
      onPause: (elapsedMs) => {
        if (elapsedMs > 11_000 && existsSync(checkout.lockFile(INDEX_LOCK))) {
          checkout.unlock(INDEX_LOCK);
        }
      },
    });

    expectReportedBehind(result.visible, checkout.work, hookCommand(checkout.work));
    expect(result.visible).toContain(STOPPED);
    expectReportedAhead(result.visible);
    expect(result.elapsedMs).toBeGreaterThan(PULL_LIMIT_MS);
    expect(result.elapsedMs).toBeLessThan(HOOK_LIMIT_MS + 100);
    expect(checkout.editInTree()).toBe(true);
    expect(run(checkout)).toEqual(QUIET_SUCCESS);
    expect(checkout.upToDate()).toBe(true);
    expect(checkout.text()).toBe(EDITED_AND_UPDATED);
  });
});

describe("runHook — another process updates the checkout meanwhile", () => {
  const isPull = (cmd: string[]) => cmd[1] === "pull";

  it("pulls again when another fetch moved the remote ref", () => {
    const checkout = checkoutWithEdit("unrelated");
    // From the recorded run of 2026-08-19, ids shortened.
    const lost = "error: cannot lock ref 'refs/remotes/origin/main': is at 3642 but expected d905";
    let pulls = 0;

    const result = run(checkout, {
      after: (cmd) => (isPull(cmd) && pulls++ === 0 ? failedPull(lost) : undefined),
    });

    expect(result).toEqual(LATE_SUCCESS);
    expect(pulls).toBe(2);
  });

  it("does not take the first update for a local edit when a second one arrives", () => {
    const checkout = checkoutWithEdit("unrelated");
    let published = false;

    const result = run(checkout, {
      before: atStep(PULL, () => checkout.lock(HEAD_LOCK)),
      onPause: () => {
        if (published) return;
        published = true;
        checkout.publish("other.txt", "SECOND CHANGE");
        checkout.unlock(HEAD_LOCK);
      },
    });

    // The branch ends up where the files are, and the next pull brings the second update.
    expect(result).toEqual(LATE_SUCCESS);
    expect(checkout.status()).toBe(UNSTAGED);
    expect(run(checkout)).toEqual(QUIET_SUCCESS);
    expect(checkout.upToDate()).toBe(true);
    expect(readFileSync(join(checkout.work, "other.txt"), "utf8")).toBe("SECOND CHANGE");
    expect(checkout.text()).toBe(EDITED_LOCALLY);
    expect(checkout.status()).toBe(UNSTAGED);
  });

  it("updates the files again when someone restores them while the branch is locked", () => {
    const checkout = checkoutWithEdit("unrelated");
    let restored = false;

    const result = run(checkout, {
      before: atStep(PULL, () => checkout.lock(HEAD_LOCK)),
      onPause: () => {
        if (restored) return;
        restored = true;
        git(checkout.work, "read-tree", "-m", "-u", "origin/main", "HEAD");
        expect(checkout.status()).toBe(UNSTAGED);
        checkout.unlock(HEAD_LOCK);
      },
    });

    expect(result).toEqual(LATE_SUCCESS);
    expect(checkout.upToDate()).toBe(true);
    expect(readFileSync(join(checkout.work, "other.txt"), "utf8")).toBe(UPSTREAM_CHANGE);
    expect(checkout.text()).toBe(EDITED_LOCALLY);
    expect(checkout.status()).toBe(UNSTAGED);
  });

  it("says so when this pull failed but another run made the update", () => {
    const checkout = checkoutWithEdit("unrelated");
    const reason = "fatal: unable to access the remote";

    const result = run(checkout, {
      before: atStep(PULL, () => expect(run(checkout)).toEqual(QUIET_SUCCESS)),
      after: (cmd) => (isPull(cmd) ? failedPull(reason) : undefined),
    });

    expect(checkout.upToDate()).toBe(true);
    expectReportedUnfinished(result.visible, reason);
  });

  it("does not move the branch when someone commits while it is locked", () => {
    const checkout = checkoutWithEdit("unrelated");
    let theirs = "";

    const result = run(checkout, {
      before: atStep(PULL, () => checkout.lock(HEAD_LOCK)),
      onPause: () => {
        if (theirs) return;
        checkout.unlock(HEAD_LOCK);
        theirs = commitMeanwhile(checkout);
      },
    });

    expectReportedBehind(result.visible, checkout.work);
    expectReportedAhead(result.visible);
    expect(checkout.head()).toBe(theirs);
    expect(checkout.text()).toBe(EDITED_LOCALLY);
  });
});

// Another fetch in the same checkout writes FETCH_HEAD while the pull is reading it (mt#5851).
describe("runHook — FETCH_HEAD written by another fetch", () => {
  /**
   * Has git itself append `line` to FETCH_HEAD during the first fetch that moves origin/main, as a
   * second fetch would.
   */
  function disturbNextFetch({ work }: Checkout, line: string) {
    const script = [
      "#!/bin/sh",
      '[ "$1" = committed ] && grep -q refs/remotes/origin/main && [ ! -e .git/disturbed ] || exit 0',
      ": > .git/disturbed",
      `printf '%s\\n' "${line}" >> .git/FETCH_HEAD`,
    ].join("\n");
    writeFileSync(join(work, ".git/hooks/reference-transaction"), script, { mode: 0o755 });
  }

  const CLOBBERED = [
    ["Cannot fast-forward to multiple branches", "$(git rev-parse HEAD)\t\tbranch 'other'"],
    ["not something we can merge in", "half a line"],
  ] as const;

  it.each(CLOBBERED)("tries again after '%s' and updates", (message, line) => {
    const checkout = checkoutWithEdit("unrelated");
    disturbNextFetch(checkout, line);
    let first = "";

    const result = run(checkout, {
      after: (cmd, answer) => {
        if (cmd[1] === "pull") first = answer.stderr;
      },
    });

    expect(first).toContain(message);
    expect(result).toEqual(LATE_SUCCESS);
    expect(checkout.upToDate()).toBe(true);
    expect(checkout.text()).toBe(EDITED_LOCALLY);
    expect(checkout.status()).toBe(UNSTAGED);
  });

  it("finishes an update that overlaps an edit on the second attempt", () => {
    const checkout = checkoutWithEdit("overlapping");
    const stashes = checkout.stashes();
    disturbNextFetch(checkout, CLOBBERED[0][1]);

    expect(run(checkout)).toEqual(LATE_SUCCESS);
    expect(progress(checkout)).toEqual(updatedWithEdit(stashes));
  });

  // Git's two messages, as it prints them.
  it.each([
    "fatal: Cannot fast-forward to multiple branches.",
    "fatal: not something we can merge in .git/FETCH_HEAD: half a line",
  ])("reports '%s' if every attempt fails, within the limit", (stderr) => {
    let attempts = 0;
    const exec = (cmd: string[]): ExecResult => {
      if (cmd[1] === "rev-parse") return { ...OK, stdout: cmd[2] === "HEAD" ? SHA_A : SHA_B };
      if (cmd[1] !== "pull" && cmd[1] !== "merge") return OK;
      attempts++;
      return failedPull(stderr);
    };

    const result = runOnFakeClock(exec, PROJECT, { commandMs: 500 });

    expect(attempts).toBeGreaterThan(2);
    expect(result.elapsedMs).toBeLessThan(HOOK_LIMIT_MS);
    expectReportedBehind(result.visible, PROJECT);
    expect(result.visible).toContain(stderr);
  });
});

describe("runHook — git's post-merge hook outlasts the limit", () => {
  const stopped = (result: ExecResult) => ({ ...result, exitCode: 1, timedOut: true });

  it.each([
    ["pull", "unrelated"],
    ["hook", "overlapping"],
  ] as const)(
    "during git %s: says that the update is in but may be unfinished",
    (name, upstream) => {
      const checkout = checkoutWithEdit(upstream);

      const result = run(checkout, {
        after: (cmd, answer) => (cmd[1] === name ? stopped(answer) : undefined),
      });

      expect(checkout.upToDate()).toBe(true);
      expect(checkout.editInTree()).toBe(true);
      expectReportedUnfinished(result.visible, STOPPED);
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
    expectAgentAdvice(result.visible, `git stash apply ${recent}`, "the git guard refuses it");
    for (const sha of old) expect(result.visible).not.toContain(sha);
    expect(checkout.stashes()).toEqual([recent, ...old]);
    expect(checkout.upToDate()).toBe(true);
  });
});

/** Runs the hook file itself, on the real clock. */
async function runScript(checkout: Checkout) {
  const hook = Bun.spawn(["bun", join(import.meta.dir, "post-merge-pull.ts")], {
    env: { ...gitEnv(NOW), CLAUDE_PROJECT_DIR: checkout.work },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(hook.stdout).text(),
    new Response(hook.stderr).text(),
    hook.exited,
  ]);
  return { exitCode, stdout, stderr };
}

/** This run waits for two real seconds, so it starts first and waits while other tests run. */
let lockedRun: { checkout: Checkout; result: ReturnType<typeof runScript> };
beforeAll(() => {
  const checkout = checkoutWithEdit("unrelated");
  checkout.lock(INDEX_LOCK);
  Bun.spawn(["sh", "-c", `sleep 2; rm '${checkout.lockFile(INDEX_LOCK)}'`]);
  lockedRun = { checkout, result: runScript(checkout) };
});

describe("post-merge-pull.ts as its own process", () => {
  it("prints one JSON object when an edit blocks the update", async () => {
    const checkout = checkoutWithEdit("conflicting");

    const result = await runScript(checkout);

    expect(result.exitCode).toBe(0);
    expect(visibleMessage(result.stdout)).toContain(EDITED);
    expect(checkout.text()).toBe(EDITED_LOCALLY);
  });

  it("waits out a lock that another process holds for two seconds", async () => {
    const { checkout, result } = lockedRun;

    expect(await result).toEqual({ exitCode: 0, stdout: "", stderr: "" });

    expect(checkout.upToDate()).toBe(true);
    expect(checkout.text()).toBe(EDITED_LOCALLY);
  });
});
