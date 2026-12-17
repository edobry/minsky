/**
 * Shared fixtures for the mt#5325 boot-time persistence recovery tests: a real
 * TsyringeContainer whose persistence is degraded at boot and healthy on the
 * first retry.
 */
import { TsyringeContainer } from "@minsky/domain/composition/container";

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
