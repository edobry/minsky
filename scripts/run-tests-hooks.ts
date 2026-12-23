#!/usr/bin/env bun
/**
 * Runs the tests of `.minsky/hooks` in several `bun test` processes (`bun run test:hooks`).
 * scripts/run-tests-components.ts runs those of `src/cockpit/web` with the same code
 * (`bun run test:components`).
 *
 * The processes are started and judged by scripts/run-tests-main-sharded.ts: one that is killed,
 * ends early (also with exit code 0) or runs other files than it was given fails the run.
 *
 * Usage, the same for both commands:
 *   bun run test:hooks                    the whole suite
 *   bun run test:hooks post-merge-pull    only files whose path contains this text
 *   bun run test:hooks --shards=2         the whole suite in two processes
 *   bun run test:hooks --part=1/2         the first of two parts, which CI gives to two machines
 *
 * Other flags go to `bun test`. Except for `-t <name>`, write a value as `--flag=value`.
 * The grouping depends only on the files and on scripts/ci/test-shard-weights.json, so
 * `--shards=N` with the N of a CI step gives the same groups as that step.
 */
import { cpus } from "node:os";
import { relative } from "node:path";
import ciWeights from "./ci/test-shard-weights.json";
import {
  binPackFiles,
  filesOfPart,
  runShardedSuite,
  takePart,
  type DurationCache,
} from "./run-tests-main-sharded";

/** A folder whose tests run in processes of their own. */
export interface FolderSuite {
  /** What CI calls it when it runs in parts. */
  name: string;
  /** The script that runs it, for messages. */
  script: string;
  dir: string;
  /** Loaded into each process before its test files, in this order. */
  preloads: string[];
  /** Patterns of files to leave out. A list, also an empty one, replaces the one in bunfig.toml. */
  ignore?: string[];
  /**
   * Files that must share a process, so that they never run at the same time. Inside the process
   * bun runs them in a random order, like all its files: they may not rely on which comes first.
   */
  runTogether: string[][];
}

export const HOOKS_DIR = ".minsky/hooks";

export const HOOK_SUITE: FolderSuite = {
  name: "hooks",
  script: "run-tests-hooks.ts",
  dir: HOOKS_DIR,
  preloads: ["./tests/setup.ts"],
  runTogether: [
    // Both run every guard's canary, and some canaries keep state under one fixed name in
    // ~/.local/state/minsky/turn-end-scan and /tmp.
    ["canary-runner", "guard-feedback-shape"],
  ].map((names) => names.map((name) => `${HOOKS_DIR}/${name}.test.ts`)),
};

/** The names that `bun test <directory>` takes for test files. */
const TEST_FILES = "**/*{.test,_test,.spec,_spec}.{js,jsx,mjs,cjs,ts,tsx,mts,cts}";

const CASE_TIMEOUT_MS = 15_000;

/** More would save little: with four, the process that gets the slowest file ends last. */
const DEFAULT_SHARDS = Math.min(4, cpus().length || 1);

export function discoverTests({ dir, ignore = [] }: FolderSuite): string[] {
  const ignored = ignore.map((pattern) => new Bun.Glob(pattern));
  const found = new Bun.Glob(`${dir}/${TEST_FILES}`).scanSync({ cwd: ".", dot: true });
  return [...found].filter((file) => !ignored.some((glob) => glob.match(file))).sort();
}

export function parseSuiteArgs(args: readonly string[]) {
  const { part, rest } = takePart(args);
  const selectors: string[] = [];
  const testArgs: string[] = [];
  let shards = DEFAULT_SHARDS;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] ?? "";
    if (arg === "-t") testArgs.push(arg, rest[++i] ?? "");
    else if (arg.startsWith("--shards=")) shards = Number(arg.slice("--shards=".length));
    else if (arg.startsWith("-")) testArgs.push(arg);
    else selectors.push(arg);
  }
  if (!Number.isInteger(shards) || shards < 1) {
    throw new Error("--shards must be a positive integer");
  }
  return { selectors, shards, part, testArgs };
}

/** The files that at least one selector names, or all of them without a selector. */
export function selectFiles(
  dir: string,
  files: readonly string[],
  selectors: readonly string[]
): string[] {
  const selected = selectors.map((selector) => {
    const matching = files.filter((file) => file.includes(relative(".", selector)));
    if (matching.length === 0) {
      throw new Error(`no test file in ${dir} matches "${selector}"`);
    }
    return matching;
  });
  return selectors.length === 0 ? [...files] : [...new Set(selected.flat())].sort();
}

export function planProcesses(
  files: readonly string[],
  runTogether: readonly string[][],
  shardCount: number,
  weights: DurationCache = ciWeights
): string[][] {
  // Pack each group as one entry, under the name of its first file.
  const entries = new Map(files.map((file) => [file, [file]]));
  for (const group of runTogether) {
    const [first, ...others] = group.filter((file) => entries.has(file));
    if (first === undefined) continue;
    entries.set(first, [first, ...others]);
    for (const other of others) entries.delete(other);
  }
  const weighted = [...entries].map(([path, members]) => ({
    path,
    durationMs: members.reduce((sum, member) => sum + (weights[member] ?? 0), 0),
  }));
  return binPackFiles(weighted, shardCount)
    .map((shard) => shard.flatMap((path) => entries.get(path) ?? []))
    .filter((shard) => shard.length > 0);
}

/** Runs the suite, or the files of it that `args` select. Returns the exit code. */
export async function runFolderSuite(suite: FolderSuite, args: readonly string[]): Promise<number> {
  const { selectors, shards, part, testArgs } = parseSuiteArgs(args);
  const files = selectFiles(suite.dir, discoverTests(suite), selectors);
  const plan = part && planProcesses(files, suite.runTogether, part.count);
  const own = part && plan ? filesOfPart(plan, part) : files;
  return runShardedSuite({
    script: suite.script,
    shardCountOption: "--shards=N",
    files,
    shards: planProcesses(own, suite.runTogether, shards),
    part: part && plan && { suite: suite.name, index: part.index, plan },
    outputPath: process.env.GITHUB_OUTPUT,
    testArgs: [
      ...suite.preloads.flatMap((path) => ["--preload", path]),
      `--timeout=${CASE_TIMEOUT_MS}`,
      ...(suite.ignore ?? []).map((pattern) => `--path-ignore-patterns=${pattern}`),
      ...testArgs,
    ],
    // The weights are checked in, so the split follows from the files and the two numbers alone.
    repeat: {
      command: [
        "bun",
        `scripts/${suite.script}`,
        ...args.filter((arg) => !arg.startsWith("--shards=")),
        `--shards=${shards}`,
      ],
      exactSplit: true,
    },
  });
}

if (import.meta.main) process.exit(await runFolderSuite(HOOK_SUITE, process.argv.slice(2)));
