#!/usr/bin/env bun
/**
 * The trial of the quick check beside CI: starts, stops and shows the watcher of
 * `push-check/watch.ts`. It is no service: it runs until the time it was given, or until `stop`.
 * How to read its records: docs/push-check.md.
 *
 *   bun scripts/push-check-watch.ts start --until 2026-12-25T21:00
 *   bun scripts/push-check-watch.ts status
 *   bun scripts/push-check-watch.ts stop
 */
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { checkCommit, defaultState, programsFor, REPOSITORY } from "./push-check/commit";
import { cleanEnvironment, spawnWithLimit, startPrograms } from "./push-check/environment";
import { gitWith, listBranches, readBranches } from "./push-check/tree";
import { readRecordLines, storeIn, watch, type WatchSettings } from "./push-check/watch";
import type { TypeChecker } from "./merge-combination/checks";

/** A trial is days long. A longer time is a mistake, or a service that nobody decided to have. */
const LONGEST_MS = 14 * 24 * 3_600_000;
const NETWORK_LIMIT_MS = 60_000;
const STOP_PATIENCE_MS = 20_000;

const OPTIONS = {
  until: { type: "string" },
  state: { type: "string", default: defaultState() },
  repository: { type: "string", default: REPOSITORY },
  base: { type: "string", default: "main" },
  "poll-seconds": { type: "string", default: "10" },
  processes: { type: "string", default: "6" },
  "max-load": { type: "string", default: String(availableParallelism() * 2.5) },
  "patience-minutes": { type: "string", default: "20" },
  nice: { type: "string", default: "10" },
  types: { type: "string", default: "tsgo" },
} as const;

const pidFile = (state: string): string => join(state, "watch.pid");

function runningPid(state: string): number | undefined {
  if (!existsSync(pidFile(state))) return undefined;
  const pid = Number(String(readFileSync(pidFile(state))).trim());
  try {
    process.kill(pid, 0);
    return pid;
  } catch {
    // intentional-swallow: no such process, so the file is left over from a watcher that is gone.
    return undefined;
  }
}

function readUntil(text: string | undefined): number {
  const until = text === undefined ? Number.NaN : new Date(text).getTime();
  if (Number.isNaN(until)) throw new Error("say when the trial ends: --until 2026-12-25T21:00");
  if (until - Date.now() > LONGEST_MS) throw new Error("--until is more than 14 days from now");
  if (until <= Date.now()) throw new Error("--until is in the past");
  return until;
}

/** Starts `run` as a process of its own that outlives this one, and says where it writes. */
function start(args: string[], state: string): number {
  const known = runningPid(state);
  if (known !== undefined) {
    console.error(`a watcher is running already (process ${known}); stop it first`);
    return 1;
  }
  mkdirSync(state, { recursive: true });
  const log = openSync(join(state, "watch.log"), "a");
  // `nohup`: it goes on when the terminal or the chat that started it is gone.
  const child = Bun.spawn(["nohup", "bun", import.meta.path, "run", ...args], {
    stdin: "ignore",
    stdout: log,
    stderr: log,
  });
  child.unref();
  console.log(`watching, process ${child.pid}; log and records in ${state}`);
  return 0;
}

async function stop(state: string): Promise<number> {
  const pid = runningPid(state);
  if (pid === undefined) {
    console.log("no watcher is running");
    return 0;
  }
  process.kill(pid, "SIGTERM");
  // It ends its programs and then itself. One that does not listen is ended the hard way.
  const patienceEnds = Date.now() + STOP_PATIENCE_MS;
  while (runningPid(state) !== undefined) {
    if (Date.now() > patienceEnds) process.kill(pid, "SIGKILL");
    await Bun.sleep(100);
  }
  rmSync(pidFile(state), { force: true });
  console.log(`stopped process ${pid}`);
  return 0;
}

function status(state: string): number {
  const pid = runningPid(state);
  const { records, unreadable } = readRecordLines(state);
  console.log(pid === undefined ? "no watcher is running" : `watching, process ${pid}`);
  console.log(`${records.length} commits recorded in ${state}`);
  if (unreadable > 0) console.log(`${unreadable} lines of the records could not be read`);
  for (const { verdict, head, branch, endedAt } of records.slice(-5)) {
    console.log(`  ${endedAt} ${verdict.padEnd(9)} ${head.slice(0, 9)} ${branch}`);
  }
  return 0;
}

type Values = Partial<Record<keyof typeof OPTIONS, string>>;

/** A number that a setting needs, or a refusal that names the option. */
function numberOf(values: Values, name: keyof typeof OPTIONS, least: number): number {
  const value = Number(values[name]);
  if (values[name]?.trim() === "" || !Number.isFinite(value) || value < least) {
    throw new Error(`--${name} needs a number of at least ${least}, not "${values[name]}"`);
  }
  return value;
}

/**
 * The settings of a trial. A typing mistake is refused here, before anything starts: as a wrong
 * number it would change the trial without a word, up to checks that run nothing and pass.
 */
export function readSettings(values: Values): {
  types: TypeChecker;
  niceness: number;
  settings: Omit<WatchSettings, "until">;
} {
  if (values.types !== "tsgo" && values.types !== "bun") {
    throw new Error("--types is tsgo (as CI) or bun (Bun's own checker with saved results)");
  }
  return {
    types: values.types,
    niceness: numberOf(values, "nice", 0),
    settings: {
      pollMs: numberOf(values, "poll-seconds", 1) * 1000,
      baseBranch: values.base ?? "main",
      limits: {
        cores: availableParallelism(),
        processes: Math.floor(numberOf(values, "processes", 1)),
        maxLoad: numberOf(values, "max-load", 0),
        patienceMs: numberOf(values, "patience-minutes", 0) * 60_000,
      },
    },
  };
}

async function run(values: Values): Promise<number> {
  const state = values.state ?? defaultState();
  const until = readUntil(values.until);
  const { types, niceness, settings } = readSettings(values);
  writeFileSync(pidFile(state), String(process.pid));

  let stopped = false;
  let wake = (): void => {};
  const programs = programsFor({ state, niceness });
  const network = startPrograms(
    cleanEnvironment(join(state, "home")),
    [],
    spawnWithLimit(NETWORK_LIMIT_MS)
  );
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      stopped = true;
      programs.stopAll();
      network.stopAll();
      wake();
    });
  }

  const say = (message: string): void => console.log(`${new Date().toISOString()} ${message}`);
  const repository = values.repository ?? REPOSITORY;
  say(`watching ${repository} until ${new Date(until).toISOString()}`);
  try {
    await watch(
      {
        now: () => Date.now(),
        sleep: (ms) =>
          new Promise((resolve) => {
            const timer = setTimeout(resolve, ms);
            wake = () => {
              clearTimeout(timer);
              resolve();
            };
          }),
        branches: async () =>
          readBranches(await listBranches(gitWith(network.exec), state, repository)),
        load: () => loadavg()[0] ?? 0,
        check: (head, processes) =>
          checkCommit({ state, processes, types, niceness }, programs, head, {
            url: repository,
            baseBranch: values.base,
          }),
        store: storeIn(state),
        stopped: () => stopped,
        log: say,
      },
      { ...settings, until }
    );
  } finally {
    rmSync(pidFile(state), { force: true });
  }
  say(stopped ? "stopped" : "the trial is over");
  return 0;
}

async function main(): Promise<number> {
  const [command, ...args] = process.argv.slice(2);
  const { values } = parseArgs({ args, options: OPTIONS });
  try {
    if (command === "start") {
      readUntil(values.until);
      readSettings(values);
      return start(args, values.state);
    }
    if (command === "run") return await run(values);
    if (command === "stop") return await stop(values.state);
    if (command === "status") return status(values.state);
  } catch (error) {
    console.error(getLoggableErrorSummary(error));
    return 2;
  }
  console.error("usage: push-check-watch.ts start --until <time> | status | stop");
  return 2;
}

if (import.meta.main) process.exit(await main());
