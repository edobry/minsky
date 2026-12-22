#!/usr/bin/env bun
/**
 * Hourly watch while the principal is away (mt#5978). Looks once an hour for chats that stopped
 * with work of their own, for a broken main and for a reviewer without quota. Uses no model.
 *
 *   bun scripts/hourly-watch.ts                     one look now, prints what it would report
 *   bun scripts/hourly-watch.ts --execute --start   the watch, as `/sign-off` starts it
 *   bun scripts/hourly-watch.ts --execute           goes on after a report
 *
 * With --execute it runs in the background of the chat that coordinates the others and ends
 * only when that chat has something to do: ending is what wakes it. It ends with
 *
 *   - a report: messages to pass on, an ask to file, or a check that could not look;
 *   - the morning report, after the principal's next typed message in that chat.
 *
 * Options for a test: --interval <minutes>, --idle <minutes>, --only <conversation id>
 * (repeatable, looks at these chats alone, in any client).
 *
 * What leaves this process: stdout (task ids and titles, chat names, never a chat's text), the
 * state and the log of looks under `<Minsky state>/hourly-watch/`, reads of the database and of
 * GitHub. It sends no message and files no ask itself.
 *
 * Decisions: packages/domain/src/watch/hourly-watch.ts. Page: docs/background-polling.md §2.15.
 */

// Must precede anything that can reach tsyringe (the persistence factory does).
import "reflect-metadata";

import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { getMinskyStateDir, getMinskyStateDirWithOverride } from "../packages/shared/src/paths";
import {
  CustomConfigFactory,
  initializeConfiguration,
} from "../packages/domain/src/configuration/index";
import { getLoggableErrorSummary } from "../packages/domain/src/errors/index";
import {
  CHECK_NAMES,
  DEFAULT_WATCH_CONFIG,
  decideLook,
  newWatchState,
  nextLookMs,
  renderMorningReport,
  renderReport,
  startNight,
  type LookResult,
  type WatchConfig,
  type WatchReadings,
  type WatchState,
} from "../packages/domain/src/watch/hourly-watch";
import {
  fileLog,
  hasPrincipalTypedSince,
  readChats,
  readMainRedIssues,
  readNightUsage,
  readReviewerFallbacks,
  transcriptLines,
} from "../packages/domain/src/watch/hourly-watch-readers";

const MINUTE_MS = 60_000;
/** A failed check is repeated once after this long, then reported. */
const RETRY_MS = 5 * MINUTE_MS;
/** How often the loop looks whether the principal is back, or an hour is over. */
const TICK_MS = 30_000;

export interface WatchOptions {
  config: WatchConfig;
  coordinatorId: string;
  only: string[];
  /** Folder for the state and the log of looks. */
  dir: string;
  restartCommand: string;
}

/** Everything the loop reads or waits for; a test passes its own. */
export interface WatchDeps {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  read: (options: WatchOptions, sinceMs: number, nowMs: number) => Promise<WatchReadings>;
  isPrincipalBack: (options: WatchOptions, sinceMs: number) => Promise<boolean>;
  usage: (options: WatchOptions, state: WatchState) => ReturnType<typeof readNightUsage>;
}

export const DEFAULT_WATCH_DEPS: WatchDeps = {
  now: () => Date.now(),
  sleep: (ms) => Bun.sleep(ms),
  read: async ({ config, coordinatorId, only }, sinceMs, nowMs) => {
    const include =
      only.length > 0
        ? ({ conversationId }: { conversationId: string }) => only.includes(conversationId)
        : ({ surface, conversationId }: { surface: string; conversationId: string }) =>
            surface === "claude-desktop" || conversationId === coordinatorId;
    const log = fileLog(join(getMinskyStateDir(), "logs", "reviewer-stdout.log"));
    const [chats, main, reviewer] = await Promise.all([
      readChats({ nowMs, idleMs: config.idleMs, include }),
      readMainRedIssues(),
      readReviewerFallbacks(log, sinceMs),
    ]);
    return { chats, main, reviewer };
  },
  isPrincipalBack: ({ coordinatorId }, sinceMs) =>
    hasPrincipalTypedSince(transcriptLines(coordinatorId), sinceMs),
  usage: ({ coordinatorId }, state) =>
    readNightUsage(coordinatorId, state.nightStartMs, state.sent, transcriptLines),
};

function statePath({ dir, coordinatorId }: WatchOptions): string {
  return join(dir, `${coordinatorId}.json`);
}

async function loadState(options: WatchOptions): Promise<WatchState | null> {
  let text: string;
  try {
    text = await readFile(statePath(options), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return JSON.parse(text) as WatchState;
}

async function saveState(options: WatchOptions, state: WatchState): Promise<void> {
  await mkdir(options.dir, { recursive: true });
  const path = statePath(options);
  await writeFile(`${path}.tmp`, JSON.stringify(state, null, 2));
  await rename(`${path}.tmp`, path);
}

async function logLook(options: WatchOptions, result: LookResult, nowMs: number): Promise<void> {
  const row = {
    at: new Date(nowMs).toISOString(),
    coordinatorId: options.coordinatorId,
    checks: result.checks,
    quiet: result.quiet,
    messages: result.messages.map(({ n, name, key }) => ({ n, name, key })),
    ask: result.ask !== null,
  };
  await mkdir(options.dir, { recursive: true });
  await appendFile(join(options.dir, "looks.jsonl"), `${JSON.stringify(row)}\n`);
}

/** One look. A check that could not look is repeated once after five minutes. */
export async function look(
  options: WatchOptions,
  state: WatchState,
  deps: WatchDeps
): Promise<{ result: LookResult; nowMs: number }> {
  const startedMs = deps.now();
  const sinceMs = state.lastLookMs ?? startedMs - options.config.intervalMs;
  let nowMs = startedMs;
  let readings = await deps.read(options, sinceMs, nowMs);
  if (CHECK_NAMES.some((check) => !readings[check].ok)) {
    await deps.sleep(Math.min(RETRY_MS, options.config.intervalMs));
    nowMs = deps.now();
    // All three again: what the others saw five minutes ago may no longer be true.
    readings = await deps.read(options, sinceMs, nowMs);
  }
  return { result: decideLook(readings, state, nowMs, options.config), nowMs };
}

/** Runs until the coordinating chat has something to do, and returns the text for it. */
export async function runWatch(
  options: WatchOptions,
  start: boolean,
  deps: WatchDeps = DEFAULT_WATCH_DEPS
): Promise<string> {
  const previous = await loadState(options);
  if (!start && (previous === null || previous.endedMs !== null))
    return `The watch is not on. Start it only when Eugene signs off:\n${options.restartCommand} --start`;
  let state =
    start || previous === null ? startNight(previous, options.coordinatorId, deps.now()) : previous;
  await saveState(options, state);

  for (;;) {
    if (await deps.isPrincipalBack(options, state.sinceMs)) {
      await saveState(options, { ...state, endedMs: deps.now() });
      return renderMorningReport(state, await deps.usage(options, state));
    }
    const waitMs = nextLookMs(state, options.config) - deps.now();
    if (waitMs > 0) {
      await deps.sleep(Math.min(waitMs, TICK_MS));
      continue;
    }
    const { result, nowMs } = await look(options, state, deps);
    await logLook(options, result, nowMs);
    await saveState(options, result.state);
    if (result.report) return renderReport(result, state, options.restartCommand);
    state = result.state;
  }
}

function minutes(value: string | undefined, fallbackMs: number, name: string): number {
  if (value === undefined) return fallbackMs;
  const parsed = Number(value);
  if (!(parsed > 0)) throw new Error(`--${name} needs a number of minutes above 0`);
  return parsed * MINUTE_MS;
}

function printDryRun(result: LookResult, state: WatchState, options: WatchOptions): void {
  for (const check of CHECK_NAMES) {
    const found = result.checks[check];
    const detail =
      found.state === "found" ? found.detail : found.state === "clear" ? "" : found.reason;
    console.log(`${check}: ${found.state}${detail ? ` (${detail})` : ""}`);
  }
  for (const [name, reason] of Object.entries(result.quiet)) console.log(`  ${name}: ${reason}`);
  console.log(
    result.report
      ? `\nWith --execute it would end with this:\n\n${renderReport(result, state, options.restartCommand)}`
      : "\nWith --execute it would go on and look again in an hour."
  );
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      execute: { type: "boolean", default: false },
      start: { type: "boolean", default: false },
      interval: { type: "string" },
      idle: { type: "string" },
      only: { type: "string", multiple: true, default: [] },
      coordinator: { type: "string" },
    },
  });
  const coordinatorId = values.coordinator ?? process.env.CLAUDE_CODE_SESSION_ID ?? "";
  if (!coordinatorId) {
    console.error(
      "Run this from the chat that coordinates the others, or name it: --coordinator <id>"
    );
    return 2;
  }
  const config: WatchConfig = {
    ...DEFAULT_WATCH_CONFIG,
    intervalMs: minutes(values.interval, DEFAULT_WATCH_CONFIG.intervalMs, "interval"),
    idleMs: minutes(values.idle, DEFAULT_WATCH_CONFIG.idleMs, "idle"),
  };
  const passedOn = ["interval", "idle", "coordinator"] as const;
  const options: WatchOptions = {
    config,
    coordinatorId,
    only: values.only,
    dir: join(getMinskyStateDirWithOverride(), "hourly-watch"),
    restartCommand: [
      "bun scripts/hourly-watch.ts --execute",
      ...passedOn.flatMap((name) => (values[name] ? [`--${name} ${values[name]}`] : [])),
      ...values.only.map((id) => `--only ${id}`),
    ].join(" "),
  };
  await initializeConfiguration(new CustomConfigFactory(), { workingDirectory: process.cwd() });

  if (values.execute) {
    console.log(await runWatch(options, values.start));
    return 0;
  }
  // Read twice in a row on failure would only make a dry run slow, so it waits a second.
  const deps = { ...DEFAULT_WATCH_DEPS, sleep: () => Bun.sleep(1_000) };
  const state = newWatchState(coordinatorId, Date.now());
  const { result } = await look(options, state, deps);
  printDryRun(result, state, options);
  return 0;
}

if (import.meta.main) {
  main().then(
    // Exit by hand: an open database connection would keep the process alive.
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(
        `The hourly watch failed: ${getLoggableErrorSummary(error)}\nStart it once more. If it fails again, tell Eugene in the morning that nobody looked.`
      );
      process.exit(1);
    }
  );
}
