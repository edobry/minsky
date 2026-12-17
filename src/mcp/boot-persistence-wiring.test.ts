/**
 * mt#5325: daemon wiring that reads persistence once at boot is re-attempted
 * when the container reports `persistence` recovered.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { TsyringeContainer } from "@minsky/domain/composition/container";
import {
  getBootWiringStates,
  resetBootWiringStatesForTests,
  wireOnPersistence,
} from "./boot-persistence-wiring";

const HEALTHY = { live: true };

/** A degraded stand-in for the persistence provider, as `initialize()` sees it. */
function degradedPersistence(): {
  degradedSubstitute: boolean;
  live: boolean;
  noteRetryAttempt(at: Date, error: string): void;
} {
  return { degradedSubstitute: true, live: false, noteRetryAttempt: () => {} };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

/** Container whose persistence is degraded at boot and healthy on the first retry. */
async function bootWithDegradedPersistence(): Promise<TsyringeContainer> {
  const c = new TsyringeContainer();
  let calls = 0;
  c.register("persistence" as never, () => {
    calls += 1;
    return (calls === 1 ? degradedPersistence() : HEALTHY) as never;
  });
  await c.initialize();
  return c;
}

/** The shape of each start-command site: read persistence, install only if it is live. */
function siteAttempt(
  c: TsyringeContainer,
  installed: Set<string>,
  name: string,
  sawDegraded?: Set<string>
) {
  return async () => {
    const p = c.get("persistence" as never) as unknown as { live: boolean };
    if (!p.live) {
      sawDegraded?.add(name);
      return false;
    }
    installed.add(name);
    return true;
  };
}

const BUNDLE_SITE = "instructions-bundle";
const SITES = ["memory-enrichment", "wake-bridge", "oauth-provider"];

afterEach(() => resetBootWiringStatesForTests());

describe("wireOnPersistence (mt#5325)", () => {
  test("sites left pending by a boot-time outage are wired after recovery, without a restart", async () => {
    const c = await bootWithDegradedPersistence();
    const installed = new Set<string>();
    const sawDegraded = new Set<string>();

    // Started together, as start-command does (fire-and-forget at boot): each
    // first attempt sees the degraded provider.
    await Promise.all([
      ...SITES.map((name) =>
        wireOnPersistence(c, name, siteAttempt(c, installed, name, sawDegraded))
      ),
      // The bundle site skips its first attempt: start-command already made it.
      wireOnPersistence(c, BUNDLE_SITE, siteAttempt(c, installed, BUNDLE_SITE), {
        attemptNow: false,
      }),
    ]);
    // Every boot attempt met the outage; the first one's read also started
    // the container's retry, so recovery may land while the others are in
    // flight — the case a subscribe-after-attempt ordering lost.
    expect([...sawDegraded].sort()).toEqual([...SITES].sort());

    c.get("persistence" as never); // a DB-backed call; the container retries and recovers
    await settle();

    expect([...installed].sort()).toEqual([...SITES, BUNDLE_SITE].sort());
    for (const state of getBootWiringStates().values()) expect(state).toBe("wired");
  });

  test("a site wired at boot is not attempted again", async () => {
    const c = new TsyringeContainer();
    c.register("persistence" as never, () => HEALTHY as never);
    await c.initialize();

    let attempts = 0;
    const state = await wireOnPersistence(c, "memory-enrichment", async () => {
      attempts += 1;
      return true;
    });

    expect(state).toBe("wired");
    expect(attempts).toBe(1);
  });

  test("an attempt that throws stays pending and is retried on the next recovery", async () => {
    const c = await bootWithDegradedPersistence();
    let attempts = 0;
    await wireOnPersistence(c, "wake-bridge", async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("boom at boot");
      return true;
    });
    expect(getBootWiringStates().get("wake-bridge")).toBe("pending");

    c.get("persistence" as never);
    await settle();

    expect(attempts).toBe(2);
    expect(getBootWiringStates().get("wake-bridge")).toBe("wired");
  });

  test("without a recovery hook the single attempt is all there is", async () => {
    const minimal = { onRecovered: undefined } as unknown as TsyringeContainer;
    const state = await wireOnPersistence(minimal, "oauth-provider", async () => false);
    expect(state).toBe("pending");
  });
});
