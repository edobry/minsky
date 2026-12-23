/**
 * Time as the merge turn sees it, and the errors that say why nothing was merged.
 */
import { MinskyError } from "../../errors/index";

/** Everything here that takes time goes through this, so that tests decide when time passes. */
export interface MergeClock {
  now(): number;
  /** Calls `action` once after `ms`. Returns the way to call it off. */
  after(ms: number, action: () => void): () => void;
  /** Calls `action` every `ms` until the returned function is called. */
  every(ms: number, action: () => void): () => void;
}

export const systemClock: MergeClock = {
  now: () => performance.now(),
  after(ms, action) {
    const timer = setTimeout(action, ms);
    return () => clearTimeout(timer);
  },
  every(ms, action) {
    const timer = setInterval(action, ms);
    return () => clearInterval(timer);
  },
};

/** The value of `operation`, or undefined when it takes longer than `ms`. It is not stopped. */
export async function settlesWithin<T>(
  clock: MergeClock,
  ms: number,
  operation: Promise<T>
): Promise<T | undefined> {
  const { promise: limit, resolve } = Promise.withResolvers<undefined>();
  const callOff = clock.after(ms, () => resolve(undefined));
  try {
    return await Promise.race([operation, limit]);
  } finally {
    callOff();
  }
}

/** Why a merge turn ended without a merge. */
export type RefusalKind =
  /** The combination of the pull request with the base fails a check. */
  | "combination-fails"
  /** The check has no result, which is not a pass. */
  | "check-did-not-run"
  /** The base moved while the check ran, twice. */
  | "moved"
  /** The pull request has another head or base branch than the one that passed the gates. */
  | "pull-request-changed"
  /** The turn did not come in time, or the caller gave up. */
  | "waited"
  /** The lock could not be taken, or was lost before the merge. */
  | "no-lock";

/**
 * Nothing was merged. The message is written for the person or agent who asked for the merge, and
 * may quote test names and program output: do not search it for words like "conflict".
 */
export class MergeRefusedError extends MinskyError {
  constructor(
    readonly kind: RefusalKind,
    message: string,
    cause?: unknown
  ) {
    super(message, cause);
  }
}

export const NOTHING_MERGED = "Nothing was merged.";

/** How long somebody is willing to wait for the turn. */
export interface Patience {
  /** In the time of the clock. */
  deadline: number;
  /** Fires when the caller cancels. */
  signal?: AbortSignal;
}

export function describeMinutes(ms: number): string {
  const minutes = ms / 60_000;
  return minutes >= 2 ? `${Math.round(minutes)} minutes` : `${Math.round(ms / 1000)} seconds`;
}
