/**
 * Shared fixtures for the mt#5325 boot-time persistence recovery tests: a real
 * TsyringeContainer whose persistence is degraded at boot and healthy on the
 * first retry.
 */
import { setSystemTime } from "bun:test";
import { RETRY_MAX_INTERVAL_MS, TsyringeContainer } from "@minsky/domain/composition/container";

/** What a recovered persistence provider looks like to the tests. */
export const HEALTHY = { live: true };

/** A degraded stand-in for the persistence provider, as `initialize()` sees it. */
export function degradedPersistence(): {
  degradedSubstitute: boolean;
  live: boolean;
  noteRetryAttempt(at: Date, error: string): void;
} {
  return { degradedSubstitute: true, live: false, noteRetryAttempt: () => {} };
}

/** Let fire-and-forget retries and recovery listeners settle. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

/** Container whose persistence is degraded at boot and healthy on the first retry. */
export async function bootWithDegradedPersistence(): Promise<TsyringeContainer> {
  const c = new TsyringeContainer();
  let calls = 0;
  c.register("persistence" as never, () => {
    calls += 1;
    return (calls === 1 ? degradedPersistence() : HEALTHY) as never;
  });
  await c.initialize();
  return c;
}

/** True when the container's current persistence is the recovered provider. */
export function persistenceIsLive(c: TsyringeContainer): boolean {
  const persistence: unknown = c.get("persistence" as never);
  return (
    typeof persistence === "object" &&
    persistence !== null &&
    "live" in persistence &&
    persistence.live === true
  );
}

/** What the fixture's `taskService` records about the provider it was built against. */
export interface FixtureTaskService {
  builtAgainstLive: boolean;
}

/**
 * Container whose persistence stays down until `recover()` is called, with a
 * `taskService` registered after it as the container's dependents are in the
 * daemon. Retries are throttled by the container's backoff, so `retryNow()`
 * moves the clock past it before asking for persistence. `holdRebuild()`
 * blocks the next live `taskService` build until the returned release runs,
 * which holds the container in its recovering window.
 */
export async function bootWithOutage(): Promise<{
  container: TsyringeContainer;
  recover(): void;
  retryNow(): Promise<void>;
  holdRebuild(): () => void;
  taskService(): FixtureTaskService;
}> {
  const c = new TsyringeContainer();
  let up = false;
  let gate: Promise<void> = Promise.resolve();
  let clockMs = Date.now();
  c.register("persistence" as never, () => (up ? HEALTHY : degradedPersistence()) as never);
  c.register("taskService" as never, async () => {
    const builtAgainstLive = up;
    if (builtAgainstLive) await gate;
    return { builtAgainstLive } as never;
  });
  await c.initialize();
  return {
    container: c,
    recover() {
      up = true;
    },
    async retryNow() {
      clockMs += RETRY_MAX_INTERVAL_MS + 1;
      setSystemTime(new Date(clockMs));
      c.get("persistence" as never);
      await settle();
    },
    holdRebuild() {
      let release: () => void = () => {};
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return release;
    },
    taskService() {
      return c.get("taskService" as never) as FixtureTaskService;
    },
  };
}
