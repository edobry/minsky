/**
 * Process-level tests for the Claude refresh helper's halted-state handling.
 *
 * Every edge is injected: an isolated HOME in a temporary directory, a fake
 * Claude client (no network, no account), a fixed login lookup and a short
 * usage deadline passed through the imported entry point. Nothing reads the
 * operator's real state, account or client.
 */
/* eslint-disable custom/no-real-fs-in-tests -- this suite IS the filesystem boundary: the
   helper under test is a separate process whose behavior is the private files it writes
   under an isolated HOME (ledger, diagnostic log, lock, fake client). Each test gets its
   own HOME under one mkdtemp directory, which is removed at the end; nothing outside that
   directory is read or written. */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  REFRESH_DEADLINES,
  REFRESH_TICK_WATCHDOG_MS,
  REFRESH_USAGE_ENV,
  demandInterval,
} from "../packages/domain/src/capacity/claude-refresh";
import { CLAUDE_PLAN_FILE, claudePlanFor } from "../packages/domain/src/capacity/claude-plan";
import {
  EXPIRED,
  SIGNALLED,
  VERSION_WAIT,
  checkerSnippet,
  finished,
  type Run,
  type RunOptions,
} from "../src/utils/test-utils/refresh-checker-timers";
import { PRIVATE, refreshClientProgram, usageCache } from "../src/utils/test-utils/refresh-client";
import { clockShiftSource } from "../tests/clock-shift";

const REQUIRES_DIAGNOSIS = "requires-diagnosis";
const UNEXPECTED = "unexpected-command" as const;
const INCOMPLETE = "incomplete";
const TOOL = resolve(import.meta.dir, "refresh-claude-usage.ts");
const BUILT_FILE = "checker.js";
const FAKE_FILE = "fake-claude";
const ACCOUNT = "abcdabcd-0000-4000-8000-00000000ffff";

// The checker compares times this file writes with times that it and the fake client read, so all
// three need one clock. A process started here does not load the preload, and the fake client gets
// no variable from the checker, so the shift is written into the source each of them runs first.
const SHIFT_CLOCK = clockShiftSource();
// How a child loads the checker from its source file. The import is dynamic so that the shift is
// already installed when the checker's modules are evaluated.
const LOAD_SOURCE = `const { runRefresh } = await import(${JSON.stringify(TOOL)});`;

let root: string;
let state: string;
let ledgerPath: string;
let diagPath: string;

/** Make `home` the HOME that every helper below reads, writes and runs the checker in. */
function useHome(home: string) {
  root = home;
  state = join(root, ".local/state/minsky/conductor");
  ledgerPath = join(state, "claude-refresh.json");
  diagPath = join(state, "claude-refresh-diagnostic.json");
}

function writePrivate(path: string, data: string) {
  if (existsSync(path)) rmSync(path);
  writeFileSync(path, data, { mode: 0o600 });
}
function seedCache(ageMs: number) {
  writePrivate(join(root, ".claude.json"), usageCache(ACCOUNT, ageMs));
}
function setMode(mode: string) {
  writeFileSync(join(root, "mode"), `${mode}\n`);
}
/** Whether a process still answers. One that was killed does until the system clears it away. */
function answers(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    // intentional-swallow: "no such process" is what the caller waits for.
    return false;
  }
}
function launches(): number {
  const path = join(root, "launches");
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).length : 0;
}
function ledger(): Record<string, unknown> {
  return JSON.parse(readFileSync(ledgerPath, "utf8"));
}
function editLedger(over: Record<string, unknown>) {
  writePrivate(ledgerPath, JSON.stringify({ ...ledger(), ...over }));
}

// The child that runs the imported entry point with an isolated HOME and an
// injected login lookup and deadline. CAPACITY_OPS is set only for ticks.
function checker(args: string[], opts: RunOptions) {
  // The built checker is imported as bytes. For a file, Bun lists every parent directory,
  // and TMPDIR can hold tens of thousands of entries.
  const load = opts.productionLimits
    ? LOAD_SOURCE
    : `const built = readFileSync(${JSON.stringify(join(dirname(root), BUILT_FILE))});
const { runRefresh } = await import(
  URL.createObjectURL(new Blob([built], { type: "text/javascript" }))
);`;
  const limits = opts.productionLimits
    ? ""
    : `, {
  usageMs: ${opts.usageMs ?? 10_000},
  exitGraceMs: ${opts.exitGraceMs ?? 0},
  requestMs: ${opts.requestMs},
}`;
  const snippet = checkerSnippet(SHIFT_CLOCK + load, limits, opts);
  return {
    command: [process.execPath, "--no-env-file", "-e", snippet, JSON.stringify(args)],
    spawn: {
      env: {
        HOME: root,
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        ...(opts.ops ? { CAPACITY_OPS: "1" } : {}),
        ...opts.env,
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    } as const,
  };
}
/** Run the checker in the current HOME and wait for it. */
function run(args: string[], opts: RunOptions = {}): Run {
  const { command, spawn } = checker(args, opts);
  const result = Bun.spawnSync(command, spawn);
  return finished(result.exitCode, result.stdout.toString(), result.stderr.toString());
}
/** Start the checker in the current HOME; it keeps that HOME when the current one changes. */
async function start(args: string[], opts: RunOptions = {}): Promise<Run> {
  const { command, spawn } = checker(args, opts);
  const child = Bun.spawn(command, spawn);
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return finished(await child.exited, out, err);
}
/** Start the checker, kill it once its `client`th client runs, then end that client. */
async function killMidway(args: string[], client: number) {
  const from = launches();
  const { command, spawn } = checker(args, { ops: true, usageMs: 60_000 });
  const child = Bun.spawn(command, spawn);
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && !(launches() >= from + client && "clientPid" in ledger())) {
    await Bun.sleep(50);
  }
  const pid = ledger().clientPid as number;
  expect(typeof pid).toBe("number");
  child.kill("SIGKILL");
  await child.exited;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // intentional-swallow: the client may already have exited with its parent.
  }
  // Its parent is gone, so the system's first process has to clear the client away. Until then
  // it still answers, and the checker rightly calls it busy.
  const gone = Date.now() + 10_000;
  while (Date.now() < gone && answers(pid)) await Bun.sleep(50);
  expect(answers(pid)).toBe(false);
}
function pinArgs(): string[] {
  const ops = JSON.parse(readFileSync(join(state, "ops.json"), "utf8"));
  return ops.pin;
}

// Everything this file creates is under one directory. Beside the HOMEs it holds what they
// share and no test writes: the fake client, which the ledger pins by device, inode, size and
// mtime; the checker, built from its current source so that each child loads one file; and a
// HOME as one real `--enable` left it, which no test runs in.
let base: string | undefined;
let enabledHome: string | undefined;

function newHome(): string {
  if (base === undefined) {
    base = mkdtempSync(join(tmpdir(), "claude-refresh-test-"));
    writeFileSync(join(base, FAKE_FILE), refreshClientProgram(process.execPath, SHIFT_CLOCK), {
      mode: 0o700,
    });
    const built = Bun.spawnSync(
      [process.execPath, "build", TOOL, "--target=bun", `--outfile=${join(base, BUILT_FILE)}`],
      { stdout: "ignore", stderr: "pipe", timeout: 30_000 }
    );
    if (built.exitCode !== 0) throw new Error(`checker build failed: ${built.stderr}`);
  }
  return mkdtempSync(join(base, "home-"));
}
/** Enter a new HOME that Ops has enrolled and where the checker has never run. */
function enterEnrolledHome() {
  useHome(newHome());
  mkdirSync(state, { recursive: true, mode: 0o700 });
  for (const dir of [
    join(root, ".local"),
    join(root, ".local/state"),
    join(root, ".local/state/minsky"),
    state,
  ]) {
    chmodSync(dir, 0o700);
  }
  mkdirSync(join(root, ".claude/projects"), { recursive: true, mode: 0o700 });
  const bin = join(dirname(root), FAKE_FILE);
  const stat = statSync(bin);
  const pin = [
    bin,
    [stat.dev, stat.ino, stat.size, Math.floor(stat.mtimeMs / 1000)].join("-"),
    "2.1.353",
  ];
  writePrivate(join(state, "ops.json"), JSON.stringify({ enabled: true, pin }));
  seedCache(4000 * 1000);
  setMode("normal");
}
/** Enter a new HOME holding a copy of exactly what one real `--enable` left. */
function enterEnabledHome() {
  if (enabledHome === undefined) {
    enterEnrolledHome();
    const enabled = run(["--enable"]);
    if (enabled.code !== 0) throw new Error(`fixture enable failed: ${enabled.out}`);
    enabledHome = root;
  }
  useHome(newHome());
  cpSync(enabledHome, root, { recursive: true });
  // The checker refuses state that is not private, so the copy takes the original's modes.
  for (const name of readdirSync(enabledHome, { recursive: true, encoding: "utf8" })) {
    chmodSync(join(root, name), statSync(join(enabledHome, name)).mode & 0o777);
  }
}

// Runs whose client waits. Each has a HOME of its own and is started before the first test, so
// these waits overlap the other tests instead of adding up, and nothing depends on which test runs
// first.
interface Ahead {
  arrange: () => Promise<Run>;
  begun?: { home: string; result: Promise<Run> };
}
const aheads: Ahead[] = [];
/**
 * Register a run to start early. `arrange` prepares its HOME and starts the checker. The
 * returned function enters that HOME and waits for the run, so a test asserts on it as usual.
 */
function ahead(arrange: () => Promise<Run>): () => Promise<Run> {
  const entry: Ahead = { arrange };
  aheads.push(entry);
  return () => {
    if (entry.begun === undefined) throw new Error("the run was not started");
    rmSync(root, { recursive: true, force: true });
    useHome(entry.begun.home);
    return entry.begun.result;
  };
}
function beginAheads() {
  for (const entry of aheads) {
    if (entry.begun !== undefined) continue;
    enterEnabledHome();
    const result = (async () => entry.arrange())();
    // A failure belongs to the test that awaits this run, not to the one that started it.
    result.catch(() => {});
    entry.begun = { home: root, result };
  }
}

beforeEach(() => {
  beginAheads();
  enterEnabledHome();
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});
afterAll(async () => {
  // A filtered run leaves some of these unread; let their processes end before the cleanup.
  await Promise.allSettled(aheads.map((entry) => entry.begun?.result));
  if (base !== undefined) rmSync(base, { recursive: true, force: true });
});

/** The 21 December shape: halted, but the ledger's last outcome was a success. */
function haltedAfterSuccess() {
  editLedger({
    halted: UNEXPECTED,
    outcome: "refreshed",
    gate: "none",
    attempts: [Date.now() - 60 * 60_000],
    observedAt: Date.now() - 4000 * 1000,
  });
}
function noLeaks(text: string) {
  expect(text).not.toContain(PRIVATE);
  expect(text).not.toContain(ACCOUNT);
  expect(text).not.toContain(root);
  // The pinned client is outside this test's HOME, so its directory is checked as well.
  expect(text).not.toContain(dirname(root));
}

describe("enabling", () => {
  test("--enable from an empty state writes an enabled ledger and starts no client", () => {
    enterEnrolledHome();
    expect(existsSync(ledgerPath)).toBe(false);
    const enabled = run(["--enable"], { productionLimits: true });
    expect(enabled.code).toBe(0);
    expect(enabled.json).toMatchObject({ checks: "enabled", outcome: "enabled" });
    const config = JSON.parse(readFileSync(join(root, ".claude.json"), "utf8"));
    const fetched = config.cachedUsageUtilization.fetchedAtMs;
    expect(ledger()).toMatchObject({
      enabled: true,
      halted: null,
      pin: pinArgs(),
      account: ACCOUNT,
      attempts: [fetched],
      observedAt: fetched,
    });
    expect(launches()).toBe(0);
    noLeaks(enabled.out);
  });
});

describe("halted after an earlier success", () => {
  test("status reports stopped checks and the earlier outcome only as priorOutcome", () => {
    haltedAfterSuccess();
    const status = run(["--status"]);
    expect(status.code).toBe(0);
    expect(status.json).toMatchObject({
      checks: "stopped",
      halted: UNEXPECTED,
      priorOutcome: "refreshed",
      rearm: REQUIRES_DIAGNOSIS,
    });
    expect(status.json).not.toHaveProperty("outcome");
    expect(status.json).not.toHaveProperty("lastFailure");
    noLeaks(status.out);
  });

  test("an Ops tick fails without launching, so stopped checks are reported each tick", () => {
    haltedAfterSuccess();
    const before = readFileSync(ledgerPath, "utf8");
    const tick = run(["--tick", ...pinArgs()], { ops: true });
    expect(tick.code).toBe(1);
    expect(launches()).toBe(0);
    expect(readFileSync(ledgerPath, "utf8")).toBe(before);
    // Disabled is a choice, not a failure: the tick stays quiet.
    editLedger({ enabled: false });
    expect(run(["--tick", ...pinArgs()], { ops: true }).code).toBe(0);
  });

  test("rearm refuses without a verified diagnosis and leaves the halt in place", () => {
    haltedAfterSuccess();
    const rearm = run(["--rearm"]);
    expect(rearm.code).toBe(1);
    expect(rearm.json).toMatchObject({ result: REQUIRES_DIAGNOSIS });
    expect(ledger()).toMatchObject({ halted: UNEXPECTED });
    expect(launches()).toBe(0);
  });
});

describe("a scheduled check records why it stopped", () => {
  test("nonzero model activity halts and is recorded by category", () => {
    editLedger({ attempts: [], observedAt: 0 });
    setMode("model");
    const tick = run(["--tick", ...pinArgs()], { ops: true });
    expect(tick.code).toBe(1);
    expect(ledger()).toMatchObject({ halted: UNEXPECTED });
    const status = run(["--status"]);
    expect(status.json).toMatchObject({
      checks: "stopped",
      lastFailure: {
        source: "check",
        termination: "exit-0",
        output: "activity",
        fields: ["num_turns"],
        cache: "advanced",
      },
    });
    noLeaks(status.out + readFileSync(diagPath, "utf8"));
  });
});

describe("--diagnose: one budgeted check while halted with unexpected-command", () => {
  test.each([
    ["nonzero", { termination: "exit-nonzero", output: "local" }],
    ["invalid", { termination: "exit-0", output: "not-json" }],
    ["model", { termination: "exit-0", output: "activity", fields: ["num_turns"] }],
    ["drift", { termination: "exit-0", output: "schema", fields: ["local_command"] }],
  ] as const)("%s output is distinguished and the check stays halted", (mode, expected) => {
    haltedAfterSuccess();
    setMode(mode);
    const result = run(["--diagnose"]);
    expect(result.code).toBe(1);
    expect(result.json).toMatchObject({ result: "diagnosed", verified: false, ...expected });
    expect(ledger()).toMatchObject({ halted: UNEXPECTED, outcome: "refreshed" });
    expect(launches()).toBe(2);
    expect(run(["--rearm"]).code).toBe(1);
    noLeaks(result.out + readFileSync(diagPath, "utf8"));
  });

  const pastDeadline = ahead(() => {
    haltedAfterSuccess();
    setMode("hang");
    return start(["--diagnose"], { usageMs: 500, exitGraceMs: 2_000 });
  });
  test("a client past its deadline is a timeout, not a success, even if nothing else happened", async () => {
    const result = await pastDeadline();
    expect(result.json).toMatchObject({
      result: "diagnosed",
      termination: "timeout",
      verified: false,
    });
    expect(ledger()).toMatchObject({ halted: UNEXPECTED });
    expect(ledger()).not.toHaveProperty("clientPid");
  });

  test("a verified zero-turn diagnosis permits rearm; a same-owner reading then advances", () => {
    haltedAfterSuccess();
    const before = Date.now();
    const diagnosis = run(["--diagnose"]);
    expect(diagnosis.code).toBe(0);
    expect(diagnosis.json).toMatchObject({
      result: "diagnosed",
      termination: "exit-0",
      output: "local",
      verified: true,
      halted: UNEXPECTED,
    });
    // Verified is not resumed: the halt stays until the explicit rearm.
    expect(ledger()).toMatchObject({ halted: UNEXPECTED });
    expect(run(["--status"]).json).toMatchObject({ checks: "stopped", rearm: "allowed" });
    expect(run(["--rearm"]).code).toBe(0);
    expect(ledger()).toMatchObject({ halted: null });
    expect(run(["--status"]).json).toMatchObject({ checks: "enabled" });
    // Synthetic only: age the fixture by 10 minutes instead of sleeping, shifting the
    // whole attempt history (count and order kept) rather than replacing it.
    const history = (ledger().attempts as number[]).map((t) => t - 10 * 60_000);
    seedCache(10 * 60_000);
    editLedger({ attempts: history, observedAt: Math.min(...history) });
    const request = run(["--request"]);
    expect(request.json).toMatchObject({ result: "refreshed", outcome: "refreshed" });
    const after = ledger().attempts as number[];
    expect(after.slice(0, history.length)).toEqual(history);
    expect(after).toHaveLength(history.length + 1);
    expect(Number(ledger().observedAt)).toBeGreaterThanOrEqual(before);
  });

  // Hourly diagnoses, the newest an hour old, in both the log and the ledger.
  function seedDiagnoses(count: number) {
    const now = Date.now();
    const records = Array.from({ length: count }, (_, i) => ({
      at: now - (count - i) * 3_600_000,
      source: "diagnosis",
      termination: "exit-0",
      output: "activity",
      fields: ["num_turns"],
      cache: "unchanged",
    }));
    writePrivate(diagPath, JSON.stringify({ records }));
    editLedger({ attempts: records.map((r) => r.at) });
  }

  test("spacing and the per-day diagnosis limit are enforced before any launch", () => {
    haltedAfterSuccess();
    setMode("model");
    expect(run(["--diagnose"]).json).toMatchObject({ result: "diagnosed" });
    const again = run(["--diagnose"]);
    expect(again.code).toBe(1);
    expect(again.json).toMatchObject({ result: "waiting", reason: "spacing" });
    expect(launches()).toBe(2);
    seedDiagnoses(8);
    const limited = run(["--diagnose"]);
    expect(limited.json).toMatchObject({ result: "waiting", reason: "diagnosis-limit" });
    expect(launches()).toBe(2);
  });

  // A literal count on each side of the limit: the fourth and the eighth run, a ninth does not.
  test.each([3, 7])("after %i diagnoses in a day, one more reaches the client", (count) => {
    haltedAfterSuccess();
    setMode("model");
    seedDiagnoses(count);
    expect(run(["--diagnose"]).json).toMatchObject({ result: "diagnosed" });
    expect(launches()).toBe(2);
  });

  test("any other halt or a running ledger is refused without a launch", () => {
    for (const over of [{ halted: "auth" }, { halted: null }]) {
      haltedAfterSuccess();
      editLedger(over);
      const result = run(["--diagnose"]);
      expect(result.code).toBe(1);
      expect(result.json).toMatchObject({ result: "refused" });
    }
    expect(launches()).toBe(0);
  });

  test("a changed client pin halts as client-changed before any launch", () => {
    haltedAfterSuccess();
    const ops = JSON.parse(readFileSync(join(state, "ops.json"), "utf8"));
    ops.pin[1] = "1-2-3-4";
    writePrivate(join(state, "ops.json"), JSON.stringify(ops));
    const result = run(["--diagnose"]);
    expect(result.json).toMatchObject({ result: "halted", reason: "client-changed" });
    expect(launches()).toBe(0);
  });
});

// The deadlines of the cases below. How long the fake client takes to start and print depends on
// the machine, so where a case needs the output before a deadline, the deadline passes on an event
// (`usageEnds`, `graceEnds`) and these numbers only tell the two deadlines apart.
const WIDE_USAGE_MS = 6_000;
const EXIT_GRACE_MS = 7_000;

// A stand-in for the prior first-output cutoff: the client's first output arrives after it.
const FIRST_OUTPUT_DELAY_MS = 1_500;
// For a client that never prints: any deadline passes before its output, on any machine.
const NARROW_USAGE_MS = 500;

function delayedOutput(env?: RunOptions["env"]) {
  editLedger({ attempts: [], observedAt: 0 });
  setMode(`delay:${FIRST_OUTPUT_DELAY_MS}`);
  return start(["--tick", ...pinArgs()], {
    ops: true,
    usageMs: WIDE_USAGE_MS,
    usageEnds: "never",
    exitGraceMs: EXIT_GRACE_MS,
    ...(env ? { env } : {}),
  });
}

function silentClient(prior?: { failures: number; timeouts: number }) {
  editLedger({ attempts: [], observedAt: 0, ...prior });
  setMode("hang");
  return start(["--tick", ...pinArgs()], {
    ops: true,
    usageMs: NARROW_USAGE_MS,
    exitGraceMs: EXIT_GRACE_MS,
  });
}

function afterOutput(graceEnds?: RunOptions["graceEnds"]): RunOptions {
  return {
    usageMs: WIDE_USAGE_MS,
    usageEnds: "after-output",
    ...(graceEnds ? { exitGraceMs: EXIT_GRACE_MS, graceEnds } : {}),
  };
}

function lingeringClient(graceEnds?: RunOptions["graceEnds"]) {
  editLedger({ attempts: [], observedAt: 0 });
  setMode("linger");
  return start(["--tick", ...pinArgs()], { ops: true, ...afterOutput(graceEnds) });
}

describe("a client that is slow to produce its first output", () => {
  const outputInsideDeadline = ahead(() => delayedOutput());
  test("output after a narrow cutoff but inside the usage deadline refreshes", async () => {
    const tick = await outputInsideDeadline();
    expect(tick.code).toBe(0);
    expect(ledger()).toMatchObject({ halted: null, outcome: "refreshed" });
  });

  const outputPastDeadline = ahead(() => silentClient());
  test("no output by the usage deadline is a failed check, not a stopped checker", async () => {
    const tick = await outputPastDeadline();
    expect(tick.code).toBe(0);
    expect(ledger()).toMatchObject({
      halted: null,
      outcome: "unchanged",
      failures: 1,
      timeouts: 1,
    });
    expect(ledger()).not.toHaveProperty("clientPid");
    // Recorded for a later look, though nothing is stopped.
    expect(JSON.parse(readFileSync(diagPath, "utf8"))).toMatchObject({
      records: [{ source: "check", termination: "timeout", output: "empty", cache: "unchanged" }],
    });
    // The normal backoff applies: the next tick starts no client.
    const before = launches();
    expect(run(["--tick", ...pinArgs()], { ops: true }).code).toBe(0);
    expect(launches()).toBe(before);
    expect(ledger()).toMatchObject({ halted: null, timeouts: 1 });
  });

  const thirdSilentTimeout = ahead(() => silentClient({ failures: 2, timeouts: 2 }));
  test("the third such timeout in a row stops the checker until a diagnosis", async () => {
    const tick = await thirdSilentTimeout();
    expect(tick.code).toBe(1);
    expect(ledger()).toMatchObject({ halted: UNEXPECTED });
    expect(run(["--status"]).json).toMatchObject({
      lastFailure: { source: "check", termination: "timeout", output: "empty" },
      rearm: REQUIRES_DIAGNOSIS,
    });
  });

  // The deadline passes when the checker has the result. The client still runs, with no grace.
  const timeoutWithOutput = ahead(() => lingeringClient());
  test("a timeout after any output stops the checker at once", async () => {
    const tick = await timeoutWithOutput();
    expect(tick.code).toBe(1);
    expect(ledger()).toMatchObject({ halted: UNEXPECTED });
    expect(ledger()).not.toHaveProperty("timeouts");
    expect(run(["--status"]).json).toMatchObject({
      lastFailure: { source: "check", termination: "timeout" },
      rearm: REQUIRES_DIAGNOSIS,
    });
  });

  // The sign-in check has the production deadline: no run can inject another one.
  const slowSignIn = (failures: number, args: string[], mode = "auth-hang") => {
    editLedger({ attempts: [], observedAt: 0, failures });
    setMode(mode);
    return start(args, { ops: args[0] === "--tick" });
  };
  const signInPastDeadline = ahead(() => slowSignIn(0, ["--tick", ...pinArgs()]));
  test("a sign-in check past its deadline is a failed check, and usage is not asked for", async () => {
    const tick = await signInPastDeadline();
    expect(tick.code).toBe(0);
    expect(ledger()).toMatchObject({ halted: null, outcome: "unchanged", failures: 1 });
    expect(ledger()).not.toHaveProperty("clientPid");
    // That row counts usage commands, and its third entry stops the checker.
    expect(ledger()).not.toHaveProperty("timeouts");
    expect(launches()).toBe(1);
    // The cause can be read later.
    expect(JSON.parse(readFileSync(diagPath, "utf8"))).toMatchObject({
      records: [{ source: "check", termination: "timeout", output: "empty" }],
    });
    // The backoff holds the next tick back. After it, a normal answer refreshes.
    setMode("normal");
    expect(run(["--tick", ...pinArgs()], { ops: true }).code).toBe(0);
    expect(launches()).toBe(1);
    editLedger({ attempts: [], observedAt: 0 });
    expect(run(["--tick", ...pinArgs()], { ops: true }).code).toBe(0);
    expect(ledger()).toMatchObject({ halted: null, outcome: "refreshed", failures: 0 });
  });

  const signInPastDeadlineAgain = ahead(() => slowSignIn(10, ["--request"]));
  test("however many sign-in checks time out, they only space out to an hour", async () => {
    const request = await signInPastDeadlineAgain();
    expect(request.code).toBe(0);
    const [attempt] = ledger().attempts as number[];
    expect(request.json).toMatchObject({
      result: "unchanged",
      reason: "timeout",
      outcome: "unchanged",
      earliestAt: (attempt as number) + 3_600_000,
    });
    expect(ledger()).toMatchObject({ halted: null, failures: 10 });
  });

  const signedOutThenHung = ahead(() => slowSignIn(0, ["--tick", ...pinArgs()], "signout-hang"));
  test("a client that says it is signed out and then hangs has answered", async () => {
    expect((await signedOutThenHung()).code).toBe(1);
    expect(ledger()).toMatchObject({ halted: "auth" });
  });

  test.each(["signout", "auth-text"])("an answer that is no sign-in still stops: %s", (mode) => {
    editLedger({ attempts: [], observedAt: 0 });
    setMode(mode);
    expect(run(["--tick", ...pinArgs()], { ops: true }).code).toBe(1);
    expect(ledger()).toMatchObject({ halted: "auth" });
    expect(launches()).toBe(1);
  });

  test("an attested answer ends the row of silent timeouts", () => {
    editLedger({ attempts: [], observedAt: 0, failures: 1, timeouts: 1 });
    const tick = run(["--tick", ...pinArgs()], { ops: true });
    expect(tick.code).toBe(0);
    expect(ledger()).toMatchObject({ halted: null, outcome: "refreshed", failures: 0 });
    expect(ledger()).not.toHaveProperty("timeouts");
  });
});

function timers(file = "timers"): number[] {
  const path = join(root, file);
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map(Number) : [];
}
function freshTick(opts: RunOptions) {
  editLedger({ attempts: [], observedAt: 0 });
  rmSync(join(root, "timers"), { force: true });
  return run(["--tick", ...pinArgs()], { ops: true, ...opts });
}

describe("the usage deadline at the command boundary", () => {
  test("with nothing injected, a scheduled tick waits the production deadline, not 15 s", () => {
    const tick = freshTick({ productionLimits: true });
    expect(tick.code).toBe(0);
    expect(ledger()).toMatchObject({ halted: null, outcome: "refreshed" });
    // Two client commands: the sign-in preflight, then usage.
    expect(timers()).toEqual([REFRESH_DEADLINES.authMs, REFRESH_DEADLINES.usageMs]);
    expect(timers()).not.toContain(15_000);
    expect(REFRESH_DEADLINES.usageMs).toBe(27_000);
  });

  test("Ops's per-tick wait from its claim is the one the usage command uses", () => {
    const tick = freshTick({ productionLimits: true, env: { [REFRESH_USAGE_ENV]: "20000" } });
    expect(tick.code).toBe(0);
    expect(timers()).toEqual([REFRESH_DEADLINES.authMs, 20_000]);
  });

  test("the environment can never lengthen the wait past the production deadline", () => {
    const tick = freshTick({ productionLimits: true, env: { [REFRESH_USAGE_ENV]: "600000" } });
    expect(tick.code).toBe(0);
    expect(timers()).toEqual([REFRESH_DEADLINES.authMs, REFRESH_DEADLINES.usageMs]);
  });

  for (const bad of ["", "abc", "0", "14999", "-1"]) {
    test(`an unusable wait ${JSON.stringify(bad)} starts nothing and leaves the ledger`, () => {
      editLedger({ attempts: [], observedAt: 0 });
      const before = readFileSync(ledgerPath, "utf8");
      const launched = launches();
      const tick = run(["--tick", ...pinArgs()], {
        ops: true,
        productionLimits: true,
        env: { [REFRESH_USAGE_ENV]: bad },
      });
      expect(tick.code).toBe(1);
      expect(launches()).toBe(launched);
      expect(readFileSync(ledgerPath, "utf8")).toBe(before);
    });
  }

  const scaledWithOpsWait = ahead(() => {
    // Ops's wait cannot go below 15 s, so the scaled slow-output cases above keep
    // their injected limits even when Ops's environment is present.
    return delayedOutput({ [REFRESH_USAGE_ENV]: String(REFRESH_DEADLINES.usageMs) });
  });
  test("the shorter of an injected limit and Ops's wait applies, so scaled cases stay scaled", async () => {
    const tick = await scaledWithOpsWait();
    expect(tick.code).toBe(0);
    expect(timers()).toContain(WIDE_USAGE_MS);
    expect(ledger()).toMatchObject({ halted: null, outcome: "refreshed" });
  });
});

// Cockpit starts a request apart from itself. Once Cockpit is gone, only the checker can end it.
describe("a request ends by itself", () => {
  const REQUEST_MS = 3_000;
  const stuck = ahead(() => {
    editLedger({ attempts: [], observedAt: 0 });
    setMode("hang");
    return start(["--request"], { usageMs: 60_000, requestMs: REQUEST_MS });
  });
  test("at its overall limit, though the wait it is in lasts longer", async () => {
    const request = await stuck();
    const pid = ledger().clientPid;
    if (typeof pid === "number" && answers(pid)) process.kill(pid, "SIGKILL");
    expect(request.code).toBe(1);
  }, 40_000);

  const answered = ahead(() => {
    editLedger({ attempts: [], observedAt: 0 });
    return start(["--request"], { requestMs: REQUEST_MS, leftover: true });
  });
  test("at the same limit, when it has answered but something keeps its process alive", async () => {
    const request = await answered();
    expect(request.json).toMatchObject({ result: "refreshed" });
    expect(request.code).toBe(1);
  }, 40_000);

  test("with nothing injected, the limit is the one Cockpit's own watchdog uses", () => {
    editLedger({ attempts: [], observedAt: 0 });
    expect(run(["--request"], { productionLimits: true }).code).toBe(0);
    expect(timers()).toContain(REFRESH_TICK_WATCHDOG_MS);
  });
});

describe("an interrupted check", () => {
  const MINUTE = 60_000;
  /** The ledger a check leaves behind when it is cut off `ago` milliseconds after it began. */
  function cutOff(ago: number, over: Record<string, unknown> = {}) {
    const at = Date.now() - ago;
    editLedger({ halted: INCOMPLETE, attempts: [at], checkedAt: at, observedAt: 0, ...over });
  }
  const tick = (opts: RunOptions = {}) => run(["--tick", ...pinArgs()], { ops: true, ...opts });
  /** A process of this user that stands in for whatever holds the recorded PID. */
  const holder = () => Bun.spawn(["sleep", "60"], { stdout: "ignore", stderr: "ignore" });

  test("killed with its client running: the checker goes on by itself after the backoff", async () => {
    editLedger({ attempts: [], observedAt: 0 });
    setMode("hang");
    await killMidway(["--tick", ...pinArgs()], 2);
    expect(ledger()).toMatchObject({ halted: INCOMPLETE });

    const before = launches();
    expect(tick().code).toBe(0);
    expect(ledger()).toMatchObject({ halted: null, outcome: "unchanged", failures: 1 });
    expect(ledger()).not.toHaveProperty("clientPid");
    expect(launches()).toBe(before);

    setMode("normal");
    editLedger({ attempts: [Date.now() - 61 * MINUTE] });
    expect(tick().code).toBe(0);
    expect(ledger()).toMatchObject({ halted: null, outcome: "refreshed", failures: 0 });
  }, 40_000);

  test("a request goes on as well, in the same run once the backoff has passed", () => {
    cutOff(11 * MINUTE);
    expect(run(["--request"]).json).toMatchObject({ result: "refreshed" });
    expect(ledger()).toMatchObject({ halted: null, failures: 0 });
  });

  test("however many in a row, it backs off and never stops for good", () => {
    cutOff(59 * MINUTE, { failures: 10 });
    const before = launches();
    expect(tick().code).toBe(0);
    expect(ledger()).toMatchObject({ halted: null, failures: 10 });
    expect(launches()).toBe(before);
  });

  test("a client that is still inside its time is waited for", async () => {
    const client = holder();
    cutOff(0, { clientPid: client.pid });
    const before = readFileSync(ledgerPath, "utf8");
    expect(tick().code).toBe(1);
    expect(readFileSync(ledgerPath, "utf8")).toBe(before);
    expect(answers(client.pid)).toBe(true);
    client.kill();
    await client.exited;
  });

  test("a client past the time of a whole check is ended", async () => {
    const client = holder();
    cutOff(1_000, { clientPid: client.pid });
    // Not `tick`: it blocks this process, which has to clear the ended client away.
    const passed = await start(["--tick", ...pinArgs()], { ops: true, requestMs: 500 });
    expect(passed.code).toBe(0);
    await client.exited;
    expect(client.signalCode).toBe("SIGKILL");
    expect(ledger()).toMatchObject({ halted: null, failures: 1 });
  });

  test("a later process with the same PID neither blocks the checker nor is touched", async () => {
    const stranger = holder();
    cutOff(5 * MINUTE, { clientPid: stranger.pid });
    expect(tick().code).toBe(0);
    expect(ledger()).toMatchObject({ halted: null, failures: 1 });
    expect(answers(stranger.pid)).toBe(true);
    stranger.kill();
    await stranger.exited;
  });

  test("output that cannot be read is no interruption: it stops the checker", () => {
    setMode("invalid");
    editLedger({ attempts: [], observedAt: 0 });
    expect(tick().code).toBe(1);
    expect(ledger()).toMatchObject({ halted: UNEXPECTED });
    expect(tick().code).toBe(1);
    expect(run(["--status"]).json).toMatchObject({
      halted: UNEXPECTED,
      lastFailure: { termination: "exit-0", output: "not-json" },
      rearm: REQUIRES_DIAGNOSIS,
    });
  });

  test("killed while it reads a changed program's version: backoff and cap apply as well", async () => {
    const started = useLinkedClient();
    const again = () => run(["--tick", ...started], { ops: true });
    // A silent timeout before the program changed: its record is no result of the version read.
    const earlier = Date.now() - 30 * MINUTE;
    editLedger({ attempts: [earlier], observedAt: 0, failures: 1, timeouts: 1 });
    const record = { at: earlier, source: "check", termination: "timeout", output: "empty" };
    writePrivate(
      diagPath,
      JSON.stringify({ records: [{ ...record, fields: [], cache: "unchanged" }] })
    );
    updateClient(NEWER);
    setMode(SLOW_VERSION);
    await killMidway(["--tick", ...started], 1);

    const before = launches();
    expect(again().code).toBe(0);
    expect(again().code).toBe(0);
    expect(launches()).toBe(before);
    expect(ledger()).toMatchObject({ halted: null, failures: 2, pin: started });
    expect(ledger().attempts).toHaveLength(2);

    setMode("normal");
    editLedger({ attempts: [Date.now() - 61 * MINUTE] });
    expect(again().code).toBe(0);
    expect(ledger()).toMatchObject({ halted: null, pin: [started[0], expect.any(String), NEWER] });
  }, 40_000);

  test("a pending diagnosis, or a recorded result of the same attempt, keeps the halt", () => {
    cutOff(61 * MINUTE);
    const at = (ledger().attempts as number[])[0] as number;
    writePrivate(diagPath, JSON.stringify({ records: [], pending: at }));
    expect(tick().code).toBe(1);
    expect(ledger()).toMatchObject({ halted: INCOMPLETE });
    // An older build left `incomplete` for such output, and its record a moment later.
    const record = { at: at + 5, source: "check", termination: "exit-0", output: "not-json" };
    writePrivate(
      diagPath,
      JSON.stringify({ records: [{ ...record, fields: [], cache: "unchanged" }] })
    );
    expect(tick().code).toBe(1);
    expect(ledger()).toMatchObject({ halted: INCOMPLETE });
  });

  test("every other halt still waits for a rearm", () => {
    for (const halted of ["auth", "client-changed", "account-changed", "clock", "invalid-cache"]) {
      cutOff(61 * MINUTE, { halted });
      expect(tick().code).toBe(1);
      expect(ledger()).toMatchObject({ halted });
    }
  });
});

describe("one diagnosis counts once and a positive one is not a failure", () => {
  test("status after a verified diagnosis", () => {
    haltedAfterSuccess();
    expect(run(["--diagnose"]).json).toMatchObject({ verified: true });
    const rows = JSON.parse(readFileSync(diagPath, "utf8")).records;
    expect(rows).toHaveLength(1);
    const status = run(["--status"]).json;
    expect(status).toMatchObject({
      checks: "stopped",
      diagnoses24h: 1,
      rearm: "allowed",
      lastDiagnosis: {
        source: "diagnosis",
        termination: "exit-0",
        output: "local",
        verified: true,
      },
    });
    expect(status).not.toHaveProperty("lastFailure");
  });
});

describe("rearm keeps the ledger's owner and client", () => {
  function verifiedHalt() {
    haltedAfterSuccess();
    expect(run(["--diagnose"]).json).toMatchObject({ verified: true });
  }

  test("a different signed-in account is refused and the ledger is untouched", () => {
    verifiedHalt();
    const before = readFileSync(ledgerPath, "utf8");
    const config = JSON.parse(readFileSync(join(root, ".claude.json"), "utf8"));
    const other = "abcdabcd-0000-4000-8000-00000000eeee";
    config.oauthAccount.accountUuid = other;
    config.cachedUsageUtilization.accountUuid = other;
    writePrivate(join(root, ".claude.json"), JSON.stringify(config));
    const rearm = run(["--rearm"]);
    expect(rearm.code).toBe(1);
    expect(rearm.json).toEqual({ result: "binding-mismatch" });
    expect(readFileSync(ledgerPath, "utf8")).toBe(before);
    noLeaks(rearm.out);
  });

  test("a different Ops client pin is refused and the ledger is untouched", () => {
    verifiedHalt();
    const before = readFileSync(ledgerPath, "utf8");
    const ops = JSON.parse(readFileSync(join(state, "ops.json"), "utf8"));
    writePrivate(join(root, "fake-claude-2"), readFileSync(ops.pin[0], "utf8"));
    chmodSync(join(root, "fake-claude-2"), 0o700);
    const stat = statSync(join(root, "fake-claude-2"));
    ops.pin = [
      join(root, "fake-claude-2"),
      [stat.dev, stat.ino, stat.size, Math.floor(stat.mtimeMs / 1000)].join("-"),
      "2.1.353",
    ];
    writePrivate(join(state, "ops.json"), JSON.stringify(ops));
    expect(run(["--rearm"]).json).toEqual({ result: "binding-mismatch" });
    expect(readFileSync(ledgerPath, "utf8")).toBe(before);
  });
});

// Review findings: no transition may lift the zero-turn requirement except a
// verified diagnosis followed by an explicit rearm under the same owner and pin.
function backdate(ms: number) {
  editLedger({ attempts: (ledger().attempts as number[]).map((t) => t - ms) });
}
function recoverAndRearm() {
  backdate(20 * 60_000);
  setMode("normal");
  expect(run(["--diagnose"]).json).toMatchObject({ verified: true });
  expect(run(["--rearm"]).code).toBe(0);
  expect(ledger()).toMatchObject({ halted: null, enabled: true });
}

function failWithChangedPin() {
  haltedAfterSuccess();
  const original = readFileSync(opsPath(), "utf8");
  const ops = JSON.parse(original);
  ops.pin[1] = "1-2-3-4";
  writePrivate(opsPath(), JSON.stringify(ops));
  expect(run(["--diagnose"]).json).toMatchObject({ result: "halted", reason: "client-changed" });
  writePrivate(opsPath(), original);
}

function seedDiagnosis(
  at: number,
  result: { termination: string; output: string; cache: string },
  pending?: number
) {
  const records = [{ at, source: "diagnosis", ...result, fields: [] }];
  writePrivate(diagPath, JSON.stringify({ records, pending }));
}

describe("the requirement survives failed, interrupted and foreign diagnoses", () => {
  test("a pin failure during diagnosis, then the pin restored: rearm still needs a diagnosis", () => {
    failWithChangedPin();
    const rearm = run(["--rearm"]);
    expect(rearm.json).toMatchObject({ result: REQUIRES_DIAGNOSIS });
    // The ledger keeps the gated halt; the failed check is reported, not stored as the halt.
    expect(ledger()).toMatchObject({ halted: UNEXPECTED });
    expect(run(["--status"]).json).toMatchObject({ rearm: REQUIRES_DIAGNOSIS });
    recoverAndRearm();
  });

  test("a sign-in failure during diagnosis, then sign-in restored: rearm still needs a diagnosis", () => {
    haltedAfterSuccess();
    setMode("signout");
    expect(run(["--diagnose"]).json).toMatchObject({ result: "halted", reason: "auth" });
    setMode("normal");
    expect(run(["--rearm"]).json).toMatchObject({ result: REQUIRES_DIAGNOSIS });
    recoverAndRearm();
  });

  test("a legacy interrupted diagnosis left incomplete with pending: rearm still needs one", () => {
    haltedAfterSuccess();
    const at = Date.now() - 30 * 60_000;
    editLedger({ halted: INCOMPLETE, attempts: [at] });
    seedDiagnosis(at, { termination: "not-run", output: "none", cache: "unverified" }, at - 60_000);
    expect(run(["--rearm"]).json).toMatchObject({ result: REQUIRES_DIAGNOSIS });
    expect(ledger()).toMatchObject({ halted: INCOMPLETE });
    recoverAndRearm();
  });

  test("an account switch during the usage command never verifies, even if switched back", () => {
    haltedAfterSuccess();
    setMode("foreign");
    const result = run(["--diagnose"]);
    expect(result.json).toMatchObject({ result: "halted", reason: "account-changed" });
    const rows = JSON.parse(readFileSync(diagPath, "utf8")).records;
    expect(rows.at(-1)).toMatchObject({
      termination: "exit-0",
      output: "local",
      cache: "unverified",
    });
    seedCache(4000 * 1000);
    expect(run(["--rearm"]).json).toMatchObject({ result: REQUIRES_DIAGNOSIS });
    noLeaks(result.out);
    recoverAndRearm();
  });

  test("disable before diagnosis: diagnosing keeps it disabled; only rearm re-enables", () => {
    haltedAfterSuccess();
    expect(run(["--disable"]).code).toBe(0);
    const result = run(["--diagnose"]);
    expect(result.json).toMatchObject({ verified: true });
    expect(ledger()).toMatchObject({ enabled: false, halted: UNEXPECTED });
    // Disabled ticks stay quiet and launch nothing.
    const launched = launches();
    expect(run(["--tick", ...pinArgs()], { ops: true }).code).toBe(0);
    expect(launches()).toBe(launched);
    expect(run(["--enable"]).code).toBe(1);
    expect(run(["--rearm"]).code).toBe(0);
    expect(ledger()).toMatchObject({ enabled: true, halted: null });
  });

  test("a rearm lifts the requirement; a later unrelated halt keeps the old procedure", () => {
    haltedAfterSuccess();
    recoverAndRearm();
    expect(JSON.parse(readFileSync(diagPath, "utf8"))).not.toHaveProperty("pending");
    editLedger({ halted: "auth" });
    expect(run(["--rearm"]).code).toBe(0);
  });
});

// In every case the usage deadline passes when the checker has the result, while the client still
// runs. The first client is let go as the grace begins; the second never, and the grace ends.
describe("a client that is slow to exit after its result", () => {
  const exitsInsideGrace = ahead(() => lingeringClient("never"));
  test("an exit inside the grace counts: the scheduled check refreshes", async () => {
    const tick = await exitsInsideGrace();
    expect(tick.code).toBe(0);
    expect(ledger()).toMatchObject({ halted: null, outcome: "refreshed" });
  }, 40_000);

  const exitsPastGrace = ahead(() => lingeringClient("at-once"));
  test("no exit by the end of the grace halts as exit-delay, though the cache advanced", async () => {
    const tick = await exitsPastGrace();
    expect(tick.code).toBe(1);
    expect(ledger()).toMatchObject({ halted: UNEXPECTED });
    expect(ledger()).not.toHaveProperty("clientPid");
    expect(run(["--status"]).json).toMatchObject({
      lastFailure: { source: "check", termination: "exit-delay", output: "local" },
      rearm: REQUIRES_DIAGNOSIS,
    });
  }, 40_000);

  const diagnosedInsideGrace = ahead(() => {
    haltedAfterSuccess();
    setMode("linger");
    return start(["--diagnose"], afterOutput("never"));
  });
  test("a diagnosis that exits inside the grace is verified", async () => {
    const result = await diagnosedInsideGrace();
    expect(result.json).toMatchObject({ termination: "exit-0", output: "local", verified: true });
  }, 40_000);
});

// The ledger is authoritative: removing, corrupting or forging the diagnostic log
// must never lift the zero-turn requirement once `unexpected-command` was recorded.
describe("the ledger alone carries the requirement", () => {
  const removeLog = () => rmSync(diagPath, { force: true });
  const refusedWithoutLog = () => {
    removeLog();
    expect(ledger()).toMatchObject({ halted: UNEXPECTED });
    expect(run(["--rearm"]).json).toMatchObject({ result: REQUIRES_DIAGNOSIS });
    expect(ledger()).toMatchObject({ halted: UNEXPECTED });
    expect(run(["--status"]).json).toMatchObject({ rearm: REQUIRES_DIAGNOSIS });
  };

  test("a pin failure, then the log removed and the pin restored", () => {
    failWithChangedPin();
    refusedWithoutLog();
    recoverAndRearm();
  });

  test("a sign-in failure, then the log removed", () => {
    haltedAfterSuccess();
    setMode("signout");
    expect(run(["--diagnose"]).json).toMatchObject({ result: "halted", reason: "auth" });
    refusedWithoutLog();
    recoverAndRearm();
  });

  test("an account switch during usage, then the log removed and the account restored", () => {
    haltedAfterSuccess();
    setMode("foreign");
    expect(run(["--diagnose"]).json).toMatchObject({ result: "halted", reason: "account-changed" });
    seedCache(4000 * 1000);
    refusedWithoutLog();
    recoverAndRearm();
  });

  test("an unreadable log removed as the runbook says", () => {
    haltedAfterSuccess();
    setMode("signout");
    run(["--diagnose"]);
    writePrivate(diagPath, "{not json");
    expect(run(["--rearm"]).json).toMatchObject({ result: REQUIRES_DIAGNOSIS });
    expect(run(["--diagnose"]).json).toMatchObject({ result: "refused", reason: "diagnostics" });
    refusedWithoutLog();
    recoverAndRearm();
  });

  test("a diagnosis killed while its client runs leaves the gated halt", async () => {
    haltedAfterSuccess();
    setMode("hang");
    // The usage client is the second one, after sign-in.
    await killMidway(["--diagnose"], 2);
    expect(ledger()).toMatchObject({ halted: UNEXPECTED });
    refusedWithoutLog();
    recoverAndRearm();
  }, 40_000);

  test("a stale verified diagnosis followed by a failed one never verifies", () => {
    haltedAfterSuccess();
    expect(run(["--diagnose"]).json).toMatchObject({ verified: true });
    backdate(20 * 60_000);
    setMode("signout");
    expect(run(["--diagnose"]).json).toMatchObject({ result: "halted", reason: "auth" });
    setMode("normal");
    expect(run(["--rearm"]).json).toMatchObject({ result: REQUIRES_DIAGNOSIS });
    refusedWithoutLog();
  });

  test("a forged verified record for a different attempt never verifies", () => {
    haltedAfterSuccess();
    const latest = Math.max(...(ledger().attempts as number[]));
    seedDiagnosis(latest - 1, { termination: "exit-0", output: "local", cache: "advanced" });
    expect(run(["--rearm"]).json).toMatchObject({ result: REQUIRES_DIAGNOSIS });
    expect(ledger()).toMatchObject({ halted: UNEXPECTED });
  });

  test("a legacy rewritten halt with pending is moved into the ledger by the next diagnosis", () => {
    haltedAfterSuccess();
    const at = Date.now() - 30 * 60_000;
    editLedger({ halted: "auth", attempts: [at] });
    writePrivate(diagPath, JSON.stringify({ records: [], pending: at }));
    setMode("signout");
    expect(run(["--diagnose"]).json).toMatchObject({ result: "halted", reason: "auth" });
    refusedWithoutLog();
    recoverAndRearm();
  });

  test("disable, then a failed diagnosis, then the log removed: still disabled and gated", () => {
    haltedAfterSuccess();
    expect(run(["--disable"]).code).toBe(0);
    setMode("signout");
    run(["--diagnose"]);
    expect(ledger()).toMatchObject({ enabled: false });
    refusedWithoutLog();
    expect(run(["--enable"]).code).toBe(1);
    recoverAndRearm();
  });
});

describe("plan evidence from the sign-in check (mt#5630)", () => {
  const planPath = () => join(state, CLAUDE_PLAN_FILE);
  const note = () => (existsSync(planPath()) ? readFileSync(planPath(), "utf8") : null);
  const fetched = (): number =>
    JSON.parse(readFileSync(join(root, ".claude.json"), "utf8")).cachedUsageUtilization.fetchedAtMs;
  function check(tier: string | null, mode = "normal") {
    editLedger({ attempts: [], observedAt: 0 });
    seedCache(4000 * 1000);
    if (tier === null) rmSync(join(root, "tier"), { force: true });
    else writeFileSync(join(root, "tier"), tier);
    setMode(mode);
    return run(["--tick", ...pinArgs()], { ops: true });
  }

  test("max_20x is noted as ultra for that reading, with no extra client call", () => {
    expect(check("max_20x").code).toBe(0);
    expect(launches()).toBe(2);
    expect(claudePlanFor(note(), ACCOUNT, fetched())).toBe("ultra");
    expect(statSync(planPath()).mode & 0o077).toBe(0);
    noLeaks(note() ?? "");
  });

  test("an unmapped tier is noted as unrecognized, without the raw text", () => {
    expect(check("max_5x").code).toBe(0);
    expect(claudePlanFor(note(), ACCOUNT, fetched())).toBe("other");
    expect(note()).not.toContain("max_5x");
  });

  test.each([[null], ["not a tier"]])("tier %s is no evidence and writes no note", (tier) => {
    expect(check(tier).code).toBe(0);
    expect(ledger()).toMatchObject({ outcome: "refreshed", halted: null });
    expect(note()).toBeNull();
  });

  test("a later check never relabels its own reading with an earlier check's plan", () => {
    check("max_20x");
    const first = fetched();
    check(null);
    expect(claudePlanFor(note(), ACCOUNT, first)).toBe("ultra");
    expect(claudePlanFor(note(), ACCOUNT, fetched())).toBeNull();
  });

  test("another client's write on this account during the check carries the plan", () => {
    expect(check("max_20x", "interactive").code).toBe(0);
    // The usage command never ran: the sign-in check alone bounds the window.
    expect(launches()).toBe(1);
    expect(claudePlanFor(note(), ACCOUNT, fetched())).toBe("ultra");
  });

  test("a write from before the check began is not labelled", () => {
    expect(check("max_20x", "interactive-before").code).toBe(0);
    expect(launches()).toBe(1);
    expect(note()).toBeNull();
  });

  test.each([["switch"], ["foreign"]])("an account change (%s) notes no plan", (mode) => {
    expect(check("max_20x", mode).code).toBe(1);
    expect(ledger()).toMatchObject({ halted: "account-changed" });
    expect(note()).toBeNull();
  });
});

const LOWEST = "2.1.353";
const NEWER = "2.1.357";
const NEXT_MAJOR = "3.0.0";
const UNSUPPORTED_HALT = "unsupported-version";
const CLIENT_CHANGED = "client-changed";
const REBIND = "--rebind";
const EXECUTE = "--execute";
const LINK = "claude";
const RANGE = "2.1.353 or later, below 3.0.0";

function opsPath(): string {
  return join(state, "ops.json");
}
/** Point the Ops setting and the ledger at a link in this HOME, as a self-updating install is one. */
type LinkedPin = [path: string, fingerprint: string, version: string];
function useLinkedClient(): LinkedPin {
  const link = join(root, LINK);
  symlinkSync(join(dirname(root), FAKE_FILE), link);
  const [, fingerprint, version] = pinArgs();
  const pin: LinkedPin = [link, fingerprint as string, version as string];
  writePrivate(opsPath(), JSON.stringify({ enabled: true, pin }));
  editLedger({ pin, attempts: [], observedAt: 0 });
  return pin;
}
/** Another program file in this HOME that reports `version`; the link is not touched. */
function installClient(name: string, version: string, mode = 0o700) {
  const next = join(root, name);
  copyFileSync(join(dirname(root), FAKE_FILE), next);
  chmodSync(next, mode);
  writeFileSync(join(root, "version"), version);
  return next;
}
/** The install updates itself: the link leads to another file, which reports `version`. */
function updateClient(version: string, mode = 0o700) {
  const next = installClient(`client-${version}`, version, mode);
  const link = join(root, LINK);
  if (existsSync(link)) rmSync(link);
  symlinkSync(next, link);
}
function scheduled(pin: string[]): Run {
  return run(["--tick", ...pin], { ops: true });
}

describe("the check follows the program at its path", () => {
  test("an update to an accepted version is recorded by one pass and used by the next", () => {
    const started = useLinkedClient();
    updateClient(NEWER);
    const first = scheduled(started);
    expect(first.code).toBe(0);
    // Only the version was read: no sign-in check and no usage command in this pass.
    expect(launches()).toBe(1);
    const pin = pinArgs();
    expect(pin[0]).toBe(started[0]);
    expect(pin[1]).not.toBe(started[1]);
    expect(pin[2]).toBe(NEWER);
    expect(ledger()).toMatchObject({ halted: null, pin, attempts: [] });
    expect(ledger()).not.toHaveProperty("clientPid");
    const status = run(["--status"]);
    expect(status.json).toMatchObject({
      checks: "enabled",
      client: { version: NEWER, previousVersion: LOWEST },
    });
    expect(typeof (status.json.client as { changedAt?: unknown }).changedAt).toBe("number");
    expect(status.json).not.toHaveProperty("unsupported");
    noLeaks(status.out);
    // Ops still passes what it read at its start. The check runs with the recorded program.
    const second = scheduled(started);
    expect(second.code).toBe(0);
    expect(ledger()).toMatchObject({ halted: null, outcome: "refreshed", pin });
    expect(launches()).toBe(3);
  });

  test("a version outside the range stops the checks, and status names it and what to do", () => {
    const started = useLinkedClient();
    updateClient(NEXT_MAJOR);
    const tick = scheduled(started);
    expect(tick.code).toBe(1);
    expect(launches()).toBe(1);
    // Neither record takes the unaccepted program.
    expect(ledger()).toMatchObject({ halted: UNSUPPORTED_HALT, pin: started });
    expect(pinArgs()).toEqual(started);
    const status = run(["--status"]);
    expect(status.json).toMatchObject({
      checks: "stopped",
      halted: UNSUPPORTED_HALT,
      client: { version: LOWEST },
      unsupported: { version: NEXT_MAJOR, accepted: RANGE },
    });
    const { guidance } = status.json.unsupported as { guidance: string };
    expect(guidance).toContain(REBIND);
    expect(guidance).toContain("--rearm");
    noLeaks(status.out);
    // Stopped means stopped: a later pass fails and starts nothing.
    expect(scheduled(started).code).toBe(1);
    expect(launches()).toBe(1);
    // An accepted program at the same path is recorded by --rebind. The halt stays until --rearm.
    updateClient("2.1.360");
    const rebound = run([REBIND, started[0], EXECUTE]);
    expect(rebound.json).toMatchObject({
      result: "rebound",
      client: { from: LOWEST, to: "2.1.360" },
      path: "same",
      halted: UNSUPPORTED_HALT,
    });
    expect(ledger()).toMatchObject({ halted: UNSUPPORTED_HALT, pin: pinArgs() });
    expect(run(["--rearm"]).json).toMatchObject({
      checks: "enabled",
      client: { version: "2.1.360" },
    });
  });

  test.each([
    { name: "a file that group or others can write", mode: 0o720, version: NEWER, started: 0 },
    { name: "a program that reports no version", mode: 0o700, version: "soon", started: 1 },
  ])("$name stops the checks as before", ({ mode, version, started: expected }) => {
    const started = useLinkedClient();
    updateClient(version, mode);
    expect(scheduled(started).code).toBe(1);
    expect(launches()).toBe(expected);
    expect(ledger()).toMatchObject({ halted: CLIENT_CHANGED, pin: started });
    expect(pinArgs()).toEqual(started);
  });

  test("the path itself is never followed: a setting for another path stops the checks", () => {
    const started = useLinkedClient();
    const other: LinkedPin = [join(dirname(root), FAKE_FILE), started[1], started[2]];
    writePrivate(opsPath(), JSON.stringify({ enabled: true, pin: other }));
    for (const passed of [started, other]) {
      editLedger({ halted: null });
      expect(scheduled(passed).code).toBe(1);
      expect(ledger()).toMatchObject({ halted: CLIENT_CHANGED, pin: started });
    }
    expect(launches()).toBe(0);
  });

  test("a setting that disagrees about an unchanged file stops the checks, with no launch", () => {
    const started = useLinkedClient();
    const edited: LinkedPin = [started[0], "1-2-3-4", started[2]];
    writePrivate(opsPath(), JSON.stringify({ enabled: true, pin: edited }));
    expect(scheduled(started).code).toBe(1);
    expect(ledger()).toMatchObject({ halted: CLIENT_CHANGED, pin: started });
    expect(pinArgs()).toEqual(edited);
    expect(launches()).toBe(0);
  });

  test("an update during the sign-in check starts no usage command; the next pass follows", () => {
    const started = useLinkedClient();
    installClient("client-next", NEWER);
    setMode("self-update");
    const first = scheduled(started);
    expect(first.code).toBe(0);
    // The sign-in check ran with the program that was checked. Nothing ran with the new one.
    expect(launches()).toBe(1);
    expect(ledger()).toMatchObject({ halted: null, pin: started });
    expect((ledger().attempts as number[]).length).toBe(1);
    setMode("normal");
    expect(scheduled(started).code).toBe(0);
    expect(launches()).toBe(2);
    expect(pinArgs()[2]).toBe(NEWER);
    expect(ledger()).toMatchObject({ halted: null, pin: pinArgs() });
  });
});

const UPDATED = "client-updated";
const NEXT_FILE = "client-next";
const LATER = "2.1.358";
const SUFFIXED = "2.1.357-beta";
const SLOW_VERSION = "version-slow";
const SHORT_READ_MS = 500;
/** The checker still requests a short read when its clock is controlled by the test. */
function shortPass(
  pin: string[],
  usageEnds?: typeof VERSION_WAIT,
  versionClock: "real" | "held" = "real"
): Run {
  const before = timers().length;
  const fired = timers(EXPIRED).length;
  const ready = timers(SIGNALLED).length;
  const result = run(["--tick", ...pin], {
    ops: true,
    usageMs: SHORT_READ_MS,
    versionClock,
    ...(usageEnds ? { usageEnds } : {}),
  });
  // Observe the deadline the checker actually armed for this pass.
  expect(timers().slice(before)).toEqual([500]);
  const signal = timers(SIGNALLED).slice(ready);
  expect([...timers(EXPIRED).slice(fired), ...signal]).toEqual([500]);
  return result;
}
/**
 * How many clients the checker started in this HOME, by its own record: it arms one deadline for
 * each start, in its own process and before it waits for that client. The `launches` file cannot
 * count a pass that ends its client early, because the client writes that line itself and one
 * that is slow to start is ended first.
 *
 * This counts every timer the checker's process arms. It is the number of starts while the
 * deadline in `launch` is the checker's only timer (see `checker`). So it holds only for runs
 * without an exit grace, which can arm a second deadline for one client, and not for `--request`,
 * which also arms its overall limit. A client started without that deadline is not counted here:
 * the `launches` file shows it.
 */
function clientStarts(): number {
  return timers().length;
}

describe("a changed program whose version read settles nothing", () => {
  test("the ready signal alone ends a held version read exactly once", () => {
    const started = useLinkedClient();
    updateClient(NEWER);
    setMode(SLOW_VERSION);
    expect(shortPass(started, VERSION_WAIT, "held").code).toBe(0);
    expect(ledger()).not.toHaveProperty("clientPid");
    expect(timers(SIGNALLED)).toEqual([SHORT_READ_MS]);
    expect(ledger()).toMatchObject({ halted: null, pin: started, unsettled: 1 });
  });

  test.each([
    // A client that gives no answer is ended by the checker, perhaps before it wrote its
    // `launches` line: none of the three lines is certain.
    {
      name: "no answer in time",
      mode: SLOW_VERSION,
      pass: (pin: string[]) => shortPass(pin, VERSION_WAIT),
      certainLines: 0,
    },
    // A client that ends by itself needs no short wait. With the usual one each of the three
    // runs and writes its line, so the abnormal end is what the checker met, not a wait cut short.
    { name: "an abnormal end", mode: "version-crash", pass: scheduled, certainLines: 3 },
  ])("$name ends the pass, and only the third in a row stops the checks", (row) => {
    const started = useLinkedClient();
    updateClient(NEWER);
    setMode(row.mode);
    for (const unsettled of [1, 2]) {
      // The pass ends without a stop, and neither record takes the program.
      expect(row.pass(started).code).toBe(0);
      expect(ledger()).toMatchObject({ halted: null, pin: started, unsettled });
      expect(ledger()).not.toHaveProperty("clientPid");
      expect(pinArgs()).toEqual(started);
    }
    const status = run(["--status"]);
    expect(status.json).toMatchObject({
      checks: "enabled",
      client: { version: LOWEST, unsettledReads: 2 },
    });
    noLeaks(status.out);
    expect(row.pass(started).code).toBe(1);
    // One version read in each of the three passes, counted where the checker starts them.
    expect(clientStarts()).toBe(3);
    // A client that the checker ended before it wrote its line is missing from `launches`. So
    // that file shows that nothing ran besides those three, and that each client which was not
    // ended early did run.
    expect(launches()).toBeLessThanOrEqual(3);
    expect(launches()).toBeGreaterThanOrEqual(row.certainLines);
    expect(ledger()).toMatchObject({ halted: CLIENT_CHANGED, pin: started });
    expect(ledger()).not.toHaveProperty("unsettled");
    expect(pinArgs()).toEqual(started);
  });

  test("one slow start is no stop: the next pass reads the version and the checks go on", () => {
    const started = useLinkedClient();
    updateClient(NEWER);
    setMode(SLOW_VERSION);
    // Keep one real version timeout. The three-pass case above also has a ready signal.
    expect(shortPass(started).code).toBe(0);
    expect(timers(EXPIRED)).toEqual([SHORT_READ_MS]);
    expect(ledger()).toMatchObject({ halted: null, pin: started, unsettled: 1 });
    // The slow pass started one client and ended it. Whether that client had written its
    // `launches` line by then depends on how fast it started, so the line count is taken here
    // and only what the later passes add to it is exact.
    expect(clientStarts()).toBe(1);
    const ranInSlowPass = launches();
    expect(ranInSlowPass).toBeLessThanOrEqual(1);
    setMode("normal");
    expect(scheduled(started).code).toBe(0);
    expect(pinArgs()[2]).toBe(NEWER);
    expect(ledger()).toMatchObject({ halted: null, pin: pinArgs() });
    expect(ledger()).not.toHaveProperty("unsettled");
    expect(scheduled(started).code).toBe(0);
    expect(ledger()).toMatchObject({ halted: null, outcome: "refreshed" });
    // Two version reads, then the sign-in check and the usage command.
    expect(clientStarts()).toBe(4);
    // The three clients after the slow read ran to their end, so each wrote its line.
    expect(launches() - ranInSlowPass).toBe(3);
  });

  test("an install that changes again while its version is read is read again next pass", () => {
    const started = useLinkedClient();
    updateClient(NEWER);
    installClient(NEXT_FILE, LATER);
    setMode("version-repoint");
    expect(scheduled(started).code).toBe(0);
    expect(launches()).toBe(1);
    // The answer came from a file that is no longer behind the path: nothing is recorded.
    expect(ledger()).toMatchObject({ halted: null, pin: started, unsettled: 1 });
    expect(pinArgs()).toEqual(started);
    setMode("normal");
    expect(scheduled(started).code).toBe(0);
    expect(launches()).toBe(2);
    expect(pinArgs()[2]).toBe(LATER);
    expect(ledger()).toMatchObject({ halted: null, pin: pinArgs() });
    expect(ledger()).not.toHaveProperty("unsettled");
  });

  test("the earlier file coming back ends the row of unsettled reads", () => {
    const started = useLinkedClient();
    editLedger({ unsettled: 2 });
    expect(scheduled(started).code).toBe(0);
    expect(ledger()).toMatchObject({ halted: null, pin: started });
    expect(ledger()).not.toHaveProperty("unsettled");
  });

  test("a version with a suffix stops the checks as unsupported, and status shows its text", () => {
    const started = useLinkedClient();
    updateClient(SUFFIXED);
    expect(scheduled(started).code).toBe(1);
    expect(launches()).toBe(1);
    expect(ledger()).toMatchObject({ halted: UNSUPPORTED_HALT, pin: started });
    expect(pinArgs()).toEqual(started);
    const status = run(["--status"]);
    expect(status.json).toMatchObject({
      checks: "stopped",
      unsupported: { version: SUFFIXED, accepted: RANGE },
    });
    expect((status.json.unsupported as { guidance: string }).guidance).toContain(REBIND);
    noLeaks(status.out);
  });
});

describe("a request that meets a changed program", () => {
  test("the wait it reports counts the interval after the last attempt", () => {
    useLinkedClient();
    const attempt = Date.now() - 2 * 60_000;
    editLedger({ attempts: [attempt] });
    updateClient(NEWER);
    const first = run(["--request"]);
    expect(first.code).toBe(0);
    expect(first.json).toMatchObject({
      result: "waiting",
      reason: UPDATED,
      earliestAt: attempt + demandInterval,
      attempts24h: 1,
    });
    expect(pinArgs()[2]).toBe(NEWER);
    noLeaks(first.out);
    // The next request is refused by that interval, and names the same time.
    expect(run(["--request"]).json).toMatchObject({
      result: "waiting",
      reason: "interval",
      earliestAt: attempt + demandInterval,
    });
    expect(launches()).toBe(1);
  });

  test("with no recent attempt the wait is over at once, and the next request runs", () => {
    useLinkedClient();
    updateClient(NEWER);
    const before = Date.now();
    const first = run(["--request"]);
    expect(first.json).toMatchObject({ result: "waiting", reason: UPDATED });
    expect(Number(first.json.earliestAt)).toBeGreaterThanOrEqual(before);
    expect(Number(first.json.earliestAt)).toBeLessThanOrEqual(Date.now());
    expect(run(["--request"]).json).toMatchObject({ result: "refreshed", outcome: "refreshed" });
  });

  test("an update during the sign-in check reports the interval after that attempt", () => {
    useLinkedClient();
    installClient(NEXT_FILE, NEWER);
    setMode("self-update");
    const request = run(["--request"]);
    expect(request.code).toBe(0);
    const attempts = ledger().attempts as number[];
    expect(attempts).toHaveLength(1);
    expect(request.json).toMatchObject({
      result: "waiting",
      reason: UPDATED,
      earliestAt: Number(attempts[0]) + demandInterval,
      attempts24h: 1,
    });
  });
});

describe("--rebind moves the check to another program and back", () => {
  test("a preview writes nothing; --execute moves both records and keeps attempts and a halt", () => {
    const started = pinArgs() as LinkedPin;
    const attempts = [Date.now() - 3 * 60_000, Date.now() - 2 * 60_000];
    editLedger({ attempts, halted: "auth", failures: 2 });
    updateClient(NEWER);
    const link = join(root, LINK);
    const ledgerBefore = ledger();
    const ledgerBytes = readFileSync(ledgerPath, "utf8");
    const opsBytes = readFileSync(opsPath(), "utf8");
    const preview = run([REBIND, link]);
    expect(preview.code).toBe(0);
    expect(preview.json).toMatchObject({
      result: "preview",
      client: { from: LOWEST, to: NEWER },
      path: "changes",
      ledger: "kept",
      halted: "auth",
      attempts24h: 2,
    });
    expect(readFileSync(ledgerPath, "utf8")).toBe(ledgerBytes);
    expect(readFileSync(opsPath(), "utf8")).toBe(opsBytes);
    expect(existsSync(join(state, "claude-client.json"))).toBe(false);
    noLeaks(preview.out);

    const moved = run([REBIND, link, EXECUTE]);
    expect(moved.code).toBe(0);
    expect(moved.json).toMatchObject({ result: "rebound", path: "changes", halted: "auth" });
    const pin = pinArgs();
    expect(pin[0]).toBe(link);
    expect(pin[2]).toBe(NEWER);
    // Only the program changed: owner, attempts, failures and the halt are as they were.
    expect(ledger()).toEqual({ ...ledgerBefore, pin });
    noLeaks(moved.out);

    // The way back is the same command with the earlier path.
    writeFileSync(join(root, "version"), LOWEST);
    const back = run([REBIND, started[0], EXECUTE]);
    expect(back.json).toMatchObject({ result: "rebound", client: { from: NEWER, to: LOWEST } });
    expect(ledger()).toEqual(ledgerBefore);
    expect(JSON.parse(readFileSync(opsPath(), "utf8"))).toEqual(JSON.parse(opsBytes));
  });

  test("until Ops restarts, a pass with the earlier path starts nothing and halts nothing", () => {
    const started = pinArgs() as LinkedPin;
    editLedger({ attempts: [], observedAt: 0 });
    updateClient(NEWER);
    expect(run([REBIND, join(root, LINK), EXECUTE]).code).toBe(0);
    const afterRebind = launches();
    expect(afterRebind).toBe(1);
    const stale = scheduled(started);
    expect(stale.code).toBe(1);
    expect(launches()).toBe(afterRebind);
    expect(ledger()).toMatchObject({ halted: null, pin: pinArgs() });
    // A restarted Ops passes the setting it reads then, and the check runs.
    expect(scheduled(pinArgs()).code).toBe(0);
    expect(ledger()).toMatchObject({ halted: null, outcome: "refreshed" });
  });

  test("an unaccepted version, a missing program and a relative path change nothing", () => {
    const ledgerBytes = readFileSync(ledgerPath, "utf8");
    const opsBytes = readFileSync(opsPath(), "utf8");
    updateClient(NEXT_MAJOR);
    const refused = run([REBIND, join(root, LINK), EXECUTE]);
    expect(refused.code).toBe(1);
    expect(refused.json).toEqual({
      result: "refused",
      reason: UNSUPPORTED_HALT,
      version: NEXT_MAJOR,
      accepted: RANGE,
    });
    // A suffixed version is refused by name as well.
    updateClient(SUFFIXED);
    expect(run([REBIND, join(root, LINK), EXECUTE]).json).toEqual({
      result: "refused",
      reason: UNSUPPORTED_HALT,
      version: SUFFIXED,
      accepted: RANGE,
    });
    const missing = run([REBIND, join(root, "no-such-program"), EXECUTE]);
    expect(missing.code).toBe(1);
    expect(missing.json).toEqual({ result: "refused", reason: "client-unsafe" });
    expect(run([REBIND, "claude", EXECUTE]).code).toBe(1);
    expect(run([REBIND, join(root, LINK), "--force"]).code).toBe(1);
    expect(readFileSync(ledgerPath, "utf8")).toBe(ledgerBytes);
    expect(readFileSync(opsPath(), "utf8")).toBe(opsBytes);
    noLeaks(refused.out + missing.out);
  });
});
