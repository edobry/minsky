#!/usr/bin/env bun
/**
 * Production opt-in parallel-sharded test runner for scripts/run-tests-main.ts (mt#2990).
 *
 * Splits the ~651-file main suite across N concurrently-spawned `bun test`
 * processes and reports ONE aggregated pass/fail result. Reuses (does not
 * re-derive) run-tests-main.ts's file-discovery (`discoverTestFiles`) and
 * mirrors/hardens scripts/run-tests-sharded-prototype.ts's validated
 * shard-splitting / concurrency / aggregation design (mt#2981's Outcome
 * section -- read that before touching this file).
 *
 * Where it runs: CI's `test-unit-part` and `test-forced-tz-part` jobs
 * (.github/workflows/ci.yml, mt#5296) invoke this script as
 * `bun run test:sharded`. It is NOT wired into `bun run test`,
 * `.husky/pre-push`, or `src/hooks/pre-commit.ts`; those still use the serial
 * scripts/run-tests-main.ts. CI uses --ci-shards to pin a sparse snapshot
 * of slow-file weights. Grouping then depends only on checked-in inputs.
 *
 * Parts (mt#5882): `--part=1/2` runs the first of two parts of the suite, which
 * CI gives to separate machines. Every part works out the whole split and
 * reports it with the files it ran, so that a CI job which sees all the reports
 * can tell that together they are the suite. See `describePart`.
 *
 * Native alternative, not adopted: when this file was written the pinned bun
 * (1.2.21) had no `--shard`/`--parallel` flag. The bun pinned now (1.5.0)
 * has both (`bun test --help`), plus `--timings`. `--parallel` implies
 * `--isolate` (a fresh global object per file), which is a different
 * execution model from the one process per shard used here, so swapping it in
 * is a behaviour change to evaluate on its own, not a drop-in.
 *
 * Production hardening over the prototype (mt#2981 PR #2131 review, six
 * findings deliberately deferred to this task -- see mt#2990 spec "Production-
 * hardening requirements"):
 *
 *   1. Shard timeout/abort -- every shard still running after the timeout is
 *      killed together with the processes its tests started, and once ANY
 *      shard is killed its siblings are too, rather than letting the run
 *      stall on one hung process while healthy siblings keep burning CI time
 *      on a run that has already failed. See `runShardsConcurrently`.
 *   2. ANSI sanitization -- captured output is stripped of ANSI escapes
 *      before the completion-summary/fail-count regexes run. Empirically
 *      confirmed necessary during implementation: `FORCE_COLOR=1 bun test`
 *      wraps the "<N> fail" line as `\x1b[31m 1 fail\x1b[0m`, and the
 *      trailing `\x1b[0m` right after "fail" defeats a `^...$`-anchored
 *      pattern (the `$` no longer lands at the literal end of the "fail"
 *      text). See `stripAnsi` / `verifyShard`.
 *   3. Empty-command guard -- `runShardsConcurrently` refuses to spawn any
 *      shard whose `command` array is empty (a caller/config bug), AND this
 *      script's own orchestration skips (never builds a command for) a
 *      shard the bin-packer assigned zero files to, rather than invoking
 *      bare `bun test` with no positional file args -- which would silently
 *      fall back to bun's own default file discovery, running the WRONG
 *      file set instead of erroring or no-opping.
 *   4. Separate stdout/stderr parsing -- confirmed empirically at
 *      implementation time (piped, non-TTY `bun test` invocation, bun
 *      1.2.21): the ENTIRE completion summary (pass/fail counts, "Ran N
 *      tests across M files") is written to stderr; stdout carries only the
 *      "bun test vX.Y.Z (...)" banner. `verifyShard` parses `outcome.stderr`
 *      as the sole, deterministic TEXT source -- it does NOT concatenate
 *      `${stdout}\n${stderr}` (joining two independently-captured streams
 *      with an artificial separator risks a regex spanning that seam, and a
 *      stdout fallback would mask genuine truncation on an empty stderr).
 *   5. Bin-packing completeness assertion -- `assertBinPackCompleteness`
 *      verifies every input file is assigned to exactly one shard (no drops,
 *      no duplicates, no phantom entries) after every `binPackFiles` call.
 *   6. Summary/fail-line contract fidelity -- see
 *      run-tests-main-sharded.test.ts's "matches the CI/pre-push grep
 *      contract" tests, which assert the synthesized `summaryLine`/`failLine`
 *      satisfy the EXACT patterns `.github/workflows/ci.yml` greps for.
 *
 * Each shard is judged by its OWN result (mt#5639). Tests here start nested
 * `bun test` runs whose summaries land in the shard's stderr, so text alone
 * once let a nested "Ran 1 test across 1 file" / "0 fail" replace a shard's
 * real failure, and could hide a shard that stopped early with exit 0. The
 * result now comes from the JUnit report the shard's own process writes when
 * it finishes, to a path a nested run is not given. A shard with no complete
 * report fails, and so does one whose report omits a file it was assigned.
 * See `evaluateReportedRun` in scripts/run-tests-gated.ts.
 *
 * Cross-shard file-targeting hardening (R1 review, mt#2990 -- found via this
 * PR's own live verification against the real suite, not anticipated by the
 * prototype): `bun test <path>` matches positional args as SUBSTRINGS against
 * its own default repo-wide discovery, not as exact single-file targets.
 * Confirmed empirically: `packages/domain/src/**` mirrors several `src/**`
 * paths one-for-one, and an un-prefixed `"src/composition/container.test.ts"`
 * is a literal substring of
 * `"packages/domain/src/composition/container.test.ts"` -- so a shard given
 * the former as a bare arg also runs the latter, regardless of which shard
 * (if any) it was actually bin-packed into. PRIMARY fix: every file arg is
 * prefixed with `./`, which anchors the match and eliminates this collision
 * class (verified). DEFENSE-IN-DEPTH backstop: `detectShardScopeViolations`
 * compares each shard's own JUnit report against its assigned file list and
 * fails that shard closed if anything leaked in, catching any collision
 * class the prefix fix doesn't. See `detectShardScopeViolations`'s docstring
 * for the full empirical repro.
 *
 * Shard count: auto-detected via `os.cpus().length`, capped to the file
 * count (never more shards than files -- an excess shard would otherwise be
 * built with zero files); override with TEST_SHARD_COUNT (must be a positive
 * integer). Shard timeout: TEST_SHARD_TIMEOUT_MS (default below, grounded in
 * the ~130s measured sequential baseline -- mt#2933/mt#2981).
 *
 * Local duration cache: scripts/test-duration-cache.json (gitignored, mt#2990), a
 * flat `{ [filePath]: durationMs }` map updated after local, non-CI runs from
 * each shard's own `--reporter=junit` output (reusing, not re-deriving,
 * scripts/analyze-test-timing.ts's `parseTestcases`) -- NOT via that script's
 * own `--run` single-XML-per-invocation assumption, since a sharded run
 * naturally produces N per-shard XML fragments (mt#2981 Outcome section 1,
 * "implementation-time wrinkle", option (b): a self-updating cache file,
 * decoupled from the JUnit reporter entirely as the read-side input). A file
 * with no history yet (new file, or the very first run) round-robins per
 * `binPackFiles`'s documented cold-start fallback.
 *
 * Each shard's slowest cases and files are printed from that same report,
 * passing or failing (mt#5788). The printing never changes a shard's result.
 *
 * Random order (mt#3575): every shard gets the same `--seed`, a new one unless `--seed=<N>` is
 * given. The run prints it with the command that repeats the order, and for a failed shard the
 * command that runs that one shard again (`--only-shard=<n>`). A shard whose output lacks bun's
 * own seed line fails. See scripts/test-order-seed.ts.
 *
 * Apart from --ci-shards, --part and --only-shard, extra CLI args are forwarded to every shard's `bun test` invocation,
 * mirroring run-tests-main.ts -- EXCEPT `--reporter`/`--reporter-outfile`.
 * Either one would replace the per-shard JUnit report this script judges each
 * shard by (bun honours only the last), so passing one is refused.
 */
import { enableSynchronousStdout } from "@minsky/shared/stdout-sync";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import type TS from "typescript";
import { readTextFileSync } from "@minsky/shared/fs";
import { getLoggableErrorSummary, parseTestcases, type TestCase } from "./analyze-test-timing";
import ciWeights from "./ci/test-shard-weights.json";
import {
  bunReportArgs,
  evaluateReportedRun,
  parseBunRunReport,
  readBunRunReport,
  type BunRunReport,
} from "./run-tests-gated";
import { discoverTestFiles } from "./run-tests-main";
import { FULL_SUITE_PER_TEST_TIMEOUT_MS, killProcessTree } from "./spawn-with-watchdog";
import { binPackFiles as binPackFilesCore } from "./run-tests-sharded-prototype";
import { finishLeftoverCheck, startLeftoverCheck } from "./lib/temp-leftovers";
import {
  HOW_TO_READ_A_REPEAT,
  repeatCommand,
  reportsSeed,
  resolveSeed,
  takeOnlyShard,
  type RepeatRecipe,
} from "./test-order-seed";

// ---------------------------------------------------------------------------
// Configuration (auto-detected, env-var overridable -- never hardcoded)
// ---------------------------------------------------------------------------

export const DURATION_CACHE_PATH = join(import.meta.dir, "test-duration-cache.json");

// Grounded in mt#2933/mt#2981's measured sequential baseline (~130s wall-clock
// for the FULL 651-file suite): a single shard holds only a SUBSET of the
// suite, so it should never legitimately approach that long. 5 minutes gives
// generous headroom for a slow/contended CI runner while still failing a
// genuinely hung process well before a human would give up waiting on it.
export const DEFAULT_SHARD_TIMEOUT_MS = 5 * 60 * 1000;

export function resolveShardCount(
  fileCount: number,
  cpuCount: number = cpus().length || 1
): number {
  const override = process.env.TEST_SHARD_COUNT;
  let requested: number;
  if (override) {
    requested = Number(override);
    if (!Number.isInteger(requested) || requested < 1) {
      throw new Error(
        `run-tests-main-sharded: TEST_SHARD_COUNT must be a positive integer, got "${override}"`
      );
    }
  } else {
    requested = cpuCount;
  }
  // Never more shards than files -- an excess shard would be built with zero
  // files, which this script's orchestration skips rather than spawning (see
  // hardening requirement #3), so capping here just avoids wasted bin-packer
  // work on shards that can never receive a file.
  return Math.max(1, Math.min(requested, fileCount));
}

export function resolveShardTimeoutMs(): number {
  const override = process.env.TEST_SHARD_TIMEOUT_MS;
  if (!override) return DEFAULT_SHARD_TIMEOUT_MS;
  const parsed = Number(override);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(
      `run-tests-main-sharded: TEST_SHARD_TIMEOUT_MS must be a positive number, got "${override}"`
    );
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// ANSI sanitization (production-hardening requirement #2)
// ---------------------------------------------------------------------------

// The standard strip-ansi pattern (sindresorhus/ansi-regex -- widely-used
// community regex, not re-derived from scratch). This repo does not have a
// direct `strip-ansi` dependency (only a transitive one, pinned in
// package.json's `overrides` for an unrelated enquirer/ansi-regex version
// conflict -- see the `_comment_ansi_regex_strip_ansi` note there), and a
// defensive regex this small does not warrant adding a new direct dependency.
const ANSI_PATTERN = new RegExp(
  [
    "[\\u001B\\u009B][[\\]()#;?]*(?:(?:(?:(?:;[-a-zA-Z\\d/#&.:=?%@~_]+)*|[a-zA-Z\\d]+(?:;[-a-zA-Z\\d/#&.:=?%@~_]*)*)?(?:\\u0007|\\u001B\\u005C|\\u009C))",
    "(?:(?:\\d{1,4}(?:;\\d{0,4})*)?[\\dA-PR-TZcf-nq-uy=><~]))",
  ].join("|"),
  "g"
);

export function stripAnsi(input: string): string {
  return input.replace(ANSI_PATTERN, "");
}

// ---------------------------------------------------------------------------
// 1. Shard-splitting -- reuses the prototype's validated greedy-LPT
//    bin-packing algorithm unchanged; adds the completeness assertion
//    (hardening requirement #5) as a wrapper.
// ---------------------------------------------------------------------------

export interface FileDuration {
  path: string;
  /** Historical duration in ms. 0 or undefined means "no history yet". */
  durationMs: number;
}

/**
 * Asserts every file in `files` is assigned to exactly one shard in `shards`
 * -- no drops (would silently reduce coverage), no duplicates (would
 * silently double-run/double-count a file), and no phantom entries (a shard
 * containing a path that was never in the input). Throws with a diagnostic
 * listing the offending paths (truncated to 10) rather than allowing a
 * silently-incomplete run.
 */
export function assertBinPackCompleteness(files: FileDuration[], shards: string[][]): void {
  const expected = new Set(files.map((f) => f.path));
  const assigned = shards.flat();

  const seen = new Set<string>();
  const dupes = new Set<string>();
  for (const p of assigned) {
    if (seen.has(p)) dupes.add(p);
    seen.add(p);
  }
  if (dupes.size > 0) {
    throw new Error(
      `sharded test run: the plan has duplicate file assignment(s) -- a file ` +
        `assigned to more than one shard would be double-run: ${[...dupes].slice(0, 10).join(", ")}` +
        `${dupes.size > 10 ? ", ..." : ""}`
    );
  }

  const missing = [...expected].filter((p) => !seen.has(p));
  if (missing.length > 0) {
    throw new Error(
      `sharded test run: the plan dropped ${missing.length} file(s) that were never ` +
        `assigned to any shard -- this would silently reduce test coverage: ` +
        `${missing.slice(0, 10).join(", ")}${missing.length > 10 ? ", ..." : ""}`
    );
  }

  const extra = [...seen].filter((p) => !expected.has(p));
  if (extra.length > 0) {
    throw new Error(
      `sharded test run: the plan has ${extra.length} file(s) not present in the ` +
        `input file list: ${extra.slice(0, 10).join(", ")}${extra.length > 10 ? ", ..." : ""}`
    );
  }
}

export function binPackFiles(files: FileDuration[], shardCount: number): string[][] {
  const shards = binPackFilesCore(files, shardCount);
  assertBinPackCompleteness(files, shards);
  return shards;
}

// ---------------------------------------------------------------------------
// 2. Concurrency primitive -- `Bun.spawn` fan-out + `Promise.all`, hardened
//    with a native per-process timeout, a shared cross-shard abort, and an
//    empty-command guard (hardening requirements #1 and #3).
// ---------------------------------------------------------------------------

interface WorkerUsage {
  cpuTime?: { user?: unknown; system?: unknown };
  maxRSS?: unknown;
}

function readOptional<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    // intentional-swallow: diagnostics cannot affect worker cleanup or the test verdict.
    return undefined;
  }
}

// Bun 1.5 declares numbers but also returns bigint on supported hosts. Never
// coerce strings or objects, round large counters, or treat a missing value as zero.
function counter(value: unknown): number | null {
  const n = typeof value === "bigint" ? Number(value) : value;
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/** Same monotonic clock for all workers in one run, from spawn to observed exit.
 * Bun reports CPU in microseconds. Keep maxRSS raw across platforms. These
 * are per-process observations, not a system CPU or simultaneous memory peak.
 */
export function shardResources(
  start: number | undefined,
  end: number | undefined,
  read: () => WorkerUsage | undefined
) {
  const startUnixMs = counter(start);
  const endMs = counter(end);
  const usage = readOptional(read);
  const cpu = readOptional(() => usage?.cpuTime);
  return {
    startUnixMs,
    wallMs:
      startUnixMs !== null && endMs !== null && endMs >= startUnixMs ? endMs - startUnixMs : null,
    userUs: counter(readOptional(() => cpu?.user)),
    systemUs: counter(readOptional(() => cpu?.system)),
    maxRssRaw: counter(readOptional(() => usage?.maxRSS)),
  };
}

type ShardResources = ReturnType<typeof shardResources>;

interface ShardDiagnostics {
  read?: (worker: Pick<Bun.Subprocess, "exitCode" | "resourceUsage">) => WorkerUsage | undefined;
  report: (slot: number, sample: ShardResources) => void;
}

export interface ShardCommand {
  label: string;
  command: string[];
}

export interface ShardOutcome {
  label: string;
  stdout: string;
  stderr: string;
  exitCode: number;
  /** true iff this shard was terminated by a signal (its own native timeout,
   * or a shared abort triggered by a sibling's timeout) rather than exiting
   * normally. */
  timedOut: boolean;
  /**
   * This shard's own JUnit report, attached by `attachShardReport`. Undefined
   * when the shard left no complete report, which fails it: a real `bun test`
   * completion always writes one.
   */
  report?: BunRunReport;
  /**
   * Files this shard actually ran (per its own JUnit report) that were NOT in
   * its assigned file list -- cross-shard leakage (R1 review finding, see
   * `detectShardScopeViolations`).
   */
  scopeViolationFiles?: string[];
  /** Assigned files that its JUnit report does not list, so they never ran. */
  missingFiles?: string[];
  /** The run was given a test-name filter (see `evaluateReportedRun`). */
  filtered?: boolean;
  /** The seed this shard was started with. bun must have said that it shuffled with it. */
  expectedSeed?: number;
}

/**
 * Returns the subset of `actualFiles` (files a shard's own JUnit report shows
 * it ran) that are NOT present in `assignedFiles` (the files this shard was
 * bin-packed to run) -- i.e. files that leaked in from elsewhere.
 *
 * Why this is possible at all: `bun test <path>` does NOT treat a positional
 * argument as an exact single-file target. It performs its own default
 * repo-wide test-file discovery (governed by `bunfig.toml`, not this
 * script's `ROOTS`/`EXCLUDE_DIR_PREFIXES`) and matches each given argument as
 * a SUBSTRING against that discovered set. Confirmed empirically against
 * this repo's real suite (R1 review, mt#2990): `packages/domain/src/**`
 * mirrors several `src/**` paths one-for-one (e.g. both
 * `src/composition/container.test.ts` and
 * `packages/domain/src/composition/container.test.ts` exist), and
 * `"src/composition/container.test.ts"` is a literal SUFFIX/substring of
 * `"packages/domain/src/composition/container.test.ts"` -- so a shard given
 * the former as a bare positional arg also runs the latter, regardless of
 * which shard (if any) the latter was actually bin-packed into.
 *
 * The PRIMARY fix (see the orchestration below) prefixes every positional
 * arg with `./`, which anchors the match and empirically eliminates this
 * specific collision class (confirmed: `bun test ./src/composition/container.test.ts`
 * runs exactly one file). This function is the DEFENSE-IN-DEPTH backstop:
 * even with the `./` prefix applied, if some other unanticipated collision
 * class exists, this detects it from data already being parsed (each shard's
 * own JUnit report) and fails the run closed rather than silently accepting
 * inflated/corrupted results -- mirroring this file's `assertBinPackCompleteness`
 * and the project-wide mt#2665 fail-closed philosophy this task already applies
 * elsewhere.
 */
export function detectShardScopeViolations(
  assignedFiles: string[],
  actualFiles: string[]
): string[] {
  const assignedSet = new Set(assignedFiles);
  return actualFiles.filter((f) => !assignedSet.has(f));
}

/** Adds what the shard's own JUnit report says about the files it was assigned. */
export function attachShardReport(
  outcome: ShardOutcome,
  assignedFiles: string[],
  reportPath: string
): ShardOutcome {
  const report = readBunRunReport(reportPath);
  if (!report) return outcome;
  const ran = new Set(report.files);
  return {
    ...outcome,
    report,
    scopeViolationFiles: detectShardScopeViolations(assignedFiles, report.files),
    missingFiles: assignedFiles.filter((file) => !ran.has(file)),
  };
}

export async function runShardsConcurrently(
  shardCommands: ShardCommand[],
  timeoutMs?: number,
  env?: Record<string, string>,
  diagnostics?: ShardDiagnostics
): Promise<ShardOutcome[]> {
  const { outcomes } = await runTimedShards(shardCommands, timeoutMs, env, diagnostics);
  return outcomes;
}

/**
 * Fans out N shard commands as concurrent `Bun.spawn` child processes and
 * awaits all of them via `Promise.all` -- the plain runtime primitive already
 * used elsewhere in this repo's scripts, not a new process-pool/worker
 * dependency (mt#2981 Outcome, community-practice check).
 *
 * After `timeoutMs`, every shard that is still running is killed together with
 * the processes its tests started (mt#5868). Bun.spawn's own `timeout` option
 * kills only the shard: a server that a hung test had started lived on, held
 * the shard's output pipes open, and this function waited for it. Once any
 * shard is terminated by a signal, for whatever reason, its siblings are killed
 * the same way -- the overall run has already failed at that point.
 */
export async function runTimedShards(
  shardCommands: ShardCommand[],
  timeoutMs: number = DEFAULT_SHARD_TIMEOUT_MS,
  env: Record<string, string> = {},
  diagnostics?: ShardDiagnostics,
  clockMs: () => number = Date.now
): Promise<{ outcomes: ShardOutcome[]; wallClockMs: number }> {
  const startedAt = clockMs();
  const empty = shardCommands.filter((c) => c.command.length === 0);
  if (empty.length > 0) {
    throw new Error(
      `run-tests-main-sharded: refusing to spawn shard(s) with an empty command array ` +
        `(${empty.map((c) => c.label).join(", ")}) -- this indicates a misconfiguration upstream ` +
        "(e.g. a shard assigned zero files whose command was built anyway); fix the caller rather " +
        "than spawning an invalid process."
    );
  }

  const running = new Set<Parameters<typeof killProcessTree>[0]>();
  // Every shard killed here calls this again as it ends, and then finds the set empty.
  const stopAll = () => {
    for (const proc of running) {
      running.delete(proc);
      killProcessTree(proc);
    }
  };
  const samples: ShardResources[] = [];
  // The main and hook suites can share a machine but have different process
  // origins. Anchor the monotonic timeline to Unix time to compare their overlap.
  const nowMs = () => Math.floor(performance.timeOrigin + performance.now());
  let outcomes: ShardOutcome[];
  const timer = setTimeout(stopAll, timeoutMs);

  try {
    outcomes = await Promise.all(
      shardCommands.map(async ({ label, command }, slot) => {
        const start = diagnostics ? readOptional(nowMs) : undefined;
        const proc = Bun.spawn(command, {
          stdout: "pipe",
          stderr: "pipe",
          // AGENT=1 mirrors scripts/run-tests-gated.ts's existing convention
          // (keeps bun's reporter in clean non-interactive mode); FORCE_COLOR/
          // NO_COLOR proactively suppress ANSI color at the source, in addition
          // to (not instead of) the defense-in-depth `stripAnsi` parsing below.
          env: { ...process.env, ...env, AGENT: "1", FORCE_COLOR: "0", NO_COLOR: "1" },
        });
        running.add(proc);
        const exited = proc.exited.then((exitCode) => {
          running.delete(proc);
          const end = diagnostics ? readOptional(nowMs) : undefined;
          if (proc.signalCode !== null) stopAll();
          if (diagnostics) {
            samples[slot] = shardResources(start, end, () =>
              diagnostics.read ? diagnostics.read(proc) : proc.resourceUsage()
            );
          }
          return exitCode;
        });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          exited,
        ]);
        // `signalCode` is non-null ONLY when the process was terminated by a
        // signal rather than exiting normally -- a real `bun test` completion
        // always calls process.exit() with a numeric code, so this is a more
        // reliable timeout signal than comparing elapsed wall-clock time
        // against `timeoutMs` (which would be sensitive to host scheduling
        // noise near the boundary).
        return { label, stdout, stderr, exitCode, timedOut: proc.signalCode !== null };
      })
    );
  } finally {
    clearTimeout(timer);
  }
  // The suite ends when the workers and pipes finish. Stop the clock before
  // writing diagnostics so a slow or broken sink cannot pad the suite time.
  const wallClockMs = clockMs() - startedAt;
  if (diagnostics) {
    samples.forEach((sample, slot) => readOptional(() => diagnostics.report(slot, sample)));
  }
  return { outcomes, wallClockMs };
}

// ---------------------------------------------------------------------------
// 3. Aggregation contract -- mirrors the prototype's fail-closed discipline;
//    hardened for ANSI + stream-separation (requirements #2 and #4).
// ---------------------------------------------------------------------------

export interface ShardVerification {
  label: string;
  passed: boolean;
  /** Populated only when passed === false. */
  reason?: string;
  testCount?: number;
  fileCount?: number;
  failCount?: number;
}

/**
 * Verifies ONE shard's outcome with the check it shares with
 * scripts/run-tests-gated.ts (`evaluateReportedRun`: the shard's own JUnit
 * report decides, and its output must agree), hardened per mt#2990's
 * production-hardening requirements:
 *
 *  - A shard terminated by timeout/abort is FAILED immediately, with a
 *    dedicated reason (requirement #1) -- checked before any text parsing.
 *  - Text is stripped of ANSI escapes before either regex runs
 *    (requirement #2).
 *  - Only `outcome.stderr` is parsed -- bun 1.2.21 writes its entire
 *    completion summary there, never to stdout, confirmed empirically at
 *    implementation time; stdout and stderr are never concatenated
 *    (requirement #4).
 */
export function verifyShard(outcome: ShardOutcome): ShardVerification {
  if (outcome.timedOut) {
    return {
      label: outcome.label,
      passed: false,
      reason:
        "shard exceeded its bounded timeout (or was aborted after a sibling did) and was killed -- " +
        "treating as FAILED; a hung shard must never stall the run indefinitely nor pass silently.",
    };
  }

  if (outcome.scopeViolationFiles && outcome.scopeViolationFiles.length > 0) {
    return {
      label: outcome.label,
      passed: false,
      reason:
        `bun ran ${outcome.scopeViolationFiles.length} file(s) not assigned to this shard -- ` +
        "cross-shard substring-match leakage (see detectShardScopeViolations' docstring): " +
        `${outcome.scopeViolationFiles.slice(0, 5).join(", ")}` +
        `${outcome.scopeViolationFiles.length > 5 ? ", ..." : ""} -- failing closed rather than ` +
        "accepting possibly double-counted or cross-contaminated results.",
    };
  }

  const verdict = evaluateReportedRun({
    output: stripAnsi(outcome.stderr),
    exitCode: outcome.exitCode,
    report: outcome.report,
    filtered: outcome.filtered,
  });
  const result = {
    label: outcome.label,
    testCount: verdict.counts?.tests,
    fileCount: verdict.counts?.files,
    failCount: verdict.counts?.failures,
  };
  if (!verdict.ok) return { ...result, passed: false, reason: verdict.reason };

  const seed = outcome.expectedSeed;
  if (seed !== undefined && !reportsSeed(stripAnsi(outcome.stderr), seed)) {
    return {
      ...result,
      passed: false,
      reason:
        `bun was started with --seed=${seed} and did not print that seed, so it ran the tests ` +
        "in the order given, not a random one (does bunfig.toml still set randomize = true?) " +
        "-- treating as FAILED: a run must not pass for a random order that it did not have.",
    };
  }

  if (outcome.missingFiles && outcome.missingFiles.length > 0) {
    return {
      ...result,
      passed: false,
      reason:
        `bun reported no result for ${outcome.missingFiles.length} file(s) assigned to this ` +
        `shard: ${outcome.missingFiles.slice(0, 5).join(", ")}` +
        `${outcome.missingFiles.length > 5 ? ", ..." : ""} -- treating as FAILED.`,
    };
  }

  return { ...result, passed: true };
}

export interface AggregateResult {
  passed: boolean;
  shardResults: ShardVerification[];
  totalTests: number;
  totalFiles: number;
  totalFail: number;
  /** Synthesized in bun's own exact textual shape, for downstream grep
   * compatibility (hardening requirement #6). */
  summaryLine: string;
  failLine: string;
}

/**
 * Verifies every shard independently, then aggregates: the overall run PASSES
 * only if every shard passed. On success, synthesizes a unified
 * completion-summary line in bun's own exact textual shape
 * ("Ran N tests across M files.") plus a "<N> fail" line, so a downstream
 * grep-based gate (.github/workflows/ci.yml's "Test" step, mirrored by
 * .husky/pre-push via scripts/run-tests-gated.ts) would keep matching
 * unchanged if this aggregator's combined output were ever piped through
 * that same gate.
 */
export function aggregateShardResults(outcomes: ShardOutcome[]): AggregateResult {
  const shardResults = outcomes.map(verifyShard);
  const passed = shardResults.every((r) => r.passed);
  const totalTests = shardResults.reduce((s, r) => s + (r.testCount ?? 0), 0);
  const totalFiles = shardResults.reduce((s, r) => s + (r.fileCount ?? 0), 0);
  const totalFail = shardResults.reduce((s, r) => s + (r.failCount ?? 0), 0);

  return {
    passed,
    shardResults,
    totalTests,
    totalFiles,
    totalFail,
    summaryLine: `Ran ${totalTests} tests across ${totalFiles} file${totalFiles === 1 ? "" : "s"}.`,
    failLine: `${totalFail} fail`,
  };
}

// ---------------------------------------------------------------------------
// Duration cache -- self-updating `{ [filePath]: durationMs }` JSON map.
// ---------------------------------------------------------------------------

export type DurationCache = Record<string, number>;

const CI_SHARDS = "--ci-shards";

/** A CI reproduction never depends on, or changes, this machine's timing history. */
export function resolveShardProfile(args: string[], readLocal = readDurationCache) {
  const fixed = args.includes(CI_SHARDS);
  const durations: DurationCache = fixed ? ciWeights : readLocal();
  return {
    durations,
    updateLocal: !fixed,
    testArgs: args.filter((arg) => arg !== CI_SHARDS),
  };
}

/** Only the discovered paths can become test inputs. History supplies costs, never membership. */
export function planShards(
  files: readonly string[],
  shardCount: number,
  args: string[],
  readLocal = readDurationCache
) {
  const profile = resolveShardProfile(args, readLocal);
  const weighted = files.map((path) => ({ path, durationMs: profile.durations[path] ?? 0 }));
  const shards = binPackFiles(weighted, shardCount).filter((shard) => shard.length > 0);
  return { ...profile, shards };
}

// ---------------------------------------------------------------------------
// Parts: one suite split over several CI machines (mt#5882).
// ---------------------------------------------------------------------------

/** One part of a suite, counted from 1. */
export interface Part {
  index: number;
  count: number;
}

const PART = "--part";

/** Takes `--part=<index>/<count>` out of the arguments. */
export function takePart(args: readonly string[]): { part?: Part; rest: string[] } {
  const given = args.filter((arg) => arg === PART || arg.startsWith(`${PART}=`));
  if (given.length === 0) return { rest: [...args] };
  const [, index, count] = /^--part=([1-9]\d*)\/([1-9]\d*)$/.exec(given.join(" ")) ?? [];
  const part = { index: Number(index), count: Number(count) };
  // Also true for a value that did not match, which leaves two NaN.
  if (!(part.index <= part.count)) {
    throw new Error(
      `${PART} takes one <index>/<count>, such as ${PART}=1/2, not "${given.join(" ")}"`
    );
  }
  return { part, rest: args.filter((arg) => !given.includes(arg)) };
}

/** The files of `part`, from a plan that must have exactly as many parts as were asked for. */
export function filesOfPart(plan: readonly string[][], part: Part): string[] {
  const files = plan.length === part.count ? plan[part.index - 1] : undefined;
  if (!files) {
    throw new Error(`cannot split the suite into ${part.count} parts, only into ${plan.length}`);
  }
  return files;
}

/** The main suite, or the part of it that `args` name, split over this machine's processes. */
export function planMainSuite(
  files: readonly string[],
  args: readonly string[],
  readLocal = readDurationCache
) {
  const { part, rest } = takePart(args);
  if (!part) {
    const shardCount = resolveShardCount(files.length);
    return { ...planShards(files, shardCount, rest, readLocal), part: undefined };
  }
  if (!rest.includes(CI_SHARDS)) {
    throw new Error(
      `${PART} needs ${CI_SHARDS}: with the timing history of its own machine, each part would ` +
        "split the suite differently"
    );
  }
  const plan = planShards(files, part.count, rest).shards;
  const own = filesOfPart(plan, part);
  return {
    ...planShards(own, resolveShardCount(own.length), rest),
    part: { suite: "main", index: part.index, plan },
  };
}

const digestOf = (files: readonly string[]): string =>
  createHash("sha256")
    .update([...files].sort().join("\n"))
    .digest("hex");

/**
 * What a part tells the CI job that sees all parts (`Require every CI leg to have succeeded` in
 * ci.yml): the file list of every part as this one planned it, and the list that its own JUnit
 * reports show, as digests. The parts ran the whole suite once when each index is there once, all
 * plans are equal, and each part ran its own entry of the plan. Every part has checked the plan
 * against the test files it found.
 */
export function describePart(
  plan: readonly string[][],
  index: number,
  ran: readonly string[],
  tests: number
) {
  return { part: index, plan: plan.map(digestOf), ran: digestOf(ran), files: ran.length, tests };
}

export function readDurationCache(path: string = DURATION_CACHE_PATH): DurationCache {
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readTextFileSync(path));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as DurationCache;
    }
    console.error(
      `run-tests-main-sharded: duration cache at ${path} was not a JSON object -- ignoring and ` +
        "starting cold (round-robin fallback)."
    );
  } catch (err) {
    console.error(
      `run-tests-main-sharded: could not read/parse duration cache at ${path} ` +
        `(${getLoggableErrorSummary(err)}) -- ignoring and starting cold ` +
        "(round-robin fallback)."
    );
  }
  return {};
}

export function writeDurationCache(cache: DurationCache, path: string = DURATION_CACHE_PATH): void {
  try {
    const sortedKeys = Object.keys(cache).sort();
    writeFileSync(path, `${JSON.stringify(cache, sortedKeys, 2)}\n`);
  } catch (err) {
    console.error(
      `run-tests-main-sharded: failed to persist duration cache to ${path} ` +
        `(${getLoggableErrorSummary(err)}) -- next run falls back to ` +
        "round-robin for files without history. Non-fatal."
    );
  }
}

/**
 * Parses every readable JUnit XML fragment in `junitPaths` (one per shard,
 * reusing scripts/analyze-test-timing.ts's `parseTestcases` rather than
 * re-deriving XML parsing) and sums per-file testcase time in SECONDS. A
 * missing or unparseable fragment (e.g. a shard that crashed before bun's
 * JUnit reporter could flush) is skipped silently -- this is a best-effort
 * performance optimization for the NEXT run's bin-packing, never a
 * pass/fail signal, so it must never throw or affect the aggregate result.
 */
export function collectShardDurationsSec(junitPaths: string[]): Map<string, number> {
  const totals = new Map<string, number>();
  for (const path of junitPaths) {
    if (!existsSync(path)) continue;
    let cases: TestCase[];
    try {
      cases = parseTestcases(readTextFileSync(path));
    } catch {
      continue;
    }
    for (const tc of cases) {
      totals.set(tc.file, (totals.get(tc.file) ?? 0) + tc.timeSec);
    }
  }
  return totals;
}

export function mergeDurationsIntoCache(
  cache: DurationCache,
  freshSec: Map<string, number>
): DurationCache {
  const next = { ...cache };
  for (const [file, sec] of freshSec) {
    next[file] = Math.round(sec * 1000);
  }
  return next;
}

/** CI still inspects JUnit for file leakage, but never touches local timing history. */
export function saveShardTimings(
  profile: ReturnType<typeof resolveShardProfile>,
  collect: () => Map<string, number>,
  write: (cache: DurationCache) => void = writeDurationCache
): void {
  if (!profile.updateLocal) return;
  write(mergeDurationsIntoCache(profile.durations, collect()));
}

// ---------------------------------------------------------------------------
// Slow cases and files. Printing only: nothing here is read to judge a shard.
// ---------------------------------------------------------------------------

export const SLOWEST_SHOWN = 10;

/**
 * Briefer cases are not looked up: only an own limit under 200 ms could mark one, and the lowest
 * in this repository is two seconds. Most files have no longer case, and parsing them all took a
 * good part of the time that this script spends after its shards have ended.
 */
const LOOKED_UP_FROM_SEC = 0.1;

/** The per-case limit this run passes to `bun test`. A forwarded `--timeout` is last, so it wins. */
export function resolveCaseTimeoutMs(testArgs: readonly string[]): number {
  let limit = FULL_SUITE_PER_TEST_TIMEOUT_MS;
  testArgs.forEach((arg, i) => {
    const value = /^--timeout(?:=(.*))?$/.exec(arg);
    if (!value) return;
    const parsed = Number(value[1] ?? testArgs[i + 1]);
    if (parsed > 0) limit = parsed;
  });
  return limit;
}

/** A name written as one string, or as strings joined with `+` to fit the line width. */
function stringOf(ts: typeof TS, node: TS.Expression): string | undefined {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.PlusToken) {
    return undefined;
  }
  const left = stringOf(ts, node.left);
  const right = stringOf(ts, node.right);
  return left === undefined || right === undefined ? undefined : left + right;
}

/** A number written out, as a sum or product, or named by one of `constants`. */
function numberOf(
  ts: typeof TS,
  node: TS.Expression,
  constants: Map<string, TS.Expression>
): number | undefined {
  if (ts.isNumericLiteral(node)) return Number(node.text.replaceAll("_", ""));
  if (ts.isBinaryExpression(node)) {
    const left = numberOf(ts, node.left, constants);
    const right = numberOf(ts, node.right, constants);
    if (left === undefined || right === undefined) return undefined;
    if (node.operatorToken.kind === ts.SyntaxKind.AsteriskToken) return left * right;
    return node.operatorToken.kind === ts.SyntaxKind.PlusToken ? left + right : undefined;
  }
  if (!ts.isIdentifier(node)) return undefined;
  const value = constants.get(node.text);
  if (!value) return undefined;
  constants.delete(node.text); // a constant defined by way of itself must not recurse forever
  const result = numberOf(ts, value, constants);
  constants.set(node.text, value);
  return result;
}

/**
 * Reads the limits a test file's cases set for themselves, which the JUnit report does not
 * record. The lookup returns a number when the declaration of a case sets one, null when it
 * sets none, and undefined when that cannot be told: a computed name, disagreeing namesakes,
 * or a limit that is not a number or a `const` whose name is bound only once in the file.
 *
 * The extension of `path` decides whether `<` can start JSX, as it does when the file runs.
 */
export function ownTimeoutsOf(
  source: string,
  path = "case.test.ts"
): (caseName: string) => number | null | undefined {
  // Keep this lookup synchronous. Short runs without readable case sources should never
  // pay for initializing the compiler. Bun caches the module for subsequent files.
  const ts = require("typescript") as typeof TS;
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const bindings = new Map<string, number>();
  const constants = new Map<string, TS.Expression>();
  const declarations = new Map<string, TS.CallExpression[]>();
  const visit = (node: TS.Node): void => {
    if (
      (ts.isVariableDeclaration(node) ||
        ts.isParameter(node) ||
        ts.isBindingElement(node) ||
        ts.isImportSpecifier(node) ||
        ts.isImportClause(node)) &&
      node.name &&
      ts.isIdentifier(node.name)
    ) {
      bindings.set(node.name.text, (bindings.get(node.name.text) ?? 0) + 1);
      if (
        ts.isVariableDeclaration(node) &&
        node.initializer &&
        ts.getCombinedNodeFlags(node) & ts.NodeFlags.Const
      ) {
        constants.set(node.name.text, node.initializer);
      }
    }
    if (ts.isCallExpression(node) && /^(?:test|it)\b/.test(node.expression.getText(file))) {
      const [title] = node.arguments;
      const name = title && stringOf(ts, title);
      if (name !== undefined) declarations.set(name, [...(declarations.get(name) ?? []), node]);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  // Which binding a repeated name refers to depends on scope, which this does not work out.
  for (const [name, count] of bindings) if (count > 1) constants.delete(name);

  const limitOf = (call: TS.CallExpression) => {
    const option = call.arguments[2];
    if (!option) return null;
    if (!ts.isObjectLiteralExpression(option)) return numberOf(ts, option, constants);
    // A spread or shorthand may carry a timeout that cannot be read here.
    if (!option.properties.every(ts.isPropertyAssignment)) return undefined;
    const timeout = option.properties.find((p) => p.name?.getText(file) === "timeout");
    return timeout && ts.isPropertyAssignment(timeout)
      ? numberOf(ts, timeout.initializer, constants)
      : null;
  };
  return (caseName) => {
    const limits = new Set(declarations.get(caseName)?.map(limitOf));
    return limits.size === 1 ? [...limits][0] : undefined;
  };
}

const seconds = (sec: number): string => `${sec.toFixed(2)}s`;

/**
 * One shard's table: its slowest cases, any other case over half of its own limit, and its
 * slowest files. A leading "!" marks a case over half of its limit.
 */
export function formatSlowReport(
  label: string,
  cases: readonly TestCase[],
  defaultLimitMs: number,
  readSource: (file: string) => string = readTextFileSync
): string {
  const lookups = new Map<string, ReturnType<typeof ownTimeoutsOf> | undefined>();
  const ownLimit = (tc: TestCase) => {
    if (!lookups.has(tc.file)) {
      let lookup: ReturnType<typeof ownTimeoutsOf> | undefined;
      try {
        lookup = ownTimeoutsOf(readSource(tc.file), tc.file);
      } catch {
        // intentional-swallow: the row then says this case's declaration was not read
      }
      lookups.set(tc.file, lookup);
    }
    return lookups.get(tc.file)?.(tc.name);
  };

  const rows = [...cases]
    .sort((a, b) => b.timeSec - a.timeSec)
    .flatMap((tc, rank) => {
      const shown = rank < SLOWEST_SHOWN;
      const overHalfOfDefault = tc.timeSec * 1000 > defaultLimitMs / 2;
      if (!shown && !overHalfOfDefault && tc.timeSec < LOOKED_UP_FROM_SEC) return [];
      const own = ownLimit(tc);
      const limitMs = own ?? defaultLimitMs;
      const overHalf = tc.timeSec * 1000 > limitMs / 2;
      if (!shown && !overHalf) return [];
      const source =
        own === undefined ? "default; own limit not read" : own === null ? "default" : "own";
      return [
        `${overHalf ? "!" : " "} ${seconds(tc.timeSec).padStart(8)} of ${limitMs / 1000}s ` +
          `(${source})  ${tc.file} > ${tc.name.replace(/\s+/g, " ")}`,
      ];
    });

  const files = new Map<string, number>();
  for (const tc of cases) files.set(tc.file, (files.get(tc.file) ?? 0) + tc.timeSec);
  const fileRows = [...files]
    .sort(([, a], [, b]) => b - a)
    .slice(0, SLOWEST_SHOWN)
    .map(([file, sec]) => `  ${seconds(sec).padStart(8)}  ${file}`);

  return [
    `--- ${label}: slowest cases ("!" = over half of its limit) ---`,
    ...rows,
    `--- ${label}: slowest files (summed case time) ---`,
    ...fileRows,
  ].join("\n");
}

/**
 * The cases of a complete report, or undefined when it is incomplete or any case lacks a
 * readable time. `parseTestcases` alone would show an unreadable time as zero.
 */
function readTimedCases(xml: string): TestCase[] | undefined {
  if (!parseBunRunReport(xml)) return undefined;
  const tags = xml.match(/<testcase\b[^>]*>/g) ?? [];
  const timed = tags.every((tag) => /\stime="\d+(?:\.\d+)?(?:e-?\d+)?"/.test(tag));
  return timed ? parseTestcases(xml) : undefined;
}

/** A shard with no readable timings says so. No failure here reaches the caller. */
export function printSlowReports(
  shards: readonly { label: string; reportPath: string }[],
  defaultLimitMs: number,
  print: (text: string) => void = console.log
): void {
  for (const { label, reportPath } of shards) {
    try {
      const cases = readTimedCases(readTextFileSync(reportPath));
      print(
        cases?.length
          ? `\n${formatSlowReport(label, cases, defaultLimitMs)}`
          : `\n--- ${label}: no case timings (its JUnit report is incomplete or has none) ---`
      );
    } catch (err) {
      print(`\n--- ${label}: no case timings (${getLoggableErrorSummary(err)}) ---`);
    }
  }
}

// ---------------------------------------------------------------------------
// Orchestration. `runShardedSuite` is shared with scripts/run-tests-hooks.ts;
// the entry point below it is import.meta.main-guarded (mirrors
// run-tests-main.ts), so this file can also be imported for its exports
// without triggering a real test run as a side effect.
// ---------------------------------------------------------------------------

export interface ShardedSuite {
  /** The script that was started, for messages. */
  script: string;
  /** What sets the number of shards in that script, for messages. */
  shardCountOption: string;
  /** Every file of the suite. */
  files: readonly string[];
  /** The same files, or those of `part`, split over the `bun test` processes. */
  shards: string[][];
  /** Set when this run is one part of the suite. `plan` has the files of every part. */
  part?: { suite: string; index: number; plan: string[][] };
  /** A file in the format of `$GITHUB_OUTPUT`. A part that passes adds what it ran to it. */
  outputPath?: string;
  /** Arguments for every one of those processes, without the files. */
  testArgs: string[];
  /** Gets the path of each shard's JUnit report before it is deleted. */
  onReports?: (reportPaths: string[]) => void;
  /** How this run is started again with the same split, for the command that repeats its order. */
  repeat?: RepeatRecipe;
}

/** Runs the shards side by side and prints one result. Returns the exit code. */
export async function runShardedSuite(suite: ShardedSuite): Promise<number> {
  const { script, shardCountOption, files, shards, part, outputPath, onReports, repeat } = suite;
  let order: ReturnType<typeof resolveSeed> & { only?: number };
  try {
    const { only, rest } = takeOnlyShard(suite.testArgs);
    order = { ...resolveSeed(rest), only };
  } catch (error) {
    console.error(`${script}: ${getLoggableErrorSummary(error)}`);
    return 1;
  }
  const { seed, only, testArgs } = order;
  if (files.length === 0) {
    console.error(
      `${script}: found zero test files -- this is almost certainly a bug in the list of test ` +
        "directories, not a legitimately empty suite. Refusing to report a false-green result."
    );
    return 1;
  }
  const checkSplit = (whole: readonly string[], split: string[][]) =>
    assertBinPackCompleteness(
      whole.map((path) => ({ path, durationMs: 0 })),
      split
    );
  if (part) checkSplit(files, part.plan);
  const own = part ? (part.plan[part.index - 1] ?? []) : files;
  checkSplit(own, shards);

  const callerSuppliesReporter = testArgs.some(
    (a) =>
      a === "--reporter" ||
      a.startsWith("--reporter=") ||
      a === "--reporter-outfile" ||
      a.startsWith("--reporter-outfile=")
  );
  if (callerSuppliesReporter) {
    console.error(
      `${script}: --reporter and --reporter-outfile cannot be passed through. Each ` +
        "shard's own JUnit report is how this script knows the shard finished and what it found. " +
        "For a report of your own, start one `bun test` over the files yourself (for the main " +
        "suite: bun scripts/run-tests-main.ts --reporter=junit --reporter-outfile=<path>). For " +
        "compact output here, use --dots."
    );
    return 1;
  }

  // `--path-ignore-patterns` is not refused: the component suite uses it for files that are not in
  // its list. If it leaves out a file of the list, `verifyShard` fails the shard and names the file.
  const narrowing = testArgs.find((a) => /^--(?:changed|shard)(?:=|$)/.test(a));
  if (narrowing) {
    console.error(
      `${script}: ${narrowing} cannot be passed through. It makes bun leave out files, and this ` +
        "script passes only if every file it was given ran. For the main suite, use " +
        "`bun scripts/run-tests-gated.ts` to run what the branch changed, or pass the flag to " +
        "`bun scripts/run-tests-main.ts`."
    );
    return 1;
  }

  const filtered = testArgs.some((a) => /^(?:-t|--test-name-pattern(?:=|$))/.test(a));
  const shardTimeoutMs = resolveShardTimeoutMs();

  if (only !== undefined && !(only < shards.length)) {
    console.error(
      `${script}: --only-shard=${only} names no process of this run, which has shard-0 to ` +
        `shard-${shards.length - 1}. The numbers hold for one split only: start it as the failed ` +
        "run printed it."
    );
    return 1;
  }

  const shardTmpDir = mkdtempSync(join(tmpdir(), "run-tests-sharded-"));
  // With --only-shard the split is the whole run's and one process of it is started, so that its
  // number and its files are those of the run being repeated.
  const assigned = shards
    .map((assignedFiles, i) => {
      const label = `shard-${i}`;
      return { index: i, label, assignedFiles, reportPath: join(shardTmpDir, `${label}.xml`) };
    })
    .filter((shard) => only === undefined || shard.index === only);

  const shardCommands: ShardCommand[] = assigned.map(({ label, assignedFiles, reportPath }) => {
    const command = [
      "bun",
      "test",
      ...testArgs,
      ...bunReportArgs(reportPath),
      // `./`-prefixed (R1 review, mt#2990): `bun test <path>` matches its
      // positional args as SUBSTRINGS against its own default repo-wide
      // discovery, not as exact single-file targets. Confirmed empirically
      // against this repo's real suite: `packages/domain/src/**` mirrors
      // several `src/**` paths one-for-one, and an un-prefixed
      // `"src/composition/container.test.ts"` is a literal substring of
      // `"packages/domain/src/composition/container.test.ts"` -- so an
      // un-prefixed shard arg can incidentally run a sibling shard's file
      // too. The leading `./` anchors the match and eliminates this
      // collision class (verified: `bun test ./src/composition/container.test.ts`
      // runs exactly the one intended file); bun's own JUnit `file` attribute
      // still reports the un-prefixed form, so this has no effect on the
      // duration-cache key format (verified). `detectShardScopeViolations`
      // below is the defense-in-depth backstop for anything this doesn't
      // catch.
      ...assignedFiles.map((f) => `./${f}`),
    ];
    return { label, command };
  });

  console.log(
    `${script}: ${own.length} file(s)${
      part ? ` of ${files.length}, part ${part.index} of ${part.plan.length},` : ""
    } across ${shardCommands.length} shard(s) ` +
      `(os.cpus().length=${cpus().length}; override with ${shardCountOption}), per-shard timeout ` +
      `${shardTimeoutMs}ms (override with TEST_SHARD_TIMEOUT_MS)...\n`
  );
  assigned.forEach((p) => console.log(`  ${p.label}: ${p.assignedFiles.length} file(s)`));
  const howToRepeat = repeat
    ? ` Repeat this order with:\n  ${repeatCommand(repeat, seed, only)}`
    : "";
  console.log(
    `\n${script}: random test order, seed ${seed}${order.given ? " (given)" : ""}.${howToRepeat}`
  );
  if (repeat && !repeat.exactSplit) {
    console.log(
      "  This run split the files by this machine's timing history, which it now updates, so " +
        "the next run may group them differently. Add --ci-shards for a split that repeats."
    );
  }
  console.log("");

  const leftovers = startLeftoverCheck();
  const reportResources = (slot: number, sample: ShardResources) => {
    // Use the original index even when --only-shard runs one worker in slot zero.
    const shard = assigned[slot]?.index;
    if (shard !== undefined)
      console.log(`[shard-resources] ${JSON.stringify({ shard, ...sample })}`);
  };
  const { outcomes: rawOutcomes, wallClockMs } = await runTimedShards(
    shardCommands,
    shardTimeoutMs,
    leftovers.env,
    process.env.CI === "true" ? { report: reportResources } : undefined
  );

  // Re-emit each shard's own output so a human/CI log still shows real
  // failures and their context, not just the synthesized aggregate below.
  for (const o of rawOutcomes) {
    console.log(`\n=== ${o.label} ===`);
    if (o.stdout) process.stdout.write(o.stdout);
    if (o.stderr) process.stderr.write(o.stderr);
    if (o.timedOut) {
      console.error(
        `::error::${o.label} was terminated (own timeout of ${shardTimeoutMs}ms, or aborted after a sibling's).`
      );
    }
  }

  const outcomes = rawOutcomes.map((outcome, i) => {
    // `assigned` and `rawOutcomes` are index-aligned by construction (one
    // command per shard). Fail loudly if that ever breaks, rather than check a
    // shard against another shard's files.
    const shard = assigned[i];
    if (shard?.label !== outcome.label) {
      throw new Error(
        `${script}: invariant violated -- outcome ${i} is of ${outcome.label}, not of ` +
          `${shard?.label} (${assigned.length} shards, ${rawOutcomes.length} outcomes)`
      );
    }
    return {
      ...attachShardReport(outcome, shard.assignedFiles, shard.reportPath),
      filtered,
      expectedSeed: seed,
    };
  });

  const result = aggregateShardResults(outcomes);

  printSlowReports(assigned, resolveCaseTimeoutMs(testArgs));
  onReports?.(assigned.map((p) => p.reportPath));
  try {
    rmSync(shardTmpDir, { recursive: true, force: true });
  } catch {
    // best-effort cleanup only; a leftover tmp dir is not a correctness issue
  }

  console.log(`\n${script}: wall-clock ${wallClockMs}ms across ${shardCommands.length} shard(s).`);
  const failed = result.shardResults.filter((r) => !r.passed);
  for (const r of failed) console.error(`::error::${r.label}: ${r.reason}`);
  if (repeat && failed.length > 0) {
    console.error(`\n${script}: the test order was random, seed ${seed}. To run a failed process `);
    console.error("again in the same order, and nothing else:");
    for (const r of failed) {
      const index = assigned.find((shard) => shard.label === r.label)?.index;
      console.error(`  ${repeatCommand(repeat, seed, index)}`);
    }
    console.error(HOW_TO_READ_A_REPEAT);
  }
  const cleanupFailure = finishLeftoverCheck(leftovers, result.passed);
  const passed = result.passed && !cleanupFailure;
  // One process is not the part: the job that compares the parts must not hear of it.
  if (part && passed && only === undefined) {
    const ran = outcomes.flatMap((o) => o.report?.files ?? []);
    const done = JSON.stringify(describePart(part.plan, part.index, ran, result.totalTests));
    console.log(`${script}: ${part.suite}-${part.index}=${done}`);
    if (outputPath) appendFileSync(outputPath, `${part.suite}-${part.index}=${done}\n`);
  }
  // Synthesized in bun's own exact textual shape -- see
  // run-tests-main-sharded.test.ts's contract-fidelity tests (hardening
  // requirement #6) for the exact grep patterns this must keep matching.
  console.log(result.summaryLine);
  console.log(result.failLine);
  if (cleanupFailure) process.stderr.write(`${cleanupFailure}\n`);

  return passed ? 0 : 1;
}

if (import.meta.main) {
  enableSynchronousStdout();
  const files = discoverTestFiles();
  const profile = planMainSuite(files, process.argv.slice(2));
  const exitCode = await runShardedSuite({
    script: "run-tests-main-sharded.ts",
    shardCountOption: "TEST_SHARD_COUNT",
    files,
    shards: profile.shards,
    part: profile.part,
    outputPath: process.env.GITHUB_OUTPUT,
    testArgs: [
      "--preload",
      "./tests/setup.ts",
      `--timeout=${FULL_SUITE_PER_TEST_TIMEOUT_MS}`,
      ...profile.testArgs,
    ],
    onReports: (paths) => saveShardTimings(profile, () => collectShardDurationsSec(paths)),
    repeat: {
      env: { TEST_SHARD_COUNT: String(profile.shards.length) },
      command: ["bun", "scripts/run-tests-main-sharded.ts", ...process.argv.slice(2)],
      exactSplit: !profile.updateLocal,
    },
  });
  process.exit(exitCode);
}
