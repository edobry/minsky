/**
 * When the new lines of a chat are appended to its stored transcript (mt#5974).
 *
 * The watcher stores each new line at once, but every append makes Postgres write the
 * whole transcript again. See `@minsky/domain/transcripts/stored-transcript`.
 */
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { log } from "@minsky/shared/logger";

/**
 * Appended after this long without a new line, and at the latest after `LONGEST_WAIT_MS`.
 *
 * Over the 472 chats of one day (2026-12-22) this makes 7% of the appends that one per
 * change makes, and writes 5% of the bytes. A longest wait of one minute would write 10%,
 * one of ten minutes 4.9%.
 */
const QUIET_MS = 60_000;
const LONGEST_WAIT_MS = 300_000;

/**
 * An append that takes longer is given up, so that it does not hold up the others. One for a
 * 50 MB chat takes about a second. An ingest is given up after the same time.
 */
const APPEND_TIMEOUT_MS = 300_000;

/** Runs `run` once after `ms`. Returns a function that cancels it. */
export type StartTimer = (run: () => Promise<void>, ms: number) => () => void;

export class TranscriptAppendSchedule {
  private readonly due = new Map<string, { since: number; cancel: () => void }>();
  private stopped = false;
  /** Appends run one after the other: each one reads and writes a whole transcript. */
  private lastAppend: Promise<void> = Promise.resolve();

  constructor(
    private readonly append: (agentSessionId: string) => Promise<unknown>,
    private readonly startTimer: StartTimer,
    private readonly now: () => number
  ) {}

  /** Call this whenever lines of a chat were stored. */
  linesStored(agentSessionId: string): void {
    if (this.stopped) return;
    const earlier = this.due.get(agentSessionId);
    earlier?.cancel();
    const since = earlier?.since ?? this.now();
    const left = since + LONGEST_WAIT_MS - this.now();
    const cancel = this.startTimer(
      () => {
        this.due.delete(agentSessionId);
        this.lastAppend = this.lastAppend.then(() => this.appendNow(agentSessionId));
        return this.lastAppend;
      },
      Math.max(0, Math.min(QUIET_MS, left))
    );
    this.due.set(agentSessionId, { since, cancel });
  }

  /** After a failure the lines keep waiting. The chat's next line or the next sweep appends them. */
  private async appendNow(agentSessionId: string): Promise<void> {
    let cancel = (): void => {};
    const givenUp = new Promise<never>((_, reject) => {
      const giveUp = async (): Promise<void> => reject(new Error("the append took too long"));
      cancel = this.startTimer(giveUp, APPEND_TIMEOUT_MS);
    });
    try {
      await Promise.race([this.append(agentSessionId), givenUp]);
    } catch (err) {
      log.warn("cockpit transcript-watcher: could not append the waiting lines of a chat", {
        agentSessionId,
        message: getLoggableErrorSummary(err),
      });
    } finally {
      cancel();
    }
  }

  /** Cancels what is due. The first sweep of the next start appends it. */
  stop(): void {
    this.stopped = true;
    for (const { cancel } of this.due.values()) cancel();
    this.due.clear();
  }
}
