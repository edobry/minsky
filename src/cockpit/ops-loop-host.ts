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
 * before trying again, as it did under `ops start`.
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
 * The same host runs in two processes: `minsky ops start --local-daemon`, the
 * ops daemon the tray supervises (`src/commands/ops/local-daemon.ts`), and the
 * cockpit daemon. The cockpit's host is the fallback for a machine whose
 * installed tray has no ops entry yet: before every due check it asks whether
 * an ops daemon answers (`standDown`, `./ops-daemon-handover.ts`) and starts
 * no tick while one does.
 *
 * Of cockpit instances, only the one the tray supervises hosts the loops
 * ({@link isSupervisedCockpitInstance}).
 *
 * The stand-down is a courtesy between two hosts, not the guarantee. The
 * guarantee is in the state file: a host re-reads it before every due check,
 * records the start of an attempt before running it, and does both under a
 * lock file beside the state file ({@link OpsLoopStateStore.tryLockState}).
 * Every later write to the record (a finish, a failure) takes the same lock,
 * so no write built on an older read can erase another process's start.
 * So of any number of processes sharing one state file, exactly one starts a
 * due loop, and the others see its start and wait, whatever port each listens
 * on and whether or not a health probe between them succeeded.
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
 * ## Which loops are on
 *
 * `<PREFIX>_ENABLED` in the daemon's environment decides, when it is set. When
 * it is not, {@link LOCAL_DEFAULT_ENABLED_PREFIXES} decides: the tray spawns
 * the daemon with a fixed environment, so the loops that should run locally
 * are declared here. Each loop's `<PREFIX>_EXECUTE` flag is read by the loop
 * itself from the environment and has no default here: unset means shadow.
 */
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { log } from "@minsky/shared/logger";
import { getMinskyStateDir } from "@minsky/shared/paths";
import { parsePositiveIntEnvWithPrefix } from "@minsky/shared/parse-positive-int-env";
import { isProcessAlive } from "./port-recovery";
import {
  ABANDONED_TICK_HARD_RELEASE_MULTIPLIER,
  type IntervalSweeperOptions,
  type SweepTickResult,
} from "./sweepers";

/** The identity the ops health body carries, whichever process serves it. */
export const OPS_SERVICE_NAME = "minsky-ops";

/**
 * Loops that run on a developer machine without any environment variable: the
 * two the hosted ops service had switched on (`ADOPTION_SWEEPER_ENABLED` and
 * `PACKAGE_LIFECYCLE_ENABLED` in `infra/index.ts`). To switch one off locally,
 * set `<PREFIX>_ENABLED=false` in the daemon's environment or remove it here.
 */
export const LOCAL_DEFAULT_ENABLED_PREFIXES: readonly string[] = [
  "ADOPTION_SWEEPER",
  "PACKAGE_LIFECYCLE",
];

/** How often the scheduler checks whether a loop is due. */
export const DUE_CHECK_INTERVAL_MS = 60_000;

/**
 * How long one attempt may run before the sweeper framework marks it failed.
 * Equal to the shortest loop interval (package-lifecycle, 15 minutes), so a
 * hung tick is flagged by the time that loop would next have been due. Measured
 * on one machine, 2026-12-19: package-lifecycle 0.2s, adoption-sweeper 18s (dry
 * run over 3,788 tasks), so the ceiling is far above either.
 */
export const OPS_TICK_TIMEOUT_MS = 900_000;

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
  tick: (container: AppContainerInterface) => Promise<void>;
}

/** One loop as the health body reports it. Same fields as `ops start`'s `/health`. */
export interface OpsLoopHealth {
  name: string;
  enabled: boolean;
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
}

export interface PersistedLoopState {
  lastStartedAt: string | null;
  /** The process that recorded `lastStartedAt`. Absent in records from before it was kept. */
  startedByPid?: number | null;
  lastRunAt: string | null;
  lastErrorAt: string | null;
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
  inFlight: InFlightTick | null;
  stop: (() => void) | null;
}

export interface OpsLoopHostOptions {
  definitions: readonly HostedLoopDefinition[];
  /** Builds the container a tick receives. Called once per tick. */
  buildContainer: () => Promise<AppContainerInterface>;
  /** Registers a periodic sweep and returns its stop function. */
  schedule: (options: IntervalSweeperOptions) => () => void;
  env?: Record<string, string | undefined>;
  /** Defaults to the file store at {@link defaultOpsLoopStatePath}. */
  stateStore?: OpsLoopStateStore;
  now?: () => number;
  /** Defaults to {@link DUE_CHECK_INTERVAL_MS}. */
  dueCheckIntervalMs?: number;
  /** Defaults to {@link OPS_TICK_TIMEOUT_MS}. */
  tickTimeoutMs?: number;
  /** This process's id, written beside each start. Defaults to `process.pid`. */
  pid?: number;
  /** Whether a process on this machine is running. Defaults to `isProcessAlive` in `./port-recovery`. */
  isProcessAlive?: (pid: number) => boolean;
  /** Names this host in its log lines. Defaults to `"cockpit"`. */
  hostLabel?: string;
  /** Waits between tries for the state lock. Defaults to a timer. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Asked before every due check. While it resolves true this host starts no
   * tick, because another process on the machine is hosting the loops. A tick
   * already in flight is left to finish. A check that throws counts as false.
   */
  standDown?: () => Promise<boolean>;
}

export interface OpsLoopHost {
  /**
   * Run one scheduler check for a loop: tick it if it is due. `signal` is the
   * sweeper framework's per-tick abort; when it fires the attempt is recorded
   * as failed, and this still resolves only once the tick settles.
   */
  attempt(name: string, signal?: AbortSignal): Promise<SweepTickResult>;
  health(): OpsLoopHealth[];
  /** True when the last due check found another process hosting the loops. */
  isStandingDown(): boolean;
  stop(): void;
}

/** Whether a loop is switched on, and at what cadence. */
export function resolveLoopSettings(
  definition: Pick<HostedLoopDefinition, "envPrefix" | "defaultIntervalMs">,
  env: Record<string, string | undefined>
): { enabled: boolean; intervalMs: number } {
  const raw = env[`${definition.envPrefix}_ENABLED`];
  const enabled =
    raw === undefined || raw === ""
      ? LOCAL_DEFAULT_ENABLED_PREFIXES.includes(definition.envPrefix)
      : raw === "true" || raw === "1";
  const intervalMs = parsePositiveIntEnvWithPrefix(
    OPS_SERVICE_NAME,
    `${definition.envPrefix}_INTERVAL_MS`,
    definition.defaultIntervalMs,
    env
  );
  return { enabled, intervalMs };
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
  const parse = (iso: string | null) => (iso === null ? Number.NaN : Date.parse(iso));
  const startedMs = parse(state.lastStartedAt);
  const endedMs = [parse(state.lastRunAt), parse(state.lastErrorAt)].filter((ms) =>
    Number.isFinite(ms)
  );
  let anchorMs: number;
  if (Number.isFinite(startedMs)) anchorMs = startedMs;
  else if (endedMs.length > 0) anchorMs = Math.max(...endedMs);
  else return true;
  const dueAtMs = anchorMs + intervalMs;
  return nowMs >= dueAtMs || nowMs + leadMs > dueAtMs;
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

/**
 * Whether this cockpit process is the one the tray supervises, which is the
 * only one that hosts the ops loops. The tray spawns the daemon on the
 * configured cockpit port, so a process listening anywhere else is a second,
 * hand-started instance.
 */
export function isSupervisedCockpitInstance(
  listeningPort: number,
  configuredPort: number
): boolean {
  return listeningPort === configuredPort;
}

export function defaultOpsLoopStatePath(): string {
  return join(getMinskyStateDir(), STATE_FILE_NAME);
}

/** Where the loops' last finished attempts are kept between daemon restarts. */
export interface OpsLoopStateStore {
  load(): PersistedState;
  save(state: PersistedState): void;
  /**
   * Take the machine-wide lock on the record. Every read-modify-write of it
   * runs under this lock: "read the record, decide the loop is due, write the
   * start", and each later write of a finish or a failure. Two processes can
   * host the loops at the same moment (the cockpit daemon and the ops daemon
   * during a hand-over). Without the lock both can read "due" before either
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
export function parsePersistedState(raw: string): PersistedState {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null) return {};
  const state: PersistedState = {};
  for (const [name, value] of Object.entries(parsed)) {
    if (typeof value !== "object" || value === null) continue;
    const { lastStartedAt, startedByPid, lastRunAt, lastErrorAt } = value as Record<
      string,
      unknown
    >;
    state[name] = {
      lastStartedAt: typeof lastStartedAt === "string" ? lastStartedAt : null,
      startedByPid: typeof startedByPid === "number" ? startedByPid : null,
      lastRunAt: typeof lastRunAt === "string" ? lastRunAt : null,
      lastErrorAt: typeof lastErrorAt === "string" ? lastErrorAt : null,
    };
  }
  return state;
}

/** The file operations the file store needs, so a test can stand in for the disk. */
export interface StateFileIo {
  makeDirectory(path: string): void;
  read(path: string): string;
  write(path: string, text: string): void;
  /** Create the file; throw an error whose `code` is `"EEXIST"` when it exists. */
  createExclusive(path: string, text: string): void;
  rename(from: string, to: string): void;
  modifiedAtMs(path: string): number;
  remove(path: string): void;
  nowMs(): number;
}

const diskIo: StateFileIo = {
  makeDirectory: (path) => void mkdirSync(path, { recursive: true }),
  read: (path) => String(readFileSync(path, "utf-8")),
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
  return {
    tryLockState() {
      try {
        io.makeDirectory(dirname(statePath));
        io.createExclusive(lockPath, `${process.pid}\n`);
        holdsLock = true;
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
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
    load() {
      let raw: string;
      try {
        raw = io.read(statePath);
      } catch {
        // intentional-swallow: no state file yet means no loop has run on this machine.
        return {};
      }
      try {
        return parsePersistedState(raw);
      } catch (err) {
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
      try {
        io.makeDirectory(dirname(statePath));
        const tmpPath = `${statePath}.${process.pid}.tmp`;
        io.write(tmpPath, `${JSON.stringify(state, null, 2)}\n`);
        io.rename(tmpPath, statePath);
      } catch (err) {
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
  const hostLabel = options.hostLabel ?? "cockpit";
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let standingDown = false;
  const persistedAtStart = stateStore.load();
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
  const writeRecord = (slot: LoopSlot): void => {
    const { health } = slot;
    const current = stateStore.load();
    current[health.name] = {
      lastStartedAt: health.lastStartedAt,
      startedByPid: slot.startedByPid,
      lastRunAt: health.lastRunAt,
      lastErrorAt: health.lastErrorAt,
    };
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
    if (!stateStore.tryLockState) {
      writeRecord(slot);
      return;
    }
    for (let tries = 0; tries < STATE_LOCK_WRITE_ATTEMPTS; tries++) {
      if (stateStore.tryLockState()) {
        try {
          writeRecord(slot);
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
      const leadMs = Math.min(health.intervalMs, dueCheckIntervalMs);
      const recorded: PersistedLoopState = {
        lastStartedAt: health.lastStartedAt,
        startedByPid: slot.startedByPid,
        lastRunAt: health.lastRunAt,
        lastErrorAt: health.lastErrorAt,
      };
      const probe: StartProbe = {
        nowMs: now(),
        releaseAfterMs: tickTimeoutMs * ABANDONED_TICK_HARD_RELEASE_MULTIPLIER,
        isProcessAlive: processAlive,
      };
      // Another live process is mid-tick: wait for it, even past the interval.
      if (classifyRecordedStart(recorded, probe) === "running") return null;
      // A start left behind by a process that died mid-tick does not count.
      const counted = withoutInterruptedStart(recorded, probe);
      if (!isLoopDue(counted, health.intervalMs, now(), leadMs)) return null;

      const startedMs = now();
      const flight: InFlightTick = { startedMs, abandoned: false };
      slot.inFlight = flight;
      health.isRunning = true;
      health.lastStartedAt = new Date(startedMs).toISOString();
      slot.startedByPid = ownPid;
      // Recorded before the work so another process, or this daemon after a
      // restart mid-tick, sees the attempt.
      writeRecord(slot);
      return flight;
    } finally {
      stateStore.unlockState?.();
    }
  };

  const attempt = async (name: string, signal?: AbortSignal): Promise<SweepTickResult> => {
    const slot = slots.get(name);
    if (!slot) throw new Error(`ops loop host: no loop named "${name}"`);
    const { health, definition } = slot;
    if (!health.enabled) return { ok: true };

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

    if (options.standDown) {
      let another = false;
      try {
        another = await options.standDown();
      } catch (err) {
        log.warn("ops_loop.stand_down_check_failed", {
          event: "ops_loop.stand_down_check_failed",
          loop: name,
          host: hostLabel,
          error: getLoggableErrorSummary(err),
        });
      }
      if (another !== standingDown) {
        standingDown = another;
        log.info(another ? "ops_loop.standing_down" : "ops_loop.hosting_resumed", {
          event: another ? "ops_loop.standing_down" : "ops_loop.hosting_resumed",
          host: hostLabel,
          message: another
            ? "Another process hosts the ops loops. This host starts no tick while it answers."
            : "No other process hosts the ops loops. This host runs them again.",
        });
      }
      if (another) return { ok: true };
      // The check awaited: a tick for this loop may have started meanwhile.
      if (slot.inFlight) return { ok: true };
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
      void recordOutcome(slot);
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
      await definition.tick(container);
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
      slot.inFlight = null;
      health.isRunning = false;
      // Already counted as a failed attempt when it was abandoned.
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
      log.info("ops_loop.tick_completed", {
        event: "ops_loop.tick_completed",
        loop: name,
        host: hostLabel,
        durationMs: now() - startedMs,
      });
    }
    // The loop stays held until its outcome is on disk, so nothing that waits
    // for an idle moment (a shutdown, a restart onto new code) cuts the write.
    await recordOutcome(slot);
    if (slot.inFlight === flight) {
      slot.inFlight = null;
      health.isRunning = false;
    }
    return { ok: failure === null };
  };

  for (const definition of options.definitions) {
    const { enabled, intervalMs } = resolveLoopSettings(definition, env);
    const prior = persistedAtStart[definition.name];
    const slot: LoopSlot = {
      definition,
      health: {
        name: definition.name,
        enabled,
        scheduled: false,
        isRunning: false,
        intervalMs,
        lastStartedAt: prior?.lastStartedAt ?? null,
        lastRunAt: prior?.lastRunAt ?? null,
        lastErrorAt: prior?.lastErrorAt ?? null,
        errorCount: 0,
      },
      startedByPid: prior?.startedByPid ?? null,
      inFlight: null,
      stop: null,
    };
    slots.set(definition.name, slot);

    if (!enabled) {
      log.info("ops_loop.disabled", {
        event: "ops_loop.disabled",
        loop: definition.name,
        host: hostLabel,
        message: `Loop "${definition.name}" is disabled. Set ${definition.envPrefix}_ENABLED=true to activate.`,
      });
      continue;
    }

    log.info("ops_loop.starting", {
      event: "ops_loop.starting",
      loop: definition.name,
      host: hostLabel,
      intervalMs,
      lastRunAt: slot.health.lastRunAt,
    });
    slot.stop = options.schedule({
      name: `ops ${definition.name}`,
      intervalMs: Math.min(intervalMs, dueCheckIntervalMs),
      tickTimeoutMs,
      tick: (signal) => attempt(definition.name, signal),
    });
    slot.health.scheduled = true;
  }

  return {
    attempt,
    health: () => [...slots.values()].map((slot) => ({ ...slot.health })),
    isStandingDown: () => standingDown,
    stop: () => {
      for (const slot of slots.values()) {
        slot.stop?.();
        slot.stop = null;
        slot.health.scheduled = false;
      }
    },
  };
}

/**
 * The container a tick receives in the cockpit daemon: the daemon's own
 * persistence provider and task service, which are the only two services the
 * loop table resolves. Built per tick so a tick after a database recovery
 * gets the recovered provider, not one captured at boot.
 */
export async function buildCockpitOpsContainer(): Promise<AppContainerInterface> {
  const [
    { TsyringeContainer },
    { describeServerPersistenceUnavailability, getCachedPersistenceProvider, getServerTaskService },
  ] = await Promise.all([import("@minsky/domain/composition/container"), import("./db-providers")]);
  const persistence = await getCachedPersistenceProvider();
  const taskService = await getServerTaskService();
  if (!taskService) {
    throw new Error(
      `ops loops: the cockpit daemon could not build a task service — ${await describeServerPersistenceUnavailability()}`
    );
  }
  return new TsyringeContainer().set("persistence", persistence).set("taskService", taskService);
}

// ---------------------------------------------------------------------------
// The daemon's one host
// ---------------------------------------------------------------------------

// epoch-exempt: the host holds timers, loop definitions and timestamps, no
// provider-derived handle. Each tick resolves the persistence provider afresh
// through `buildCockpitOpsContainer`.
let activeHost: OpsLoopHost | null = null;

/**
 * Start the daemon's ops loops and return the stop function. Throws if they
 * are already running: two hosts would tick every loop twice.
 */
export function startOpsLoopHost(options: OpsLoopHostOptions): () => void {
  if (activeHost) throw new Error("ops loop host: already started in this process");
  const host = createOpsLoopHost(options);
  activeHost = host;
  return () => {
    host.stop();
    if (activeHost === host) activeHost = null;
  };
}

/** The running host's loops, or null when this process hosts none. */
export function getHostedOpsLoopHealth(): OpsLoopHealth[] | null {
  return activeHost ? activeHost.health() : null;
}

/** True when this process's host has handed the loops to another process. */
export function isHostedOpsLoopStandingDown(): boolean {
  return activeHost?.isStandingDown() ?? false;
}
