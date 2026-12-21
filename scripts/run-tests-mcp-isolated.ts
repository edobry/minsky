#!/usr/bin/env bun
/**
 * Runs every src/mcp/**.test.ts file in its own separate `bun test` process.
 *
 * Why this exists (mt#2665): `bun test` 1.2.21 silently truncates when
 * several real-MCP-server-subprocess test files under src/mcp run together
 * in the same invocation -- confirmed down to a minimal 4-file combination
 * (disconnect-tracker, drift-gate, presence-write-path, server), and even
 * running ALL 11 files under src/mcp together (with nothing else) truncates.
 * A single file per invocation was, in every case tried during the mt#2665
 * investigation, reliably healthy (proper summary, correct exit code). This
 * script is the mitigation: isolate each file so no unsafe combination of
 * these files ever shares a Bun process. See docs/testing-patterns.md "Root
 * cause, pinned" for the full investigation.
 *
 * Applies the same mt#2665 CI-hardening discipline per sub-invocation: a
 * file's run only counts as passing if it BOTH exits 0 AND prints its own
 * "Ran N tests across M files" completion summary. A missing summary is
 * treated as a failure regardless of exit code (the exact silent-truncation
 * signature this script exists to route around).
 *
 * Cross-file substring-collision hardening (mt#3014): `bun test <path>` does
 * NOT treat a positional argument as an exact single-file target. It performs
 * its own default repo-wide file discovery (subject only to bun's HARD-CODED
 * node_modules/.git exclusion -- confirmed empirically that bunfig.toml's
 * `pathIgnorePatterns` has NO effect at all once ANY positional arg is
 * supplied to `bun test`), then matches each discovered candidate file
 * against the given arg via literal SUBSTRING containment (not a
 * path-segment-aware or anchored match -- confirmed via
 * `bun test sub/foo.test.ts` also running an unrelated
 * `sub/foo.test.ts.extra.test.ts`). Since this script's entire purpose is
 * guaranteeing ONE file per process, an un-prefixed file path that happened
 * to be a literal substring of some OTHER file's path elsewhere in the repo
 * would silently pull that other file into the SAME invocation --
 * defeating the isolation guarantee (and this script's own health check only
 * verifies "a completion summary was printed", not "exactly one file ran", so
 * such a leak would go undetected as long as the combined run still produced
 * a normal-looking summary). No such collision exists in the CURRENT file
 * tree (verified during mt#3014's investigation), but the exposure is
 * structural, not merely historical. Every file arg is prefixed with `./` via
 * `toBunTestArg` below, mirroring the already-validated fix in
 * scripts/run-tests-main-sharded.ts (see that file's header docstring for the
 * full empirical repro) -- anchoring the match and eliminating this
 * collision class.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { toBunTestPath } from "./run-related-tests";
import {
  spawnWithWatchdog,
  resolveWatchdogBudgetMs,
  formatWatchdogTimeout,
  WATCHDOG_BUDGETS_MS,
  FULL_SUITE_PER_TEST_TIMEOUT_MS,
} from "./spawn-with-watchdog";

export const MCP_DIR = "./src/mcp";

// mt#2665 R1 review fix: the docstring above says "**.test.ts" (recursive),
// but the original implementation only read the top-level directory --
// silently skipping src/mcp/middleware/*.test.ts (3 files) and
// src/mcp/stdio-proxy/*.test.ts (1 file). Those 4 files were consequently
// never run by ANY CI step: excluded from the main "Test" step by
// scripts/run-tests-main.ts's src/mcp/** prefix exclusion, and silently
// dropped here too. Recurse properly.
function walk(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const info = statSync(full);
    if (info.isDirectory()) {
      walk(full, out);
    } else if (entry.endsWith(".test.ts")) {
      out.push(full);
    }
  }
}

/**
 * Walks `mcpDir` (defaulting to this script's own MCP_DIR) recursively and
 * returns the sorted list of `*.test.ts` files. Exported (mt#3014) so this
 * script's discovery logic can be exercised without triggering a real `bun
 * test` fan-out as a side effect -- mirrors the `import.meta.main` guard
 * convention already used in scripts/run-tests-main.ts /
 * scripts/run-tests-main-sharded.ts (mt#2932/mt#2990).
 */
export function discoverMcpTestFiles(mcpDir: string = MCP_DIR): string[] {
  const files: string[] = [];
  // Guard the root call: a missing src/mcp should hit the same fail-loud
  // refusal below (R3 non-blocking nit), not a raw readdirSync ENOENT throw.
  if (existsSync(mcpDir)) {
    walk(mcpDir, files);
  }
  files.sort();
  return files;
}

/**
 * Prefixes a single file path with `./` before it is passed to `bun test` as
 * a positional arg (mt#3014 hardening). See this file's header docstring
 * ("Cross-file substring-collision hardening") for why. Reuses
 * scripts/run-related-tests.ts's already-idempotent `toBunTestPath` (R1
 * review, mt#3014) rather than duplicating the startsWith check: it is a
 * no-op for a path that already starts with `./`/`../`/`/`, avoiding a
 * `././`-prefixed arg that would fail to substring-match ANY discovered path.
 */
export function toBunTestArg(file: string): string {
  return toBunTestPath(file);
}

export interface IsolatedRunVerification {
  file: string;
  passed: boolean;
  /** Populated only when passed === false. */
  reason?: string;
}

// NOTE: bun prints singular "1 file" (no trailing "s") for a single-file run
// -- which every invocation of this script is, by construction. The "s?"
// here is load-bearing; without it every file would false-positive as "no
// completion summary" (discovered empirically running this script). "tests?"
// (mt#3014 finding) is equally load-bearing: bun independently pluralizes the
// test count too -- a single-test file (common in per-file isolation runs)
// prints "Ran 1 test across 1 file." (singular, no trailing s), confirmed
// empirically against the pinned bun 1.2.21; without the "?" every file with
// exactly one test would ALSO false-positive as "no completion summary".
const SUMMARY_PATTERN = /Ran \d+ tests? across \d+ files?/;

/**
 * Verifies ONE isolated single-file run using the mt#2665 CI-hardening
 * discipline: a run only counts as passing if it BOTH exits 0 AND prints its
 * own completion summary. A missing summary is treated as a failure
 * regardless of exit code -- the exact silent-truncation signature this
 * script exists to route around. Exported (mt#3014) for unit testing without
 * spawning a real subprocess.
 */
export function verifyIsolatedRun(
  file: string,
  stdout: string,
  stderr: string,
  exitCode: number | null
): IsolatedRunVerification {
  const hasSummary = SUMMARY_PATTERN.test(stdout) || SUMMARY_PATTERN.test(stderr);
  if (!hasSummary) {
    return {
      file,
      passed: false,
      reason:
        `no completion summary printed -- treating as a failure regardless of exit code ` +
        `(${exitCode}). This is the silent-truncation signature this script exists to route ` +
        `around; seeing it on a SINGLE isolated file would be a new and more severe finding ` +
        `than anything in the mt#2665 investigation -- escalate rather than retry.`,
    };
  }
  if (exitCode !== 0) {
    return {
      file,
      passed: false,
      reason: `exited ${exitCode} with a completion summary present (a genuine test failure, not truncation).`,
    };
  }
  return { file, passed: true };
}

// mt#5680: upper bound on concurrent isolated processes. Each file is still its
// own `bun test` process; this only bounds how many run at once. GitHub-hosted
// Linux runners have 4 cores, so the cap equals that count.
export const DEFAULT_MAX_CONCURRENCY = 4;

/**
 * Picks the number of concurrent isolated processes. An explicit value (from
 * `--concurrency=N` / `--serial`) wins and must be a positive integer; within the cap. With no
 * explicit value, uses the core count capped at DEFAULT_MAX_CONCURRENCY.
 */
export function resolveConcurrency(explicit: number | undefined, cores: number): number {
  if (explicit !== undefined) {
    if (!Number.isInteger(explicit) || explicit < 1 || explicit > DEFAULT_MAX_CONCURRENCY) {
      throw new Error(
        `concurrency must be an integer from 1 to ${DEFAULT_MAX_CONCURRENCY}, got ${explicit}`
      );
    }
    return explicit;
  }
  return Math.max(1, Math.min(Math.floor(cores) || 1, DEFAULT_MAX_CONCURRENCY));
}

/** Parses `--serial` (=1) and `--concurrency=N` from argv; undefined when absent. */
export function parseConcurrencyArg(args: readonly string[]): number | undefined {
  const [arg] = args;
  if (arg === undefined) return undefined;
  if (args.length > 1) throw new Error("pass only one of --serial or --concurrency=N");
  if (arg === "--serial") return 1;
  const match = /^--concurrency=(\d+)$/.exec(arg);
  if (!match) throw new Error(`invalid argument ${arg}: use --serial or --concurrency=N`);
  return resolveConcurrency(Number(match[1]), DEFAULT_MAX_CONCURRENCY);
}

export type IsolatedFileOutcome = Omit<IsolatedRunVerification, "file">;

export interface IsolatedRunResult {
  /** One entry per input file, in input order. */
  outcomes: IsolatedRunVerification[];
  failures: IsolatedRunVerification[];
  exitCode: 0 | 1;
}

/**
 * Runs `runFile` for every file with at most `concurrency` in flight. Every file
 * runs exactly once; a thrown error counts as that file's failure rather than
 * aborting the pool; results come back in input order regardless of completion
 * order. An empty file set is refused (fail closed).
 */
export async function runIsolatedFiles(
  files: readonly string[],
  concurrency: number,
  runFile: (file: string, index: number) => Promise<IsolatedFileOutcome>
): Promise<IsolatedRunResult> {
  if (files.length === 0) {
    throw new Error("found zero *.test.ts files under src/mcp -- refusing a false-green result");
  }
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new Error("concurrency must be a positive integer");
  }
  const outcomes: IsolatedRunResult["outcomes"] = new Array(files.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < files.length) {
      const index = next++;
      const file = files[index];
      if (file === undefined) throw new Error(`Missing file at index ${index}`);
      try {
        outcomes[index] = { ...(await runFile(file, index)), file };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        outcomes[index] = { file, passed: false, reason: `runner error: ${message}` };
      }
    }
  };
  const workers = Math.min(concurrency, files.length);
  await Promise.all(Array.from({ length: workers }, worker));
  const failures = outcomes.filter((outcome) => !outcome.passed);
  return { outcomes, failures, exitCode: failures.length === 0 ? 0 : 1 };
}

async function runOneFile(file: string): Promise<IsolatedFileOutcome> {
  // mt#3156: per-file wall-clock watchdog. A hung file is reaped
  // (SIGTERM -> SIGKILL) and counted as a failure so the run fails closed.
  const budgetMs = resolveWatchdogBudgetMs(WATCHDOG_BUDGETS_MS.MCP_ISOLATED_PER_FILE);
  const result = await spawnWithWatchdog(
    [
      "bun",
      "test",
      "--preload",
      "./tests/setup.ts",
      `--timeout=${FULL_SUITE_PER_TEST_TIMEOUT_MS}`,
      toBunTestArg(file),
    ],
    { budgetMs }
  );
  if (result.timedOut) {
    return { passed: false, reason: formatWatchdogTimeout(file, budgetMs, result) };
  }
  return verifyIsolatedRun(file, result.stdout, result.stderr, result.exitCode);
}

// mt#3014: guarded so this script's discovery/verification helpers can be
// imported by a test file without triggering a real `bun test` fan-out +
// process.exit as a side effect of the import -- the same mt#2932/mt#2990
// convention already used by scripts/run-tests-main.ts /
// scripts/run-tests-main-sharded.ts.
if (import.meta.main) {
  const files = discoverMcpTestFiles();

  if (files.length === 0) {
    console.error(
      "run-tests-mcp-isolated.ts: found zero *.test.ts files under src/mcp (recursive) -- this is " +
        "almost certainly a bug (either this script's path is stale, or src/mcp's test files " +
        "moved). Refusing to report a false-green result -- a silently-empty isolation step is " +
        "exactly the failure class this task exists to close."
    );
    process.exit(1);
  }

  const concurrency = resolveConcurrency(
    parseConcurrencyArg(process.argv.slice(2)),
    availableParallelism()
  );
  console.log(
    `run-tests-mcp-isolated.ts: running ${files.length} file(s), each in its own process, ` +
      `concurrency ${concurrency}:\n${files.map((f) => `  - ${f}`).join("\n")}\n`
  );

  const { outcomes, failures, exitCode } = await runIsolatedFiles(files, concurrency, runOneFile);
  for (const { file, passed, reason } of outcomes) {
    if (passed) console.log(`PASS ${file}`);
    else console.error(`::error::${file}: ${reason}`);
  }

  if (failures.length > 0) {
    console.error(
      `\nrun-tests-mcp-isolated.ts: ${failures.length} of ${files.length} file(s) failed.`
    );
  } else {
    console.log(`\nrun-tests-mcp-isolated.ts: all ${files.length} file(s) passed.`);
  }
  process.exitCode = exitCode;
}
