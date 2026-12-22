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

/** Track the first notification of each listener registered during this outage.
 * The real container dispatches listeners concurrently, so a separate notification
 * alone would not establish that the scheduler's callback had finished. */
class OutageContainer extends TsyringeContainer {
  private readonly invocations: Promise<{ result: Promise<void> }>[] = [];

  override onRecovered(...[key, listener]: Parameters<TsyringeContainer["onRecovered"]>) {
    const invocation = Promise.withResolvers<{ result: Promise<void> }>();
    this.invocations.push(invocation.promise);
    return super.onRecovered(key, () => {
      // Only the container and explicit waiters observe the same potentially rejected promise.
      const result = Promise.resolve().then(listener);
      invocation.resolve({ result });
      return result;
    });
  }

  async waitForRecoveryListeners(): Promise<void> {
    await Promise.all(this.invocations.map(async (invocation) => (await invocation).result));
  }
}

/**
 * Container whose persistence stays down until `recover()` is called, with a
 * `taskService` registered after it as the container's dependents are in the
 * daemon. Retries are throttled by the container's backoff (10 s after the
 * first attempt, widened to a 20 s cap by each failed one), so `retryNow()`
 * moves the clock past the cap, measured from the later of its previous step
 * and the current clock, before asking for persistence: a read made earlier
 * (a boot-time wiring read) is itself an attempt that the step must clear.
 * `holdRebuild()` blocks the next live `taskService` build until the returned
 * release runs, which holds the container in its recovering window.
 *
 * With a rebuild held, `retryNow()` throws at once if the step did not admit a
 * persistence retry, instead of waiting on a rebuild that cannot start.
 */
export async function bootWithOutage(): Promise<{
  container: OutageContainer;
  recover(): void;
  retryNow(): Promise<void>;
  holdRebuild(): () => void;
  taskService(): FixtureTaskService;
}> {
  const c = new OutageContainer();
  let up = false;
  let gate: PromiseWithResolvers<void> | undefined;
  const rebuilding = Promise.withResolvers<void>();
  let persistenceCalls = 0;
  let clockMs = Date.now();
  c.register("persistence" as never, () => {
    persistenceCalls += 1;
    return (up ? HEALTHY : degradedPersistence()) as never;
  });
  c.register("taskService" as never, async () => {
    const builtAgainstLive = up;
    if (builtAgainstLive && gate) {
      rebuilding.resolve();
      await gate.promise;
    }
    return { builtAgainstLive } as never;
  });
  await c.initialize();
  return {
    container: c,
    recover() {
      up = true;
    },
    async retryNow() {
      clockMs = Math.max(clockMs, Date.now()) + RETRY_MAX_INTERVAL_MS + 1;
      setSystemTime(new Date(clockMs));
      const callsBefore = persistenceCalls;
      c.get("persistence" as never);
      if (!(up && gate)) return settle();
      // An admitted retry calls the factory synchronously, before its first await.
      if (persistenceCalls === callsBefore) {
        throw new Error("retryNow: the persistence retry was not attempted after the clock step");
      }
      await rebuilding.promise;
    },
    holdRebuild() {
      gate = Promise.withResolvers<void>();
      return gate.resolve;
    },
    taskService() {
      return c.get("taskService" as never) as FixtureTaskService;
    },
  };
}
