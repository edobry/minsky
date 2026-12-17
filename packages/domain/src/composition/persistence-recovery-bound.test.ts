/**
 * mt#5324: how long a daemon that booted without its database takes to start
 * serving it again once the database is reachable, with no restart.
 *
 * The persistence key passes through two backoff gates in series: the
 * container's per-key gate (`retryDeferred`, driven by `get()`) and
 * `PersistenceService.getProviderWithRetry`'s own (`persistence/retry-backoff.ts`,
 * jittered). When the service gate refuses, `domain.ts`'s factory hands back
 * another degraded substitute, which the container treats as a failed attempt.
 * This test reproduces that composition with the REAL container and the REAL
 * retry-backoff functions; only the database itself is simulated.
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
  canAttempt,
  initialRetryBackoffState,
  recordAttemptStart,
  resetBackoff,
  widenBackoff,
} from "../persistence/retry-backoff";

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
const HEALTHY = "healthy-provider";
const T0 = new Date("2026-12-17T00:00:00Z").getTime();

function makeSubstitute(): { degradedSubstitute: boolean; noteRetryAttempt(): void } {
  return { degradedSubstitute: true, noteRetryAttempt() {} };
}

/**
 * Let the container's fire-and-forget retry settle. The factory here is
 * synchronous and nothing in the retry path uses a timer, so draining the
 * microtask queue is enough — and cheap enough to run once per simulated
 * second across a fifteen-minute outage.
 */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

/**
 * Boot with the database down, keep calling once per second, bring the
 * database up at `T0 + upAtMs`, and return how long after that the container
 * first serves the healthy provider.
 */
async function measureRecoveryMs(upAtMs: number, jitter: () => number): Promise<number> {
  setSystemTime(new Date(T0));
  const serviceGate = initialRetryBackoffState();
  let attempted = false;
  let simulatedNowMs = T0;
  const c = new TsyringeContainer();
  c.register("persistence" as never, () => {
    // Mirrors getProviderWithRetry: the very first call always attempts;
    // later calls attempt only when the service's own backoff allows.
    if (attempted && !canAttempt(serviceGate, simulatedNowMs)) return makeSubstitute() as never;
    attempted = true;
    recordAttemptStart(serviceGate, simulatedNowMs);
    if (simulatedNowMs - T0 >= upAtMs) {
      resetBackoff(serviceGate);
      return HEALTHY as never;
    }
    widenBackoff(serviceGate, jitter);
    return makeSubstitute() as never;
  });
  await c.initialize();

  for (let t = 0; t <= upAtMs + 10 * 60_000; t += CALL_INTERVAL_MS) {
    simulatedNowMs = T0 + t;
    // The container reads the real clock, so it is moved too.
    setSystemTime(new Date(simulatedNowMs));
    const value = c.get("persistence" as never) as unknown;
    if (value === HEALTHY) {
      // Serving the healthy provider before the database is up would mean the
      // simulated clock is not driving the gates, and every bound below would
      // pass without measuring anything.
      if (t < upAtMs) throw new Error(`served healthy at ${t}ms, before the database came up`);
      return t - upAtMs;
    }
    await settle();
  }
  throw new Error("persistence never recovered within ten minutes of the database returning");
}

describe("persistence recovery bound after a boot-time outage (mt#5324)", () => {
  afterEach(() => {
    setSystemTime();
  });

  test("the container and retry-backoff schedules stay identical", () => {
    // container.ts re-exports retry-backoff.ts's constants; this fails if it
    // ever declares its own copies again and they drift.
    expect(CONTAINER_MIN).toBe(SERVICE_MIN);
    expect(CONTAINER_MAX).toBe(SERVICE_MAX);
  });

  test("worst-case recovery stays within one minute after a long outage", async () => {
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
    // Some phase must land between attempts; a worst case of zero would mean
    // the gates never delayed anything.
    expect(worst).toBeGreaterThan(CONTAINER_MIN);
  });

  test("recovery after a short outage happens within the floor interval", async () => {
    // A database that comes back seconds after boot (the reboot case where
    // Docker is started by hand shortly afterwards).
    const recoveredAfter = await measureRecoveryMs(15_000, () => 0.5);
    expect(recoveredAfter).toBeLessThanOrEqual(2 * CONTAINER_MIN);
  });
});
