/**
 * The running totals of the save-delay meter, kept in a file (mt#6099).
 *
 * The meter lives in the Cockpit, which is restarted many times a day, and the daily job
 * that judges the totals lives in Ops. The file carries them across both. The totals only
 * grow, so the job compares two readings a day apart, as the table report does.
 */
import { join } from "node:path";

import { getMinskyStateDir } from "@minsky/shared/paths";
import { z } from "zod";

import type { SaveDelayRound } from "./save-delay";

/** How many late minutes are kept with their chat, newest last. */
const MAX_LATE_MINUTES = 50;

const lateMinuteSchema = z.object({
  at: z.string().datetime(),
  ageMs: z.number(),
  chat: z.string(),
  ingestError: z.boolean(),
});

const journalSchema = z.object({
  updatedAt: z.string().datetime(),
  roundMs: z.number().positive(),
  rounds: z.number(),
  lateRounds: z.number(),
  errorRounds: z.number(),
  /** One entry per write that had late rounds: the oldest unsaved line seen in them. */
  lateMinutes: z.array(lateMinuteSchema),
});
export type SaveDelayJournal = z.infer<typeof journalSchema>;
export type LateMinute = z.infer<typeof lateMinuteSchema>;

export const saveDelayJournalPath = (): string =>
  join(getMinskyStateDir(), "transcript-save-delay.json");

/** Where the daily Ops job `transcript-check` keeps what its last run saw. */
export const transcriptCheckStatePath = (): string =>
  join(getMinskyStateDir(), "ops-transcript-check.json");

/** A daily job that did not run for this long has stopped. Two of its intervals. */
export const DAILY_CHECK_OVERDUE_MS = 48 * 3_600_000;

/** When the daily job last ran, from the text of its state file. Null when it does not say. */
export function parseTranscriptCheckRanAt(text: string): number | null {
  try {
    const takenAt = (JSON.parse(text) as { takenAt?: unknown } | null)?.takenAt;
    const ranAt = typeof takenAt === "string" ? Date.parse(takenAt) : NaN;
    return Number.isNaN(ranAt) ? null : ranAt;
  } catch {
    // intentional-swallow: a damaged file does not say when the job ran; the caller says so.
    return null;
  }
}

/** A stored journal, or null when the text is not one. */
export function parseSaveDelayJournal(text: string): SaveDelayJournal | null {
  try {
    const parsed = journalSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    // intentional-swallow: a damaged file is the same as no journal; the caller says so.
    return null;
  }
}

/** The rounds since the last write, to be added to the file. */
export class SaveDelayTally {
  private rounds = 0;
  private lateRounds = 0;
  private errorRounds = 0;
  private worst: LateMinute | null = null;

  add(round: SaveDelayRound): void {
    this.rounds++;
    if (round.status === "error") this.errorRounds++;
    if (round.status !== "late") return;
    this.lateRounds++;
    const [oldest] = round.oldest;
    if (oldest && oldest.ageMs > (this.worst?.ageMs ?? 0)) {
      this.worst = {
        at: new Date(round.atMs).toISOString(),
        ageMs: oldest.ageMs,
        chat: oldest.chat,
        ingestError: oldest.ingestError,
      };
    }
  }

  /** The journal with these rounds added. Call {@link clear} once it is written. */
  addedTo(before: SaveDelayJournal | null, roundMs: number, nowMs: number): SaveDelayJournal {
    return {
      updatedAt: new Date(nowMs).toISOString(),
      roundMs,
      rounds: (before?.rounds ?? 0) + this.rounds,
      lateRounds: (before?.lateRounds ?? 0) + this.lateRounds,
      errorRounds: (before?.errorRounds ?? 0) + this.errorRounds,
      lateMinutes: [...(before?.lateMinutes ?? []), ...(this.worst ? [this.worst] : [])].slice(
        -MAX_LATE_MINUTES
      ),
    };
  }

  clear(): void {
    this.rounds = 0;
    this.lateRounds = 0;
    this.errorRounds = 0;
    this.worst = null;
  }
}
