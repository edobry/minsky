/**
 * `minsky-ops` job `transcript-check` (mt#6099): once a day, says whether chats were stored
 * late or with lines missing.
 *
 * Two parts. It reads the totals that the Cockpit's save-delay meter keeps in a file, and
 * compares them with those of the last run. And it compares a sample of chat files with
 * the database (`@minsky/domain/transcripts/chat-file-comparison`).
 *
 * It runs in Ops and not in the Cockpit because the Cockpit is restarted many times a day
 * and keeps no schedule, while Ops remembers when a job last ran, has the dry-run and live
 * setting, and files tasks already. It needs the chat files, so it works only in Ops on
 * the machine that has them. Elsewhere the folder is missing, which it reports as a
 * failure, never as "no lines missing"; the cluster has it switched off.
 *
 * In dry-run a finding is a warning in the log. Live, it also becomes one task, unless
 * one is open. A part that could not run is a finding too, and fails the run.
 *
 * Every run writes its time to its state file, in dry-run too. The Cockpit reads it and
 * shows a job that did not run for two days on `/api/health` (`transcriptSaving`).
 *
 * Registered in `start-command.ts`, documented in `./README.md`.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { isSqlCapable } from "@minsky/domain/persistence/types";
import { describePersistenceUnavailability } from "@minsky/domain/persistence/unconfigured-provider";
import type { TaskServiceInterface } from "@minsky/domain/tasks/taskService";
import {
  compareChat,
  isLossy,
  readStoredChats,
  sampleChats,
  snapshotChat,
  type ChatComparison,
  type ChatSnapshot,
  type SampledChat,
  type StoredChat,
} from "@minsky/domain/transcripts/chat-file-comparison";
import { listChatFiles } from "@minsky/domain/transcripts/chat-files";
import { TranscriptChangedDuringReadError } from "@minsky/domain/transcripts/jsonl-lines";
import { LATE_AFTER_MS, type ChatFile } from "@minsky/domain/transcripts/save-delay";
import {
  parseSaveDelayJournal,
  saveDelayJournalPath,
  transcriptCheckStatePath,
  type SaveDelayJournal,
} from "@minsky/domain/transcripts/save-delay-journal";
import { log } from "@minsky/shared/logger";

/** Marks the tasks this check files. */
export const TRANSCRIPT_CHECK_TAG = "transcript-check";

/**
 * More late time than this between two runs is a finding. One failed ingest is tried
 * again after a minute, and a stuck one is given up after five; a day with a few of the
 * first stays below this, a day like 22 December 2026 (every line minutes late) far above.
 */
export const MAX_LATE_MS = 5 * 60_000;

/** A larger share of rounds that could not measure is a finding. */
const MAX_ERROR_SHARE = 0.1;

/** The Cockpit writes its totals every minute. Older than this, it does not measure. */
const JOURNAL_STALE_MS = 15 * 60_000;
/** After a wake-up this job can run before the Cockpit has written. So it looks again. */
const JOURNAL_WAIT_MS = 120_000;
const JOURNAL_WAIT_STEP_MS = 10_000;

/** Between reading the files and asking the database, so that the last lines are stored. */
const SETTLE_MS = 15_000;

export interface TranscriptCheckDeps {
  now(): number;
  /** The Cockpit's journal as text. Null when there is none. */
  loadJournal(): string | null;
  /** What the last run kept, as text. Null when there is none. */
  loadState(path: string): string | null;
  saveState(path: string, text: string): void;
  listFiles(): Promise<ChatFile[]>;
  snapshot(chat: SampledChat, id: string, nowMs: number): Promise<ChatSnapshot>;
  readStored(chats: ChatSnapshot[]): Promise<Map<string, StoredChat>>;
  sleep(ms: number): Promise<void>;
  random?: () => number;
  tasks: Pick<TaskServiceInterface, "listTasks" | "createTaskFromTitleAndSpec">;
}

export type TranscriptCheckOutcome = "nothing-found" | "found" | "already-open" | "filed";

export interface TranscriptCheckResult {
  outcome: TranscriptCheckOutcome;
  /** One sentence each, as they stand in the log and in the task. */
  findings: string[];
  /** Parts that could not run. Each is among the findings too. */
  failures: string[];
  /** The error behind the failed comparison with the database, when that failed. */
  failureCause?: unknown;
  compared: ChatComparison[];
  /**
   * Sampled chats whose last ingest failed, with the lines that are missing or left out.
   * Those lines are not among the findings: the failure is reported where it happened.
   */
  ingestFailed: { chat: string; unstoredLines: number }[];
  /**
   * The share of the time since the last run in which the delay meter ran, from 0 to 1.
   * Null without an earlier run or without totals. A sleeping machine lowers it too, so
   * it is shown and not judged.
   */
  measuredShare: number | null;
}

interface KeptState {
  takenAt: string;
  rounds: number;
  lateRounds: number;
  errorRounds: number;
}

function parseState(text: string | null): KeptState | null {
  if (text === null) return null;
  try {
    const state = JSON.parse(text) as Partial<KeptState>;
    const isState =
      typeof state.takenAt === "string" &&
      [state.rounds, state.lateRounds, state.errorRounds].every((n) => typeof n === "number");
    return isState ? (state as KeptState) : null;
  } catch {
    // intentional-swallow: a damaged file is the same as no earlier run.
    return null;
  }
}

const minutes = (ms: number): string => `${Math.round(ms / 6_000) / 10} minutes`;

async function freshJournal(deps: TranscriptCheckDeps): Promise<SaveDelayJournal | null> {
  const read = () => {
    const text = deps.loadJournal();
    return text === null ? null : parseSaveDelayJournal(text);
  };
  const isFresh = (journal: SaveDelayJournal | null) =>
    journal !== null && deps.now() - Date.parse(journal.updatedAt) < JOURNAL_STALE_MS;
  let journal = read();
  for (let waited = 0; !isFresh(journal) && waited < JOURNAL_WAIT_MS; ) {
    await deps.sleep(JOURNAL_WAIT_STEP_MS);
    waited += JOURNAL_WAIT_STEP_MS;
    journal = read();
  }
  return journal;
}

/** What the meter's totals say about the time since the last run. */
function judgeDelay(
  journal: SaveDelayJournal | null,
  before: KeptState | null,
  nowMs: number,
  result: TranscriptCheckResult
): void {
  if (journal === null) {
    result.failures.push(
      "The delay until chat lines are stored is not measured: the Cockpit has written no totals."
    );
    return;
  }
  if (nowMs - Date.parse(journal.updatedAt) >= JOURNAL_STALE_MS) {
    result.failures.push(
      `The delay until chat lines are stored is not measured: the Cockpit last wrote its totals at ${journal.updatedAt}.`
    );
  }
  // Totals that went down belong to a new file: everything in it is new.
  const base = before && before.rounds <= journal.rounds ? before : null;
  const rounds = journal.rounds - (base?.rounds ?? 0);
  const sinceMs = base ? nowMs - Date.parse(base.takenAt) : 0;
  if (sinceMs > 0) {
    result.measuredShare = Math.min(
      1,
      Math.round((rounds * journal.roundMs * 100) / sinceMs) / 100
    );
  }
  const lateMs = (journal.lateRounds - (base?.lateRounds ?? 0)) * journal.roundMs;
  const errorRounds = journal.errorRounds - (base?.errorRounds ?? 0);

  if (lateMs > MAX_LATE_MS) {
    const since = base?.takenAt ?? "";
    const worst = journal.lateMinutes
      .filter((minute) => minute.at > since)
      .sort((a, b) => b.ageMs - a.ageMs)
      .slice(0, 3)
      .map((m) => `${Math.round(m.ageMs / 1_000)} s at ${m.at} in chat ${m.chat}`);
    result.findings.push(
      `Chat lines were stored more than ${LATE_AFTER_MS / 1_000} s late for ${minutes(lateMs)} since the last check (limit ${minutes(MAX_LATE_MS)}). Oldest unsaved lines: ${worst.join("; ") || "not recorded"}.`
    );
  }
  if (rounds > 0 && errorRounds / rounds > MAX_ERROR_SHARE) {
    result.failures.push(
      `The delay meter could not read the files or the database in ${errorRounds} of ${rounds} rounds, so the delay is unknown for that time.`
    );
  }
}

/** Compares a sample of chat files with the database. */
async function compareSample(
  deps: TranscriptCheckDeps,
  result: TranscriptCheckResult
): Promise<void> {
  const sample = sampleChats(await deps.listFiles(), deps.now(), deps.random);
  const snapshots: ChatSnapshot[] = [];
  for (const chat of sample) {
    const id = basename(chat.file.path, ".jsonl");
    try {
      snapshots.push(await deps.snapshot(chat, id, deps.now()));
    } catch (err) {
      // A file replaced or removed since listing is left for tomorrow's sample.
      if (err instanceof TranscriptChangedDuringReadError) continue;
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") continue;
      result.failures.push(`Chat ${id} could not be read (${code ?? "unknown error"}).`);
      result.failureCause ??= err;
    }
  }
  // Two files in different folders can carry the same id. One of them is enough.
  const chats = [...new Map(snapshots.map((chat) => [chat.id, chat])).values()];
  if (chats.length === 0) return;

  await deps.sleep(SETTLE_MS);
  const stored = await deps.readStored(chats);
  for (const chat of chats) {
    const row = stored.get(chat.id);
    if (!row) throw new Error(`the database gave no answer for chat ${chat.id}`);
    result.compared.push(compareChat(chat, row, deps.now()));
  }
  result.ingestFailed = result.compared
    .filter((chat) => chat.ingestError)
    .map((chat) => ({ chat: chat.chat, unstoredLines: chat.uncountedLines + chat.notYetStored }));
  for (const chat of result.compared.filter(isLossy)) {
    result.findings.push(
      `Chat ${chat.chat} (${chat.kind}, ${chat.fileLines} lines in the file): ${chat.missingLines} lines missing in transcript_lines, ${chat.leftOutLines} left out of the readable chat, turns that differ: ${chat.differingTurns ?? "not compared"}.`
    );
  }
}

export function transcriptCheckTask(result: TranscriptCheckResult): {
  title: string;
  spec: string;
} {
  const lossy = result.compared.filter(isLossy).length;
  const what = [
    lossy > 0 ? `lines are missing in ${lossy} of ${result.compared.length} compared chats` : "",
    result.findings.length > lossy ? "lines were stored late" : "",
    result.failures.length > 0 ? "a part of the check could not run" : "",
  ].filter(Boolean);
  return {
    title: `Chats are not stored as they should be: ${what.join(", ")}`,
    spec: `## Summary

The daily check of stored chats found this:

${[...result.findings, ...result.failures].map((finding) => `- ${finding}`).join("\n")}

A line is "missing" when the chat file has it and \`transcript_lines\` does not. It is "left out" when \`transcript_lines\` has it and \`agent_transcripts.transcript\` does not, although later lines are there. Lines from before 23 December 2026 are not counted (mt#6076 repairs those).

## Success Criteria

- [ ] For each finding the cause is named: which code dropped or delayed the lines, or why the check could not run.
- [ ] The cause is repaired, and the named chats hold every line of their files.
- [ ] Other chats are checked for the same loss, not only the named ones.

## Scope

**In scope:** the cause and the named chats. **Out of scope:** raising the limits of the check.

## Acceptance Tests

- The next daily check names none of these chats and reports no late time.

## Context

Filed by the Ops job \`transcript-check\`. The delay as it is now: \`transcriptSaving\` on the Cockpit's \`/api/health\`. The comparison: \`packages/domain/src/transcripts/chat-file-comparison.ts\`.

Duplicate check: the job files no new task while one with the tag \`${TRANSCRIPT_CHECK_TAG}\` is open.
`,
  };
}

export async function checkTranscripts(
  deps: TranscriptCheckDeps,
  execute: boolean,
  stateFile: string | null = null
): Promise<TranscriptCheckResult> {
  const result: TranscriptCheckResult = {
    outcome: "nothing-found",
    findings: [],
    failures: [],
    compared: [],
    ingestFailed: [],
    measuredShare: null,
  };
  const journal = await freshJournal(deps);
  // Only the supervised daemon advances the Cockpit's baseline and heartbeat.
  const statePath =
    stateFile === null ? transcriptCheckStatePath() : `${stateFile}.transcript-check.json`;
  const before = parseState(deps.loadState(statePath));
  judgeDelay(journal, before, deps.now(), result);
  try {
    await compareSample(deps, result);
  } catch (err) {
    result.failures.push(
      `The chat files could not be compared with the database: ${getLoggableErrorSummary(err)}.`
    );
    result.failureCause = err;
  }

  if (result.findings.length + result.failures.length > 0) {
    result.outcome = "found";
    log.warn("transcript_check.findings", {
      event: "transcript_check.findings",
      findings: result.findings,
      failures: result.failures,
      lossyChats: result.compared.filter(isLossy),
    });
    if (execute) {
      // Finished and closed tasks are left out of the list by default.
      const open = await deps.tasks.listTasks({ tags: [TRANSCRIPT_CHECK_TAG] });
      result.outcome = open.length > 0 ? "already-open" : "filed";
      if (result.outcome === "filed") {
        const { title, spec } = transcriptCheckTask(result);
        await deps.tasks.createTaskFromTitleAndSpec(title, spec, {
          status: "TODO",
          tags: [TRANSCRIPT_CHECK_TAG, "transcripts"],
          origin: "automated",
        });
      }
    }
  }
  // Last, so that a task that could not be filed is tried again with the same figures.
  // Written by every run: the Cockpit tells from its time whether this job still runs.
  // Without totals the earlier figures stay, so the next run still compares with them.
  const { rounds, lateRounds, errorRounds } = journal ??
    before ?? { rounds: 0, lateRounds: 0, errorRounds: 0 };
  const kept: KeptState = {
    takenAt: new Date(deps.now()).toISOString(),
    rounds,
    lateRounds,
    errorRounds,
  };
  deps.saveState(statePath, `${JSON.stringify(kept)}\n`);
  return result;
}

function loadFile(path: string): string | null {
  try {
    return readFileSync(path, "utf8").toString();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function saveFile(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const partial = `${path}.${process.pid}.tmp`;
  writeFileSync(partial, text);
  renameSync(partial, path);
}

export async function transcriptCheckOpsTick(
  container: AppContainerInterface,
  execute: boolean,
  stateFile: string | null
): Promise<void> {
  const persistence = container.get("persistence");
  const db = isSqlCapable(persistence) ? await persistence.getDatabaseConnection() : null;
  if (!db) {
    throw new Error(`transcript_check: ${describePersistenceUnavailability(persistence)}`);
  }
  const result = await checkTranscripts(
    {
      now: () => Date.now(),
      loadJournal: () => loadFile(saveDelayJournalPath()),
      loadState: loadFile,
      saveState: saveFile,
      listFiles: () => listChatFiles(join(homedir(), ".claude", "projects")),
      snapshot: snapshotChat,
      readStored: (chats) => readStoredChats(db, chats),
      sleep: (ms) => Bun.sleep(ms),
      tasks: container.get("taskService"),
    },
    execute,
    stateFile
  );
  log.info("transcript_check.tick_finished", {
    event: "transcript_check.tick_finished",
    outcome: result.outcome,
    execute,
    compared: result.compared.length,
    olderLostLines: result.compared.reduce((sum, chat) => sum + chat.olderLostLines, 0),
    ingestFailed: result.ingestFailed,
    measuredShare: result.measuredShare,
  });
  // A check that could not run must not look like one that found nothing.
  if (result.failures.length > 0) {
    // The cause lets the host tell a database that was away from a finding of this check.
    throw new Error(`transcript_check: ${result.failures.join(" ")}`, {
      cause: result.failureCause,
    });
  }
}
