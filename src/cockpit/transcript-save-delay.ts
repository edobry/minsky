/**
 * Runs the save-delay meter in the Cockpit and shows it on `/api/health` (mt#6099).
 *
 * The meter (`@minsky/domain/transcripts/save-delay`) compares the chat files with the
 * database every five seconds. This file gives it the real files and the real database,
 * keeps its last result for the health page, and adds its totals once a minute to the
 * journal that the Ops job `transcript-check` judges once a day.
 *
 * It does not use the watcher's own counters on purpose: a watcher that gets no file events
 * counts nothing and looks idle. This looks at the files and at the database itself.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { isSqlCapable } from "@minsky/domain/persistence/types";
import { describePersistenceUnavailability } from "@minsky/domain/persistence/unconfigured-provider";
import {
  listChatFiles,
  readChatEnd,
  readChatLines,
  statChatFile,
} from "@minsky/domain/transcripts/chat-files";
import {
  LATE_AFTER_MS,
  readStoredEnds,
  SAVE_DELAY_ROUND_MS,
  SaveDelayMeter,
  type LateChat,
  type SaveDelayIo,
  type SaveDelayRound,
} from "@minsky/domain/transcripts/save-delay";
import {
  DAILY_CHECK_OVERDUE_MS,
  parseSaveDelayJournal,
  parseTranscriptCheckRanAt,
  saveDelayJournalPath,
  SaveDelayTally,
  transcriptCheckStatePath,
  type SaveDelayJournal,
} from "@minsky/domain/transcripts/save-delay-journal";
import { log } from "@minsky/shared/logger";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

import { createIntervalSweeper, type SweepTickResult } from "./sweepers";

/** The journal is written after this many rounds, which is once a minute. */
const JOURNAL_EVERY_ROUNDS = 12;

/** Without a round for this long the meter counts as stopped. Six rounds. */
const STOPPED_AFTER_MS = 6 * SAVE_DELAY_ROUND_MS;

/** One round may take this long before it is given up. */
const ROUND_TIMEOUT_MS = 60_000;

/** The `transcriptSaving` part of `GET /api/health`. Counts, times and chat ids only. */
export interface TranscriptSavingHealth {
  /**
   * `ok`: no line was found unsaved for longer than `lateAfterMs`. `late`: one was.
   * `starting`: one was, but the Cockpit has just started. `error`: the last round could
   * not read the files or the database, so nothing is known. `stopped`: no round for
   * half a minute. `not-started`: no round yet. `daily-check-overdue`: the meter is `ok`,
   * but the daily Ops job that compares chats with their files did not run for two days
   * or never (`dailyCheckStatus`), so lost lines would not be reported.
   */
  status: "ok" | "late" | "starting" | "error" | "stopped" | "not-started" | "daily-check-overdue";
  lastAttemptAt: string | null;
  /** The last round that could read both the files and the database. */
  lastMeasuredAt: string | null;
  lastErrorAt: string | null;
  lastErrorKind: "database" | "files" | null;
  roundMs: number;
  lateAfterMs: number;
  oldestUnsavedAgeMs: number;
  chatsWatched: number;
  chatsWithUnsavedLines: number;
  unsavedLines: number;
  chatsBehindSinceStart: number;
  oldest: LateChat[];
  /** How long the last round took. */
  lastRoundMs: number | null;
  /** Since this process started. The journal holds the totals across restarts. */
  rounds: number;
  lateRounds: number;
  errorRounds: number;
  maxUnsavedAgeMs: number;
  journalWrittenAt: string | null;
  /** When the Ops job `transcript-check` last ran, by its state file. */
  dailyCheckLastRanAt: string | null;
  /** `unknown`: the state file was not read yet, or could not be read. */
  dailyCheckStatus: "ok" | "overdue" | "never-ran" | "unknown";
}

/** What the meter has found, for the health page. One per process. */
export class TranscriptSaveDelayTracker {
  private static instance: TranscriptSaveDelayTracker | undefined;
  static getInstance(): TranscriptSaveDelayTracker {
    this.instance ??= new TranscriptSaveDelayTracker();
    return this.instance;
  }

  private last: SaveDelayRound | null = null;
  private lastMeasuredAtMs: number | null = null;
  private lastErrorAtMs: number | null = null;
  private lastErrorKind: "database" | "files" | null = null;
  private lastRoundMs: number | null = null;
  private rounds = 0;
  private lateRounds = 0;
  private errorRounds = 0;
  private maxUnsavedAgeMs = 0;
  private journalWrittenAtMs: number | null = null;
  /** Undefined until the job's state file was read; null when it names no run. */
  private dailyCheckRanAtMs: number | null | undefined = undefined;

  record(round: SaveDelayRound, tookMs: number): void {
    this.last = round;
    this.lastRoundMs = Math.round(tookMs);
    this.rounds++;
    if (round.status === "error") {
      this.errorRounds++;
      this.lastErrorAtMs = round.atMs;
      this.lastErrorKind = round.errorKind;
      return;
    }
    this.lastMeasuredAtMs = round.atMs;
    if (round.status === "late") this.lateRounds++;
    this.maxUnsavedAgeMs = Math.max(this.maxUnsavedAgeMs, round.oldestUnsavedAgeMs);
  }

  journalWritten(atMs: number): void {
    this.journalWrittenAtMs = atMs;
  }

  /** @param ranAtMs - Null when the job's state file is missing or names no run. */
  dailyCheckSeen(ranAtMs: number | null): void {
    this.dailyCheckRanAtMs = ranAtMs;
  }

  getSummary(nowMs: number = Date.now()): TranscriptSavingHealth {
    const { last } = this;
    const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
    const isStopped = last !== null && nowMs - last.atMs > STOPPED_AFTER_MS;
    // After an error or a stop the old figures say nothing about now.
    const known = last !== null && last.status !== "error" && !isStopped ? last : null;
    const ranAtMs = this.dailyCheckRanAtMs;
    const dailyCheckStatus =
      ranAtMs === undefined
        ? "unknown"
        : ranAtMs === null
          ? "never-ran"
          : nowMs - ranAtMs > DAILY_CHECK_OVERDUE_MS
            ? "overdue"
            : "ok";
    const meterStatus = last === null ? "not-started" : isStopped ? "stopped" : last.status;
    const isCheckMissing = dailyCheckStatus === "overdue" || dailyCheckStatus === "never-ran";
    return {
      // The meter's own trouble comes first: it is the more urgent one.
      status: meterStatus === "ok" && isCheckMissing ? "daily-check-overdue" : meterStatus,
      lastAttemptAt: iso(last?.atMs ?? null),
      lastMeasuredAt: iso(this.lastMeasuredAtMs),
      lastErrorAt: iso(this.lastErrorAtMs),
      lastErrorKind: this.lastErrorKind,
      roundMs: SAVE_DELAY_ROUND_MS,
      lateAfterMs: LATE_AFTER_MS,
      oldestUnsavedAgeMs: known?.oldestUnsavedAgeMs ?? 0,
      chatsWatched: last?.chatsWatched ?? 0,
      chatsWithUnsavedLines: known?.chatsWithUnsavedLines ?? 0,
      unsavedLines: known?.unsavedLines ?? 0,
      chatsBehindSinceStart: known?.chatsBehindSinceStart ?? 0,
      oldest: known?.oldest ?? [],
      lastRoundMs: this.lastRoundMs,
      rounds: this.rounds,
      lateRounds: this.lateRounds,
      errorRounds: this.errorRounds,
      maxUnsavedAgeMs: this.maxUnsavedAgeMs,
      journalWrittenAt: iso(this.journalWrittenAtMs),
      dailyCheckLastRanAt: iso(ranAtMs ?? null),
      dailyCheckStatus,
    };
  }
}

async function sharedDb(): Promise<PostgresJsDatabase> {
  const { getSharedPersistenceService } = await import("./shared-persistence");
  const provider = (await getSharedPersistenceService()).getProvider();
  if (!isSqlCapable(provider)) throw new Error(describePersistenceUnavailability(provider));
  const db = await provider.getDatabaseConnection();
  if (!db) throw new Error("the database is not available");
  return db;
}

/** The real files below `root` and the real database. */
export function realSaveDelayIo(
  root: string,
  getDb: () => Promise<Pick<PostgresJsDatabase, "execute">> = sharedDb
): SaveDelayIo {
  return {
    listFiles: () => listChatFiles(root),
    statFile: statChatFile,
    readLines: readChatLines,
    readEnd: readChatEnd,
    readStoredEnds: async (ids, withUuid) => readStoredEnds(await getDb(), ids, withUuid),
  };
}

/** Adds the tally to the journal file. Another Cockpit on the same machine may write it too. */
export function writeSaveDelayJournal(tally: SaveDelayTally, nowMs: number, path: string): void {
  let before: SaveDelayJournal | null = null;
  try {
    before = parseSaveDelayJournal(String(readFileSync(path, "utf8")));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  mkdirSync(dirname(path), { recursive: true });
  const partial = `${path}.${process.pid}.tmp`;
  writeFileSync(partial, `${JSON.stringify(tally.addedTo(before, SAVE_DELAY_ROUND_MS, nowMs))}\n`);
  renameSync(partial, path);
  tally.clear();
}

export interface SaveDelayMeterOptions {
  io?: SaveDelayIo;
  tracker?: TranscriptSaveDelayTracker;
  journalPath?: string;
  /** The state file of the Ops job `transcript-check`. */
  checkStatePath?: string;
  intervalMs?: number;
  now?: () => number;
}

/**
 * One round: measure, keep the result, and write the journal when it is due.
 * `ok` is false when the files or the database could not be read.
 */
export function createSaveDelayTick(options: SaveDelayMeterOptions = {}) {
  const now = options.now ?? (() => Date.now());
  const io = options.io ?? realSaveDelayIo(join(homedir(), ".claude", "projects"));
  const tracker = options.tracker ?? TranscriptSaveDelayTracker.getInstance();
  const journalPath = options.journalPath ?? saveDelayJournalPath();
  const checkStatePath = options.checkStatePath ?? transcriptCheckStatePath();
  /** Reads when the daily job last ran. A file that cannot be read leaves the last answer. */
  const lookAtDailyCheck = () => {
    try {
      tracker.dailyCheckSeen(
        parseTranscriptCheckRanAt(String(readFileSync(checkStatePath, "utf8")))
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return tracker.dailyCheckSeen(null);
      log.warn("cockpit transcript-save-delay: the daily check's state could not be read", {
        error: getLoggableErrorSummary(err),
      });
    }
  };
  let isFirstRound = true;
  const meter = new SaveDelayMeter(io, now());
  const tally = new SaveDelayTally();
  let roundsSinceWrite = 0;
  let wasLate = false;

  return async (): Promise<SweepTickResult> => {
    const startedMs = now();
    const round = await meter.round(startedMs);
    tracker.record(round, now() - startedMs);
    tally.add(round);

    if (round.status === "error") {
      log.warn("cockpit transcript-save-delay: the round could not measure", {
        kind: round.errorKind,
        error: getLoggableErrorSummary(round.error),
      });
    }
    const isLate = round.status === "late";
    if (isLate && !wasLate) {
      log.warn("cockpit transcript-save-delay: chat lines are stored late", {
        oldestUnsavedAgeMs: round.oldestUnsavedAgeMs,
        chatsWithUnsavedLines: round.chatsWithUnsavedLines,
        oldest: round.oldest,
      });
    }
    wasLate = isLate;

    if (isFirstRound) lookAtDailyCheck();
    isFirstRound = false;
    if (++roundsSinceWrite >= JOURNAL_EVERY_ROUNDS) {
      roundsSinceWrite = 0;
      lookAtDailyCheck();
      try {
        writeSaveDelayJournal(tally, now(), journalPath);
        tracker.journalWritten(now());
      } catch (err) {
        // The tally is kept and written with the next minute's.
        log.warn("cockpit transcript-save-delay: the journal could not be written", {
          error: getLoggableErrorSummary(err),
        });
        return { ok: false };
      }
    }
    return { ok: round.status !== "error" };
  };
}

/** Starts the meter in this Cockpit process. Returns the function that stops it. */
export function startTranscriptSaveDelayMeter(options: SaveDelayMeterOptions = {}): () => void {
  return createIntervalSweeper({
    name: "transcript save delay",
    intervalMs: options.intervalMs ?? SAVE_DELAY_ROUND_MS,
    tickTimeoutMs: ROUND_TIMEOUT_MS,
    tick: createSaveDelayTick(options),
  });
}
