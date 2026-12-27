#!/usr/bin/env bun
/**
 * Hourly watch while the principal is away (mt#5978). Looks once an hour for chats that stopped
 * with work of their own, for a broken main and for a reviewer without quota. Uses no model.
 * With --execute it also runs, at every look, the look at the main goals that stand still
 * (mt#6195), which tells chats itself.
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
 * --preview-reviewer-logs (dry run only) reads a bounded timestamped sample from the selected
 * local-minsky Reviewer using the cluster's own kubeconfig. It never reads the node or Docker.
 * Active logs alone cannot establish rotation coverage. The watch leaves its cursor in place
 * and reports incomplete coverage without raising a provider alarm. A native deployment uses
 * the Mac log. Unknown deployments and unverified cluster access report unavailable.
 *
 * Options for a test: --interval <minutes>, --idle <minutes>, --only <conversation id>
 * (repeatable, looks at these chats alone, in any client). A run with --only does not look at
 * the main goals, so it tells no chat anything, unless that look is named too:
 *
 *   --only main-goals                          the main goals of every chat, and no chat else
 *   --only main-goals --only <conversation id> the main goals of that chat, and that chat
 *
 * What leaves this process: stdout (task ids and titles, chat names, never a chat's text), the
 * state and the log of looks under `<Minsky state>/hourly-watch/`, reads of the database and of
 * GitHub, and optionally the cluster API in preview. Its three own checks send no message and file no ask. The look at the main goals
 * does send, with --execute alone: for each chat whose goal stands still it writes one message
 * row into the database (`wake_pending`: the goal's id and title and the ids and titles of up
 * to three of its steps), which Minsky hands to that chat with its next tool result. That look
 * also rewrites `<Minsky state>/standing-goals/looks.json`, unless it is narrowed to some chats.
 * Without --execute that look does not run.
 *
 * Decisions: packages/domain/src/watch/. Page: docs/background-polling.md §2.15.
 */

// Must precede anything that can reach tsyringe (the persistence factory does).
import "reflect-metadata";

import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { LocalDeploymentConfig } from "@minsky/shared/deployment-config";
import reviewerDeployment from "../services/reviewer/deploy.config.ts";
import { getMinskyStateDir, getMinskyStateDirWithOverride } from "../packages/shared/src/paths";
import {
  CustomConfigFactory,
  initializeConfiguration,
} from "../packages/domain/src/configuration/index";
import { getLoggableErrorSummary } from "../packages/domain/src/errors/index";
import {
  CHECK_NAMES,
  decideLook,
  endWatch,
  newWatchState,
  nextLookMs,
  startNight,
  type LookResult,
  type WatchReadings,
  type WatchState,
} from "../packages/domain/src/watch/hourly-watch";
import { renderMorningReport, renderReport } from "../packages/domain/src/watch/hourly-watch-text";
import { DEFAULT_WATCH_CONFIG, type WatchConfig } from "../packages/domain/src/watch/stalled-chats";
import {
  fileLog,
  MAX_ROWS,
  REVIEWER_CLUSTER,
  reviewerWindow,
  runCommand,
  type CommandRunner,
  type LogSource,
  hasPrincipalTypedSince,
  readChats,
  readMainRedIssues,
  readNightUsage,
  readReviewerFallbacks,
  transcriptChangedMs,
  transcriptLines,
} from "../packages/domain/src/watch/hourly-watch-readers";
import { lookAtStandingGoals, onlyChats } from "../packages/domain/src/watch/standing-goals-look";
import { realLookDeps } from "../packages/domain/src/watch/standing-goals-store";

const PREVIEW_FLAG = "preview-reviewer-logs";
const PREVIEW_ONLY = `--${PREVIEW_FLAG} is available only without --execute`;
const MINUTE_MS = 60_000;
/** A failed check is repeated once after this long, then reported. */
const RETRY_MS = 5 * MINUTE_MS;
/** How often the loop looks whether the principal is back, or an hour is over. */
const TICK_MS = 30_000;
/** So many failed looks in a row at the coordinating chat's transcript end the program. */
const MAX_UNREADABLE_TICKS = 10;

export interface WatchOptions {
  config: WatchConfig;
  coordinatorId: string;
  only: string[];
  /** Folder for the state and the log of looks. */
  dir: string;
  restartCommand: string;
  previewReviewerLogs?: boolean;
}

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

/** What the look at the main goals did, for the log of looks. */
export type GoalsLook =
  | { state: "looked"; told: string[]; onTheList: string[]; messages: string }
  | { state: "could-not-look"; reason: string }
  | { state: "not-looked"; reason: string };

/** The word that names the look at the main goals in `--only`. */
export const GOALS_PART = "main-goals";

/** Whose main goals a run looks at: those of these chats, or with null those of every chat. */
export interface GoalsScope {
  conversations: string[] | null;
}

const NOT_LOOKED = `a run with --only looks at the main goals only when --only ${GOALS_PART} names that look`;

/**
 * Whose main goals this run looks at, or null when it does not look at them. `--only` narrows a
 * run to what it names, and the look at the main goals sends messages to chats: a test run that
 * names one chat must not message the chats it was told to keep away from. Pure.
 */
export function goalsScope(only: readonly string[]): GoalsScope | null {
  if (only.length === 0) return { conversations: null };
  if (!only.includes(GOALS_PART)) return null;
  const chats = only.filter((entry) => entry !== GOALS_PART);
  return { conversations: chats.length > 0 ? chats : null };
}

/**
 * The fourth check (mt#6195): the look the Cockpit runs every hour, called here too, so that a
 * night without a Cockpit is looked at. It is the same function with the same record of who
 * was told, so a look finds what the other one wrote and tells nobody a second time. Only two
 * looks that begin within the same few milliseconds could both write (see `insertMessage`).
 * Its findings go to the list in the Cockpit, not into the report for the coordinating chat.
 */
async function lookAtGoals(scope: GoalsScope): Promise<GoalsLook> {
  const deps = realLookDeps();
  const { list, sent } = await lookAtStandingGoals(
    scope.conversations === null ? deps : onlyChats(deps, scope.conversations)
  );
  if (list.state === "could-not-look")
    return { state: "could-not-look", reason: list.reason ?? "no reason given" };
  return {
    state: "looked",
    told: sent.map((message) => message.goalId),
    onTheList: list.lines.map((line) => `${line.goalId}:${line.kind}`),
    messages: list.messages,
  };
}

async function logLook(
  options: WatchOptions,
  result: LookResult,
  nowMs: number,
  goals: GoalsLook
): Promise<void> {
  const row = {
    at: new Date(nowMs).toISOString(),
    coordinatorId: options.coordinatorId,
    checks: result.checks,
    quiet: result.quiet,
    messages: result.messages.map(({ n, name, key }) => ({ n, name, key })),
    ask: result.ask !== null,
    mainGoals: goals,
  };
  await mkdir(options.dir, { recursive: true });
  await appendFile(join(options.dir, "looks.jsonl"), `${JSON.stringify(row)}\n`);
}

/** Everything the loop reads or waits for; a test passes its own. */
export interface WatchDeps {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** `sinceMs` is for the reviewer's log; the other two checks read what is true now. */
  read: (options: WatchOptions, sinceMs: number, nowMs: number) => Promise<WatchReadings>;
  isPrincipalBack: (options: WatchOptions, sinceMs: number) => Promise<boolean>;
  usage: (options: WatchOptions, state: WatchState) => ReturnType<typeof readNightUsage>;
  load: (options: WatchOptions) => Promise<WatchState | null>;
  save: (options: WatchOptions, state: WatchState) => Promise<void>;
  log: (
    options: WatchOptions,
    result: LookResult,
    nowMs: number,
    goals: GoalsLook
  ) => Promise<void>;
  /** The look at the main goals of the chats in `scope`. It tells those chats itself. */
  goals: (scope: GoalsScope) => Promise<GoalsLook>;
}

/** Reads the transcript, tens of megabytes, only when it has changed since the last time. */
function principalCheck(): WatchDeps["isPrincipalBack"] {
  let readMs = 0;
  return async ({ coordinatorId }, sinceMs) => {
    const changedMs = await transcriptChangedMs(coordinatorId);
    if (changedMs === readMs) return false;
    const typed = await hasPrincipalTypedSince(transcriptLines(coordinatorId), sinceMs);
    readMs = changedMs;
    return typed;
  };
}

interface ReviewerSelection {
  platform: string;
  local?: Partial<LocalDeploymentConfig>;
}

export async function selectedReviewer(
  deployment: ReviewerSelection,
  sinceMs: number,
  nowMs: number,
  preview: boolean,
  deps: { native: () => LogSource; run: CommandRunner; home: string },
  intervalMs?: number
): Promise<WatchReadings["reviewer"]> {
  const local = deployment.platform === "local" ? deployment.local : undefined;
  if (
    local?.workingDirectory === "services/reviewer" &&
    /^bun (?:run )?(?:scripts\/local-start\.ts|src\/server\.ts|start)$/.test(
      local.startCommand ?? ""
    ) &&
    (local.trayDaemon === undefined || local.trayDaemon === "reviewer") &&
    !local.rollout
  ) {
    return readReviewerFallbacks(deps.native(), sinceMs, nowMs, intervalMs);
  }
  const command = "deploy.ts --service reviewer";
  if (
    local?.workingDirectory !== "deploy/minikube" ||
    local.startCommand !== `bun ${command}` ||
    local.rollout?.command !== `${local.workingDirectory}/${command}` ||
    local.trayDaemon !== undefined ||
    local.selfRestart !== undefined
  ) {
    return { ok: false, reason: reviewerWindow("unknown Reviewer source", sinceMs, nowMs) };
  }
  const range = reviewerWindow(REVIEWER_CLUSTER, sinceMs, nowMs);
  if (!preview) {
    return { ok: false, reason: `${range}, unavailable (log access unverified)` };
  }

  return readReviewerFallbacks(
    {
      cluster: REVIEWER_CLUSTER,
      complete: false,
      async *records() {
        const { code, out } = await deps.run([
          "kubectl",
          `--kubeconfig=${join(deps.home, ".local/share/minsky/cluster/kubeconfig")}`,
          `--context=${REVIEWER_CLUSTER}`,
          `--namespace=${REVIEWER_CLUSTER}`,
          "logs",
          "deployment/reviewer",
          "-c",
          "reviewer",
          "--timestamps",
          `--tail=${MAX_ROWS}`,
        ]);
        if (code !== 0) throw new Error("Reviewer log read failed");
        const lines = out.split("\n");
        if (lines.at(-1) === "") lines.pop();
        for (const [offset, text] of lines.entries()) yield { source: "active", offset, text };
      },
    },
    sinceMs,
    nowMs,
    intervalMs
  );
}

export const DEFAULT_WATCH_DEPS: WatchDeps = {
  now: () => Date.now(),
  sleep: (ms) => Bun.sleep(ms),
  read: async ({ coordinatorId, only, previewReviewerLogs, config }, sinceMs, nowMs) => {
    // `--only main-goals` names a look, not a chat: it matches no conversation id here, so a
    // run with that word alone finds no stalled chat. The other two checks are not per chat.
    const include =
      only.length > 0
        ? ({ conversationId }: { conversationId: string }) => only.includes(conversationId)
        : ({ surface, conversationId }: { surface: string; conversationId: string }) =>
            surface === "claude-desktop" || conversationId === coordinatorId;
    const [chats, main, reviewer] = await Promise.all([
      readChats({ nowMs, include }),
      readMainRedIssues(),
      selectedReviewer(
        reviewerDeployment,
        sinceMs,
        nowMs,
        previewReviewerLogs === true,
        {
          native: () => fileLog(join(getMinskyStateDir(), "logs", "reviewer-stdout.log")),
          run: runCommand,
          home: homedir(),
        },
        config.intervalMs
      ),
    ]);
    return { chats, main, reviewer };
  },
  isPrincipalBack: principalCheck(),
  usage: ({ coordinatorId }, state) =>
    readNightUsage(coordinatorId, state.nightStartMs, state.sent, transcriptLines),
  load: loadState,
  save: saveState,
  log: logLook,
  goals: lookAtGoals,
};

/** One look. A check that could not look is repeated once after five minutes. */
export async function look(
  options: WatchOptions,
  state: WatchState,
  deps: WatchDeps
): Promise<{ result: LookResult; nowMs: number }> {
  const startedMs = deps.now();
  // Since the log was last read, not since the last look: that one may have failed.
  const sinceMs =
    state.reviewerReadMs ?? Math.min(state.sinceMs, startedMs - options.config.intervalMs);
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
  if (options.previewReviewerLogs) throw new Error(PREVIEW_ONLY);
  const previous = await deps.load(options);
  if (!start && (previous === null || previous.endedMs !== null))
    return `The watch is not on. Start it only when Eugene signs off:\n${options.restartCommand} --start`;
  const runMs = deps.now();
  let state: WatchState = {
    ...(start || previous === null ? startNight(previous, options.coordinatorId, runMs) : previous),
    runMs,
  };
  await deps.save(options, state);

  let unreadable = 0;
  for (;;) {
    let back = false;
    try {
      back = await deps.isPrincipalBack(options, state.sinceMs);
      unreadable = 0;
    } catch (error) {
      // The app can rewrite the transcript during the read, so once is not a failure yet.
      if (++unreadable >= MAX_UNREADABLE_TICKS) throw error;
    }
    if (back) {
      const ended = endWatch(state, deps.now(), options.config);
      await deps.save(options, ended);
      return renderMorningReport(ended, await deps.usage(options, ended));
    }
    const waitMs = nextLookMs(state, options.config) - deps.now();
    if (waitMs > 0 || unreadable > 0) {
      await deps.sleep(Math.min(Math.max(waitMs, TICK_MS / 10), TICK_MS));
      continue;
    }
    if ((await deps.load(options))?.runMs !== runMs)
      return "The hourly watch was started a second time, and that run goes on. Do nothing.";
    const { result, nowMs } = await look(options, state, deps);
    // Decided here, not in `deps.goals`: whether chats are messaged must not depend on what a
    // caller passed in. A failure is written down as "could not look" and must not end the watch.
    const scope = goalsScope(options.only);
    const goals: GoalsLook =
      scope === null
        ? { state: "not-looked", reason: NOT_LOOKED }
        : await deps.goals(scope).catch(
            (error: unknown): GoalsLook => ({
              state: "could-not-look",
              reason: getLoggableErrorSummary(error),
            })
          );
    await deps.log(options, result, nowMs, goals);
    await deps.save(options, result.state);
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
    if (found.coverage) console.log(found.coverage);
    console.log(`${check}: ${found.state}${detail ? ` (${detail})` : ""}`);
  }
  for (const [name, reason] of Object.entries(result.quiet)) console.log(`  ${name}: ${reason}`);
  const scope = goalsScope(options.only);
  console.log(
    scope === null
      ? `main goals: not looked at (${NOT_LOOKED})`
      : `main goals: not looked at without --execute. With it: ${scope.conversations === null ? "the goals of every chat" : `the goals of ${scope.conversations.join(", ")}`}, and their chats are told. To see what that look would send: bun scripts/standing-goals.ts --speak`
  );
  console.log(
    result.report
      ? `\nWith --execute it would end with this:\n\n${renderReport(result, state, options.restartCommand)}`
      : "\nWith --execute it would go on and look again in an hour."
  );
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      [PREVIEW_FLAG]: { type: "boolean", default: false },
      execute: { type: "boolean", default: false },
      start: { type: "boolean", default: false },
      interval: { type: "string" },
      idle: { type: "string" },
      only: { type: "string", multiple: true, default: [] },
      coordinator: { type: "string" },
    },
  });
  if (values.execute && values[PREVIEW_FLAG]) {
    console.error(PREVIEW_ONLY);
    return 2;
  }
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
    previewReviewerLogs: values[PREVIEW_FLAG],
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
