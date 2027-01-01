import "reflect-metadata";
/**
 * Global Test Setup
 *
 * This file sets up global mocks and configuration for all tests.
 * It mocks the logger to prevent console output noise during test runs.
 */

// eslint-disable-next-line custom/no-real-fs-in-tests -- this is the test PRELOAD, not a test: it must create a REAL writable temp dir so any code path that writes Minsky state during tests lands somewhere harmless (a fake path would make fail-open writers degrade and change behavior under test)
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";

import * as os from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, beforeEach, mock } from "bun:test";
import { dotenvVariables, machineSettings } from "../src/utils/test-utils/machine-settings";
import { mockLogger } from "../src/utils/test-utils/mock-logger";
import { TEST_LOGGER_SILENCED_FLAG } from "@minsky/shared/constants";
import { enableSynchronousStdout } from "@minsky/shared/stdout-sync";
import { recordTempFolders } from "../scripts/lib/temp-leftovers";
import { installClockShift } from "./clock-shift";
import {
  TRANSPILER_CACHE_OFF,
  TRANSPILER_CACHE_VARIABLE,
} from "../src/utils/test-utils/private-home";

// Bun loads `.env` before any preload runs, so its values are already here (mt#5865). They are taken
// out before anything below reads a variable. Both the checkout and the working folder count: a
// script at the top of the checkout may start a run in `services/reviewer` and pass its values on.
//
// A variable that the caller sets AND the file defines goes too, because nothing tells the two
// apart. The names are printed for that case. Never print a value here.
const checkout = join(import.meta.dir, "..");
// eslint-disable-next-line custom/no-real-fs-in-tests -- the real working folder is the point
const runFolders = [...new Set([checkout, process.cwd()])];
const fromDotenv = [...new Set(runFolders.flatMap(dotenvVariables))].filter(
  (name) => name in process.env
);
for (const name of fromDotenv) delete process.env[name];
if (fromDotenv.length > 0) {
  process.stdout.write(
    `🔒 Not used in tests, because .env defines them: ${fromDotenv.join(", ")}\n`
  );
}

// Wall-clock offset (mt#4726). Installed FIRST in this file's body, before any other setup runs,
// so nothing here captures an unshifted `Date.now`. Inert unless MINSKY_TEST_CLOCK_SHIFT_DAYS is
// set — with the var unset this is a parse, a null, and a return, and every ordinary run is
// unaffected. Placed in the preload rather than behind a runner flag so it reaches every suite
// that already loads this file (`test`, `test:hooks`, `test:components`, `test:integration`);
// mt#4721's bomb lived in `.minsky/hooks`, which only `test:hooks` reaches.
const clockShift = installClockShift();
if (clockShift.active) {
  // Named on stdout so a shifted run is identifiable from the CI log alone. The runner does not
  // rely on this line — `scripts/run-tests-clock-shifted.ts` proves the offset independently
  // before it starts the suite (SC6) — but a human reading a failure needs the horizon here.
  process.stdout.write(`🕐 ${clockShift.summary} (mt#4726 clock-shifted run)\n`);
}

// Before the first folder of this process is made, so that the runner hears of that one as well.
recordTempFolders();

// State-dir isolation (mt#2872): any code path that resolves the Minsky state
// dir (guard-health log, disconnect log, caches) must NEVER touch the
// operator's real ~/.local/state/minsky during tests. A dispatcher test that
// exercised a throwing guard without overriding the default recorder wrote
// fixture rows (guard "throws", error "boom") into the REAL guard-health log,
// firing a CRITICAL operator escalation for a guard that doesn't exist.
// TWO variables, because there are two state-dir families and each reads a
// different one (mt#3965). ~10 hand-rolled resolvers read MINSKY_STATE_DIR
// inline; the shared `getMinskyStateDir()` in packages/shared/src/paths.ts
// reads XDG_STATE_HOME. Setting only the first left every consumer of the
// shared function — session paths, workspace resolution, the transcripts
// writers, the conversation pid-map — writing into the operator's REAL state
// dir on an ordinary `bun test`. That is not hypothetical: a fixture
// conversation id reached the production conversation-by-pid/ map, and the
// operator's next /clear turned it into a fabricated predecessor edge in
// mt#3943's transition log — 2 of the 13 records in a file that is meant to be
// evidence for the lineage design.
//
// Fixed here rather than by adding MINSKY_STATE_DIR to the shared resolver: it
// would then outrank the XDG_STATE_HOME override that 7 test files use for
// their own per-test isolation (mt#3415 and siblings), silently defeating the
// more specific override. Measured: 24 tests fail that way.
//
// Both are set only when the invoker has not — individual tests still set and
// restore their own for path-specific cases, and that must keep working.
// ONE temp root serves both, so a run has one directory to remove rather than
// two (PR #2883 R1). They do not collide: the inline family writes directly
// under the root, and `getMinskyStateDir()` appends `minsky` to it.
// eslint-disable-next-line custom/no-real-fs-in-tests -- see the imports
const isolatedRoot = mkdtempSync(join(os.tmpdir(), "minsky-test-state-"));

process.env.MINSKY_STATE_DIR ||= isolatedRoot;
process.env.XDG_STATE_HOME ||= isolatedRoot;

// Isolation from this machine's settings (mt#5857). A test, or a Minsky process it started, used to
// find the real `~/.config/minsky/config.yaml`, connect to the database named there and start the
// server's background work on it. So a run gets an empty home, and loses the variables that would
// lead to a configuration, a database, transcripts or a provider key.
//
// Unlike the state folder, a home or config folder set by the caller is always replaced, because
// the caller's value normally IS the real one.
//
// Two untracked files in the checkout can configure Minsky as well, `.minsky/config.local.yaml` and
// `.env`. The variables from `.env` are gone already, see above. What follows keeps Minsky from
// reading either file again, here or in a process that a test starts. A test that writes such a
// file into a folder of its own still gets it read.
//
// `src/utils/test-utils/isolated-environment.test.ts` fails if any part of this stops working.
for (const name of machineSettings(process.env)) delete process.env[name];
const isolatedHome = join(isolatedRoot, "home");
const isolatedConfigHome = join(isolatedHome, ".config");
// eslint-disable-next-line custom/no-real-fs-in-tests -- see the imports
mkdirSync(isolatedConfigHome, { recursive: true });
process.env.HOME = isolatedHome;
process.env.XDG_CONFIG_HOME = isolatedConfigHome;
const withoutLocalFiles = {
  // Read by Minsky: see packages/domain/src/configuration/sources/local-files.ts.
  MINSKY_TEST_IGNORE_LOCAL_FILES_IN: runFolders.join(delimiter),
  // Read by Bun, which would load `.env` again in every child that starts in the checkout.
  BUN_OPTIONS: `${process.env.BUN_OPTIONS ?? ""} --no-env-file`.trim(),
};
Object.assign(process.env, withoutLocalFiles);

// The homes of a run are new: the one made above, and any that a test makes for a child. A Bun
// child would fill a transpiler cache there (about 10 MB once it loads the CLI) that nothing reads
// again. And a child that outlives the run writes it after the root was removed, which makes the
// root again and leaves it in the temp folder for good. So the children of a run keep no cache,
// unless the caller or the test names a folder for it.
process.env[TRANSPILER_CACHE_VARIABLE] ||= TRANSPILER_CACHE_OFF;
const transpilerCache = { [TRANSPILER_CACHE_VARIABLE]: process.env[TRANSPILER_CACHE_VARIABLE] };

// Two parts of Bun keep using the environment that this process was STARTED with, whatever happens
// to `process.env` later:
// - `os.homedir()`;
// - `Bun.spawn` and `Bun.spawnSync` without an `env` option. `node:child_process` and `Bun.$` do
//   follow `process.env`.
// On Bun 1.5.0 this prints an empty line, and `yes` with `env: process.env`:
//   process.env.ADDED = "yes";
//   console.log(Bun.spawnSync(["sh", "-c", "echo $ADDED"]).stdout.toString());
const isolatedOs = { ...os, homedir: () => isolatedHome };
mock.module("node:os", () => ({ ...isolatedOs, default: isolatedOs }));

// Taken before the log settings below, which such a process did not get before either.
const startEnvironment = { ...process.env };
type SpawnOptions = Record<string, unknown>;
type AnySpawn = (command: unknown, options?: SpawnOptions) => unknown;

// Bun's preload afterAll runs once per process. The next file's first beforeEach is
// the first point where the previous file's own afterAll hooks have all finished.
// Capture the real scheduler before the preload wraps it or a test fakes time.
const nextTurn = setImmediate;

type Kind = "interval" | "timeout" | "child";
interface Work {
  kind: Kind;
  handle: WeakRef<object>;
}

function live({ kind, handle }: Work): boolean {
  const resource = handle.deref();
  if (!resource) return false;
  if (kind === "child") {
    const child = resource as Bun.Subprocess;
    return child.exitCode === null && child.signalCode === null;
  }
  // Bun 1.5: hasRef() is false for both unref'ed and cleared timers.
  // Only the latter have _destroyed set. Ignore foreign/fake handles.
  return "_destroyed" in resource && resource._destroyed === false;
}

function trackPendingWork() {
  const files = new Map<string, Work[]>();
  let current: string | undefined;

  function record(file: string, kind: Kind, handle: unknown): void {
    if (typeof handle !== "object" || handle === null) return;
    const entries = files.get(file) ?? [];
    entries.push({ kind, handle: new WeakRef(handle) });
    files.set(file, entries);
  }

  async function check(next?: string): Promise<void> {
    current = next;
    // Bound the scan even when a callback adds work on every turn during shutdown.
    for (const [file, entries] of [...files]) {
      if (file === next) continue;
      // Keep the bucket open while a pending callback may replace its own timer.
      if (entries.some(live)) {
        await new Promise<void>((resolve) => nextTurn(() => nextTurn(resolve)));
      }
      files.delete(file);
      const counts = { interval: 0, timeout: 0, child: 0 };
      for (const entry of entries) {
        if (live(entry)) counts[entry.kind]++;
      }
      const { interval, timeout, child } = counts;
      if (interval || timeout || child) {
        process.stderr.write(
          `[test-leak] ${file} interval=${interval} timeout=${timeout} child=${child}\n`
        );
      }
    }
  }

  return {
    record,
    beforeTest: () => {
      if (current !== Bun.main) return check(Bun.main);
    },
    finish: () => check(),
  };
}

const pending = trackPendingWork();
const withStartEnvironment = (start: AnySpawn, asyncChild = false): AnySpawn => {
  // An environment that a test builds itself keeps the two files out as well, and keeps no
  // transpiler cache, unless it sets these variables too. `node:child_process` is included: Bun
  // runs it on top of these two functions.
  const complete = (options?: SpawnOptions): SpawnOptions => ({
    ...options,
    env: options?.env
      ? { ...withoutLocalFiles, ...transpilerCache, ...options.env }
      : startEnvironment,
  });
  // `Bun.spawn(["ls"], options)` or `Bun.spawn({ cmd: ["ls"], ...options })`
  return (command, options) => {
    const result = Array.isArray(command)
      ? start(command, complete(options))
      : start(complete(command as SpawnOptions));
    if (asyncChild && runsTests) {
      pending.record(runningTimer?.first?.file ?? runningTimer?.file ?? Bun.main, "child", result);
    }
    return result;
  };
};
Object.assign(Bun, {
  spawn: withStartEnvironment(Bun.spawn as AnySpawn, true),
  spawnSync: withStartEnvironment(Bun.spawnSync as AnySpawn),
});

// Remove that root when the run ends (mt#5853). Only the root made above is ever removed: a state
// folder that a caller set, or that a nested `bun test` inherited, is left alone.
//
// Two events, because neither covers every ending (measured on Bun 1.5.0):
// - A preload's `afterAll` runs once, after the last file's own hooks, when the run passes, fails
//   or hits `--timeout`. `process.on("exit")` does NOT run then.
// - `exit` runs when a test calls `process.exit`, and in a plain `bun --preload` process, where
//   `afterAll` throws because there is no test runner.
//
// `--bail` and every signal (Ctrl-C, SIGTERM, SIGKILL) run neither and leave the folder. There is
// deliberately no SIGTERM handler: with one, a test stuck in a synchronous loop survives SIGTERM,
// and scripts/spawn-with-watchdog.ts relies on SIGTERM ending exactly that process.
//
// The variables stay set afterwards, so a late write from this process or a child still resolves
// inside the temp folder and never in the operator's real state dir.
const removeOwnRoot = (): void => {
  try {
    // eslint-disable-next-line custom/no-real-fs-in-tests -- removes the real temp dir made above
    rmSync(isolatedRoot, { recursive: true, force: true });
  } catch {
    // intentional-swallow: a child may still be writing here; an error would fail a passing run
  }
};
process.once("exit", removeOwnRoot);
let runsTests = true;
try {
  afterAll(removeOwnRoot);
} catch {
  // intentional-swallow: not under `bun test`, so the `exit` handler above does the cleanup
  runsTests = false;
}

// A `process.exit` inside a test process ends the run for every file still to come, without a
// summary. With code 0 that looks like a pass, and it hid for months (mt#5856). So such a call
// says where it came from, and exit code 0 becomes 1. Any other code stays as it is.
//
// The stack at the call is often empty, because a timer starts a new one and the engine drops the
// frames of tail calls. So every timer remembers where it was created. That costs 0.4 microseconds
// and 100 bytes per timer (Bun 1.5.0), because an Error builds its text only when it is read.
//
// Two things the report cannot say: which file led to a tail call in a promise or event callback
// (it then names only the test file that was running), and which timers came between the first and
// the last of a chain.
interface TimerOrigin {
  created: Error;
  /** The test file that was running when the timer was created. */
  file: string;
  /** Set when another timer created this one: the first timer of that chain. */
  first?: TimerOrigin;
}
let runningTimer: TimerOrigin | undefined;

const rememberOrigin = <Start extends typeof setTimeout | typeof setInterval | typeof setImmediate>(
  start: Start,
  kind?: "timeout" | "interval"
): Start =>
  new Proxy(start, {
    apply(target, self, [callback, ...rest]: unknown[]) {
      if (typeof callback !== "function") return Reflect.apply(target, self, [callback, ...rest]);
      const origin: TimerOrigin = {
        created: new Error(),
        file: Bun.main,
        first: runningTimer?.first ?? runningTimer,
      };
      const run = function (this: unknown, ...args: unknown[]): unknown {
        const before = runningTimer;
        runningTimer = origin;
        try {
          return Reflect.apply(callback, this, args);
        } finally {
          runningTimer = before;
        }
      };
      const handle = Reflect.apply(target, self, [run, ...rest]);
      if (kind) pending.record(origin.first?.file ?? origin.file, kind, handle);
      return handle;
    },
  });

const callersIn = (error: Error): string =>
  (error.stack ?? "")
    .split("\n")
    .filter((line) => /^\s+at (?!unknown$)/.test(line) && !line.includes(import.meta.path))
    .join("\n");
const describeTimer = ({ created, file }: TimerOrigin): string =>
  `a timer created while ${file} ran:\n${callersIn(created)}`;

if (runsTests) {
  beforeEach(pending.beforeTest);
  afterAll(pending.finish);
  globalThis.setTimeout = rememberOrigin(setTimeout, "timeout");
  globalThis.setInterval = rememberOrigin(setInterval, "interval");
  globalThis.setImmediate = rememberOrigin(setImmediate);

  const exit = process.exit.bind(process);
  process.exit = (code) => {
    // The operating system keeps the lowest 8 bits, so 256 would also end as 0.
    const status = Number(code ?? process.exitCode ?? 0) & 0xff || 1;
    const callers = callersIn(new Error());
    const report = [
      `::error::process.exit(${code ?? ""}) was called inside the test process while ${Bun.main} ran.`,
      `It ends the run without a summary, so the run fails with exit code ${status}.`,
      callers && `Called from:\n${callers}`,
      runningTimer && `Called in ${describeTimer(runningTimer)}`,
      runningTimer?.first &&
        `The first timer in that chain was ${describeTimer(runningTimer.first)}`,
      !callers &&
        !runningTimer &&
        "The caller is unknown: a promise or event callback, maybe from an earlier test file.",
    ];
    // Without this, output that is still waiting is lost when the process ends.
    enableSynchronousStdout();
    const text = report.filter(Boolean).join("\n").replaceAll(join(checkout, "/"), "");
    process.stderr.write(`\n${text}\n`);
    return exit(status);
  };
}

// Global test setup - logger mocks apply to all tests
// Use Bun's mock system to replace the logger module
// This prevents any console output during tests while preserving logging functionality
mock.module("../src/utils/logger", () => ({
  log: {
    ...mockLogger,
    info: mock(() => {}),
    cli: mock(() => {}),
    debug: mock(() => {}),
    warn: mock(() => {}),
    error: mock(() => {}),
  },
  createConfigurableLogger: () => mockLogger,
  createLogger: () => mockLogger,
  isStructuredMode: () => false,
  isHumanMode: () => true,
}));

// Mock additional relative paths to the logger
mock.module("../../utils/logger", () => ({
  log: {
    ...mockLogger,
    info: mock(() => {}),
    cli: mock(() => {}),
    debug: mock(() => {}),
    warn: mock(() => {}),
    error: mock(() => {}),
  },
  createConfigurableLogger: () => mockLogger,
  createLogger: () => mockLogger,
  isStructuredMode: () => false,
  isHumanMode: () => true,
}));

mock.module("../../../utils/logger", () => ({
  log: {
    ...mockLogger,
    info: mock(() => {}),
    cli: mock(() => {}),
    debug: mock(() => {}),
    warn: mock(() => {}),
    error: mock(() => {}),
  },
  createConfigurableLogger: () => mockLogger,
  createLogger: () => mockLogger,
  isStructuredMode: () => false,
  isHumanMode: () => true,
}));

// Mock utils/logger from different directory levels
mock.module("../../src/utils/logger", () => ({
  log: {
    ...mockLogger,
    info: mock(() => {}),
    cli: mock(() => {}),
    debug: mock(() => {}),
    warn: mock(() => {}),
    error: mock(() => {}),
  },
  createConfigurableLogger: () => mockLogger,
  createLogger: () => mockLogger,
  isStructuredMode: () => false,
  isHumanMode: () => true,
}));

// Set up global test environment variables
process.env.NODE_ENV = "test";
process.env.MINSKY_LOG_LEVEL = "error";
process.env.MINSKY_LOG_MODE = "STRUCTURED";

// Check for debug mode to bypass console mocking
const isDebugMode = process.env.DEBUG_TESTS === "1" || process.env.DEBUG === "1";

if (isDebugMode) {
  process.stdout.write("🐛 DEBUG MODE: Console mocking disabled for debugging\n");
} else {
  // Print setup message before mocking console
  process.stdout.write(
    "🔇 Global test setup: Logger and console mocked to prevent output during tests\n"
  );

  // mt#2975: request the shared logger silence its winston Console transports
  // for THIS in-process harness only. A globalThis flag (unlike an env var) does
  // not cross into subprocesses that tests spawn via child_process — those run
  // the real CLI without this preload, so their startup logs (e.g. the MCP
  // "Ready to receive MCP requests via HTTP" readiness marker that
  // start-command.test.ts waits for) still reach stdout.
  (globalThis as Record<string, unknown>)[TEST_LOGGER_SILENCED_FLAG] = true;

  // Mock the console methods globally to prevent any console output during tests
  const _originalConsole = { ...console };
  console.log = mock(() => {});
  console.info = mock(() => {});
  console.warn = mock(() => {});
  console.error = mock(() => {});
  console.debug = mock(() => {});
}

// Export mock logger utilities for tests that need to verify logging behavior
export {
  mockLogger,
  resetMockLogger,
  wasMessageLogged,
  getLoggedErrors,
  getLoggedWarnings,
} from "../src/utils/test-utils/mock-logger";
