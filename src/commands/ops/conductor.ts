/** Only added to the tray's local registry. Never used to configure hosted Ops. */
import { enrollment, readMarker, refreshOptedIn } from "./conductor-marker";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { EventEmitter } from "node:events";

import { REFRESH_TICK_WATCHDOG_MS } from "../../../packages/domain/src/capacity/claude-refresh";
import { opsDatabaseEnvironment } from "../../../packages/domain/src/capacity/local-history-store";
import { OPS_LOCAL_DAEMON_PORT, type OpsDaemonSettings } from "./local-daemon";
import type { HostedLoopDefinition } from "./loop-host";

const MINUTE = 60_000;
export interface Child {
  exited: Promise<number>;
  send(message: string): void;
  kill(signal: number): void;
}

/** A page ends on exit, or an IPC acknowledgement if the sampler has more.
 * Only Ops advances the cursor. An exit while parked invalidates the cursor. */
export function createConductorTick(
  spawn: (onPage: (ok: boolean) => void) => Child,
  timeoutMs: number
) {
  let worker: Child | undefined;
  let pending: ((ok: boolean) => void) | undefined;
  return async () => {
    if (pending) throw new Error("Conductor child already running");
    const { promise, resolve: finish } = Promise.withResolvers<boolean>();
    pending = finish;
    let timedOut = false;
    let ok = false;
    let failedToSend = false;
    const timer = setTimeout(() => {
      timedOut = true;
      finish(false);
    }, timeoutMs);
    try {
      if (worker) worker.send("next");
      else {
        const child = spawn((success) => {
          if (child === worker) pending?.(success);
        });
        worker = child;
        const exited = (code: number) => {
          if (child !== worker) return;
          worker = undefined;
          pending?.(code === 0);
        };
        void child.exited.then(exited, () => exited(1));
      }
      ok = await promise;
    } catch {
      // intentional-swallow: never forward subprocess diagnostics to Ops logs.
      failedToSend = true;
    } finally {
      clearTimeout(timer);
      pending = undefined;
    }
    if (ok) return;
    // A failed page still has a cursor. Try the next page next minute.
    if (failedToSend || timedOut) {
      try {
        worker?.kill(9);
      } catch {
        // intentional-swallow: exit can race the signal. Keep diagnostics private.
      }
      worker = undefined;
    }
    throw new Error(timedOut ? "Conductor child deadline" : "Conductor child failed");
  };
}

// Track the actual evaluator so a deadline or a draining daemon exit can
// terminate it even during synchronous replay. Manual runs keep their wrapper.
export function createCalibrationTick(
  spawn: (args: string[]) => Child,
  now: () => number = Date.now
) {
  return createConductorTick(() => {
    const child = spawn(["--evaluate", String(now())]);
    const stop = () => child.kill(9);
    const owner: EventEmitter = process.on("exit", stop);
    const detach = () => owner.off("exit", stop);
    void child.exited.then(detach, detach);
    return child;
  }, 120_000);
}

type SpawnJob = (
  argv: string[],
  options: {
    cwd: string;
    env: Record<string, string>;
    stdin: "ignore";
    stdout: "ignore";
    stderr: "ignore";
    ipc: (message: unknown) => void;
  }
) => Child;

export function conductorLoops(
  settings: OpsDaemonSettings,
  read: () => string | null = readMarker,
  refresh: () => boolean = read === readMarker ? refreshOptedIn : () => false,
  readDatabase: () => Record<string, string> | null = opsDatabaseEnvironment,
  spawnJob: SpawnJob = (argv, options) => Bun.spawn(argv, options)
): HostedLoopDefinition[] {
  if (settings.port !== OPS_LOCAL_DAEMON_PORT || settings.statePath !== null) return [];
  const raw = read();
  if (!raw) return [];
  let config: z.infer<typeof enrollment>;
  try {
    config = enrollment.parse(JSON.parse(raw));
  } catch {
    // intentional-swallow: invalid enrollment is off, with no client data logged.
    return [];
  }
  const bun = process.argv[0];
  if (!bun?.startsWith("/")) return [];
  const home = homedir();
  const options = {
    cwd: join(home, ".local/state/minsky/conductor"),
    env: { HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin", CAPACITY_OPS: "1" },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  } as const;
  // Check on each spawn so bad settings surface as failed ticks and a repaired
  // certificate is picked up without suppressing the unrelated refresh loop.
  const capacityEnvironment = () => {
    const database = readDatabase();
    if (database === null) throw new Error("invalid capacity database configuration");
    return { ...options.env, ...database };
  };
  const command = (name: string) => [
    bun,
    "--no-env-file",
    resolve(import.meta.dir, "../../../scripts", name),
  ];
  const loops: HostedLoopDefinition[] = [
    {
      name: "capacity-sampler",
      envPrefix: "CAPACITY_SAMPLER",
      fixedSchedule: true,
      defaultIntervalMs: MINUTE,
      tick: createConductorTick(
        (ipc) =>
          spawnJob([...command("sample-capacity.ts"), ...("pin" in config ? config.pin : [])], {
            ...options,
            env: {
              ...capacityEnvironment(),
              CAPACITY_CLAUDE_DISABLED: "disabled" in config ? config.disabled : "",
            },
            ipc: (message) => ipc(message === true),
          }),
        25_000
      ),
    },
    {
      name: "capacity-calibration",
      envPrefix: "CAPACITY_CALIBRATION",
      fixedSchedule: true,
      defaultIntervalMs: 60 * MINUTE,
      tick: createCalibrationTick((args) =>
        spawnJob([...command("calibrate-capacity.ts"), ...args], {
          ...options,
          env: capacityEnvironment(),
          // A dedicated channel lets the evaluator notice an abrupt parent exit.
          ipc: () => {},
        })
      ),
    },
  ];
  if ("pin" in config && refresh()) {
    // The child independently checks enrollment, binary and durable budget every tick.
    // The watchdog is derived from the sum of its inner deadlines, so a client kill
    // at an inner deadline is always reported by the child rather than cut off here.
    loops.push({
      name: "capacity-claude-refresh",
      envPrefix: "CAPACITY_CLAUDE_REFRESH",
      fixedSchedule: true,
      defaultIntervalMs: MINUTE,
      tick: createConductorTick(
        (ipc) =>
          spawnJob([...command("refresh-claude-usage.ts"), "--tick", ...config.pin], {
            ...options,
            ipc: (message) => ipc(message === true),
          }),
        REFRESH_TICK_WATCHDOG_MS
      ),
    });
  }
  return loops;
}
