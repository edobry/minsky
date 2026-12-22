#!/usr/bin/env bun
/**
 * Runs the tests of `.minsky/hooks` in several `bun test` processes (`bun run test:hooks`).
 *
 * The processes are started and judged by scripts/run-tests-main-sharded.ts: one that is killed,
 * ends early (also with exit code 0) or runs other files than it was given fails the run.
 *
 * Usage:
 *   bun run test:hooks                    the whole suite
 *   bun run test:hooks post-merge-pull    only files whose path contains this text
 *   bun run test:hooks --shards=2         the whole suite in two processes
 *
 * Other flags go to `bun test`. Except for `-t <name>`, write a value as `--flag=value`.
 * The grouping depends only on the files and on scripts/ci/test-shard-weights.json, so
 * `--shards=N` with the N of a CI step gives the same groups as that step.
 */
import { cpus } from "node:os";
import { relative } from "node:path";
import ciWeights from "./ci/test-shard-weights.json";
import { binPackFiles, runShardedSuite, type DurationCache } from "./run-tests-main-sharded";

export const HOOKS_DIR = ".minsky/hooks";

/** The names that `bun test <directory>` takes for test files. */
const TEST_FILES = "**/*{.test,_test,.spec,_spec}.{js,jsx,mjs,cjs,ts,tsx,mts,cts}";

const CASE_TIMEOUT_MS = 15_000;

/** More would save nothing: with four, the process that gets the slowest file ends last. */
const DEFAULT_SHARDS = Math.min(4, cpus().length || 1);

/** Files that must share a process, in the order in which they must load. */
export const RUN_TOGETHER = [
  // Both run every guard's canary, and some canaries keep state under one fixed name in
  // ~/.local/state/minsky/turn-end-scan and /tmp.
  ["canary-runner", "guard-feedback-shape"],
  // The second imports the first, and in a process of its own would run the first one's tests too.
  ["self-containment", "hook-module-inventory"],
].map((names) => names.map((name) => `${HOOKS_DIR}/${name}.test.ts`));

export function discoverHookTests(): string[] {
  const found = new Bun.Glob(`${HOOKS_DIR}/${TEST_FILES}`).scanSync({ cwd: ".", dot: true });
  return [...found].sort();
}

export function parseHookArgs(args: readonly string[]) {
  const selectors: string[] = [];
  const testArgs: string[] = [];
  let shards = DEFAULT_SHARDS;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "-t") testArgs.push(arg, args[++i] ?? "");
    else if (arg.startsWith("--shards=")) shards = Number(arg.slice("--shards=".length));
    else if (arg.startsWith("-")) testArgs.push(arg);
    else selectors.push(arg);
  }
  if (!Number.isInteger(shards) || shards < 1) {
    throw new Error("run-tests-hooks: --shards must be a positive integer");
  }
  return { selectors, shards, testArgs };
}

/** The files that at least one selector names, or all of them without a selector. */
export function selectFiles(files: readonly string[], selectors: readonly string[]): string[] {
  const selected = selectors.map((selector) => {
    const matching = files.filter((file) => file.includes(relative(".", selector)));
    if (matching.length === 0) {
      throw new Error(`run-tests-hooks: no test file in ${HOOKS_DIR} matches "${selector}"`);
    }
    return matching;
  });
  return selectors.length === 0 ? [...files] : [...new Set(selected.flat())].sort();
}

export function planHookShards(
  files: readonly string[],
  shardCount: number,
  weights: DurationCache = ciWeights
): string[][] {
  // Pack each group as one entry, under the name of its first file.
  const entries = new Map(files.map((file) => [file, [file]]));
  for (const group of RUN_TOGETHER) {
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

if (import.meta.main) {
  const { selectors, shards, testArgs } = parseHookArgs(process.argv.slice(2));
  const files = selectFiles(discoverHookTests(), selectors);
  const exitCode = await runShardedSuite({
    script: "run-tests-hooks.ts",
    shardCountOption: "--shards=N",
    files,
    shards: planHookShards(files, shards),
    testArgs: ["--preload", "./tests/setup.ts", `--timeout=${CASE_TIMEOUT_MS}`, ...testArgs],
  });
  process.exit(exitCode);
}
