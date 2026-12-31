/**
 * Who holds the PID that a usage check recorded for its client (mt#7140).
 *
 * A check that is cut off leaves the PID in its ledger. The system can give the same number to
 * another process later, always after a restart of the Mac, so a PID alone never says that the
 * client still runs. A PID together with the time its process started does.
 */

/** `ps` reports whole seconds, so a start can read this much too early. */
const START_ROUNDING_MS = 2_000;
/**
 * The client starts right after its reservation, behind a login lookup of at most two seconds.
 * The rest allows for a busy Mac. A restart of the Mac takes longer than this.
 */
const START_DELAY_MS = 10_000;

export interface RecordedClient {
  /** What the PID answers: nobody, a process of another user, or one of this user. */
  readonly answer: "none" | "foreign" | "own";
  /** When that process started, or null when that cannot be read. */
  readonly startedAt: number | null;
  /** When the check reserved the client's start. */
  readonly reservedAt: number;
  readonly now: number;
  /** The longest a whole check may take. */
  readonly limitMs: number;
}

/**
 * - `other`: not the client, which is gone. A client always runs as this user.
 * - `running`: the client, inside the time of a check.
 * - `overdue`: the client, past any time at which its check would have ended it.
 * - `unclear`: no telling. Neither go on nor signal it.
 */
export type Holder = "other" | "running" | "overdue" | "unclear";

export function decideHolder(client: RecordedClient): Holder {
  const { answer, startedAt, reservedAt, now, limitMs } = client;
  if (answer !== "own") return "other";
  if (startedAt === null || startedAt < reservedAt - START_ROUNDING_MS) return "unclear";
  if (startedAt > reservedAt + START_DELAY_MS) return "other";
  return now - reservedAt > limitMs ? "overdue" : "running";
}
