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
 * diff (see `planRun`). CI runs the whole list and is authoritative. Pre-commit
 * keeps only fast static checks and related tests.
 *
 * Exit code: 0 only if the run passes; non-zero (with a diagnostic on stderr)
 * otherwise.
 */

/**
 * Strip ANSI escape sequences (bun's colorized reporter output) before the
 * line-anchored parsing below. Bun colorizes its summary lines (e.g.
 * `\x1b[0m\x1b[2m 0 fail\x1b[0m`) whenever the child process inherits a
 * `FORCE_COLOR`-set environment — which `Bun.spawnSync({ env: { ...process.env } })`
 * does unconditionally, regardless of whether the child's stdout is a real
 * TTY. Claude Code agent sessions set `FORCE_COLOR=3` in their ambient shell
 * env, so every commit/push from such a session inherited colorized output
 * here. The anchored per-line regexes below (`^ *\d+ fail$`, etc.) never
 * matched a colorized line — the leading/trailing escape codes defeat `^`/`$`
 * — which fail-closed EVERY run in that environment regardless of actual
 * pass/fail (mt#3075, found while committing an unrelated change). Stripping
 * first makes the parser agnostic to whether the child process was
 * colorized; a no-op on already-plain output (CI, non-color terminals).
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTextFileSync } from "@minsky/shared/fs";
import { discoverTestFiles } from "./run-tests-main";
import {
  spawnWithWatchdog,
  resolveWatchdogBudgetMs,
  formatWatchdogTimeout,
  WATCHDOG_BUDGETS_MS,
} from "./spawn-with-watchdog";
import { stripAnsi } from "./lib/strip-csi-ansi";

/**
 * Fail-closed gate over a `bun test` run's combined stdout+stderr, mirroring
 * ci.yml's "Test" step. A run can end early with exit 0 and no completion summary
 * (see docs/testing-patterns.md), so exit code alone is not a trustworthy pass
 * signal. A run
 * counts as passing ONLY when all hold:
 *   - the completion summary line ("Ran N tests across M file(s)") is present,
 *   - the "<N> fail" summary line is present, parseable, and reports 0, and
 *   - the process exit code is 0.
 * A missing/unparseable summary is treated as FAILURE (fail-closed) regardless of
 * exit code — that is exactly the silent-truncation signature. "files?" is
 * load-bearing: bun prints singular "1 file" for a single-file run. "tests?"
 * (mt#3014 finding) is equally load-bearing: bun independently pluralizes the
 * test count too -- a run with exactly one test prints "Ran 1 test across ..."
 * (singular, no trailing s), confirmed empirically against the pinned bun
 * 1.2.21; the original pattern required a literal "tests" and would have
 * fail-closed a genuinely-passing single-test run. Kept aligned with ci.yml's
 * grep logic.
 *
 * ANSI-stripped via `stripAnsi` before line-matching (mt#3075 / mt#3078 —
 * fixed independently on two branches; this is the reconciled single copy).
 *
 * This reads only text, so a test that prints a nested summary can satisfy it.
 * A caller that starts `bun test` itself should use `evaluateReportedRun`.
 */
export function evaluateBunTestSummary(
  rawOutput: string,
  exitCode: number
): { ok: boolean; reason: string } {
  const clean = stripAnsi(rawOutput);
  if (!/Ran \d+ tests? across \d+ files?/.test(clean)) {
    return {
      ok: false,
      reason:
        'no completion summary ("Ran N tests across M files") — the run may have silently ' +
        "truncated (see docs/testing-patterns.md); treating as failure (fail-closed) regardless " +
        `of exit code (${exitCode})`,
    };
  }
  // Last "<N> fail" line, mirroring ci.yml's `grep ... | tail -1`.
  const failLine = clean
    .split("\n")
    .reverse()
    .find((line) => /^ *\d+ fail$/.test(line));
  if (!failLine) {
    return {
      ok: false,
      reason:
        'completion summary present but the "<N> fail" line could not be found — refusing to ' +
        "assume 0 failures (fail-closed)",
    };
  }
  const failMatch = failLine.match(/\d+/);
  if (!failMatch) {
    return {
      ok: false,
      reason: `"<N> fail" line found ("${failLine.trim()}") but its count could not be parsed — refusing to assume 0 failures (fail-closed)`,
    };
  }
  const failCount = Number.parseInt(failMatch[0], 10);
  if (failCount > 0) {
    return { ok: false, reason: `bun test reported ${failCount} failing test(s)` };
  }
  if (exitCode !== 0) {
    return {
      ok: false,
      reason: `bun test exited ${exitCode} despite a clean summary — treating as failure`,
    };
  }
  return { ok: true, reason: "" };
}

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

function readXmlAttribute(attributes: string, name: string): string | undefined {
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

/**
 * Run one runner script as a child `bun` process, capturing its combined output
 * (for gating) while re-emitting it so the invoking hook still shows the test
 * output. AGENT=1 keeps bun's reporter in clean non-interactive mode.
 */
async function runStep(
  script: string,
  args: string[] = []
): Promise<{ exitCode: number; combined: string }> {
  // mt#3156: async spawn under a wall-clock watchdog. `Bun.spawnSync` blocks the
  // JS thread, so no timer could fire to escalate SIGTERM -> SIGKILL — and its
  // own `timeout` option does not enforce (a SIGTERM-ignoring child runs to
  // completion and is reported `exitCode: 0, success: true`). See
  // scripts/spawn-with-watchdog.ts for the measurements.
  const budgetMs = resolveWatchdogBudgetMs(WATCHDOG_BUDGETS_MS.GATED_STEP);
  const result = await spawnWithWatchdog(["bun", script, ...args], {
    budgetMs,
    // This object is MERGED OVER `process.env`, not a replacement — spawnWithWatchdog
    // spreads it (`{ ...process.env, ...options.env }`), as its own `env?` option
    // docstring states. So a caller's env reaches the child: `test:debug`'s
    // DEBUG_TESTS=1 arrives alongside AGENT=1. Noted here because the literal
    // `{ AGENT: "1" }` reads like a replacement at this call site and has
    // already been misread once (PR #2552 R1).
    env: { AGENT: "1" },
  });
  if (result.timedOut) {
    console.error(`\n::error::${formatWatchdogTimeout(script, budgetMs, result)}`);
  }
  return { exitCode: result.exitCode, combined: `${result.stdout}\n${result.stderr}` };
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
    const committed = runGit(["diff", "--name-only", base]);
    const untracked = runGit(["ls-files", "--others", "--exclude-standard"]);
    return `${committed}\n${untracked}`
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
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

if (import.meta.main) {
  // mt#3562: scope the selection to the branch's diff. Set
  // MINSKY_PREPUSH_FULL_SUITE=1 to force the pre-change behavior.
  const forceFull = process.env.MINSKY_PREPUSH_FULL_SUITE === "1";
  const resolvedBase = forceFull ? null : resolveChangedBase();
  const plan = planRun({
    forceFull,
    base: resolvedBase,
    changedFiles: resolvedBase === null ? null : changedFilesSince(resolvedBase),
  });

  console.log(`→ ${plan.reason}`);

  const scopeArgs = plan.base === null ? [] : [`--changed=${plan.base}`];
  console.log("→ Main suite (scripts/run-tests-main.ts)...");
  const reportDir = mkdtempSync(join(tmpdir(), "run-tests-gated-"));
  const reportPath = join(reportDir, "main.xml");
  const main = await runStep("scripts/run-tests-main.ts", [
    ...scopeArgs,
    ...bunReportArgs(reportPath),
  ]);
  const report = readBunRunReport(reportPath);
  rmSync(reportDir, { recursive: true, force: true });

  if (plan.base !== null && !report && main.exitCode === 0 && selectedNothing(main.combined)) {
    console.log(
      "   No affected tests in the main suite for this diff — passing explicitly, not silently."
    );
  } else {
    const gate = evaluateReportedRun({
      output: main.combined,
      exitCode: main.exitCode,
      report,
      // A scoped run has no list to compare with, because bun picks its files.
      files: plan.base === null ? discoverTestFiles() : [],
    });
    if (!gate.ok) {
      console.error(`\nrun-tests-gated.ts: main suite FAILED (fail-closed): ${gate.reason}`);
      process.exit(1);
    }
  }

  console.log("\nrun-tests-gated.ts: passed.");
  process.exit(0);
}
