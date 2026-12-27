/**
 * `minsky ops start --local-daemon`: the minsky-ops loops as a daemon of their
 * own on a developer machine (mt#5508).
 *
 * The cockpit tray app starts and supervises this process. It runs the same
 * loop table as plain `ops start` through the host in `./loop-host.ts`, so a
 * loop ticks when it is due by the state
 * file and not at every boot, and serves `GET /health` on a loopback port.
 *
 * What the mode adds to plain `ops start`:
 *
 * - due times that survive a restart (plain `ops start` arms bare timers from
 *   process start, which suits a hosted service that is rarely restarted);
 * - a health body carrying `commit`, `pid` and `processStartedAtMs`, which the
 *   local deployment adapter reads to tell which build is running;
 * - a restart onto new code while no tick is running (`./staleness-exit.ts`).
 *
 * This is the only process on the machine that runs the loops. Stopping it
 * stops them until it is started again.
 */
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import {
  createOpsShutdown,
  OpsWork,
  resolveOpsDrainTimeoutMs,
  type OpsShutdownClock,
} from "./shutdown";
import { NO_LOCAL_SETTINGS, type OpsLocalSettings } from "./job-settings";
import type { RestartWait } from "@minsky/domain/deployment/reported-runtime";
import { readBuildCommit } from "@minsky/shared/build-commit";
import { macServiceCommit } from "../../mac-service-build";
import { log, reinitializeDefaultLoggerFromEnv } from "@minsky/shared/logger";
import { resolve } from "node:path";
import { isTableWritesReadingPath } from "./table-writes-tick";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import {
  createOpsLoopHost,
  defaultOpsLoopStatePath,
  OPS_SERVICE_NAME,
  OPS_TICK_TIMEOUT_MS,
  type HostedLoopDefinition,
  type OpsLoopHealth,
  type OpsLoopHost,
  type OpsLoopHostOptions,
} from "./loop-host";
import { createIntervalSweeper } from "../../cockpit/sweepers";
import { createOpsDatabase, type OpsDatabaseAwayReason } from "./database-wait";
import {
  OpsStalenessExit,
  readGitHead,
  type OpsStalenessExitOptions,
  type StaleExitRequest,
} from "./staleness-exit";

/**
 * The ops daemon's loopback port. Mirrored by `OPS_PORT` in
 * `cockpit-tray/src-tauri/src/supervisor/registry.rs`, which is what the tray
 * probes, and by `services/minsky-ops/deploy.config.ts`; a test on each side
 * pins the number.
 *
 * Nothing reserves a port in this range, so another program on the machine
 * can hold it. The tray then refuses to start the daemon and logs who holds
 * the port, and no loop runs until the port is free.
 */
export const OPS_LOCAL_DAEMON_PORT = 48767;

/** The `host` value in the ops daemon's health body. */
export const OPS_DAEMON_HOST_NAME = "minsky-ops-daemon";

/** True when a parsed health body is the ops daemon's. */
export function isOpsDaemonHealthBody(body: unknown): body is Record<string, unknown> {
  if (typeof body !== "object" || body === null) return false;
  const { service, host } = body as Record<string, unknown>;
  return service === OPS_SERVICE_NAME && host === OPS_DAEMON_HOST_NAME;
}

/** Loopback only: the daemon has no client but the tray's health probe and the deployment check. */
export const OPS_LOCAL_DAEMON_HOST = "127.0.0.1";

/** How long a shutdown waits for a running tick before it stops the process anyway. */
export { DEFAULT_OPS_DRAIN_TIMEOUT_MS as SHUTDOWN_DRAIN_TIMEOUT_MS } from "./shutdown";

/**
 * Turn on the structured log channel for this process.
 *
 * A CLI process drops `log.info` and `log.warn` unless `ENABLE_AGENT_LOGS` is
 * set, and the tray starts the daemon with no environment of its own, so
 * without this the daemon's log files stay empty: no tick, no error, no
 * restart reason. The logger reads the variable once, at first use, so it is
 * rebuilt after the variable is set. Call before the first log line.
 */
export function enableOpsDaemonLogs(env: Record<string, string | undefined> = process.env): void {
  env.ENABLE_AGENT_LOGS = "true";
  reinitializeDefaultLoggerFromEnv();
}

export interface OpsDaemonSettings {
  port: number;
  /** The state file to use, or null for the machine's own. */
  statePath: string | null;
}

/**
 * Settle the daemon's port and state file from the command line.
 *
 * The tray and the deployment check look for the ops daemon on one port only.
 * A daemon on any other port is invisible to both, so it must not share the
 * machine's loop record with the one they see: it is refused unless it names a
 * state file of its own.
 */
export function resolveOpsDaemonSettings(input: {
  /** The `--port` value when one was typed, else null. */
  portFromCli: number | null;
  stateFile?: string;
  defaultStatePath?: string;
}): OpsDaemonSettings {
  const port = input.portFromCli ?? OPS_LOCAL_DAEMON_PORT;
  const defaultStatePath = resolve(input.defaultStatePath ?? defaultOpsLoopStatePath());
  const statePath = input.stateFile ? resolve(input.stateFile) : null;
  if (statePath && isTableWritesReadingPath(statePath)) {
    throw new Error(`--state-file ${statePath} is reserved for table-write readings`);
  }
  if (port !== OPS_LOCAL_DAEMON_PORT && (statePath === null || statePath === defaultStatePath)) {
    throw new Error(
      `ops start --local-daemon: port ${port} is not the ops daemon's port ` +
        `(${OPS_LOCAL_DAEMON_PORT}), so the tray and the deployment check cannot see this ` +
        "process. Pass --state-file with a path of its own so it keeps a separate record of " +
        `the loops (the machine's record is ${defaultStatePath}).`
    );
  }
  return { port, statePath: statePath === defaultStatePath ? null : statePath };
}

export interface OpsDaemonIdentity {
  /**
   * Git HEAD the process started on. In a container, the commit its image was built from.
   * `"unknown"` when neither is known.
   */
  commit: string;
  pid: number;
  processStartedAtMs: number;
}

export interface OpsDaemonHealthBody extends OpsDaemonIdentity {
  service: typeof OPS_SERVICE_NAME;
  status: "ok";
  /** The process the loops run in. */
  host: typeof OPS_DAEMON_HOST_NAME;
  timestamp: string;
  /** True once the checkout has moved and the daemon is waiting for an idle moment to restart. */
  restartPending: boolean;
  /** The config file read for job settings, and what in it was not used. */
  localSettings: Pick<OpsLocalSettings, "file" | "problems">;
  /** Present while running loops hold a pending restart (mt#5830). */
  restartWait?: RestartWait;
  /**
   * Present only while the database cannot be used (mt#6042). `reachable: false` also
   * stands for a database that answers but cannot be used: `reason` tells them apart.
   */
  database?: { reachable: false; reason: OpsDatabaseAwayReason; waitingJobs: string[] };
  loops: OpsLoopHealth[];
}

export function buildOpsDaemonHealthBody(
  loops: OpsLoopHealth[],
  identity: OpsDaemonIdentity,
  restartPending: boolean,
  nowMs: number,
  restartWait: RestartWait | null = null,
  local: OpsLocalSettings = NO_LOCAL_SETTINGS,
  databaseAway: OpsDatabaseAwayReason | null = null
): OpsDaemonHealthBody {
  return {
    service: OPS_SERVICE_NAME,
    status: "ok",
    host: OPS_DAEMON_HOST_NAME,
    timestamp: new Date(nowMs).toISOString(),
    ...identity,
    restartPending,
    localSettings: { file: local.file, problems: local.problems },
    ...(restartWait ? { restartWait } : {}),
    ...(databaseAway
      ? {
          database: {
            reachable: false as const,
            reason: databaseAway,
            waitingJobs: loops.filter((loop) => loop.waitsForDatabase).map((loop) => loop.name),
          },
        }
      : {}),
    loops,
  };
}

/** The loop ticks running right now, as the host reports them. */
export function countRunningTicks(loops: readonly OpsLoopHealth[]): number {
  return loops.filter((loop) => loop.isRunning).length;
}

export interface OpsLocalDaemonOptions {
  definitions: readonly HostedLoopDefinition[];
  /** The initialized domain container every tick receives. */
  container: AppContainerInterface;
  port: number;
  /** The checkout the daemon runs from. Defaults to the working directory. */
  repoRoot?: string;
  /** Registers a periodic sweep. Defaults to `createIntervalSweeper` in `src/cockpit/sweepers.ts`. */
  schedule?: OpsLoopHostOptions["schedule"];
  exit?: (code: number) => void;
  now?: () => number;
  serve?: (settings: { port: number; hostname: string; fetch(req: Request): Response }) => {
    port: number | undefined;
    stop(force: boolean): void | Promise<void>;
  };
  shutdownClock?: OpsShutdownClock;
  changedFiles?: OpsStalenessExitOptions["changedFiles"];
  isProcessAlive?: OpsLoopHostOptions["isProcessAlive"];
  /** Passed to the host; default is the process environment. */
  env?: OpsLoopHostOptions["env"];
  /** Passed to the host; see `./job-settings.ts`. */
  localSettings?: OpsLoopHostOptions["localSettings"];
  localLiveAllowed?: OpsLoopHostOptions["localLiveAllowed"];
  /** Passed to the host; default is the state file. */
  stateStore?: OpsLoopHostOptions["stateStore"];
  /** Git HEAD of the checkout; default reads it from `repoRoot`. */
  readHead?: (cwd: string) => string | null;
}

export interface OpsLocalDaemon {
  host: OpsLoopHost;
  /** The port actually bound (differs from the requested one when that was 0). */
  port: number;
  staleness: OpsStalenessExit;
  /** Stop scheduling and listening, drain running ticks, close the container, exit. */
  shutdown(reason: string): Promise<void>;
}

/**
 * Start the ops daemon: the health server, the restart watcher and the loop
 * host, in that order. Returns once all three are up; the caller keeps the
 * process alive. Throws when the port cannot be bound, before any loop is
 * scheduled.
 */
export function startOpsLocalDaemon(options: OpsLocalDaemonOptions): OpsLocalDaemon {
  const timeoutMs = resolveOpsDrainTimeoutMs(options.env);
  const now = options.now ?? Date.now;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const repoRoot = options.repoRoot ?? process.cwd();
  const readHead = options.readHead ?? ((cwd: string) => readGitHead(cwd));
  const startCommit = macServiceCommit === null ? readHead(repoRoot) : null;
  const identity: OpsDaemonIdentity = {
    commit: macServiceCommit ?? startCommit ?? readBuildCommit(options.env) ?? "unknown",
    pid: process.pid,
    processStartedAtMs: now(),
  };

  // The port is taken before any loop is scheduled. A second daemon started on
  // the same port fails here, having run nothing.
  const database = createOpsDatabase(options.container);
  let host: OpsLoopHost | null = null;
  let staleness: OpsStalenessExit | null = null;
  const loops = (): OpsLoopHealth[] => host?.health() ?? [];
  const serve: NonNullable<OpsLocalDaemonOptions["serve"]> =
    options.serve ?? ((settings) => Bun.serve(settings));
  let server!: ReturnType<typeof serve>;
  const listen = () => {
    server = serve({
      port: options.port,
      hostname: OPS_LOCAL_DAEMON_HOST,
      fetch(req) {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/health") {
          if ((options.env ?? process.env).OPS_REQUIRED_STATE_SHA256 !== undefined) {
            try {
              options.stateStore?.load();
            } catch {
              return Response.json({ status: "required_state_unavailable" }, { status: 503 });
            }
          }
          return Response.json(
            buildOpsDaemonHealthBody(
              loops(),
              identity,
              staleness?.isPending() ?? false,
              now(),
              staleness?.restartWait() ?? null,
              options.localSettings,
              database.awayBecause()
            )
          );
        }
        return new Response("Not Found", { status: 404 });
      },
    });
  };

  const work = new OpsWork();
  const shutdown = createOpsShutdown({
    scope: "ops_daemon",
    timeoutMs,
    clock: options.shutdownClock,
    stopScheduling: () => {
      try {
        host?.stop();
      } finally {
        staleness?.stop();
      }
    },
    work,
    stopServer: () => server.stop(true),
    close: () => options.container.close(),
    exit,
  });

  const watcher = new OpsStalenessExit({
    startCommit,
    repoRoot,
    inflightCount: () => countRunningTicks(loops()),
    drainTimeoutMs: timeoutMs,
    requestExit: (request: StaleExitRequest) => {
      log.warn("ops_staleness_exit.exiting", {
        event: "ops_staleness_exit.exiting",
        ...request,
        message:
          "The checkout has moved to commits that touch code this daemon loads; exiting so " +
          "the supervisor restarts it.",
      });
      void shutdown(`stale:${request.reason}`);
    },
    log: {
      info: (message, fields) => log.info(message, fields),
      warn: (message, fields) => log.warn(message, fields),
    },
    now,
    env: options.env,
    readHead,
    changedFiles: options.changedFiles,
  });

  staleness = watcher;

  // Await scheduler checks through outcome recording, including any check
  // already accepted when its interval was cancelled.
  const schedule = options.schedule ?? createIntervalSweeper;
  const loopHost = createOpsLoopHost({
    beforeScheduling: listen,
    definitions: options.definitions,
    buildContainer: async () => options.container,
    schedule: (sweep) =>
      schedule({
        ...sweep,
        tick: (signal) => work.track(sweep.name, () => sweep.tick(signal)),
      }),
    hostLabel: "ops-daemon",
    now,
    env: options.env,
    localSettings: options.localSettings,
    localLiveAllowed: options.localLiveAllowed,
    stateStore: options.stateStore,
    isProcessAlive: options.isProcessAlive,
    database,
  });
  host = {
    ...loopHost,
    attempt: (name, signal) => work.track(name, () => loopHost.attempt(name, signal)),
  };
  watcher.start();
  // Without this a waiting loop would start at its next check, up to a minute later.
  database.onReturned(() => {
    for (const loop of loops().filter((known) => known.scheduled)) {
      void host?.attempt(loop.name, AbortSignal.timeout(OPS_TICK_TIMEOUT_MS)).catch((error) => {
        log.error("ops_daemon.start_after_database_failed", {
          event: "ops_daemon.start_after_database_failed",
          loop: loop.name,
          error: getLoggableErrorSummary(error),
        });
      });
    }
  });

  const port = server.port ?? options.port;
  log.info("ops_daemon.started", {
    event: "ops_daemon.started",
    port,
    host: OPS_LOCAL_DAEMON_HOST,
    commit: identity.commit,
    enabledLoops: loops()
      .filter((loop) => loop.enabled)
      .map((loop) => loop.name),
  });

  return { host, port, staleness: watcher, shutdown };
}
