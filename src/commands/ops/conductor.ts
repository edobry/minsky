/** Only added to the tray's local registry. Never used to configure hosted Ops. */
import { enrollment, readMarker, refreshOptedIn } from "./conductor-marker";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { macServiceCommit } from "../../mac-service-build";
import { z } from "zod";
import type { EventEmitter } from "node:events";

import {
  REFRESH_DEADLINES,
  REFRESH_TICK_WATCHDOG_MS,
  REFRESH_USAGE_ENV,
  refreshTickPlan,
  type RefreshTickPlan,
} from "../../../packages/domain/src/capacity/claude-refresh";
import { opsDatabaseEnvironment } from "../../../packages/domain/src/capacity/local-history-store";
import { NOTICES_INCOMPLETE_EXIT } from "../../../packages/domain/src/capacity/notice-outbox";
import {
  compareCoordination,
  type CoordinationInput,
} from "../../../packages/domain/src/capacity/coordination-cycle";
import { localNoticeSender } from "./conductor-notices";
import { OPS_LOCAL_DAEMON_PORT, type OpsDaemonSettings } from "./local-daemon";
import type { HostedLoopDefinition, LoopTickContext } from "./loop-host";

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
  deadline: number | (() => number)
) {
  let worker: Child | undefined;
  let pending: ((ok: boolean) => void) | undefined;
  return async () => {
    if (pending) throw new Error("Conductor child already running");
    // Worked out per tick, before anything starts, for a deadline that depends on
    // how much of the tick is left.
    const timeoutMs = typeof deadline === "number" ? deadline : deadline();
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

/**
 * The Claude refresh tick. Its budget runs from the moment Ops claimed the tick, so
 * setup Ops did first (building its container) is taken out of the helper's usage
 * wait, and the watchdog stays the helper's inner deadlines plus the margin: the
 * helper still reports its own kills, and the tick, including the host's outcome
 * record, ends before the next due check. When too little is left, nothing starts:
 * no helper, no client call, and Ops records a failed tick.
 */
export function createRefreshTick(
  spawn: (onPage: (ok: boolean) => void, usageMs: number) => Child,
  now: () => number = Date.now
) {
  let plan: RefreshTickPlan | null = null;
  const run = createConductorTick(
    (onPage) => spawn(onPage, plan?.usageMs ?? REFRESH_DEADLINES.usageMs),
    () => plan?.watchdogMs ?? REFRESH_TICK_WATCHDOG_MS
  );
  return async (_container?: unknown, context?: LoopTickContext) => {
    const current = now();
    const next = refreshTickPlan(context?.claimedAtMs ?? current, current);
    if (!next) throw new Error("Conductor tick budget exhausted");
    plan = next;
    return run();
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

const NOTICE_CHILD_MS = 30_000;

/**
 * The notices tick: a child files what is true now, then this process sends what is waiting. A
 * child that could not read every source says so with its own exit code: what it filed is sent (a
 * stopped sampler is seen without the database), and the tick still counts as failed. After any
 * other failure nothing is sent.
 */
export function createNoticesTick(
  spawn: () => Child,
  deliver: () => Promise<void>,
  compare?: () => Promise<void>,
  recordOnly?: () => Promise<void>
) {
  let exitCode: number | undefined;
  const decide = createConductorTick(() => {
    const child = spawn();
    const note = (code: number) => {
      exitCode = code;
    };
    void child.exited.then(note, () => {});
    return child;
  }, NOTICE_CHILD_MS);
  return async () => {
    exitCode = undefined;
    try {
      await decide();
    } catch (childFailure) {
      // Only the incomplete outcome can deliver what the child filed. A
      // separate sender failure must never replace the bounded child error.
      const stage = exitCode === NOTICES_INCOMPLETE_EXIT ? "deliver" : "record";
      try {
        if (stage === "deliver") await deliver();
        else await recordOnly?.();
      } catch {
        // The private outbox exception can include the owner's path.
        const primary =
          childFailure instanceof Error ? childFailure : new Error("Conductor child failed");
        // Ops renders the message and its causes. The caught private exception
        // must never enter that chain, even when both stages fail together.
        throw Object.assign(primary, {
          cause: new Error(`Conductor notice ${stage} failed`),
          secondaryFailure: { stage, reason: "failed" },
        });
      }
      throw childFailure;
    }
    await deliver();
    if (compare) await compare();
  };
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

/** A promoted bundle has its own helpers. Never fall through to the operator's working tree. */
export function capacityHelper(moduleDir: string, script: string, packaged: boolean): string {
  return packaged
    ? join(moduleDir, "ops", script.replace(/\.ts$/, ".js"))
    : resolve(moduleDir, "../../../scripts", script);
}

type ComparisonReader = Parameters<typeof compareCoordination>[0] & {
  read(): Promise<CoordinationInput | null>;
};

function comparisonTick(source: ComparisonReader | (() => Promise<void>) | undefined) {
  if (!source || typeof source === "function") return source;
  return async () => {
    const input = await source.read();
    if (!input) throw new Error("Missing coordinator comparison evidence");
    const outcome = await compareCoordination(source, input);
    if (outcome.kind !== "recorded" && outcome.kind !== "replayed")
      throw new Error(`Coordinator comparison not recorded: ${outcome.kind}`);
  };
}

export function conductorLoops(
  settings: OpsDaemonSettings,
  read: () => string | null = readMarker,
  refresh: () => boolean = read === readMarker ? refreshOptedIn : () => false,
  readDatabase: () => Record<string, string> | null = opsDatabaseEnvironment,
  spawnJob: SpawnJob = (argv, options) => Bun.spawn(argv, options),
  now: () => number = Date.now,
  // Real messages only beside the real enrollment. A caller that injects its own marker, as every
  // test does, must inject the sending too.
  deliver: (() => Promise<void>) | ReturnType<typeof localNoticeSender> = read === readMarker
    ? localNoticeSender()
    : () => Promise.reject(new Error("no notice delivery injected")),
  release: string | null = macServiceCommit,
  // Only the isolated host supplies this comparison. Enrollment never opts a caller in.
  compare?: ComparisonReader | (() => Promise<void>)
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
  const packaged = release !== null;
  const command = (name: string) => [
    bun,
    "--no-env-file",
    ...(packaged ? ["--no-install"] : []),
    capacityHelper(import.meta.dir, name, packaged),
  ];
  const loops: HostedLoopDefinition[] = [
    {
      name: "capacity-sampler",
      envPrefix: "CAPACITY_SAMPLER",
      fixedSchedule: true,
      // Its child opens the database itself and already runs every minute.
      needsDatabase: false,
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
    {
      name: "capacity-notices",
      envPrefix: "CAPACITY_NOTICES",
      fixedSchedule: true,
      // It reports a stopped sampler without the database.
      needsDatabase: false,
      // Every minute, so a chat that waits for capacity is woken within a minute of the reading.
      // The child connects to the database only after a new reading, or every five minutes.
      defaultIntervalMs: MINUTE,
      tick: createNoticesTick(
        () =>
          spawnJob(command("notice-capacity.ts"), {
            ...options,
            env: capacityEnvironment(),
            ipc: () => {},
          }),
        typeof deliver === "function" ? deliver : deliver.deliver,
        comparisonTick(compare),
        typeof deliver === "function" ? undefined : deliver.recordOnly
      ),
    },
    {
      name: "capacity-codex-resets",
      envPrefix: "CAPACITY_CODEX_RESETS",
      fixedSchedule: true,
      needsDatabase: false,
      // The upstream shared cache lasts one minute. The child skips reads before
      // the saved due time and owns backoff independently of the private sampler.
      defaultIntervalMs: MINUTE,
      tick: createConductorTick(
        () => spawnJob(command("check-codex-reset.ts"), { ...options, ipc: () => {} }),
        // Bound the public GET (at most ten seconds) plus child startup and file I/O.
        15_000
      ),
    },
    {
      name: "capacity-codex-pace",
      envPrefix: "CAPACITY_CODEX_PACE",
      fixedSchedule: true,
      needsDatabase: false,
      // The signed account read is independent of recent conversations and public notices.
      // Only an active announcement needs the separate passive and host checks.
      defaultIntervalMs: MINUTE,
      tick: createConductorTick(
        () =>
          spawnJob(command("assess-codex-reset.ts"), {
            ...options,
            env: capacityEnvironment(),
            ipc: () => {},
          }),
        // Parallel local probes and up to 5s each for connect, query and close.
        // Leave 5s for process launch and bounded private file reads.
        20_000
      ),
    },
  ];
  if ("pin" in config && refresh()) {
    // The child independently checks enrollment, binary and durable budget every tick.
    // The watchdog is derived from the sum of its inner deadlines, so a client kill
    // at an inner deadline is always reported by the child rather than cut off here,
    // and both are measured from the host's claim of the tick.
    loops.push({
      name: "capacity-claude-refresh",
      envPrefix: "CAPACITY_CLAUDE_REFRESH",
      fixedSchedule: true,
      needsDatabase: false,
      defaultIntervalMs: MINUTE,
      tick: createRefreshTick(
        (ipc, usageMs) =>
          spawnJob([...command("refresh-claude-usage.ts"), "--tick", ...config.pin], {
            ...options,
            env: { ...options.env, [REFRESH_USAGE_ENV]: String(usageMs) },
            ipc: (message) => ipc(message === true),
          }),
        now
      ),
    });
  }
  return loops;
}
