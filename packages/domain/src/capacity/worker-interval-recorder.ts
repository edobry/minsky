/**
 * Opt-in capture of a worker's real lifecycle (mt#5631). I/O edge around the pure log in
 * `worker-intervals.ts`: opens the private local file and wraps one explicitly chosen
 * worker command.
 *
 * Opt-in: nothing is opened or written unless `MINSKY_WORKER_INTERVALS=1`. With it unset
 * the wrapper is a transparent pass-through. The wrapper never chooses a model, alters the
 * command line, or retains the command, its arguments, a prompt or a path: stdin, stdout,
 * stderr and the working directory are the worker's own.
 */
import { Database } from "bun:sqlite";
import { constants as osConstants } from "node:os";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { defaultCapacityStateDir, ensurePrivateDir, ensurePrivateFile } from "./live";
import { SqliteWorkerEventStore } from "./sqlite-worker-interval-store";
import {
  WorkerIntervalError,
  WorkerIntervalLog,
  foldWorkerIntervals,
  parseStoredEvent,
  type WorkerEvent,
  type WorkerIntervalRecord,
  type WorkerLaunchInput,
  type WorkerMeta,
  type WorkerOutcome,
} from "./worker-intervals";

export const WORKER_INTERVALS_ENV = "MINSKY_WORKER_INTERVALS";
export const WORKER_INTERVALS_FILE_NAME = "worker-intervals.sqlite";

export interface OpenedWorkerLog {
  readonly log: WorkerIntervalLog;
  close(): void;
}

export interface WorkerOpenOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly stateDir?: string;
  /** Attestation is an explicit operator act, so it needs no environment opt-in. */
  readonly ignoreOptIn?: boolean;
}

/** Returns null unless opted in. The file lives in an owner-only directory at mode 0600. */
export async function openWorkerIntervalLog(
  options: WorkerOpenOptions = {}
): Promise<OpenedWorkerLog | null> {
  if (options.ignoreOptIn !== true && (options.env ?? process.env)[WORKER_INTERVALS_ENV] !== "1") {
    return null;
  }
  const dir = options.stateDir ?? defaultCapacityStateDir();
  const path = join(dir, WORKER_INTERVALS_FILE_NAME);
  await ensurePrivateDir(dir);
  await ensurePrivateFile(path);
  const db = new Database(path);
  return { log: new WorkerIntervalLog(new SqliteWorkerEventStore(db)), close: () => db.close() };
}

export interface WorkerLedgerRead {
  readonly records: WorkerIntervalRecord[];
  /** Stored rows that no longer parse. Any makes every run non-exclusive. */
  readonly corruptEvents: number;
}

/**
 * Reads recorded intervals without creating anything: an absent file or table is a cold
 * start (empty), never an error and never a side effect. Needs no opt-in; it only reads.
 * Rows that fail validation are counted, not trusted and not silently dropped.
 */
export function readWorkerIntervals(
  options: { readonly stateDir?: string } = {}
): WorkerLedgerRead {
  const path = join(options.stateDir ?? defaultCapacityStateDir(), WORKER_INTERVALS_FILE_NAME);
  if (!existsSync(path)) return { records: [], corruptEvents: 0 };
  const db = new Database(path, { readonly: true });
  try {
    const rows = db
      .query<{ body: string }, []>("SELECT body FROM worker_interval_event ORDER BY seq")
      .all();
    const events = rows.map((r) => parseStoredEvent(r.body));
    return {
      records: foldWorkerIntervals(events.filter((e): e is WorkerEvent => e !== null)),
      corruptEvents: events.filter((e) => e === null).length,
    };
  } catch (error) {
    // intentional-swallow: a file without the table yet is a cold start, not a failure
    if (error instanceof Error && /no such table/i.test(error.message)) {
      return { records: [], corruptEvents: 0 };
    }
    throw error;
  } finally {
    db.close();
  }
}

export interface SpawnedWorker {
  readonly exited: Promise<{ code: number | null; signal: string | null }>;
  kill(signal: string): void;
}

export interface CaptureDeps {
  readonly now: () => number;
  /** Null (or null meta) means pass-through: run the worker, record nothing. */
  readonly log: WorkerIntervalLog | null;
  readonly newId: () => string;
  /** Verified stored subscription id right now; null if it cannot be confirmed. */
  readonly probeSubscription: (meta: WorkerMeta) => Promise<string | null>;
  /** Starts the worker with inherited stdio and cwd. Throws if it cannot be started. */
  readonly spawn: (argv: readonly string[]) => SpawnedWorker;
  /** Forwards termination signals to the worker; returns a disposer. */
  readonly forwardSignals: (forward: (signal: string) => void) => () => void;
  /** Reports a fixed code on stderr; never a message, path or argument. */
  readonly warn: (code: string) => void;
}

const settled = async <T>(work: () => Promise<T | null>): Promise<T | null> => {
  try {
    return await work();
  } catch {
    // intentional-swallow: an unverifiable subscription is recorded as null, never guessed
    return null;
  }
};

const exitCodeOf = (code: number | null, signal: string | null): number => {
  if (code !== null) return code;
  const signo =
    signal === null ? undefined : (osConstants.signals as Record<string, number>)[signal];
  return 128 + (signo ?? 1);
};

const outcomeOf = (code: number | null): WorkerOutcome =>
  code === null ? "signaled" : code === 0 ? "exited-zero" : "exited-nonzero";

/** Runs `argv` exactly as given and records its lifecycle. Returns the worker's exit code. */
export async function captureWorker(
  argv: readonly string[],
  meta: WorkerMeta | null,
  deps: CaptureDeps
): Promise<number> {
  const log = meta === null ? null : deps.log;
  const intervalId = deps.newId();
  const launch = (at: number, subscription: string | null): WorkerLaunchInput => ({
    ...(meta as WorkerMeta),
    intervalId,
    at,
    subscription,
  });
  const record = (what: () => void) => {
    try {
      what();
      return true;
    } catch {
      // intentional-swallow: capture must never alter the worker; a fixed code is reported
      deps.warn("worker-interval-not-recorded");
      return false;
    }
  };

  const subscriptionStart =
    log === null ? null : await settled(() => deps.probeSubscription(meta as WorkerMeta));
  const startedAt = deps.now();
  let child: SpawnedWorker;
  try {
    child = deps.spawn(argv);
  } catch {
    // intentional-swallow: the spawn error can carry the command; only the fact is kept
    if (log !== null) record(() => log.recordSpawnFailed(launch(startedAt, subscriptionStart)));
    deps.warn("worker-spawn-failed");
    return 127;
  }
  const started =
    log !== null && record(() => log.recordStarted(launch(startedAt, subscriptionStart)));
  const stop = deps.forwardSignals((signal) => child.kill(signal));
  let result: { code: number | null; signal: string | null };
  try {
    result = await child.exited;
  } finally {
    stop();
  }
  const endedAt = deps.now();
  if (log !== null && started) {
    const subscriptionEnd = await settled(() => deps.probeSubscription(meta as WorkerMeta));
    record(() =>
      log.recordFinished({
        intervalId,
        at: Math.max(endedAt, startedAt),
        outcome: outcomeOf(result.code),
        subscription: subscriptionEnd,
      })
    );
  }
  return exitCodeOf(result.code, result.signal);
}

export interface AttestInput {
  readonly intervalId: string;
  /** The model the attester confirms the worker actually used. */
  readonly model: string;
  /** Window across which the attester confirms nothing else drew on the allowance. */
  readonly from: number;
  readonly to: number;
}

/**
 * Post-run attestation for one completed interval. Appends an immutable event, and only when
 * the CURRENT verified subscription equals the one verified at both ends of the run (the log
 * enforces that). An unverifiable current subscription refuses; nothing is guessed from
 * ambient configuration.
 */
export async function attestInterval(
  log: WorkerIntervalLog,
  input: AttestInput,
  deps: { readonly now: () => number; readonly currentSubscription: () => Promise<string | null> }
): Promise<{ recorded: boolean }> {
  const record = log.records().find((r) => r.intervalId === input.intervalId);
  if (record === undefined) throw new WorkerIntervalError("unknown-interval");
  if (record.status !== "complete") throw new WorkerIntervalError("not-finished");
  const current = await settled(deps.currentSubscription);
  if (current === null) throw new WorkerIntervalError("unverified-subscription");
  return {
    recorded: log.recordAttested({
      intervalId: input.intervalId,
      at: deps.now(),
      subscription: current,
      model: input.model,
      from: input.from,
      to: input.to,
    }),
  };
}
