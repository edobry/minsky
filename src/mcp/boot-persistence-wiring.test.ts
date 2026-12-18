/**
 * mt#5325: the retry helper behind every boot-time persistence consumer.
 * The consumers themselves are covered in boot-persistence-consumers.test.ts.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { TsyringeContainer } from "@minsky/domain/composition/container";
import {
  getBootWiringStates,
  resetBootWiringStatesForTests,
  runWhenPersistenceLive,
  wireOnPersistence,
} from "./boot-persistence-wiring";
import { bootWithDegradedPersistence, HEALTHY, settle } from "./boot-persistence-test-fixtures";

const SITE = "wake-bridge";

afterEach(() => resetBootWiringStatesForTests());

describe("wireOnPersistence (mt#5325)", () => {
  test("a site wired at boot is attempted once and never again", async () => {
    const c = new TsyringeContainer();
    c.register("persistence" as never, () => HEALTHY as never);
    await c.initialize();

    let attempts = 0;
    const state = await wireOnPersistence(c, SITE, async () => {
      attempts += 1;
      return true;
    });

    expect(state).toBe("wired");
    expect(attempts).toBe(1);
  });

  test("an attempt that throws stays pending and is retried on the next recovery", async () => {
    const c = await bootWithDegradedPersistence();
    let attempts = 0;
    await wireOnPersistence(c, SITE, async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("boom at boot");
      return true;
    });
    expect(getBootWiringStates().get(SITE)).toBe("pending");

    c.get("persistence" as never);
    await settle();

    expect(attempts).toBe(2);
    expect(getBootWiringStates().get(SITE)).toBe("wired");
  });

  test("a recovery that lands while the boot attempt is in flight is not lost", async () => {
    const c = await bootWithDegradedPersistence();
    let attempts = 0;
    const state = await wireOnPersistence(c, SITE, async () => {
      attempts += 1;
      const p = c.get("persistence" as never) as unknown as { live: boolean };
      // Starts the container's retry, then yields long enough for it to finish
      // (and notify) while this attempt is still running.
      await settle();
      return p.live;
    });

    expect(attempts).toBe(2);
    expect(state).toBe("wired");
  });

  test("without a recovery hook the single attempt is all there is", async () => {
    const minimal = { onRecovered: undefined } as unknown as TsyringeContainer;
    const state = await wireOnPersistence(minimal, SITE, async () => false);
    expect(state).toBe("pending");
  });
});

describe("runWhenPersistenceLive (mt#5325)", () => {
  test("does not run against a degraded provider; runs once, on recovery", async () => {
    const c = await bootWithDegradedPersistence();
    const ranWith: unknown[] = [];

    // The job's own liveness read starts the container's retry, so it may
    // already have run once this resolves; what matters is that it never ran
    // against the degraded provider and runs exactly once.
    await runWhenPersistenceLive(c, "startup-transcript-ingest", async (p) => {
      ranWith.push(p);
    });

    c.get("persistence" as never);
    await settle();
    c.get("persistence" as never);
    await settle();

    expect(ranWith).toEqual([HEALTHY]);
  });
});
