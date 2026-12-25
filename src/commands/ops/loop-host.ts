/**
 * Schedules the minsky-ops background loops on a developer machine (mt#5490,
 * mt#5508): the loop table (`OPS_LOOP_DEFINITIONS` in
 * `src/commands/ops/start-command.ts`), run when each loop is due.
 *
 * ## A loop ticks when it is due, not when the daemon boots
 *
 * The daemon restarts whenever its source changes, usually several times a
 * day. A bare 24-hour timer would therefore never fire, and a tick at every
 * boot would run a daily loop many times a day. So the time each loop's last
 * attempt STARTED is written to a state file, and a loop runs once its interval
 * has passed since then, whichever process recorded it. The scheduler asks
 * "is anything due?" once a minute, and starts a loop on the last check that
 * still falls inside the interval: a 15-minute loop starts between minute 14
 * and minute 15 after its previous start, never at minute 16.
 *
 * A failed attempt counts as an attempt: the loop waits its full interval
 * before trying again, as it did under `ops start`. The one exception is an
 * attempt that the database took, see "While the database is away" below.
 *
 * A start is written before the tick runs, so a daemon restarted mid-tick
 * leaves a start with no finish. That start is not counted once the process
 * that wrote it is gone ({@link classifyRecordedStart}): the due time falls
 * back to the last finished attempt, so the loop runs on the new daemon's
 * first check if that attempt is an interval old or there is none, instead of
 * waiting out an interval for a run that never happened. While the process
 * that wrote the start is alive, another host leaves the loop alone until the
 * tick finishes or reaches the release ceiling.
 *
 * ## One host per machine
 *
 * The host runs in `minsky ops start --local-daemon`, the ops daemon the tray
 * supervises (`./local-daemon.ts`). That daemon binds its port before it
 * creates the host, so a second copy on the same port runs nothing.
 *
 * A daemon started by hand on another port can still share the state file if
 * it is told to. What keeps a loop from starting twice then is in the state
 * file: a host re-reads it before every due check, records the start of an
 * attempt before running it, and does both under a lock file beside the state
 * file ({@link OpsLoopStateStore.tryLockState}). Every later write to the
 * record (a finish, a failure) takes the same lock, so no write built on an
 * older read can erase another process's start. So of any number of processes
 * sharing one state file, exactly one starts a due loop, and the others see
 * its start and wait.
 *
 * ## A tick that never finishes
 *
 * The sweeper framework aborts a tick after `tickTimeoutMs`. The loop ticks
 * take no cancellation signal, so the work goes on. The host records the abort
 * as a failed attempt at once, but keeps the loop held, and keeps the promise
 * it gave the framework pending, until the work settles. That leaves the
 * framework's overlap guard in place, so no second tick runs beside abandoned
 * work that may still hold a database connection. If the work never settles,
 * the framework force-releases its guard after
 * `tickTimeoutMs * ABANDONED_TICK_HARD_RELEASE_MULTIPLIER`, and the host
 * releases the loop at the same ceiling, so one stuck tick cannot stop the loop
 * for good.
 *
 * ## While the database is away
 *
 * A loop that is due is not started while the database cannot be used, so nothing is
 * recorded for it and it starts on the first check after the database is back.
 *
 * A tick that failed because of the database does not use up its turn: the record says
 * so (`failedForDatabase`), and the loop is due again, also after a restart. The
 * failure itself decides that: a connection error anywhere in the error's cause chain
 * (`databaseWasTheReason` in `./database-wait.ts`), so an outage that is over before the
 * tick ends counts too. A database that still does not answer when the tick has ended
 * counts as well, whatever the error says. Any other failure waits its interval.
 *
 * A loop is started early at most {@link OPS_DATABASE_RETRY_LIMIT} times in a row. Then
 * a failure counts as an ordinary one until the loop's regular turn, so a database that
 * comes and goes cannot make a loop run every minute.
 *
 * Not covered: a tick that hangs and never ends. It is given up on after
 * `tickTimeoutMs` and counted as an ordinary failure, because nothing has said yet why
 * it hangs. If it does end later with a database error, it is owed again as above.
 * See `./database-wait.ts` (mt#6042).
 *
 * ## Which loops are on
 *
 * `./job-settings.ts` decides each loop's mode: environment variables first,
 * then the local setting, then the built-in default, which for this host is
 * {@link LOCAL_DEFAULT_ENABLED_PREFIXES} in dry-run. The host passes the mode
 * to the tick.
 */
import {
  createRequiredState,
  databaseMarks,
  requiredOpsDigest,
  REQUIRED_LOOP,
} from "./required-state";
import { databaseWasTheReason, type OpsDatabase } from "./database-wait";
import { acquireLoopOwner, checkStateFile } from "./loop-host-owner";
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { log } from "@minsky/shared/logger";
import { getMinskyStateDir } from "@minsky/shared/paths";
import { parsePositiveIntEnvWithPrefix } from "@minsky/shared/parse-positive-int-env";
import { isProcessAlive } from "../../cockpit/port-recovery";
import {
  decideOpsJob,
  NO_LOCAL_SETTINGS,
  type OpsJobMode,
  type OpsJobSource,
  type OpsLocalSettings,
} from "./job-settings";
import {
  ABANDONED_TICK_HARD_RELEASE_MULTIPLIER,
  type IntervalSweeperOptions,
  type SweepTickResult,
} from "../../cockpit/sweepers";

/** The identity the ops health body carries, whichever process serves it. */
export const OPS_SERVICE_NAME = "minsky-ops";

/**
 * Loops that run on a developer machine without any environment variable: the
 * two the hosted ops service had switched on (`ADOPTION_SWEEPER_ENABLED` and
 * `PACKAGE_LIFECYCLE_ENABLED` in `infra/index.ts`), and the daily checks of
 * table writes and of stored chats, which only read. To switch one off locally, set
 * `ops.jobs.<job-name>` to `off` (see `./README.md`).
 */
export const LOCAL_DEFAULT_ENABLED_PREFIXES: readonly string[] = [
  "ADOPTION_SWEEPER",
  "PACKAGE_LIFECYCLE",
  "TABLE_WRITES",
  "TRANSCRIPT_CHECK",
];

/** How often the scheduler checks whether a loop is due. */
export const DUE_CHECK_INTERVAL_MS = 60_000;

// A callback delayed beyond the fixed schedule's one-second tolerance can
// otherwise miss a whole minute, close to the sampler cursor's idle limit.
const FIXED_MINUTE_CHECK_MS = 5_000;

/**
 * How long one attempt may run before the sweeper framework marks it failed.
 * Equal to the shortest loop interval (package-lifecycle, 15 minutes), so a
 * hung tick is flagged by the time that loop would next have been due. Measured
 * on one machine, 2026-12-19: package-lifecycle 0.2s, adoption-sweeper 18s (dry
 * run over 3,788 tasks), so the ceiling is far above either.
 */
export const OPS_TICK_TIMEOUT_MS = 900_000;

/**
 * How many times in a row a loop is started early because the database took its last
 * attempt. One would do for a single outage. Five lets a database that comes and goes
 * (a Postgres that restarts twice, Docker waking up) take a few tries, and then the
 * loop waits for its regular turn, so it is started at most six times per interval.
 */
export const OPS_DATABASE_RETRY_LIMIT = 5;

const STATE_FILE_NAME = "ops-loops.json";

/**
 * Age past which the state lock is taken to be left behind by a process that
 * died while holding it. The lock is held across a handful of synchronous file
 * operations, which finish in well under a millisecond, so ten seconds is not
 * a hold any live process produces.
 */
export const STATE_LOCK_STALE_MS = 10_000;

/** How long an outcome write waits between tries for the state lock. */
const STATE_LOCK_RETRY_PAUSE_MS = 20;

/**
 * How many times an outcome write tries for the state lock: twelve seconds in
 * all, which is past the age at which a lock left by a dead process is
 * removed. So the wait ends with the lock unless a live process has held it
 * for longer than that, which nothing here does.
 */
const STATE_LOCK_WRITE_ATTEMPTS = Math.ceil(
  (STATE_LOCK_STALE_MS + 2_000) / STATE_LOCK_RETRY_PAUSE_MS
);

export interface HostedLoopDefinition {
  name: string;
  envPrefix: string;
  defaultIntervalMs: number;
  /** Already opted in locally. Ignore env overrides and avoid early starts after restart. */
  fixedSchedule?: boolean;
  /**
   * The env var that moves this loop from logging its plan to writing. Null or
   * absent for a loop with no dry-run mode: whenever it runs, it writes.
   */
  executeFlag?: string | null;
  /** False for a loop with an execute flag but no dry-run: it runs only when live. */
  hasDryRun?: boolean;
  /** False for a loop that must run while the database is away. Default: true. */
  needsDatabase?: boolean;
  tick: (container: AppContainerInterface, context?: LoopTickContext) => Promise<void>;
}

/** What the host tells a tick about the attempt it is running in. */
export interface LoopTickContext {
  /**
   * When the host claimed this tick, on the host's clock, before any setup such as
   * building the container. A loop with a wall-clock budget measures it from here.
   */
  claimedAtMs: number;
  /** True when the loop is live. A tick that is not told so must only plan. */
  execute?: boolean;
}

/** One loop as the health body reports it: the fields of `ops start`'s `/health`, plus `mode`. */
export interface OpsLoopHealth {
  name: string;
  enabled: boolean;
  /** Off, planning only or writing, settled once when the daemon starts. */
  mode: OpsJobMode;
  /** Which kind of setting decided `mode`. */
  source: OpsJobSource;
  /** The variables or config key that decided, and why a mode was lowered. */
  sourceDetail: string;
  /** True while the scheduler holds a timer for this loop. */
  scheduled: boolean;
  /** True while a tick's work is unsettled, including one that was abandoned. */
  isRunning: boolean;
  intervalMs: number;
  /** When the last attempt started, in any process. Survives daemon restarts. */
  lastStartedAt: string | null;
  /** When the last successful tick finished. Survives daemon restarts. */
  lastRunAt: string | null;
  /** When the last failed or abandoned tick ended. Survives daemon restarts. */
  lastErrorAt: string | null;
  /** Failed ticks since this daemon process started. */
  errorCount: number;
  /**
   * When the scheduler's own rule makes this loop due, worked out when the
   * health is read: one interval after the attempt it counts (a start left by
   * a process that died mid-tick is not counted), or when this process
   * started for a loop never attempted. A time in the past means the loop is
   * due and has not started. For a loop that is owed a turn because of the
   * database it is the time of the failed attempt. Null for a disabled loop and
   * while a tick is unsettled, here or in another live process.
   */
  dueAt: string | null;
  /** Present while the loop is held back, or is owed a turn, because of the database. */
  waitsForDatabase?: true;
}

export interface PersistedLoopState {
  lastStartedAt: string | null;
  /** The process that recorded `lastStartedAt`. Absent in records from before it was kept. */
  startedByPid?: number | null;
  lastRunAt: string | null;
  lastErrorAt: string | null;
  /** Present when the last attempt failed because of the database and is owed again. */
  failedForDatabase?: true;
  /** Early starts in a row since the loop's last regular one. Absent when none. */
  databaseRetries?: number;
}

export type PersistedState = Record<string, PersistedLoopState>;

interface InFlightTick {
  startedMs: number;
  /** True once the sweeper framework's per-tick timeout fired for it. */
  abandoned: boolean;
}

interface LoopSlot {
  definition: HostedLoopDefinition;
  health: OpsLoopHealth;
  /** The process that recorded `health.lastStartedAt`, when known. */
  startedByPid: number | null;
  failedForDatabase: boolean;
  /** Early starts in a row since the last regular one. */
  databaseRetries: number;
  inFlight: InFlightTick | null;
  stop: (() => void) | null;
}

export interface OpsLoopHostOptions {
  /** Bind the listener after state validation but before the first schedule. */
  beforeScheduling?: () => void;
  definitions: readonly HostedLoopDefinition[];
  /** Builds the container a tick receives. Called once per tick. */
  buildContainer: () => Promise<AppContainerInterface>;
  /** Registers a periodic sweep and returns its stop function. */
  schedule: (options: IntervalSweeperOptions) => () => void;
  env?: Record<string, string | undefined>;
  /** `ops.jobs` from the user config. Default: none, so only `env` is consulted. */
  localSettings?: OpsLocalSettings;
  /** Whether a local `live` takes effect here. Default: false. */
  localLiveAllowed?: boolean;
  /** Defaults to the file store at {@link defaultOpsLoopStatePath}. */
  stateStore?: OpsLoopStateStore;
  now?: () => number;
  /** Defaults to {@link DUE_CHECK_INTERVAL_MS}. */
  dueCheckIntervalMs?: number;
  /** Defaults to {@link OPS_TICK_TIMEOUT_MS}. */
  tickTimeoutMs?: number;
  /** This process's id, written beside each start. Defaults to `process.pid`. */
  pid?: number;
  /** Whether a process on this machine is running. Defaults to `isProcessAlive` in `src/cockpit/port-recovery.ts`. */
  isProcessAlive?: (pid: number) => boolean;
  /** The database the ticks use. Without it no loop waits for one. */
  database?: Pick<OpsDatabase, "away" | "answers">;
  /** Names this host in its log lines. Defaults to `"ops-daemon"`. */
  hostLabel?: string;
  /** Waits between tries for the state lock. Defaults to a timer. */
  sleep?: (ms: number) => Promise<void>;
}

export interface OpsLoopHost {
  /**
   * Run one scheduler check for a loop: tick it if it is due. `signal` is the
   * sweeper framework's per-tick abort; when it fires the attempt is recorded
   * as failed, and this still resolves only once the tick settles.
   */
  attempt(name: string, signal?: AbortSignal): Promise<SweepTickResult>;
  health(): OpsLoopHealth[];
  stop(): void;
}

/** A loop's mode and where it came from, and its cadence. */
export function resolveLoopSettings(
  definition: Pick<
    HostedLoopDefinition,
    "name" | "envPrefix" | "defaultIntervalMs" | "fixedSchedule" | "executeFlag" | "hasDryRun"
  >,
  env: Record<string, string | undefined>,
  local: OpsLocalSettings = NO_LOCAL_SETTINGS,
  localLiveAllowed = false
): {
  enabled: boolean;
  intervalMs: number;
  mode: OpsJobMode;
  source: OpsJobSource;
  sourceDetail: string;
} {
  if (definition.fixedSchedule) {
    return {
      enabled: true,
      intervalMs: definition.defaultIntervalMs,
      mode: "live",
      source: "enrollment",
      sourceDetail: "local enrollment",
    };
  }
  const { mode, source, detail } = decideOpsJob(definition, {
    env,
    local,
    localLiveAllowed,
    defaultOn: LOCAL_DEFAULT_ENABLED_PREFIXES.includes(definition.envPrefix),
  });
  const intervalMs = parsePositiveIntEnvWithPrefix(
    OPS_SERVICE_NAME,
    `${definition.envPrefix}_INTERVAL_MS`,
    definition.defaultIntervalMs,
    env
  );
  return { enabled: mode !== "off", intervalMs, mode, source, sourceDetail: detail };
}

/**
 * True when the loop should start now: it has never been attempted, or waiting
 * for the next scheduler check (`leadMs` from now) would put its start later
 * than `intervalMs` after its previous start.
 *
 * The previous start is `lastStartedAt`; a record without one falls back to
 * when its last attempt ended. An unreadable timestamp counts as never.
 */
export function isLoopDue(
  state: PersistedLoopState,
  intervalMs: number,
  nowMs: number,
  leadMs = 0
): boolean {
  const dueAtMs = loopDueAtMs(state, intervalMs);
  if (dueAtMs === null) return true;
  return nowMs >= dueAtMs || nowMs + leadMs > dueAtMs;
}

/**
 * When `isLoopDue` turns true for this record with no lead: one interval after
 * the previous start, or after the last ended attempt for a record with no
 * start. Null for a loop never attempted, which is due at once.
 */
export function loopDueAtMs(state: PersistedLoopState, intervalMs: number): number | null {
  const parse = (iso: string | null) => (iso === null ? Number.NaN : Date.parse(iso));
  const startedMs = parse(state.lastStartedAt);
  if (Number.isFinite(startedMs)) return startedMs + intervalMs;
  const endedMs = [parse(state.lastRunAt), parse(state.lastErrorAt)].filter((ms) =>
    Number.isFinite(ms)
  );
  return endedMs.length > 0 ? Math.max(...endedMs) + intervalMs : null;
}

/** What a recorded start says about the attempt it belongs to. */
export type RecordedStart =
  /** No start is recorded, or it is unreadable. */
  | "none"
  /** A finish is recorded at or after the start. */
  | "finished"
  /** No finish yet, and the process that started it is alive and inside the release ceiling. */
  | "running"
  /** No finish, and nothing is going to produce one. */
  | "interrupted";

export interface StartProbe {
  nowMs: number;
  /** The age at which a host gives up on its own stuck tick. */
  releaseAfterMs: number;
  isProcessAlive: (pid: number) => boolean;
}

/**
 * Classify a loop's recorded start.
 *
 * A start is written before its tick runs, so a record can hold a start with
 * no finish for two different reasons: the tick is still running in a live
 * process, or the daemon was restarted mid-tick and the tick died with it. The
 * first must hold the loop, however long the interval has been; the second
 * must not count at all, or the loop would wait a whole interval for a run
 * that never happened.
 */
export function classifyRecordedStart(state: PersistedLoopState, probe: StartProbe): RecordedStart {
  const startedMs = state.lastStartedAt === null ? Number.NaN : Date.parse(state.lastStartedAt);
  if (!Number.isFinite(startedMs)) return "none";
  const finished = [state.lastRunAt, state.lastErrorAt].some(
    (iso) => iso !== null && Date.parse(iso) >= startedMs
  );
  if (finished) return "finished";
  const pid = state.startedByPid ?? null;
  const running =
    pid !== null && probe.isProcessAlive(pid) && probe.nowMs - startedMs <= probe.releaseAfterMs;
  return running ? "running" : "interrupted";
}

/**
 * The state to measure the due time from: an interrupted start is dropped, so
 * the due time falls back to the last finished attempt.
 */
export function withoutInterruptedStart(
  state: PersistedLoopState,
  probe: StartProbe
): PersistedLoopState {
  return classifyRecordedStart(state, probe) === "interrupted"
    ? { ...state, lastStartedAt: null, startedByPid: null }
    : state;
}

export function defaultOpsLoopStatePath(): string {
  return join(getMinskyStateDir(), STATE_FILE_NAME);
}

/** Where the loops' last finished attempts are kept between daemon restarts. */
export interface OpsLoopStateStore {
  /** Synchronous, retained until process exit. */
  acquireExclusiveOwner?(): boolean;
  /** Validate and consume the exact preflight snapshot under lifetime ownership. */
  loadRequired?(digest: string): PersistedState;
  load(): PersistedState;
  save(state: PersistedState): void;
  /**
   * Take the machine-wide lock on the record. Every read-modify-write of it
   * runs under this lock: "read the record, decide the loop is due, write the
   * start", and each later write of a finish or a failure. Two processes can
   * host the loops at the same moment (an ops daemon started by hand on
   * another port and pointed at the same record). Without the lock both can read "due" before either
   * writes its start, and a finish written from an older read can erase a
   * start another process has just recorded.
   *
   * Returns false when another process holds it. A store without these
   * methods is used by one process only.
   */
  tryLockState?(): boolean;
  unlockState?(): void;
}

/** Read a state file's text. Anything that is not the expected shape is dropped. */
export function parsePersistedState(raw: string, strict = false): PersistedState {
  const parsed: unknown = JSON.parse(raw);
  if (strict && (!parsed || typeof parsed !== "object" || Array.isArray(parsed))) {
    throw new Error("Invalid ops state");
  }
  if (typeof parsed !== "object" || parsed === null) return {};
  const state: PersistedState = {};
  for (const [name, value] of Object.entries(parsed)) {
    if (strict && (!value || typeof value !== "object" || Array.isArray(value))) {
      throw new Error("Invalid ops loop record");
    }
    if (typeof value !== "object" || value === null) continue;
    const {
      lastStartedAt,
      startedByPid,
      lastRunAt,
      lastErrorAt,
      failedForDatabase,
      databaseRetries,
    } = value as Record<string, unknown>;
    if (strict) {
      const timestamps = [lastStartedAt, lastRunAt, lastErrorAt];
      if (
        timestamps.every((timestamp) => timestamp === undefined) ||
        timestamps.some(
          (timestamp) =>
            timestamp != null &&
            (typeof timestamp !== "string" || !Number.isFinite(Date.parse(timestamp)))
        )
      ) {
        throw new Error("Invalid ops loop timestamps");
      }
    }
    state[name] = {
      lastStartedAt: typeof lastStartedAt === "string" ? lastStartedAt : null,
      startedByPid: typeof startedByPid === "number" ? startedByPid : null,
      lastRunAt: typeof lastRunAt === "string" ? lastRunAt : null,
      lastErrorAt: typeof lastErrorAt === "string" ? lastErrorAt : null,
      ...databaseMarks(failedForDatabase, databaseRetries),
    };
  }
  return state;
}

/** The file operations the file store needs, so a test can stand in for the disk. */
export interface StateFileIo {
  acquireOwner?(statePath: string): boolean;
  makeDirectory(path: string): void;
  read(path: string, required?: boolean): string | Uint8Array;
  write(path: string, text: string): void;
  /** Create the file; throw an error whose `code` is `"EEXIST"` when it exists. */
  createExclusive(path: string, text: string): void;
  rename(from: string, to: string): void;
  modifiedAtMs(path: string): number;
  remove(path: string): void;
  nowMs(): number;
}

const diskIo: StateFileIo = {
  acquireOwner: acquireLoopOwner,
  makeDirectory: (path) => void mkdirSync(path, { recursive: true }),
  read: (path, required) => {
    if (!required) return readFileSync(path, "utf8");
    checkStateFile(path);
    return readFileSync(path);
  },
  write: (path, text) => writeFileSync(path, text),
  // `wx` fails when the file exists, so exactly one process creates it.
  createExclusive: (path, text) => writeFileSync(path, text, { flag: "wx" }),
  rename: (from, to) => renameSync(from, to),
  modifiedAtMs: (path) => statSync(path).mtimeMs,
  remove: (path) => unlinkSync(path),
  nowMs: () => Date.now(),
};

/**
 * The state store the daemon uses: one JSON file, replaced atomically, with a
 * lock file beside it (`<statePath>.lock`) for {@link OpsLoopStateStore.tryLockState}.
 */
export function createFileOpsLoopStateStore(
  statePath: string,
  io: StateFileIo = diskIo
): OpsLoopStateStore {
  const lockPath = `${statePath}.lock`;
  let holdsLock = false;
  let exclusive = false;
  let required: ReturnType<typeof createRequiredState> | undefined;
  function replace(target: string, text: string, beforeRename?: () => void) {
    const tmpPath = `${statePath}.${process.pid}.tmp`;
    io.write(tmpPath, text);
    beforeRename?.();
    io.rename(tmpPath, target);
  }
  return {
    acquireExclusiveOwner() {
      if (exclusive || !io.acquireOwner) return false;
      io.makeDirectory(dirname(statePath));
      exclusive = io.acquireOwner(statePath) === true;
      return exclusive;
    },
    tryLockState() {
      try {
        io.makeDirectory(dirname(statePath));
        io.createExclusive(lockPath, `${process.pid}\n`);
        holdsLock = true;
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
          if (exclusive) throw err;
          // The lock file cannot be created at all (the directory is not
          // writable, the disk is full). Then no process can replace the
          // state file either, since that also creates a file here, so there
          // is no record for the lock to protect. The loop still runs, as it
          // does when the state write itself fails.
          log.warn("ops_loop.state_lock_unavailable", {
            event: "ops_loop.state_lock_unavailable",
            lockPath,
            error: getLoggableErrorSummary(err),
          });
          return true;
        }
      }
      try {
        const heldForMs = io.nowMs() - io.modifiedAtMs(lockPath);
        if (heldForMs > STATE_LOCK_STALE_MS) {
          // Left by a process that died holding it. Removed here and taken on
          // a later check, never in the same step: two processes that both saw
          // it stale would otherwise both proceed.
          io.remove(lockPath);
          log.warn("ops_loop.stale_state_lock_removed", {
            event: "ops_loop.stale_state_lock_removed",
            lockPath,
            heldForMs,
          });
        }
      } catch {
        // intentional-swallow: the holder released the lock between the failed
        // create and this look at it. The next check takes it.
      }
      return false;
    },
    unlockState() {
      if (!holdsLock) return;
      holdsLock = false;
      try {
        io.remove(lockPath);
      } catch (err) {
        log.warn("ops_loop.state_lock_release_failed", {
          event: "ops_loop.state_lock_release_failed",
          lockPath,
          error: getLoggableErrorSummary(err),
        });
      }
    },
    loadRequired(digest) {
      if (!exclusive || required) throw new Error("Required Ops state needs a new exclusive owner");
      required = createRequiredState(statePath, digest, (path) => io.read(path, true), replace);
      return required.load();
    },
    load() {
      if (required) return required.load();
      let raw: string;
      try {
        raw = String(io.read(statePath));
      } catch (err) {
        if (exclusive && (err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        // intentional-swallow: no state file yet means no loop has run on this machine.
        return {};
      }
      try {
        return parsePersistedState(raw, exclusive);
      } catch (err) {
        if (exclusive) throw err;
        log.warn("ops_loop.state_unreadable", {
          event: "ops_loop.state_unreadable",
          statePath,
          error: getLoggableErrorSummary(err),
          message: "Treating every loop as never run.",
        });
        return {};
      }
    },
    save(state) {
      if (required) return required.save(state);
      try {
        io.makeDirectory(dirname(statePath));
        replace(statePath, `${JSON.stringify(state, null, 2)}\n`);
      } catch (err) {
        if (exclusive) throw err;
        // The loop ran; only the record of it was lost. After a restart the loop
        // may run sooner than its interval, which is safe for an idempotent sweep.
        log.warn("ops_loop.state_write_failed", {
          event: "ops_loop.state_write_failed",
          statePath,
          error: getLoggableErrorSummary(err),
        });
      }
    },
  };
}

/** Share admission between pre-bootstrap CLI validation and direct hosts. */
export function validateRequiredOpsLoops(
  env: Record<string, string | undefined>,
  dedicated: boolean,
  definitions: readonly HostedLoopDefinition[],
  local: OpsLocalSettings = NO_LOCAL_SETTINGS,
  localLiveAllowed = false
): string | undefined {
  const digest = requiredOpsDigest(env, dedicated);
  if (digest === undefined) return undefined;
  const modes = definitions.map((definition) => ({
    name: definition.name,
    mode: resolveLoopSettings(definition, env, local, localLiveAllowed).mode,
  }));
  const [job, ...others] = modes.filter((candidate) => candidate.mode !== "off");
  if (others.length > 0 || job?.name !== REQUIRED_LOOP || job.mode !== "dry-run") {
    throw new Error(
      "OPS_REQUIRED_STATE_SHA256 requires only package-lifecycle enabled in dry-run mode"
    );
  }
  return digest;
}

/**
 * Register every loop in `definitions`, scheduling the enabled ones.
 *
 * A disabled loop is listed in {@link OpsLoopHost.health} and never ticks.
 */
export function createOpsLoopHost(options: OpsLoopHostOptions): OpsLoopHost {
  const env = options.env ?? process.env;
  const stateStore = options.stateStore ?? createFileOpsLoopStateStore(defaultOpsLoopStatePath());
  const now = options.now ?? Date.now;
  const dueCheckIntervalMs = options.dueCheckIntervalMs ?? DUE_CHECK_INTERVAL_MS;
  const tickTimeoutMs = options.tickTimeoutMs ?? OPS_TICK_TIMEOUT_MS;
  const ownPid = options.pid ?? process.pid;
  const processAlive = options.isProcessAlive ?? isProcessAlive;
  const hostLabel = options.hostLabel ?? "ops-daemon";
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const digest = validateRequiredOpsLoops(
    env,
    options.stateStore !== undefined,
    options.definitions,
    options.localSettings,
    options.localLiveAllowed
  );
  if (digest !== undefined && !stateStore.loadRequired) {
    throw new Error("Required Ops state needs an exclusive file store");
  }
  const setting = env.OPS_EXCLUSIVE_STATE;
  if (setting !== undefined && setting !== "true" && setting !== "false") {
    throw new Error("OPS_EXCLUSIVE_STATE must be true or false");
  }
  const exclusive = setting === "true";
  if (exclusive && stateStore.acquireExclusiveOwner?.() !== true) {
    throw new Error("Cannot acquire exclusive ops state ownership");
  }
  const persistedAtStart =
    digest === undefined ? stateStore.load() : stateStore.loadRequired?.(digest);
  if (!persistedAtStart) throw new Error("Missing required Ops state");
  options.beforeScheduling?.();
  /** A loop never attempted is due at once, which for this host means from here. */
  const hostStartedMs = now();
  const slots = new Map<string, LoopSlot>();

  /** Take over whatever another process recorded for this loop since we last looked. */
  const adoptRecordedState = (slot: LoopSlot): void => {
    const { health } = slot;
    const recorded = stateStore.load()[health.name];
    if (!recorded) return;
    if (
      recorded.lastStartedAt !== null &&
      (health.lastStartedAt === null || recorded.lastStartedAt > health.lastStartedAt)
    ) {
      health.lastStartedAt = recorded.lastStartedAt;
      slot.startedByPid = recorded.startedByPid ?? null;
      slot.failedForDatabase = recorded.failedForDatabase === true;
      slot.databaseRetries = recorded.databaseRetries ?? 0;
    }
    for (const field of ["lastRunAt", "lastErrorAt"] as const) {
      const theirs = recorded[field];
      const ours = health[field];
      if (theirs !== null && (ours === null || theirs > ours)) health[field] = theirs;
    }
  };

  /**
   * Write this loop's record, keeping other loops' records as the file has
   * them. The caller holds the state lock.
   */
  const writeRecord = (slot: LoopSlot, record: PersistedLoopState, outcome = false): void => {
    const { health } = slot;
    const current = stateStore.load();
    const latest = current[health.name];
    if (
      outcome &&
      (latest?.lastStartedAt !== record.lastStartedAt ||
        latest?.startedByPid !== record.startedByPid)
    ) {
      // Discard our stale finish in memory too, unless the slot already moved on.
      if (
        latest &&
        health.lastStartedAt === record.lastStartedAt &&
        slot.startedByPid === record.startedByPid
      ) {
        health.lastStartedAt = latest.lastStartedAt;
        health.lastRunAt = latest.lastRunAt;
        health.lastErrorAt = latest.lastErrorAt;
        slot.startedByPid = latest.startedByPid ?? null;
        slot.failedForDatabase = latest.failedForDatabase === true;
      }
      return;
    }
    current[health.name] = record;
    stateStore.save(current);
  };

  /**
   * Record a finish or a failure, under the state lock. Unlike a start, this
   * write is not put off to the next check: it waits for the lock, which
   * another process holds only while it decides one loop's start.
   *
   * It never writes without the lock. If the lock has not come free by the
   * end of the wait, the outcome stays in this process's memory and goes to
   * disk with the loop's next start. Until then the file shows a start with
   * no finish, which another process reads as "still running" while this one
   * is alive, and as "interrupted" once it is gone.
   */
  const recordOutcome = async (slot: LoopSlot): Promise<void> => {
    // An abort write can outlive its flight while waiting for the lock.
    const outcome = recordOf(slot);
    if (!stateStore.tryLockState) {
      writeRecord(slot, outcome, true);
      return;
    }
    for (let tries = 0; tries < STATE_LOCK_WRITE_ATTEMPTS; tries++) {
      if (stateStore.tryLockState()) {
        try {
          writeRecord(slot, outcome, true);
        } finally {
          stateStore.unlockState?.();
        }
        return;
      }
      await sleep(STATE_LOCK_RETRY_PAUSE_MS);
    }
    log.error("ops_loop.outcome_not_recorded", {
      event: "ops_loop.outcome_not_recorded",
      loop: slot.health.name,
      host: hostLabel,
      message:
        "The state lock did not come free. The loop's outcome is kept in memory and is " +
        "written with its next start.",
    });
  };

  const recordOf = (slot: LoopSlot): PersistedLoopState => ({
    lastStartedAt: slot.health.lastStartedAt,
    startedByPid: slot.startedByPid,
    lastRunAt: slot.health.lastRunAt,
    lastErrorAt: slot.health.lastErrorAt,
    ...databaseMarks(slot.failedForDatabase, slot.databaseRetries),
  });

  const needsDatabase = (slot: LoopSlot): boolean => slot.definition.needsDatabase !== false;

  /**
   * True while the loop is owed a turn that the database took from it, or is due and
   * held back because the database is away.
   */
  const waitsForDatabase = (slot: LoopSlot): boolean => {
    const { health } = slot;
    if (!health.enabled || health.isRunning || !needsDatabase(slot)) return false;
    if (slot.failedForDatabase) return true;
    if (!options.database?.away()) return false;
    const dueAt = dueAtOf(slot);
    return dueAt !== null && Date.parse(dueAt) <= now();
  };

  const startProbe = (): StartProbe => ({
    nowMs: now(),
    releaseAfterMs: tickTimeoutMs * ABANDONED_TICK_HARD_RELEASE_MULTIPLIER,
    // With lifetime ownership, prior unfinished records cannot be live.
    // This host's own work is guarded by slot.inFlight, including abandonment.
    isProcessAlive: exclusive ? () => false : processAlive,
  });

  /**
   * The loop's due time as `claimStart` would work it out from what this
   * process holds, for the health body. It reads nothing from disk, so a start
   * another process recorded since the last check shows up one check later.
   */
  const dueAtOf = (slot: LoopSlot): string | null => {
    const { health } = slot;
    if (!health.enabled || health.isRunning) return null;
    // Owed since the attempt the database took.
    if (slot.failedForDatabase && health.lastErrorAt !== null) return health.lastErrorAt;
    const recorded = recordOf(slot);
    const probe = startProbe();
    if (classifyRecordedStart(recorded, probe) === "running") return null;
    const counted = withoutInterruptedStart(recorded, probe);
    return new Date(loopDueAtMs(counted, health.intervalMs) ?? hostStartedMs).toISOString();
  };

  /**
   * Decide whether the loop is due and, if it is, record the start. Returns the
   * new tick, or null when there is nothing to start. Synchronous on purpose:
   * the whole decision runs under the store's state lock, so no other process
   * can decide "due" from the same record.
   */
  const claimStart = (slot: LoopSlot): InFlightTick | null => {
    const { health } = slot;
    // Another process is deciding right now. Its start will be in the record
    // by the next check.
    if (stateStore.tryLockState && !stateStore.tryLockState()) return null;
    try {
      adoptRecordedState(slot);
      // Allow only timer jitter for fixed schedules, not a full minute on restart.
      const leadMs = exclusive
        ? 0
        : slot.definition.fixedSchedule
          ? 1000
          : Math.min(health.intervalMs, dueCheckIntervalMs);
      const recorded = recordOf(slot);
      const probe = startProbe();
      // Another live process is mid-tick: wait for it, even past the interval.
      if (classifyRecordedStart(recorded, probe) === "running") return null;
      // A start left behind by a process that died mid-tick does not count.
      const counted = withoutInterruptedStart(recorded, probe);
      const regular = isLoopDue(counted, health.intervalMs, now(), leadMs);
      // An attempt that the database took does not count either.
      if (!regular && !slot.failedForDatabase) return null;
      // Nothing is recorded, so the loop stays due for the next check.
      if (needsDatabase(slot) && options.database?.away()) return null;

      const startedMs = now();
      const flight: InFlightTick = { startedMs, abandoned: false };
      health.lastStartedAt = new Date(startedMs).toISOString();
      slot.startedByPid = ownPid;
      slot.failedForDatabase = false;
      slot.databaseRetries = regular ? 0 : slot.databaseRetries + 1;
      // Recorded before the work so another process, or this daemon after a
      // restart mid-tick, sees the attempt.
      writeRecord(slot, recordOf(slot));
      slot.inFlight = flight;
      health.isRunning = true;
      return flight;
    } finally {
      stateStore.unlockState?.();
    }
  };

  /**
   * Mark the loop as owed a turn when its failed attempt was the database's doing.
   * Returns true when it marked it. The caller writes the record.
   */
  const markIfDatabaseTookIt = async (slot: LoopSlot, error: unknown): Promise<boolean> => {
    if (!needsDatabase(slot) || !options.database) return false;
    if (!databaseWasTheReason(error) && (await options.database.answers())) return false;
    const loop = slot.health.name;
    if (slot.databaseRetries >= OPS_DATABASE_RETRY_LIMIT) {
      log.warn("ops_loop.database_retries_used_up", {
        event: "ops_loop.database_retries_used_up",
        loop,
        host: hostLabel,
        retries: slot.databaseRetries,
        message: "The database took this attempt too. The loop waits for its regular turn.",
      });
      return false;
    }
    slot.failedForDatabase = true;
    log.warn("ops_loop.waits_for_database", {
      event: "ops_loop.waits_for_database",
      loop,
      host: hostLabel,
      message: "The database took this attempt. The loop runs again when the database answers.",
    });
    return true;
  };

  let stopped = false;
  const attempt = async (name: string, signal?: AbortSignal): Promise<SweepTickResult> => {
    const slot = slots.get(name);
    if (!slot) throw new Error(`ops loop host: no loop named "${name}"`);
    const { health, definition } = slot;
    if (stopped || !health.enabled) return { ok: true };

    const inFlight = slot.inFlight;
    if (inFlight) {
      const heldForMs = now() - inFlight.startedMs;
      const releaseAfterMs = tickTimeoutMs * ABANDONED_TICK_HARD_RELEASE_MULTIPLIER;
      // A check while a tick is in flight is not a failure. An abandoned tick
      // keeps holding the loop until it settles or reaches the same ceiling at
      // which the sweeper framework force-releases its own guard.
      if (!inFlight.abandoned || heldForMs <= releaseAfterMs) return { ok: true };
      log.error("ops_loop.abandoned_tick_released", {
        event: "ops_loop.abandoned_tick_released",
        loop: name,
        host: hostLabel,
        heldForMs,
        releaseAfterMs,
        message: "The abandoned tick never settled. The loop is free to be attempted again.",
      });
      slot.inFlight = null;
      health.isRunning = false;
    }

    const flight = claimStart(slot);
    if (!flight) return { ok: true };
    const { startedMs } = flight;
    log.info("ops_loop.tick_starting", {
      event: "ops_loop.tick_starting",
      loop: name,
      host: hostLabel,
    });

    const onAbort = (): void => {
      // Released by the ceiling above and replaced: nothing left to record.
      if (slot.inFlight !== flight || flight.abandoned) return;
      flight.abandoned = true;
      health.lastErrorAt = new Date(now()).toISOString();
      health.errorCount++;
      void recordOutcome(slot).catch((error) => {
        log.error("ops_loop.outcome_not_recorded", {
          loop: name,
          error: getLoggableErrorSummary(error),
        });
      });
      log.error("ops_loop.tick_abandoned", {
        event: "ops_loop.tick_abandoned",
        loop: name,
        host: hostLabel,
        tickTimeoutMs,
        message:
          "The tick did not finish in time. It is counted as a failed attempt, and the " +
          "loop stays held until the tick settles.",
      });
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });

    // The promise this returns settles only when the work does. That is what
    // keeps the sweeper framework's overlap guard held over abandoned work, so
    // a later attempt cannot run beside it.
    let failure: { error: unknown } | null = null;
    try {
      const container = await options.buildContainer();
      // The await can outlive the claim or a readiness failure. Recheck
      // required state synchronously, with no yield before invoking the tick.
      if (digest === undefined || (slot.inFlight === flight && !flight.abandoned)) {
        if (digest !== undefined) stateStore.load();
        await definition.tick(container, {
          claimedAtMs: startedMs,
          execute: health.mode === "live",
        });
      }
    } catch (error) {
      failure = { error };
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }

    if (slot.inFlight !== flight) {
      // The ceiling released this tick and the loop has moved on.
      log.warn("ops_loop.released_tick_settled", {
        event: "ops_loop.released_tick_settled",
        loop: name,
        host: hostLabel,
        failed: failure !== null,
        afterMs: now() - startedMs,
      });
      return { ok: false };
    }
    if (flight.abandoned) {
      // Already counted as a failed attempt when it was abandoned. Only now is it
      // known why it failed.
      try {
        if (failure && (await markIfDatabaseTookIt(slot, failure.error))) {
          await recordOutcome(slot);
        }
      } finally {
        if (slot.inFlight === flight) {
          slot.inFlight = null;
          health.isRunning = false;
        }
      }
      log.warn("ops_loop.abandoned_tick_settled", {
        event: "ops_loop.abandoned_tick_settled",
        loop: name,
        host: hostLabel,
        failed: failure !== null,
        afterMs: now() - startedMs,
      });
      return { ok: false };
    }
    if (failure) {
      health.lastErrorAt = new Date(now()).toISOString();
      health.errorCount++;
      log.error("ops_loop.tick_error", {
        event: "ops_loop.tick_error",
        loop: name,
        host: hostLabel,
        error: getLoggableErrorSummary(failure.error),
      });
    } else {
      health.lastRunAt = new Date(now()).toISOString();
      slot.databaseRetries = 0;
      log.info("ops_loop.tick_completed", {
        event: "ops_loop.tick_completed",
        loop: name,
        host: hostLabel,
        durationMs: now() - startedMs,
      });
    }
    // The loop stays held until its outcome is on disk, so nothing that waits
    // for an idle moment (a shutdown, a restart onto new code) cuts the write.
    try {
      if (failure) await markIfDatabaseTookIt(slot, failure.error);
      await recordOutcome(slot);
    } finally {
      if (slot.inFlight === flight) {
        slot.inFlight = null;
        health.isRunning = false;
      }
    }
    return { ok: failure === null };
  };

  for (const definition of options.definitions) {
    const { enabled, intervalMs, mode, source, sourceDetail } = resolveLoopSettings(
      definition,
      env,
      options.localSettings,
      options.localLiveAllowed
    );
    const prior = persistedAtStart[definition.name];
    const slot: LoopSlot = {
      definition,
      health: {
        name: definition.name,
        enabled,
        mode,
        source,
        sourceDetail,
        scheduled: false,
        isRunning: false,
        intervalMs,
        lastStartedAt: prior?.lastStartedAt ?? null,
        lastRunAt: prior?.lastRunAt ?? null,
        lastErrorAt: prior?.lastErrorAt ?? null,
        errorCount: 0,
        dueAt: null,
      },
      startedByPid: prior?.startedByPid ?? null,
      failedForDatabase: prior?.failedForDatabase === true,
      databaseRetries: prior?.databaseRetries ?? 0,
      inFlight: null,
      stop: null,
    };
    slots.set(definition.name, slot);

    if (!enabled) {
      log.info("ops_loop.disabled", {
        event: "ops_loop.disabled",
        loop: definition.name,
        host: hostLabel,
        source,
        message: `Loop "${definition.name}" is off (${sourceDetail}).`,
      });
      continue;
    }

    log.info("ops_loop.starting", {
      event: "ops_loop.starting",
      loop: definition.name,
      host: hostLabel,
      intervalMs,
      mode,
      source,
      lastRunAt: slot.health.lastRunAt,
    });
    const checkMs =
      definition.fixedSchedule && intervalMs === DUE_CHECK_INTERVAL_MS
        ? FIXED_MINUTE_CHECK_MS
        : intervalMs;
    slot.stop = options.schedule({
      name: `ops ${definition.name}`,
      intervalMs: Math.min(checkMs, dueCheckIntervalMs),
      tickTimeoutMs,
      tick: (signal) => attempt(definition.name, signal),
    });
    slot.health.scheduled = true;
  }

  return {
    attempt,
    health: () =>
      [...slots.values()].map((slot) => ({
        ...slot.health,
        dueAt: dueAtOf(slot),
        ...(waitsForDatabase(slot) ? { waitsForDatabase: true as const } : {}),
      })),
    stop: () => {
      stopped = true;
      const cancellations = [...slots.values()].map((slot) => {
        const cancel = slot.stop;
        slot.stop = null;
        slot.health.scheduled = false;
        return cancel;
      });
      cancelOpsLoops(cancellations);
    },
  };
}

/** Close admission before calling this. One broken timer must not strand the rest. */
export function cancelOpsLoops(cancellations: Array<(() => void) | null>): void {
  let failed = false;
  for (const cancel of cancellations) {
    try {
      cancel?.();
    } catch {
      failed = true;
    }
  }
  if (failed) throw new Error("Failed to cancel an Ops loop");
}
