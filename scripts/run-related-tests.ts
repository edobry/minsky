#!/usr/bin/env bun
/**
 * Fast, changed-file-scoped local test gate (mt#2932).
 *
 * The complement to mt#2716: that task moved the FULL unit suite out of
 * pre-commit (a ~4.3-min per-commit gate is the documented "slow hook ->
 * developers --no-verify it -> worse than no hook" anti-pattern) into
 * `.husky/pre-push` + CI via scripts/run-tests-gated.ts. That left commit
 * time with NO automated test signal at all. This script is the fast middle
 * ground the mt#2716 spec's research pass named (jest --findRelatedTests,
 * vitest related, lint-staged): map staged files to the tests related to
 * them (scripts/find-related-tests.ts) and run ONLY those, well under the
 * 60-90s bypass-risk threshold.
 *
 * Fail-closed gating REUSES `evaluateReportedRun` from
 * scripts/run-tests-gated.ts: each partition is judged by the JUnit report it
 * wrote itself, as the full-suite gate judges its run. A silently truncated
 * run (exit 0, no report) fails this gate, whatever its output says.
 *
 * Design choices (documented rather than silently applied):
 *   - Zero related tests for the staged change => exit 0 (nothing to run;
 *     this is a fast *signal*, not exhaustive coverage -- the full suite at
 *     push time + CI remains authoritative).
 *   - Commit latency is bounded by a per-partition WALL-CLOCK watchdog
 *     (mt#3765), not by a related-test COUNT. The former count cap skipped
 *     over-cap sets entirely, which inverted the risk gradient — a larger
 *     staged change was checked LESS than a smaller one. A partition that
 *     overruns its budget is reported as a TIMEOUT and deferred to the
 *     pre-push/CI full-suite gate; it does not block the commit, and it is
 *     never rendered as a truncation (a different, silent failure).
 *   - Any related test under `src/cockpit/web/**` runs with the
 *     `tests/dom-setup.ts` preload instead of `tests/setup.ts` -- mirrors
 *     bunfig.toml's `pathIgnorePatterns` exclusion of that directory from
 *     the main (non-DOM) suite (see its comment for the happy-dom rationale).
 *     Without this, a change to a widely-imported cockpit source file (e.g.
 *     a shared widget or route payload type) pulls its DOM-dependent test
 *     files into the related set and they fail fast with "document is not
 *     defined" -- first surfaced by mt#2967's session-detail.ts /
 *     RunDetail.tsx changes.
 *   - Any related test under `services/<svc>/**` runs in a separate `bun
 *     test` invocation with cwd set to that service's directory -- the way
 *     CI and the service's own `test` script run it (mt#3776). bunfig.toml's
 *     `pathIgnorePatterns` excludes `services/**` from ROOT-cwd runs even
 *     when the files are named explicitly on the command line, so before
 *     this partition existed an all-services related set was pruned to
 *     nothing: no tests ran, no completion summary printed, and the
 *     fail-closed gate blocked the commit (same shape as the mt#3738
 *     cockpit-web incident, one exclusion pattern over). Running from the
 *     service directory sidesteps the root bunfig entirely (no bunfig.toml
 *     there) and resolves the service's own dependencies.
 *   - A related test that only works with a preload of its own (the files in
 *     `OWN_PRELOAD_TESTS`, which `test:evals-vercel` and
 *     `test:evals-vercel-harbor` start) runs in a separate `bun test`
 *     invocation with that preload, as its package script starts it. A test
 *     checks the list against `package.json`.
 *
 * Wired into pre-commit via src/hooks/pre-commit.ts's `runFastRelatedTests`
 * step (spawns this script and gates the commit on its exit code).
 */
import { join } from "node:path";
import { evaluateReportedRun, runWithBunReport, type BunRunReport } from "./run-tests-gated";
import { findRelatedTestFiles, type FsLike } from "./find-related-tests";
import {
  spawnWithWatchdog,
  resolveWatchdogBudgetMs,
  WATCHDOG_BUDGETS_MS,
} from "./spawn-with-watchdog";

/** One partition's `bun test` outcome, plus its watchdog disposition (mt#3765). */
export interface BunTestRunResult {
  exitCode: number;
  combined: string;
  /**
   * The partition's own JUnit report. Absent when `bun test` did not get to the end: a failure,
   * except for a partition the watchdog stopped, which is deferred before the report is read.
   */
  report: BunRunReport | undefined;
  /** True when the wall-clock watchdog terminated the partition. */
  timedOut: boolean;
  elapsedMs: number;
  budgetMs: number;
  /** Operator-facing diagnostic, present only when `timedOut`. */
  timeoutMessage?: string;
}

/**
 * Bun treats a CLI argument as a test-file PATH only when it starts with
 * "./" or "/" — a bare repo-relative path whose first segment is a
 * dot-directory (e.g. ".minsky/hooks/foo.test.ts") is treated as a NAME
 * filter instead, matches no test file, and the run emits no completion
 * summary — which the fail-closed gate then counts as a failure. First
 * live hit: the mt#2446 commit (2026-07-21), whose related tests live
 * under .minsky/hooks/. Prefix explicitly so every related path is
 * passed as a path.
 */
export function toBunTestPath(file: string): string {
  // NOTE: a bare leading dot (".minsky/hooks/foo.test.ts") is NOT anchored —
  // that is the original bug — so only "/", "./", and "../" pass through.
  return file.startsWith("/") || file.startsWith("./") || file.startsWith("../")
    ? file
    : `./${file}`;
}

/**
 * Git's repository-local environment variables: the list `git rev-parse
 * --local-env-vars` prints, which is the set git itself clears before working
 * in a nested repository (a submodule).
 *
 * A hook inherits some of these from the commit that runs it — `git commit -a`
 * points `GIT_INDEX_FILE` at a temporary index. Tests that build their own
 * throwaway repositories would otherwise write into THAT index, and the commit
 * then fails building its tree on an object it never staged (mt#5381).
 */
export const GIT_REPO_LOCAL_ENV_VARS: readonly string[] = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_OBJECT_DIRECTORY",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE",
  "GIT_PREFIX",
  "GIT_SHALLOW_FILE",
  "GIT_COMMON_DIR",
];

/** The related-test child's extra env: `AGENT=1`, with every repo-local git variable unset. */
export function relatedTestEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { AGENT: "1" };
  for (const name of GIT_REPO_LOCAL_ENV_VARS) env[name] = undefined;
  return env;
}

function getStagedFiles(): string[] {
  const proc = Bun.spawnSync(["git", "diff", "--cached", "--name-only", "--diff-filter=ACM"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return new TextDecoder().decode(proc.stdout).trim().split("\n").filter(Boolean);
}

/**
 * The ignore-pattern set the cockpit-web branch runs under (mt#3738).
 *
 * `bunfig.toml` lists `src/cockpit/web/**` so those DOM tests stay out of the
 * main (non-DOM) suite. That exclusion applies to files named explicitly on the
 * command line too, so the branch below was handing `bun test` a list of paths
 * that bunfig then pruned to nothing: no tests ran, no `Ran N tests` summary was
 * printed, and the fail-closed gate read the silence as a failure. Every commit
 * touching a cockpit-web test was blocked, and the DOM-preload branch had never
 * actually executed a test.
 *
 * `--path-ignore-patterns` REPLACES the bunfig value rather than adding to it,
 * so naming only `services/**` here restores `src/cockpit/web/**`. The whole
 * component suite, scripts/run-tests-components.ts, replaces the value too.
 */
const COCKPIT_WEB_IGNORE_PATTERNS = "services/**";

export async function runBunTest(
  files: string[],
  preload: string = "./tests/setup.ts",
  pathIgnorePatterns?: string,
  cwd?: string,
  /**
   * Caller-supplied wall-clock budget for THIS partition. The gate passes
   * `min(per-partition budget, time left in the total budget)` so the sum over
   * partitions stays bounded — see RELATED_TESTS_TOTAL.
   */
  budgetMsOverride?: number,
  /**
   * The test order of this run (`bun test --seed`), for a caller that must get the same order
   * each time. Without it bun draws a seed of its own, because `bunfig.toml` sets
   * `randomize = true`, and prints it above the counts.
   */
  seed?: number
): Promise<BunTestRunResult> {
  const ignoreArgs = pathIgnorePatterns
    ? [`--path-ignore-patterns=${pathIgnorePatterns}`]
    : ([] as string[]);
  const seedArgs = seed === undefined ? [] : [`--seed=${seed}`];
  // mt#3765: bounded by spawnWithWatchdog, not Bun.spawnSync's `timeout`
  // option. That option does not enforce — mt#3156 measured a child that
  // ignores SIGTERM running to completion under `timeout: 2000` and being
  // reported as a PASS (elapsed=25011ms, exitCode=0, success=true). This gate
  // was the last test-runner surface mt#3156 never migrated.
  const budgetMs =
    budgetMsOverride ?? resolveWatchdogBudgetMs(WATCHDOG_BUDGETS_MS.RELATED_TESTS_PARTITION);
  const { result, report } = await runWithBunReport((reportArgs) =>
    spawnWithWatchdog(
      // mt#3704: deliberately NOT FULL_SUITE_PER_TEST_TIMEOUT_MS. This is the
      // pre-commit related-test gate, whose partition budget is 60s
      // (RELATED_TESTS_PARTITION) — a 100s per-test timer inside it would invert
      // the outer > inner ordering the budget table depends on, and this gate
      // runs a handful of related files rather than competing with 800+.
      [
        "bun",
        "test",
        "--preload",
        preload,
        "--timeout=15000",
        ...reportArgs,
        ...ignoreArgs,
        ...seedArgs,
        ...files,
      ],
      {
        budgetMs,
        env: relatedTestEnv(),
        // mt#3776: service partitions run from the service directory so the
        // root bunfig's pathIgnorePatterns (which prunes services/** even from
        // explicitly-named paths) never applies. Undefined = inherit (root).
        ...(cwd ? { cwd } : {}),
      }
    )
  );
  // No re-emit here: spawnWithWatchdog already writes captured stdout/stderr
  // through to this process (spawn-with-watchdog.ts:213-214) precisely so
  // callers that gate on the text still show it. Writing it again printed the
  // whole partition's output twice.
  return {
    exitCode: result.exitCode,
    combined: `${result.stdout}\n${result.stderr}`,
    report,
    timedOut: result.timedOut,
    elapsedMs: result.elapsedMs,
    budgetMs,
    // Deliberately NOT formatWatchdogTimeout(): that helper frames a timeout as
    // "a HANG, not a test failure" and tells the reader to raise the budget,
    // which is right for the run-MUST-complete gates it was written for
    // (mt#3156) and wrong here. This partition is allowed not to finish, and
    // the common cause is a legitimately slow file, not a hang — telling the
    // operator to raise a pre-commit budget past 84s would be bad advice.
    timeoutMessage: result.timedOut
      ? `the related-test partition hit its ${Math.round(budgetMs / 1000)}s pre-commit ` +
        `wall-clock budget (ran ${Math.round(result.elapsedMs / 1000)}s` +
        `${result.requiredSigkill ? ", required SIGKILL" : ""}) and was stopped.`
      : undefined,
  };
}

/**
 * Run the fast related-test gate against `changedFiles` (repo-relative
 * paths). Returns `{ ok, reason, relatedCount, elapsedMs }` -- exported for
 * unit testing the orchestration logic without spawning real `bun test`
 * processes (tests inject `runner`).
 */
/**
 * Render the gate's SELECTION so a later reader can act on it (mt#4303).
 *
 * The PASS path has always joined `related` into its reason; the FAILURE and
 * TIMEOUT paths reported only `related.length` — a number. That asymmetry put
 * the file list on the one path where nobody needs it and withheld it on the
 * two where someone does, which is why three consecutive mt#3501
 * investigations (its sixth, seventh and eighth instances) each independently
 * recorded that the N-file list "was again not printed" and could not bisect.
 * The list was never missing because an investigator forgot to look; it was
 * never produced.
 *
 * Space-separated rather than comma-separated (the pass path's form) so the
 * tail can be pasted after a `bun test` invocation directly. Note the gate may
 * PARTITION the set — `src/cockpit/web` gets the dom-setup preload, `services/*`
 * runs from the service directory — so a single pasted command reproduces the
 * selection, not necessarily every partition's exact flags.
 *
 * Rendered through `toBunTestPath`, the same anchoring the runner itself uses
 * (PR #3150 R1). Space-separation alone does NOT make the list pasteable: bun
 * reads a bare dot-directory argument such as `.minsky/hooks/guard.test.ts` as
 * a NAME filter rather than a path, so it matches nothing and the run emits no
 * completion summary — a command that looks correct and silently does nothing,
 * which is the failure `toBunTestPath` exists to prevent. Emitting a list the
 * reader cannot actually paste would reintroduce it at the diagnostic layer.
 *
 * The PASS path deliberately keeps its own unanchored, comma-joined rendering:
 * leaving it untouched is one of this task's success criteria, and it reads as
 * a report rather than as arguments.
 */
function describeSelection(related: string[]): string {
  const args = related.map(toBunTestPath).join(" ");
  return `${related.length} related test file(s) selected: ${args}`;
}

/**
 * Test files that only work with a preload of their own, the one their package script names
 * (`test:evals-vercel`, `test:evals-vercel-harbor`). Under the general setup the first of them
 * fails by design: it checks that its stub for the credential stores is loaded. The gate starts
 * each with its own preload, so a commit that changes one of them can pass.
 */
export const OWN_PRELOAD_TESTS: Readonly<Record<string, string>> = {
  "evals/feasibility/vercel/unit.test.ts": "./evals/feasibility/vercel/keychain-stub.ts",
  "evals/feasibility/vercel_harbor/unit.test.ts":
    "./evals/feasibility/vercel_harbor/ci-adapter-stub.mjs",
};

export async function runFastRelatedTestGate(
  changedFiles: string[],
  repoRoot: string,
  deps: { runBunTest?: typeof runBunTest; fs?: FsLike } = {}
): Promise<{ ok: boolean; reason: string; relatedCount: number; elapsedMs: number }> {
  const startMs = Date.now();
  const doRun = deps.runBunTest ?? runBunTest;

  const related = findRelatedTestFiles(changedFiles, repoRoot, { fs: deps.fs });

  if (related.length === 0) {
    return {
      ok: true,
      reason: "no related test files for the staged change -- nothing to run locally",
      relatedCount: 0,
      elapsedMs: Date.now() - startMs,
    };
  }

  // mt#3765: the count-based cap-skip is GONE. It inverted the risk gradient —
  // a set over the cap was skipped entirely and passed, so a LARGER staged
  // change was checked LESS than a smaller one (observed on mt#3656: a 9-file
  // commit passed, its 2-file follow-up was blocked). Commit latency is now
  // bounded by the per-partition wall-clock watchdog instead, which bounds
  // every set the same way regardless of size.

  /**
   * Terminal decision for one partition, or null to continue to the next.
   *
   * The TIMEOUT branch is the one deliberate policy change in mt#3765, and it
   * is deliberately NOT fail-closed. Fail-closed exists for a run that ends
   * early SILENTLY, with exit 0, so that its completeness is unknowable.
   * A watchdog kill is not silent: we know the budget, the elapsed time, and
   * which partition stopped. Treating a known, reported timeout as a commit
   * blocker made this gate unpassable for any change whose related set
   * contains a slow file — with no in-tool override (session_commit cannot set
   * MINSKY_SKIP_RELATED_TESTS, and `git commit` is denied on both Bash and
   * session_exec), which is what stranded mt#3656 and mt#3514.
   *
   * Deferring an unfinished local smoke to `.husky/pre-push` + CI is exactly
   * the under-inclusion trade find-related-tests.ts already documents as
   * accepted. A missing report WITHOUT a timeout still fails closed — that is
   * the real truncation signal. A stopped partition has no report either,
   * which is why the timeout is decided first.
   */
  // Total wall-clock across ALL partitions (PR #2733 R1). A per-partition
  // budget alone leaves the gate's total unbounded in the NUMBER of
  // partitions, and the outer wrapper in related-tests-check.ts treats its own
  // kill as a hard FAILURE — so an unbounded total would reintroduce the
  // unpassable state on the one path where a timeout is not a deferral.
  const totalBudgetMs = resolveWatchdogBudgetMs(WATCHDOG_BUDGETS_MS.RELATED_TESTS_TOTAL);
  const deadlineAt = startMs + totalBudgetMs;
  const remainingMs = () => deadlineAt - Date.now();

  const deferredForTimeout = (
    detail: string
  ): { ok: boolean; reason: string; relatedCount: number; elapsedMs: number } => ({
    ok: true,
    reason:
      `related tests TIMED OUT, not failed -- ${detail} ` +
      `Deferred to the authoritative full-suite gate (.husky/pre-push + CI); ` +
      `the commit is NOT blocked. ${describeSelection(related)}`,
    relatedCount: related.length,
    elapsedMs: Date.now() - startMs,
  });

  const terminalFor = (
    result: BunTestRunResult,
    files: string[],
    failLabel: string
  ): { ok: boolean; reason: string; relatedCount: number; elapsedMs: number } | null => {
    if (result.timedOut) {
      return deferredForTimeout(result.timeoutMessage ?? "the partition was stopped.");
    }
    const gate = evaluateReportedRun({
      output: result.combined,
      exitCode: result.exitCode,
      report: result.report,
      // The report names files relative to the run's directory, without the "./".
      files: files.map((file) => file.replace(/^\.\//, "")),
    });
    if (!gate.ok) {
      return {
        ok: false,
        reason: `${failLabel}: ${gate.reason} -- ${describeSelection(related)}`,
        relatedCount: related.length,
        elapsedMs: Date.now() - startMs,
      };
    }
    return null;
  };

  /**
   * Run one partition inside the TOTAL budget, or defer if the budget is spent.
   * Returns a terminal gate result, or null to continue to the next partition.
   */
  const runPartition = async (
    files: string[],
    failLabel: string,
    preload?: string,
    ignore?: string,
    cwd?: string
  ) => {
    const left = remainingMs();
    if (left <= 0) {
      return deferredForTimeout(
        `the gate hit its ${Math.round(totalBudgetMs / 1000)}s TOTAL pre-commit budget before ` +
          `every partition had run.`
      );
    }
    const partitionBudget = Math.min(
      resolveWatchdogBudgetMs(WATCHDOG_BUDGETS_MS.RELATED_TESTS_PARTITION),
      left
    );
    const result = await doRun(files, preload, ignore, cwd, partitionBudget);
    return terminalFor(result, files, failLabel);
  };

  const cockpitDomFiles = related.filter((f) => f.startsWith("src/cockpit/web/"));
  // mt#3776: services/<svc>/** tests must NOT go through the root-cwd
  // invocation -- bunfig's pathIgnorePatterns prunes them even when named
  // explicitly, silently for a mixed set and fail-closed for an all-services
  // set. Group per service; each group runs from its service directory below.
  // A path directly under services/ with no service segment (no third path
  // part) has no service directory to run from; it stays in the regular
  // partition (unchanged prior behavior for a case that shouldn't exist).
  const serviceGroups = new Map<string, string[]>();
  const serviceFiles: string[] = [];
  for (const f of related) {
    const parts = f.split("/");
    if (parts[0] === "services" && parts.length >= 3 && parts[1]) {
      serviceFiles.push(f);
      const group = serviceGroups.get(parts[1]) ?? [];
      group.push(f);
      serviceGroups.set(parts[1], group);
    }
  }
  const serviceFileSet = new Set(serviceFiles);
  const regularFiles = related.filter(
    (f) => !f.startsWith("src/cockpit/web/") && !serviceFileSet.has(f) && !(f in OWN_PRELOAD_TESTS)
  );

  if (regularFiles.length > 0) {
    const terminal = await runPartition(
      regularFiles.map(toBunTestPath),
      "related tests FAILED (fail-closed)"
    );
    if (terminal) return terminal;
  }

  for (const f of related) {
    const ownPreload = OWN_PRELOAD_TESTS[f];
    if (ownPreload === undefined) continue;
    const terminal = await runPartition(
      [toBunTestPath(f)],
      `related test ${f} FAILED (fail-closed, its own preload)`,
      ownPreload
    );
    if (terminal) return terminal;
  }

  // mt#2967: cockpit-web tests need a DOM environment (happy-dom) via
  // tests/dom-setup.ts, mirroring bunfig.toml's exclusion of this directory
  // from the default (non-DOM) preload -- see this file's module doc.
  if (cockpitDomFiles.length > 0) {
    const terminal = await runPartition(
      cockpitDomFiles.map(toBunTestPath),
      "related cockpit-web tests FAILED (fail-closed, DOM preload)",
      "./tests/dom-setup.ts",
      COCKPIT_WEB_IGNORE_PATTERNS
    );
    if (terminal) return terminal;
  }

  // mt#3776: each service's tests run from that service's directory with the
  // root setup preload addressed relative to it -- the exact invocation the
  // service's own `test` script and CI's per-service step use. Paths are
  // service-relative and ./-anchored so bun treats them as paths, not name
  // filters (same quirk toBunTestPath handles for root-cwd runs).
  for (const [svc, files] of serviceGroups) {
    const serviceDir = join(repoRoot, "services", svc);
    const relativePaths = files.map((f) => `./${f.slice(`services/${svc}/`.length)}`);
    const terminal = await runPartition(
      relativePaths,
      `related services/${svc} tests FAILED (fail-closed, service-directory run)`,
      "../../tests/setup.ts",
      undefined,
      serviceDir
    );
    if (terminal) return terminal;
  }

  return {
    ok: true,
    reason: `${related.length} related test file(s) passed: ${related.join(", ")}`,
    relatedCount: related.length,
    elapsedMs: Date.now() - startMs,
  };
}

if (import.meta.main) {
  const repoRoot = process.cwd();
  const argv = process.argv.slice(2);
  const staged = argv.length > 0 ? argv : getStagedFiles();

  if (staged.length === 0) {
    console.log("run-related-tests.ts: no staged files -- nothing to check.");
    process.exit(0);
  }

  const result = await runFastRelatedTestGate(staged, repoRoot);
  console.log(`run-related-tests.ts: ${result.reason} [${result.elapsedMs}ms]`);

  if (!result.ok) {
    console.error(
      "\nrun-related-tests.ts: fast related-test gate FAILED. Reproduce locally with the exact " +
        "same input:\n" +
        `  bun scripts/run-related-tests.ts ${staged.join(" ")}`
    );
    process.exit(1);
  }
  process.exit(0);
}
