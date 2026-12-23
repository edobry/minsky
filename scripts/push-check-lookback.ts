#!/usr/bin/env bun
/**
 * Looks back, for the two steps of the quick check (docs/push-check.md): what they take on the
 * newest merged commits of `main`, measured by running them, and whether step 1 would have run the
 * tests that failed in CI.
 *
 *   bun scripts/push-check-lookback.ts times --count 50      the whole check for each commit
 *   bun scripts/push-check-lookback.ts step-one --count 15   step 1 alone, in four ways
 *   bun scripts/push-check-lookback.ts report                the tables from what was measured
 *   bun scripts/push-check-lookback.ts failures --from <file>
 *                                                            a list of tests that failed in CI
 *
 * `--newest <commit>` begins at that commit of `main` and not at its head, so that a look-back can
 * be repeated on the same commits.
 *
 * One check at a time, with `nice`, and none while the load average is above `--max-load`. What is
 * measured is kept in the state folder, so a run that was stopped goes on where it was. It never
 * uses the state folder of the trial: its own is `push-check-lookback` beside it.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { MOST_PROCESSES } from "./check-push";
import {
  checkCommit,
  defaultState,
  programsFor,
  REPOSITORY,
  type Settings,
} from "./push-check/commit";
import { FactsCache } from "./push-check/facts";
import { lockIn } from "./push-check/lock";
import {
  baseBefore,
  judge,
  measured,
  renderFailures,
  renderTimes,
  WAYS,
  type CiFailure,
  type Judged,
  type Measured,
} from "./push-check/lookback";
import { select, testsIn, TIME_ZONES } from "./push-check/run";
import { splitSteps } from "./push-check/steps";
import { checkOut, fetchCommit, gitWith, readTree } from "./push-check/tree";

const MEASURED = "lookback-times.jsonl";
const WAIT_MS = 30_000;

function readMeasured(state: string): Measured[] {
  const path = join(state, MEASURED);
  if (!existsSync(path)) return [];
  return String(readFileSync(path))
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
}

/** The newest commits of `main` itself, from one of them on: each is one merged pull request. */
async function newestCommits(
  settings: Settings,
  count: number,
  newest = "refs/heads/main"
): Promise<string[]> {
  const git = gitWith(programsFor(settings).exec);
  const mirror = join(settings.state, "mirror.git");
  await fetchCommit(git, mirror, REPOSITORY, "refs/heads/main", "main");
  const log = await git(
    ...([mirror, "log", "--first-parent", `--max-count=${count}`] as const),
    ...(["--format=%H", newest] as const)
  );
  return log.split("\n").filter(Boolean);
}

async function measure(
  settings: Settings,
  count: number,
  ways: readonly string[],
  maxLoad: number,
  newest?: string
): Promise<number> {
  const commits = await newestCommits(settings, count, newest);
  const known = new Set(readMeasured(settings.state).map(({ head, way }) => `${head} ${way}`));
  const programs = programsFor(settings);
  let stopped = false;
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      stopped = true;
      programs.stopAll();
    });
  }
  for (const head of commits) {
    for (const way of ways) {
      if (known.has(`${head} ${way}`)) continue;
      // Other work on this machine comes first.
      while (!stopped && (loadavg()[0] ?? 0) > maxLoad) await Bun.sleep(WAIT_MS);
      if (stopped) return 2;
      const [atStart = 0] = loadavg();
      const startedAt = performance.now();
      const firstStep = WAYS[way];
      const check = await checkCommit(
        ...([settings, programs, head, { against: `${head}~1` }] as const),
        firstStep === undefined ? {} : { firstOnly: true, firstStep }
      );
      // Stopped half-way: that is no measurement.
      if (stopped) return 2;
      if (check.busy) {
        console.error(check.problem);
        return 2;
      }
      const [atEnd = 0] = loadavg();
      const run = measured(check, way, performance.now() - startedAt, { atStart, atEnd });
      appendFileSync(join(settings.state, MEASURED), `${JSON.stringify(run)}\n`);
      const first = run.firstMs === undefined ? "none" : `${(run.firstMs / 1000).toFixed(1)} s`;
      console.log(
        `${head.slice(0, 9)} ${way}: first verdict ${run.first ?? "none"} after ${first}, ` +
          `${run.verdict ?? "step 1 only"} after ${(run.wholeMs / 1000).toFixed(1)} s, ` +
          `load ${atStart.toFixed(0)}`
      );
    }
  }
  return 0;
}

/** For each failure of CI: whether step 1 would have run its test file for that commit. */
async function judgeFailures(settings: Settings, failures: CiFailure[]): Promise<Judged[]> {
  const { state } = settings;
  const lock = lockIn(state);
  if ("heldBy" in lock) throw new Error(`process ${lock.heldBy} has ${state}: wait for it`);
  try {
    const git = gitWith(programsFor(settings).exec);
    const [mirror, root] = [join(state, "mirror.git"), join(state, "tree")];
    const judged: Judged[] = [];
    for (const commit of new Set(failures.map((failure) => failure.commit))) {
      const own = failures.filter((failure) => failure.commit === commit);
      try {
        await fetchCommit(git, mirror, REPOSITORY, commit, "main");
        const against = await baseBefore(git, mirror, commit);
        await checkOut(git, mirror, root, commit);
        const tree = await readTree(git, root, against);
        const cache = new FactsCache(join(state, "facts.json"), tree.contentOf);
        const selection = select(root, tree, cache);
        cache.save();
        const steps = splitSteps(selection, TIME_ZONES, testsIn);
        const others = Object.fromEntries(
          Object.entries(WAYS).map(([way, take]) => [
            way,
            splitSteps(selection, TIME_ZONES, testsIn, take),
          ])
        );
        judged.push(
          ...own.map((failure) => judge(failure, tree.files, selection, steps, TIME_ZONES, others))
        );
      } catch (error) {
        const why = `no answer: ${error instanceof Error ? error.message : String(error)}`;
        judged.push(...own.map((failure) => ({ ...failure, caught: false, why, caughtWith: [] })));
      }
    }
    return judged;
  } finally {
    lock.release();
  }
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      state: { type: "string", default: `${defaultState()}-lookback` },
      count: { type: "string", default: "50" },
      processes: { type: "string", default: String(MOST_PROCESSES) },
      nice: { type: "string", default: "10" },
      "max-load": { type: "string", default: String(availableParallelism() * 2.5) },
      from: { type: "string" },
      newest: { type: "string" },
    },
  });
  const [command] = positionals;
  if (values.state === defaultState()) {
    console.error("not in the state folder of the trial: give another one with --state");
    return 2;
  }
  mkdirSync(values.state, { recursive: true });
  const settings: Settings = {
    state: values.state,
    processes: Math.max(1, Number(values.processes) || 1),
    types: "tsgo",
    niceness: Number(values.nice) || 0,
  };
  const count = Math.max(1, Number(values.count) || 1);
  const maxLoad = Number(values["max-load"]) || availableParallelism() * 2.5;
  const { newest } = values;
  if (command === "times") return measure(settings, count, ["whole"], maxLoad, newest);
  if (command === "step-one") return measure(settings, count, Object.keys(WAYS), maxLoad, newest);
  if (command === "report") {
    console.log(renderTimes(readMeasured(settings.state), availableParallelism()));
    return 0;
  }
  if (command === "failures" && values.from !== undefined) {
    const failures: CiFailure[] = JSON.parse(String(readFileSync(values.from)));
    console.log(renderFailures(await judgeFailures(settings, failures)));
    return 0;
  }
  console.error("times, step-one, report, or failures --from <file>: see the top of this file");
  return 2;
}

if (import.meta.main) process.exit(await main());
