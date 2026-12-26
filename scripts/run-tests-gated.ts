#!/usr/bin/env bun
/**
 * Truncation-safe, fail-closed unit-test gate for local git hooks (mt#2716).
 *
 * Runs scripts/run-tests-main.ts, whose file list ci.yml's "Test" step runs in
 * shards, and judges the run by its own JUnit report (`evaluateReportedRun`), as
 * CI does. A run that ends early with exit 0 and no summary can therefore never
 * pass, whatever ended it. Wired into .husky/pre-push (mt#2716).
 *
 * It is deliberately NOT run in pre-commit: a ~4.3-min per-commit gate is the
 * well-documented "slow hook → developers --no-verify it → worse than no hook"
 * anti-pattern, so it runs at push time, where it selects tests from the branch's
 * diff (see `planRun`) and adds workspace consumers, path and folder tests (see
 * `folderTestsFor`). CI runs the whole list and is authoritative. Pre-commit
 * keeps only fast static checks and related tests.
 *
 * Exit code: 0 only if the run passes; non-zero (with a diagnostic on stderr)
 * otherwise.
 */

import { enableSynchronousStdout } from "@minsky/shared/stdout-sync";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import type * as PushOperations from "@minsky/domain/git/push-operations";
import { basename, join, resolve } from "node:path";
import { readTextFileSync } from "@minsky/shared/fs";
import { runsAlways } from "./merge-combination/selection";
import { Dependencies, DEPENDENCY_SOURCE, withRemoved } from "./merge-combination/dependencies";
import {
  collectAllProjectFiles,
  discoverWorkspacePackageDirs,
  realFs,
  type FsLike,
} from "./find-related-tests";
import { discoverTestFiles, toBunTestArgs } from "./run-tests-main";
import {
  spawnWithWatchdog,
  resolveWatchdogBudgetMs,
  formatWatchdogTimeout,
  WATCHDOG_BUDGETS_MS,
  WATCHDOG_CLEANUP_MS,
  FULL_SUITE_PER_TEST_TIMEOUT_MS,
} from "./spawn-with-watchdog";
import { stripAnsi } from "./lib/strip-csi-ansi";
import { finishLeftoverCheck, startLeftoverCheck } from "./lib/temp-leftovers";

// ---------------------------------------------------------------------------
// Judging a run by its own JUnit report (mt#5639)
// ---------------------------------------------------------------------------

/** What one `bun test` process recorded about itself in its JUnit report. */
export interface BunRunReport {
  /** Every registered test. Includes skipped ones and any left out by a `-t` filter. */
  tests: number;
  skipped: number;
  failures: number;
  /** Every test file bun loaded, including files that registered no tests. */
  files: string[];
}

const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export function readXmlAttribute(attributes: string, name: string): string | undefined {
  const value = new RegExp(`\\s${name}="([^"]*)"`).exec(attributes)?.[1];
  return value?.replace(/&(amp|lt|gt|quot|apos);/g, (whole, key) => XML_ENTITIES[key] ?? whole);
}

/**
 * Parses a complete bun JUnit report, or returns undefined for anything else. Bun escapes
 * `<` and `>` in test names and error messages, so a tag matched here is always bun's own.
 */
export function parseBunRunReport(xml: string): BunRunReport | undefined {
  const root = /^\s*(?:<\?xml[^>]*\?>\s*)?<testsuites\b([^>]*)>[\s\S]*<\/testsuites>\s*$/.exec(xml);
  if (!root) return undefined;
  const attributes = root[1] ?? "";
  const tests = Number(readXmlAttribute(attributes, "tests") ?? NaN);
  const skipped = Number(readXmlAttribute(attributes, "skipped") ?? NaN);
  const failures = Number(readXmlAttribute(attributes, "failures") ?? NaN);
  if (![tests, skipped, failures].every(Number.isInteger)) return undefined;

  // The outermost suites are the files; the suites nested inside them are `describe` blocks.
  const files: string[] = [];
  let depth = 0;
  for (const [, closing, suite = ""] of xml.matchAll(/<(\/?)testsuite\b([^>]*)>/g)) {
    if (closing) {
      if (--depth < 0) return undefined;
      continue;
    }
    if (depth++ > 0) continue;
    const file = readXmlAttribute(suite, "file");
    if (file === undefined) return undefined;
    files.push(file);
  }
  return depth === 0 ? { tests, skipped, failures, files } : undefined;
}

export function readBunRunReport(path: string): BunRunReport | undefined {
  if (!existsSync(path)) return undefined;
  return parseBunRunReport(readTextFileSync(path));
}

/** The `bun test` flags that make a run write its report to `path`. */
export function bunReportArgs(path: string): string[] {
  return ["--reporter=junit", `--reporter-outfile=${path}`];
}

/**
 * Gives `run` the flags for a report at a new private path, then reads that report and removes it.
 * The folder is new for every call, so a report of an earlier run cannot be read, and the path is
 * absolute, so it holds for a `bun test` started in another directory.
 */
export async function runWithBunReport<T>(
  run: (reportArgs: string[]) => Promise<T>
): Promise<{ result: T; report: BunRunReport | undefined }> {
  const dir = mkdtempSync(join(resolve(tmpdir()), "bun-run-report-"));
  const path = join(dir, "report.xml");
  try {
    const result = await run(bunReportArgs(path));
    return { result, report: readBunRunReport(path) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface ReportedRunVerdict {
  ok: boolean;
  reason: string;
  /** The run's own counts. Absent when it left no report, because nothing else can supply them. */
  counts?: { tests: number; files: number; failures: number };
}

/**
 * Bun's completion block: the "<N> fail" line, then only the detail lines bun prints there, then
 * "Ran N tests across M files". Matched as one unit so that both counts come from the same run.
 * Any other line in between means the "fail" line belongs to something else.
 */
const COMPLETION_BLOCK = new RegExp(
  [
    /^ *(\d+) fail\n/,
    /(?:(?: *\d+ errors?|snapshots: .*| *(?:\d+ snapshots?, )?\d+ expect\(\) calls?)\n)*/,
    /Ran (\d+) tests? across (\d+) files?/,
  ]
    .map((part) => part.source)
    .join(""),
  "gm"
);

/**
 * Decides whether one `bun test` process passed, from the JUnit report it wrote plus its output
 * and exit code.
 *
 * Bun writes the report itself, to a path only the runner chose, after its last test file. A
 * process that stops early leaves none, even when it exits 0. Output is different: a test can
 * print a nested run's "Ran 1 test across 1 file" and "0 fail" into the same stream. So the
 * report supplies the result, and printed text can only add a reason to fail: it must still
 * contain a completion block with the report's counts.
 *
 * Bun colors these lines when the child inherits `FORCE_COLOR`, as agent shells set it, so the
 * escape codes are removed before matching.
 */
export function evaluateReportedRun({
  output,
  exitCode,
  report,
  files = [],
  filtered = false,
}: {
  output: string;
  exitCode: number | null;
  report: BunRunReport | undefined;
  /** Every file the run was given. Bun leaves out one it cannot match, and still exits 0. */
  files?: readonly string[];
  /**
   * The run was given a test-name filter. Bun then prints only the tests that matched, while the
   * report also lists the rest as skipped, so the printed count is the lower of the two.
   */
  filtered?: boolean;
}): ReportedRunVerdict {
  if (!report) {
    return {
      ok: false,
      reason:
        `no completion summary of its own: the run left no complete JUnit report (exited ` +
        `${exitCode}). This is the silent-truncation signature (see docs/testing-patterns.md), ` +
        `treated as a failure regardless of exit code. Any summary in its output was printed ` +
        `by a test.`,
    };
  }

  const clean = stripAnsi(output);
  const fewestPrinted = filtered ? report.tests - report.skipped : report.tests;
  const own = [...clean.matchAll(COMPLETION_BLOCK)].findLast(([, failures, tests, files]) => {
    return (
      Number(failures) === report.failures &&
      Number(files) === report.files.length &&
      Number(tests) >= fewestPrinted &&
      Number(tests) <= report.tests
    );
  });
  const counts = {
    tests: filtered && own ? Number(own[2]) : report.tests,
    files: report.files.length,
    failures: report.failures,
  };
  const fail = (reason: string): ReportedRunVerdict => ({ ok: false, reason, counts });

  if (report.failures > 0) {
    return fail(`bun test reported ${report.failures} failing test(s)`);
  }
  if (!/Ran \d+ tests? across \d+ files?/.test(clean)) {
    return fail(`no completion summary in the output (exited ${exitCode}) — fail-closed`);
  }
  if (!own) {
    return fail(
      `the run's JUnit report counts ${report.tests} test(s) in ${report.files.length} file(s) ` +
        `with 0 failures, but the output has no completion summary and "0 fail" line that ` +
        `agree — fail-closed`
    );
  }
  if (exitCode !== 0) {
    return fail(
      `exited ${exitCode} although it reported 0 failures — the non-zero exit contradicts the ` +
        `summary, so this counts as a failure`
    );
  }
  const ran = new Set(report.files);
  const missing = files.filter((file) => !ran.has(file));
  if (missing.length > 0) {
    return fail(
      `bun reported no result for ${missing.length} file(s) it was given: ` +
        `${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ", ..." : ""}`
    );
  }
  return { ok: true, reason: "", counts };
}

/** One finished step of the gate, as {@link evaluateReportedRun} needs it. */
export interface StepRun {
  timedOut?: boolean;
  output: string;
  exitCode: number;
  report: BunRunReport | undefined;
}

/**
 * Run one step as a child `bun` process, capturing its combined output
 * (for gating) while re-emitting it so the invoking hook still shows the test
 * output. AGENT=1 keeps bun's reporter in clean non-interactive mode.
 */
async function runStep(
  name: string,
  args: string[],
  budgetMs: number,
  env: Record<string, string | undefined>
): Promise<StepRun> {
  // mt#3156: async spawn under a wall-clock watchdog. `Bun.spawnSync` blocks the
  // JS thread, so no timer could fire to escalate SIGTERM -> SIGKILL — and its
  // own `timeout` option does not enforce (a SIGTERM-ignoring child runs to
  // completion and is reported `exitCode: 0, success: true`). See
  // scripts/spawn-with-watchdog.ts for the measurements.
  const { result, report } = await runWithBunReport((reportArgs) =>
    spawnWithWatchdog(["bun", ...args, ...reportArgs], {
      budgetMs,
      // This object is MERGED OVER `process.env`, not a replacement — spawnWithWatchdog
      // spreads it (`{ ...process.env, ...options.env }`), as its own `env?` option
      // docstring states. So a caller's env reaches the child: `test:debug`'s
      // DEBUG_TESTS=1 arrives alongside AGENT=1. Noted here because the literal
      // `{ AGENT: "1" }` reads like a replacement at this call site and has
      // already been misread once (PR #2552 R1).
      env: { AGENT: "1", ...env },
    })
  );
  if (result.timedOut) {
    console.error(`\n::error::${formatWatchdogTimeout(name, budgetMs, result)}`);
  }
  return {
    timedOut: result.timedOut,
    exitCode: result.exitCode,
    output: `${result.stdout}\n${result.stderr}`,
    report,
  };
}

// ---------------------------------------------------------------------------
// Change-scoped selection (mt#3562)
// ---------------------------------------------------------------------------

/**
 * Production git runner. Injectable at every call site below so the selection
 * logic is testable without spawning git or depending on the repo's own state.
 */
export function defaultRunGit(args: string[]): string {
  // Bun.spawnSync per `bun_over_node.mdc` (node:child_process is lint-restricted).
  // argv form, not a shell string, so no argument ever goes through shell parsing.
  const result = Bun.spawnSync(["git", ...args], {
    stdout: "pipe",
    stderr: "ignore",
  });
  // Callers treat a throw as "unknown" and fall back to the full suite, so a
  // non-zero git exit must throw rather than return empty output — an empty
  // string would read as "nothing changed", the unsafe direction.
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} exited ${result.exitCode}`);
  }
  return result.stdout.toString();
}

/**
 * Resolve the merge base with the upstream default branch — the ref a push
 * should gate against.
 *
 * A push must gate on everything the BRANCH adds, not only what is currently
 * uncommitted. bun's bare `--changed` default is staged+unstaged+untracked,
 * which for a clean tree at push time selects nothing at all.
 *
 * Returns null when the base cannot be established (no upstream ref, a shallow
 * clone, git unavailable). Callers treat null as "run the full suite" — the
 * fail-closed direction, since an unscoped run is slow but correct while a
 * wrongly-scoped one is fast and blind.
 */
export function resolveChangedBase(
  runGit: (args: string[]) => string = defaultRunGit
): string | null {
  for (const ref of ["origin/main", "origin/master"]) {
    try {
      const base = runGit(["merge-base", "HEAD", ref]).trim();
      if (base.length > 0) return base;
    } catch {
      // Try the next candidate; a missing remote ref is expected, not fatal.
    }
  }
  return null;
}

/**
 * Changed files relative to `base`, unioned with the working tree.
 *
 * Mirrors what bun's `--changed=<ref>` itself considers (verified 2026-08-08:
 * `--changed=HEAD` on a clean tree still reported the untracked files), so
 * `planRun` below sees whether git can read the SAME set bun selects from.
 * Returns null on any git failure — again meaning "assume everything changed".
 */
export function changedFilesSince(
  base: string,
  runGit: (args: string[]) => string = defaultRunGit
): string[] | null {
  try {
    // Keep both sides of a rename. NUL separators preserve spaces and embedded newlines.
    const committed = runGit(["diff", "--name-only", "--no-renames", "-z", base]);
    const untracked = runGit(["ls-files", "--others", "--exclude-standard", "-z"]);
    return [...committed.split("\0"), ...untracked.split("\0")].filter(Boolean);
  } catch {
    return null;
  }
}

/**
 * What this invocation should run. `base === null` means the main suite runs
 * UNSCOPED — the full suite.
 */
export interface RunPlan {
  base: string | null;
  reason: string;
}

/**
 * Decide the run from the three inputs, as one function rather than as
 * conditions spread across the entry point, so that every branch is
 * unit-testable without spawning git or bun.
 *
 * Every uncertainty resolves to the full suite: an unscoped run is slow but
 * correct, a wrongly-scoped one is fast and blind.
 */
export function planRun(input: {
  forceFull: boolean;
  base: string | null;
  changedFiles: string[] | null;
}): RunPlan {
  if (input.forceFull) {
    return {
      base: null,
      reason: "MINSKY_PREPUSH_FULL_SUITE=1 — running the full suite.",
    };
  }
  if (input.base === null) {
    return {
      base: null,
      reason:
        "Could not resolve a merge base with the upstream default branch — running the FULL suite (fail-closed).",
    };
  }
  if (input.changedFiles === null) {
    return {
      base: null,
      reason: "Could not read the changed-file list — running the FULL suite (fail-closed).",
    };
  }
  return {
    base: input.base,
    reason: `Change-scoped against merge base ${input.base.slice(0, 9)}.`,
  };
}

const EMPTY_SELECTION_OUTPUT = new RegExp(
  [
    /^\s*(?:bun test v\S+ \(\w+\)\s+)?/,
    /--changed: (?:no changed files, nothing to run|\d+ changed files?, but no test files are affected)\s+/,
    // The line bun prints when it shuffles (`randomize` in bunfig.toml), in this place only.
    /(?:--seed=\d+\s+)?/,
    /0 pass\s+0 fail\s+Ran 0 tests across 0 files\. \[[^\]\n]*\]\s*$/,
  ]
    .map((part) => part.source)
    .join("")
);

/**
 * Did this `--changed` run legitimately select no test file? Bun then writes no
 * JUnit report, so this is the one case that has to be read from output.
 *
 * It therefore matches the WHOLE output, not a line in it. A run that loads any
 * test file first prints the `tests/setup.ts` preload's banner, and a test can
 * add text to the output but cannot take that banner out.
 */
export function selectedNothing(output: string): boolean {
  return EMPTY_SELECTION_OUTPUT.test(stripAnsi(output));
}

// Scan each delimiter independently: an apostrophe in a double-quoted path is part of
// the name. Leave closing quotes available as starts too, since a quote in a comment or
// another kind of string could otherwise throw off every later pair on that line.
const QUOTED_PATHS = [/"([^"\r\n]*)(?=")/g, /'([^'\r\n]*)(?=')/g, /`([^`\r\n]*)(?=`)/g];

interface Workspace {
  root: string;
  fs?: FsLike;
}

// Bun's --changed can miss imports through a workspace package name. Follow the
// same edges as the merge check, only for diffs touching workspace source.
function workspaceConsumers(changed: readonly string[], { root, fs = realFs }: Workspace) {
  const dirs = discoverWorkspacePackageDirs(root, fs, true);
  const sources = changed.filter(
    (file) => /\.[cm]?[jt]sx?$/.test(file) && dirs.some((dir) => file.startsWith(`${dir}/`))
  );
  if (!sources.length) return new Set<string>();
  const files = collectAllProjectFiles(root, fs, undefined, {
    sourcePattern: DEPENDENCY_SOURCE,
    strict: true,
  });
  const removed = sources.filter((file) => !fs.existsSync(join(root, file)));
  return Dependencies.read(root, files, removed, withRemoved(root, removed, fs), {
    strictWorkspace: true,
  }).reachedByImport(sources);
}

/**
 * Keep every whole-folder check for any change. Also include tests naming a changed file:
 * Bun follows imports but not files read or executed by path. Compare the final filename so
 * that a path assembled from parts still counts, even if a parent directory is computed.
 * A different directory with the same name can cost an extra test. No target has to exist.
 *
 * @param tests The main list. A folder test outside it stays with CI, like its neighbours.
 */
export function folderTestsFor(
  changedFiles: readonly string[],
  tests: readonly string[],
  read: (file: string) => string,
  workspace?: Workspace
): string[] {
  if (changedFiles.length === 0) return [];
  const consumers = workspace && workspaceConsumers(changedFiles, workspace);
  const changed = new Set(changedFiles.map((path) => basename(path)));
  return tests.filter((file) => {
    if (consumers?.has(file)) return true;
    const text = read(file);
    if (runsAlways(file, text)) return true;
    for (const pattern of QUOTED_PATHS) {
      for (const [, literal] of text.matchAll(pattern)) {
        if (literal && changed.has(basename(literal))) return true;
      }
    }
    return false;
  });
}

export function selectGateTests(
  plan: RunPlan,
  changed: readonly string[],
  tests: readonly string[],
  workspace: Workspace
): Pick<GateRun, "plan" | "folderTests"> {
  const read = (file: string) =>
    String((workspace.fs ?? realFs).readFileSync(join(workspace.root, file)));
  if (plan.base === null) return { plan, folderTests: [] };
  try {
    return { plan, folderTests: folderTestsFor(changed, tests, read, workspace) };
  } catch (error) {
    return {
      plan: {
        base: null,
        reason: `Could not determine additional tests (${error instanceof Error ? error.name : "unknown error"}) — running the FULL suite.`,
      },
      folderTests: [],
    };
  }
}

// The hook runs the same command as local validation. Both normal runs must fit the
// default push, including when selection falls back to full. Leave one remote operation
// (DEFAULT_REMOTE_VERIFY_TIMEOUT_MS) for Git. Transfer time itself is not bounded here.
export function startGateBudget(
  env: Record<string, string | undefined>,
  now = () => performance.now()
) {
  if (env.CI === "true" || env.MINSKY_PREPUSH_FULL_SUITE === "1") return undefined;
  // Only a local gate needs Git's timeouts. The other runners also import this file
  // for report parsing, often in a fresh process for each test suite.
  const { DEFAULT_PUSH_CONFIRM_TIMEOUT_MS, DEFAULT_REMOTE_VERIFY_TIMEOUT_MS } =
    require("@minsky/domain/git/push-operations") as typeof PushOperations;
  const deadline =
    now() +
    DEFAULT_PUSH_CONFIRM_TIMEOUT_MS -
    DEFAULT_REMOTE_VERIFY_TIMEOUT_MS -
    WATCHDOG_CLEANUP_MS;
  return {
    remaining: () => Math.floor(deadline - now()),
    main: resolveWatchdogBudgetMs(WATCHDOG_BUDGETS_MS.GATED_STEP, env),
    additional: resolveWatchdogBudgetMs(WATCHDOG_BUDGETS_MS.MAIN, env),
  };
}

// The gate has already applied the caller override. Passing it (or the main
// cap) as the general override would change the budgets of tests inside Bun.
export function gateChildEnv(env: Record<string, string>, innerLimit?: number) {
  return {
    ...env,
    MINSKY_TEST_WATCHDOG_MS: undefined,
    GATED_MAIN_WATCHDOG_CAP_MS: innerLimit === undefined ? undefined : String(innerLimit),
  };
}

export interface GateRun {
  plan: RunPlan;
  /** The main list, which a full run must have run whole. */
  allTests: readonly string[];
  /** See {@link folderTestsFor}. A full run has them in its list already. */
  folderTests: readonly string[];
  budget?: ReturnType<typeof startGateBudget>;
  runMain: (limit: number, innerLimit?: number) => Promise<StepRun>;
  runFiles: (files: string[], limit: number) => Promise<StepRun>;
  say: (line: string) => void;
}

/** Runs the steps of the gate. Returns why it fails, or undefined when it passes. */
export async function runGate({
  plan,
  allTests,
  folderTests,
  budget,
  runMain,
  runFiles,
  say,
}: GateRun): Promise<string | undefined> {
  const mainCut = "main suite exceeded the test budget";
  const additionalCut = "additional tests exceeded the test budget";
  const remaining = budget?.remaining() ?? Infinity;
  const mainMs = budget
    ? Math.min(budget.main, remaining)
    : resolveWatchdogBudgetMs(WATCHDOG_BUDGETS_MS.GATED_STEP);
  if (mainMs <= 0) return mainCut;
  // Reserve cleanup inside the shared deadline, without subtracting it a second
  // time from a shorter caller override. Zero would restore the full default.
  const innerMs = budget
    ? Math.max(1, Math.min(mainMs, remaining - WATCHDOG_CLEANUP_MS))
    : undefined;
  const main = await runMain(mainMs, innerMs);
  if (main.timedOut) return mainCut;
  const scoped = plan.base !== null;
  const ran = new Set(main.report?.files);
  const files = scoped ? folderTests.filter((file) => !ran.has(file)) : [];
  if (scoped && !main.report && main.exitCode === 0 && selectedNothing(main.output)) {
    say(
      "   No affected tests in the main suite for this diff — going on explicitly, not silently."
    );
  } else {
    // A scoped run has no list to compare with, because bun picks its files.
    const verdict = evaluateReportedRun({ ...main, files: scoped ? [] : allTests });
    if (!verdict.ok) {
      // Said, so that a second fault found only on the next push is no surprise.
      if (files.length > 0) {
        say(
          "→ The additional tests were not run, because the main step failed. " +
            "They can still fail after you repair it."
        );
      }
      return `main suite FAILED (fail-closed): ${verdict.reason}`;
    }
  }
  if (files.length === 0) return budget && budget.remaining() <= 0 ? mainCut : undefined;
  say(`→ ${files.length} additional workspace, folder and path test file(s)...`);
  const additionalMs = budget
    ? Math.min(budget.additional, budget.remaining())
    : resolveWatchdogBudgetMs(WATCHDOG_BUDGETS_MS.MAIN);
  if (additionalMs <= 0) return additionalCut;
  const additional = await runFiles(files, additionalMs);
  if (additional.timedOut || (budget && budget.remaining() <= 0)) return additionalCut;
  const verdict = evaluateReportedRun({ ...additional, files });
  return verdict.ok ? undefined : `additional tests FAILED (fail-closed): ${verdict.reason}`;
}

const PUSH_GATE = {
  passed: "passed",
  failed: "failed",
  skipped: "skipped",
  mismatch: "checkout-mismatch",
} as const;
type PushGateResult = (typeof PUSH_GATE)[keyof typeof PUSH_GATE];
type PushEnvironment = Record<string, string | undefined>;

/** One status read ties the branch and commit to the index and worktree being tested. */
function matchesPushCheckout(head: string, branch: string, runGit: (args: string[]) => string) {
  try {
    // Like changedFilesSince, include untracked paths but leave ignored build products alone.
    const records = runGit([
      "--no-optional-locks",
      "status",
      "--porcelain=v2",
      "--branch",
      "-z",
      "--no-ahead-behind",
      "--untracked-files=normal",
      "--ignore-submodules=none",
    ]).split("\0");
    if (records.pop() !== "") return false;
    // Ignore tracking metadata only. Every file, conflict or extra identity record fails closed.
    const metadata = /^# (?:branch\.upstream \S+|branch\.ab \+(?:\d+|\?) -(?:\d+|\?)|stash \d+)$/;
    const identity = records.filter((record) => !metadata.test(record));
    return (
      identity.length === 2 &&
      identity.includes(`# branch.oid ${head}`) &&
      identity.includes(`# branch.head ${branch}`)
    );
  } catch {
    // intentional-swallow: a failed status read must refuse the push without exposing its output.
    return false;
  }
}

/** Guard the entire run, including test selection and cleanup. Never pass a claim to child runs. */
export async function gatePushCheckout(
  env: PushEnvironment | null,
  runTests: () => Promise<boolean>,
  runGit: (args: string[]) => string = defaultRunGit
): Promise<PushGateResult> {
  // Only the hook can request a skip. Direct test runs ignore the hook environment.
  if (env === null) return (await runTests()) ? PUSH_GATE.passed : PUSH_GATE.failed;
  const head = env.MINSKY_EXPECTED_PUSH_HEAD;
  const branch = env.MINSKY_EXPECTED_PUSH_BRANCH;
  delete env.MINSKY_EXPECTED_PUSH_HEAD;
  delete env.MINSKY_EXPECTED_PUSH_BRANCH;
  // Git exports --config-env and -c to hooks. The temporary remote would otherwise
  // participate in branch selection even in unrelated repositories created by tests.
  delete env.GIT_CONFIG_PARAMETERS;
  delete env.MINSKY_PUSH_URL;

  if (!head || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) return PUSH_GATE.mismatch;
  if (!branch || branch === "(detached)" || branch === "HEAD") return PUSH_GATE.mismatch;
  if (!matchesPushCheckout(head, branch, runGit)) return PUSH_GATE.mismatch;
  const skip = env.MINSKY_SKIP_PREPUSH_TESTS === "1";
  if (!skip && !(await runTests())) return PUSH_GATE.failed;
  if (!matchesPushCheckout(head, branch, runGit)) return PUSH_GATE.mismatch;
  return skip ? PUSH_GATE.skipped : PUSH_GATE.passed;
}

async function runTests(budget: ReturnType<typeof startGateBudget>): Promise<boolean> {
  // mt#3562: scope the selection to the branch's diff. Set
  // MINSKY_PREPUSH_FULL_SUITE=1 to force the pre-change behavior.
  const forceFull = process.env.MINSKY_PREPUSH_FULL_SUITE === "1";
  const base = forceFull ? null : resolveChangedBase();
  const changedFiles = base === null ? null : changedFilesSince(base);
  const allTests = discoverTestFiles();
  const { plan, folderTests } = selectGateTests(
    planRun({ forceFull, base, changedFiles }),
    changedFiles ?? [],
    allTests,
    { root: process.cwd() }
  );

  console.log(`→ ${plan.reason}`);
  console.log("→ Main suite (scripts/run-tests-main.ts)...");

  const mainRunner = "scripts/run-tests-main.ts";
  const scopeArgs = plan.base === null ? [] : [`--changed=${plan.base}`];
  const leftovers = startLeftoverCheck();
  const failure = await runGate({
    plan,
    allTests,
    folderTests,
    budget,
    runMain: (limit, innerLimit) =>
      runStep(
        mainRunner,
        [mainRunner, ...scopeArgs],
        limit,
        budget ? gateChildEnv(leftovers.env, innerLimit) : leftovers.env
      ),
    runFiles: (files, limit) =>
      runStep(
        "the additional tests",
        [
          "test",
          "--preload",
          "./tests/setup.ts",
          `--timeout=${FULL_SUITE_PER_TEST_TIMEOUT_MS}`,
          ...toBunTestArgs(files),
        ],
        limit,
        budget ? gateChildEnv(leftovers.env) : leftovers.env
      ),
    say: (line) => console.log(line),
  });
  if (failure !== undefined) process.stderr.write(`\nrun-tests-gated.ts: ${failure}\n`);
  const cleanupFailure = finishLeftoverCheck(leftovers, failure === undefined);
  if (cleanupFailure) process.stderr.write(`${cleanupFailure}\n`);
  return failure === undefined && !cleanupFailure;
}

async function runTestCommand(env: PushEnvironment | null): Promise<void> {
  const budget = startGateBudget(process.env);
  enableSynchronousStdout();
  const result = await gatePushCheckout(env, () => runTests(budget));
  if (result === PUSH_GATE.mismatch) {
    process.stderr.write(
      "Pre-push could not verify a clean checkout at the claimed branch and commit. " +
        "Check the current branch, HEAD and working tree before retrying.\n"
    );
    process.exit(1);
  }
  if (result === PUSH_GATE.failed) process.exit(1);
  if (result === PUSH_GATE.passed) console.log("\nrun-tests-gated.ts: passed.");
  process.exit(0);
}

/** The hook uses this named entry point so an older runner cannot silently ignore a claim. */
export function runClaimedPushGate(): Promise<void> {
  return runTestCommand(process.env);
}

if (import.meta.main) await runTestCommand(null);
