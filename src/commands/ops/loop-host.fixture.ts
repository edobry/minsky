import type { AppContainerInterface } from "@minsky/domain/composition/types";
import type { IntervalSweeperOptions } from "../../cockpit/sweepers";
import type { HostedLoopDefinition, OpsLoopHostOptions, PersistedState } from "./loop-host";

export const FIFTEEN_MINUTES_MS = 900_000;
export const ONE_DAY_MS = 86_400_000;
export const START_MS = Date.parse("2026-12-19T12:00:00.000Z");
export const LIFECYCLE = "package-lifecycle";
export const ADOPTION = "adoption-sweeper";
export const REMAINDER = "remainder-expiry";
export const LIFECYCLE_PREFIX = "PACKAGE_LIFECYCLE";
export const OWN_PID = 4242;

/** A stand-in container: the host hands it to the tick and never reads it. */
export const container = {} as AppContainerInterface;

interface Harness {
  options: OpsLoopHostOptions & Required<Pick<OpsLoopHostOptions, "stateStore">>;
  scheduled: IntervalSweeperOptions[];
  stopped: string[];
  ticks: string[];
  clock: { nowMs: number };
  /** What the host last saved; pass it to a second harness to model a restart. */
  saved: { state: PersistedState };
}

export function harness(
  overrides: {
    env?: Record<string, string | undefined>;
    failing?: string[];
    saved?: { state: PersistedState };
    /** How far the clock moves while a tick runs. */
    tickDurationMs?: number;
    /** Loops whose tick never settles. */
    hanging?: string[];
    pid?: number;
    alivePids?: number[];
  } = {}
): Harness {
  const ticks: string[] = [];
  const scheduled: IntervalSweeperOptions[] = [];
  const stopped: string[] = [];
  const clock = { nowMs: START_MS };
  const failing = overrides.failing ?? [];
  const define = (
    name: string,
    envPrefix: string,
    defaultIntervalMs: number
  ): HostedLoopDefinition => ({
    name,
    envPrefix,
    defaultIntervalMs,
    executeFlag: `${envPrefix}_EXECUTE`,
    tick: async () => {
      ticks.push(name);
      clock.nowMs += overrides.tickDurationMs ?? 0;
      if (overrides.hanging?.includes(name)) await new Promise<void>(() => {});
      if (failing.includes(name)) throw new Error(`${name} failed`);
    },
  });
  const saved = overrides.saved ?? { state: {} };
  return {
    ticks,
    scheduled,
    stopped,
    clock,
    saved,
    options: {
      definitions: [
        define(ADOPTION, "ADOPTION_SWEEPER", ONE_DAY_MS),
        define(REMAINDER, "REMAINDER_EXPIRY", ONE_DAY_MS),
        define(LIFECYCLE, LIFECYCLE_PREFIX, FIFTEEN_MINUTES_MS),
      ],
      buildContainer: async () => container,
      schedule: (sweep) => {
        scheduled.push(sweep);
        return () => stopped.push(sweep.name);
      },
      env: overrides.env ?? {},
      stateStore: {
        load: () => structuredClone(saved.state),
        save: (state) => {
          saved.state = structuredClone(state);
        },
      },
      now: () => clock.nowMs,
      pid: overrides.pid ?? OWN_PID,
      isProcessAlive: (pid) => (overrides.alivePids ?? [OWN_PID]).includes(pid),
    },
  };
}
