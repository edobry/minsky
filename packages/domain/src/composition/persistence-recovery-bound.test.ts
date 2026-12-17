/**
 * mt#5324: after a boot-time outage, how long between the database becoming
 * reachable and the container serving it again, with no restart.
 *
 * The persistence key passes through two backoff gates in series: the
 * container's per-key gate (`retryDeferred`, driven by `get()`) and
 * `PersistenceService.getProviderWithRetry`'s own (`persistence/retry-backoff.ts`,
 * jittered). This test runs the REAL container over the REAL `PersistenceService`,
 * registered the way `composition/domain.ts` registers it: one shared service,
 * `getProviderWithRetry()` on every resolution, and a failure converted into a
 * configured-but-unavailable `UnconfiguredPersistenceProvider`. Only the
 * provider is simulated, as a database that refuses connections until a set
 * moment.
 *
 * What it measures, and what it does not: the delay the two backoff gates add,
 * under one DB-backed call per second, with an initialization that completes
 * as soon as it is attempted. A real initialization adds its own connection
 * time (and migration time, when `MINSKY_AUTO_MIGRATE` is opted in), and an
 * idle process does not retry at all. The end-to-end figure for a real daemon
 * comes from `scripts/verify-persistence-reboot-recovery.ts --daemon`.
 */

import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  TsyringeContainer,
  RETRY_MAX_INTERVAL_MS as CONTAINER_MAX,
  RETRY_MIN_INTERVAL_MS as CONTAINER_MIN,
} from "./container";
import {
  RETRY_MAX_INTERVAL_MS as SERVICE_MAX,
  RETRY_MIN_INTERVAL_MS as SERVICE_MIN,
} from "../persistence/retry-backoff";
import { PersistenceService } from "../persistence/service";
import { UnconfiguredPersistenceProvider } from "../persistence/unconfigured-provider";
import { PersistenceProviderFactory } from "../persistence/factory";
import type { PersistenceConfig, PersistenceProvider } from "../persistence/types";

/** The recovery bound mt#5324 commits to. */
const RECOVERY_BOUND_MS = 60_000;
/** How often the simulated caller resolves the key (one DB-backed call per second). */
const CALL_INTERVAL_MS = 1_000;
/**
 * Long enough for both gates to reach their cap, including under the old
 * 5-minute cap (10s doubling to 300s takes about ten minutes), so the same
 * test serves as the negative control against the pre-mt#5324 constants.
 */
const OUTAGE_MS = 15 * 60_000;
const T0 = new Date("2026-12-17T00:00:00Z").getTime();
const CONFIG = {
  backend: "postgres",
  postgres: { connectionString: "postgresql://recovery-bound-test" },
} as PersistenceConfig;

/** `PersistenceService`'s config loader, reached the way `getProviderWithRetry()` reaches it at boot. */
const serviceStatics = PersistenceService as unknown as {
  loadConfiguration: () => PersistenceConfig;
};

const REFUSED = "connect ECONNREFUSED 127.0.0.1:55432";

/** Let the container's fire-and-forget retry, and the service attempt inside it, finish. */
async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

/**
 * Boot with the database down, keep calling once per second, bring the
 * database up at `T0 + upAtMs`, and return how long after that the container
 * first serves a working provider.
 */
async function measureRecoveryMs(upAtMs: number, jitter: () => number): Promise<number> {
  let nowMs = T0;
  setSystemTime(new Date(nowMs));
  let attempts = 0;
  PersistenceProviderFactory.create = (async () =>
    ({
      async initialize() {
        attempts += 1;
        if (nowMs - T0 < upAtMs) throw new Error(REFUSED);
      },
      getCapabilities: () => ({ sql: true }),
      async close() {},
    }) as unknown as PersistenceProvider) as typeof PersistenceProviderFactory.create;
  serviceStatics.loadConfiguration = () => CONFIG;
  const service = new PersistenceService(jitter);

  const c = new TsyringeContainer();
  c.register(
    "persistence" as never,
    (async () => {
      try {
        return await service.getProviderWithRetry();
      } catch (err) {
        return new UnconfiguredPersistenceProvider(
          err instanceof Error ? err.message : String(err),
          true
        );
      }
    }) as never
  );
  await c.initialize();
  if (attempts !== 1) throw new Error(`expected exactly one boot attempt, saw ${attempts}`);

  for (let t = 0; t <= upAtMs + 10 * 60_000; t += CALL_INTERVAL_MS) {
    nowMs = T0 + t;
    setSystemTime(new Date(nowMs));
    const value = c.get("persistence" as never) as unknown;
    if (!(value instanceof UnconfiguredPersistenceProvider)) {
      // Serving a working provider before the database is up would mean the
      // simulated clock is not driving the gates, and every bound below would
      // pass without measuring anything.
      if (t < upAtMs) throw new Error(`served a provider at ${t}ms, before the database came up`);
      return t - upAtMs;
    }
    await settle();
  }
  throw new Error("persistence never recovered within ten minutes of the database returning");
}

describe("persistence recovery bound after a boot-time outage (mt#5324)", () => {
  // Both are module-wide statics; restore them so no other test sees the simulation.
  const realCreate = PersistenceProviderFactory.create;
  const realLoadConfiguration = serviceStatics.loadConfiguration;
  afterEach(() => {
    setSystemTime();
    PersistenceProviderFactory.create = realCreate;
    serviceStatics.loadConfiguration = realLoadConfiguration;
  });

  test("the container and retry-backoff schedules stay identical", () => {
    // container.ts re-exports retry-backoff.ts's constants; this fails if it
    // ever declares its own copies again and they drift.
    expect(CONTAINER_MIN).toBe(SERVICE_MIN);
    expect(CONTAINER_MAX).toBe(SERVICE_MAX);
  });

  test("worst-case gate delay stays within one minute after a long outage", async () => {
    // Sweep the moment the database returns across a full cap-length window
    // so every phase of both gates' schedules is exercised, with jitter pinned
    // at its maximum (the slowest schedule the service gate can produce).
    const maxJitter = () => 0.999_999;
    let worst = 0;
    for (let offset = 0; offset < CONTAINER_MAX + SERVICE_MAX; offset += CALL_INTERVAL_MS) {
      const recoveredAfter = await measureRecoveryMs(OUTAGE_MS + offset, maxJitter);
      worst = Math.max(worst, recoveredAfter);
    }
    expect(worst).toBeLessThanOrEqual(RECOVERY_BOUND_MS);
    // Some phase must land between attempts; a worst case at or under the
    // floor would mean the gates never delayed anything.
    expect(worst).toBeGreaterThan(CONTAINER_MIN);
  }, 60_000);

  test("recovery after a short outage happens within twice the floor interval", async () => {
    // A database that comes back seconds after boot (the reboot case where
    // Docker is started by hand shortly afterwards).
    const recoveredAfter = await measureRecoveryMs(15_000, () => 0.5);
    expect(recoveredAfter).toBeLessThanOrEqual(2 * CONTAINER_MIN);
  });
});
