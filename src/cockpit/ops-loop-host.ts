/**
 * Runs the minsky-ops background loops inside the cockpit daemon (mt#5490).
 *
 * On a developer machine there is no separate ops process: the cockpit daemon
 * is the always-on host of periodic domain sweeps, so it runs the ops loop
 * table (`OPS_LOOP_DEFINITIONS` in `src/commands/ops/start-command.ts`) too.
 * `minsky ops start` still exists and reads the same table.
 *
 * ## A loop ticks when it is due, not when the daemon boots
 *
 * The daemon restarts whenever its source changes, usually several times a
 * day. A bare 24-hour timer would therefore never fire, and a tick at every
 * boot would run a daily loop many times a day. So each loop's last finished
 * attempt is written to a state file, and a loop runs only once its interval
 * has passed since then, whichever process recorded it. The scheduler asks
 * "is anything due?" once a minute.
 *
 * A failed attempt counts as an attempt: the loop waits its full interval
 * before trying again, as it did under `ops start`.
 *
 * ## Which loops are on
 *
 * `<PREFIX>_ENABLED` in the daemon's environment decides, when it is set. When
 * it is not, {@link LOCAL_DEFAULT_ENABLED_PREFIXES} decides: the tray spawns
 * the daemon with a fixed environment, so the loops that should run locally
 * are declared here. Each loop's `<PREFIX>_EXECUTE` flag is read by the loop
 * itself from the environment and has no default here: unset means shadow.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { log } from "@minsky/shared/logger";
import { getMinskyStateDir } from "@minsky/shared/paths";
import { parsePositiveIntEnvWithPrefix } from "@minsky/shared/parse-positive-int-env";
import type { IntervalSweeperOptions, SweepTickResult } from "./sweepers";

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

/** The part of a loop definition the host needs. */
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
  isRunning: boolean;
  intervalMs: number;
  /** When the last successful tick finished. Survives daemon restarts. */
  lastRunAt: string | null;
  /** When the last failed tick finished. Survives daemon restarts. */
  lastErrorAt: string | null;
  /** Failed ticks since this daemon process started. */
  errorCount: number;
}

export interface PersistedLoopState {
  lastRunAt: string | null;
  lastErrorAt: string | null;
}

export type PersistedState = Record<string, PersistedLoopState>;

interface LoopSlot {
  definition: HostedLoopDefinition;
  health: OpsLoopHealth;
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
}

export interface OpsLoopHost {
  /** Run one scheduler check for a loop: tick it if it is due. */
  attempt(name: string): Promise<SweepTickResult>;
  health(): OpsLoopHealth[];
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
 * True when `intervalMs` has passed since the loop's last finished attempt,
 * successful or not, or when it has never run. An unreadable timestamp counts
 * as never.
 */
export function isLoopDue(state: PersistedLoopState, intervalMs: number, nowMs: number): boolean {
  const attempts = [state.lastRunAt, state.lastErrorAt]
    .map((iso) => (iso === null ? Number.NaN : Date.parse(iso)))
    .filter((ms) => Number.isFinite(ms));
  if (attempts.length === 0) return true;
  return nowMs - Math.max(...attempts) >= intervalMs;
}

export function defaultOpsLoopStatePath(): string {
  return join(getMinskyStateDir(), STATE_FILE_NAME);
}

/** Where the loops' last finished attempts are kept between daemon restarts. */
export interface OpsLoopStateStore {
  load(): PersistedState;
  save(state: PersistedState): void;
}

/** Read a state file's text. Anything that is not the expected shape is dropped. */
export function parsePersistedState(raw: string): PersistedState {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null) return {};
  const state: PersistedState = {};
  for (const [name, value] of Object.entries(parsed)) {
    if (typeof value !== "object" || value === null) continue;
    const { lastRunAt, lastErrorAt } = value as Record<string, unknown>;
    state[name] = {
      lastRunAt: typeof lastRunAt === "string" ? lastRunAt : null,
      lastErrorAt: typeof lastErrorAt === "string" ? lastErrorAt : null,
    };
  }
  return state;
}

/** The state store the daemon uses: one JSON file, replaced atomically. */
export function createFileOpsLoopStateStore(statePath: string): OpsLoopStateStore {
  return {
    load() {
      let raw: string;
      try {
        raw = String(readFileSync(statePath, "utf-8"));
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
        mkdirSync(dirname(statePath), { recursive: true });
        const tmpPath = `${statePath}.${process.pid}.tmp`;
        writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`);
        renameSync(tmpPath, statePath);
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
  const persisted = stateStore.load();
  const slots = new Map<string, LoopSlot>();

  const attempt = async (name: string): Promise<SweepTickResult> => {
    const slot = slots.get(name);
    if (!slot) throw new Error(`ops loop host: no loop named "${name}"`);
    const { health, definition } = slot;
    // Not due is the common case and is not a failure: there was no work to attempt.
    if (!health.enabled || health.isRunning) return { ok: true };
    if (!isLoopDue(health, health.intervalMs, now())) return { ok: true };

    health.isRunning = true;
    const startedMs = now();
    log.info("ops_loop.tick_starting", {
      event: "ops_loop.tick_starting",
      loop: name,
      host: "cockpit",
    });
    let ok = true;
    try {
      const container = await options.buildContainer();
      await definition.tick(container);
      health.lastRunAt = new Date(now()).toISOString();
      log.info("ops_loop.tick_completed", {
        event: "ops_loop.tick_completed",
        loop: name,
        host: "cockpit",
        durationMs: now() - startedMs,
      });
    } catch (err) {
      ok = false;
      health.lastErrorAt = new Date(now()).toISOString();
      health.errorCount++;
      log.error("ops_loop.tick_error", {
        event: "ops_loop.tick_error",
        loop: name,
        host: "cockpit",
        error: getLoggableErrorSummary(err),
      });
    } finally {
      health.isRunning = false;
    }
    persisted[name] = { lastRunAt: health.lastRunAt, lastErrorAt: health.lastErrorAt };
    stateStore.save(persisted);
    return { ok };
  };

  for (const definition of options.definitions) {
    const { enabled, intervalMs } = resolveLoopSettings(definition, env);
    const prior = persisted[definition.name];
    const slot: LoopSlot = {
      definition,
      health: {
        name: definition.name,
        enabled,
        scheduled: false,
        isRunning: false,
        intervalMs,
        lastRunAt: prior?.lastRunAt ?? null,
        lastErrorAt: prior?.lastErrorAt ?? null,
        errorCount: 0,
      },
      stop: null,
    };
    slots.set(definition.name, slot);

    if (!enabled) {
      log.info("ops_loop.disabled", {
        event: "ops_loop.disabled",
        loop: definition.name,
        host: "cockpit",
        message: `Loop "${definition.name}" is disabled. Set ${definition.envPrefix}_ENABLED=true to activate.`,
      });
      continue;
    }

    log.info("ops_loop.starting", {
      event: "ops_loop.starting",
      loop: definition.name,
      host: "cockpit",
      intervalMs,
      lastRunAt: slot.health.lastRunAt,
    });
    slot.stop = options.schedule({
      name: `ops ${definition.name}`,
      intervalMs: Math.min(intervalMs, DUE_CHECK_INTERVAL_MS),
      tickTimeoutMs: OPS_TICK_TIMEOUT_MS,
      tick: () => attempt(definition.name),
    });
    slot.health.scheduled = true;
  }

  return {
    attempt,
    health: () => [...slots.values()].map((slot) => ({ ...slot.health })),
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
