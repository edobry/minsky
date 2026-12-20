/** Only added to the tray's local registry. Never used to configure hosted Ops. */
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { EventEmitter } from "node:events";
import { SUPPORTED_CLAUDE_VERSIONS } from "@minsky/domain/capacity/claude-source";
import { OPS_LOCAL_DAEMON_PORT, type OpsDaemonSettings } from "./local-daemon";
import type { HostedLoopDefinition } from "./loop-host";

const MINUTE = 60_000;
const enrollment = z.union([
  z
    .object({
      enabled: z.literal(true),
      pin: z.tuple([
        z.string().regex(/^\/[^\0\r\n]+$/),
        z.string().regex(/^\d+-\d+-\d+-\d+$/),
        z.string().refine((version) => SUPPORTED_CLAUDE_VERSIONS.includes(version)),
      ]),
    })
    .strict(),
  z
    .object({
      enabled: z.literal(true),
      disabled: z.enum(["client-missing", "probe-failed", "probe-timeout", "unsupported-version"]),
    })
    .strict(),
]);

function readMarker(): string | null {
  const dir = join(homedir(), ".local/state/minsky/conductor");
  try {
    const uid = process.getuid?.();
    const parent = lstatSync(dir);
    if (!parent.isDirectory() || parent.uid !== uid || parent.mode & 0o077) return null;
    const fd = openSync(
      join(dir, "ops.json"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    try {
      const file = fstatSync(fd);
      if (
        !file.isFile() ||
        file.size > 4096 ||
        file.nlink !== 1 ||
        file.uid !== uid ||
        file.mode & 0o077
      )
        return null;
      return readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    // intentional-swallow: missing or unsafe enrollment leaves all other loops alone.
    return null;
  }
}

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

export function conductorLoops(
  settings: OpsDaemonSettings,
  read = readMarker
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
  const command = (name: string) => [
    bun,
    "--no-env-file",
    resolve(import.meta.dir, "../../../scripts", name),
  ];
  return [
    {
      name: "capacity-sampler",
      envPrefix: "CAPACITY_SAMPLER",
      fixedSchedule: true,
      defaultIntervalMs: MINUTE,
      tick: createConductorTick(
        (ipc) =>
          Bun.spawn([...command("sample-capacity.ts"), ...("pin" in config ? config.pin : [])], {
            ...options,
            env: {
              ...options.env,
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
        Bun.spawn([...command("calibrate-capacity.ts"), ...args], {
          ...options,
          // A dedicated channel lets the evaluator notice an abrupt parent exit.
          ipc: () => {},
        })
      ),
    },
  ];
}
