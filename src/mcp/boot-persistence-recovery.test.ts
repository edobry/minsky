/**
 * mt#5325: every boot-time persistence consumer start-command wires, through
 * the same wiring functions it calls, against a database that stays down until
 * every site has made its boot attempt and the container has retried and
 * failed. Builders and jobs check the provider they read, as the real ones do.
 */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import type { OAuthIdentityProvider } from "@minsky/domain/oauth/types";
import {
  attachBundleServer,
  type BootConsumerServer,
  type InstructionsBundleHolder,
  type OAuthProviderRef,
  type SchedulerHolder,
  wireDispatchTrackerOnRecovery,
  wireInstructionsBundle,
  wireKnowledgeScheduler,
  wireMemoryEnrichment,
  wireOAuthProvider,
  wireWakeBridge,
} from "./boot-persistence-consumers";
import {
  getBootWiringStates,
  resetBootWiringStatesForTests,
  runWhenPersistenceLive,
} from "./boot-persistence-wiring";
import { bootWithOutage, persistenceIsLive, settle } from "./boot-persistence-test-fixtures";

const MEMORY = { kind: "memory-service" };
const WAKE = { service: { kind: "wake-service" }, resolver: { kind: "wake-resolver" } };
const OAUTH = { kind: "oauth-provider" } as unknown as OAuthIdentityProvider;
const BUNDLE = "## Memory bundle";
const STARTUP_JOBS = [
  "startup-embedding-sweep",
  "startup-transcript-ingest",
  "disconnect-event-sweep",
];

interface FakeScheduler {
  stop(): Promise<void>;
}

/** Records what the wiring installed through the MinskyMCPServer setters. */
function recordingServer() {
  const installed = { memory: [] as unknown[], wake: [] as unknown[][], bundles: [] as string[] };
  const server = {
    setMemoryService(s: unknown) {
      installed.memory.push(s);
    },
    setWakeService(s: unknown, r: unknown) {
      installed.wake.push([s, r]);
    },
    setInstructionsBundle(b: string) {
      installed.bundles.push(b);
    },
  };
  return { server: server as unknown as BootConsumerServer, installed };
}

afterEach(() => {
  resetBootWiringStatesForTests();
  setSystemTime();
});

describe("boot-time persistence consumers across a sustained outage (mt#5325)", () => {
  test("every site makes its boot attempt during the outage and is live after recovery", async () => {
    const boot = await bootWithOutage();
    const c = boot.container;
    const attempts = new Map<string, number>();
    const tried = (site: string) => attempts.set(site, (attempts.get(site) ?? 0) + 1);
    const whenLive =
      <T>(site: string, value: T) =>
      async () => {
        tried(site);
        return persistenceIsLive(c) ? value : null;
      };

    // In start-command's order.
    const holder: InstructionsBundleHolder = {};
    await wireInstructionsBundle(c, whenLive("bundle", BUNDLE), holder);
    const { server, installed } = recordingServer();
    attachBundleServer(holder, server);
    void wireMemoryEnrichment(c, server, whenLive("memory", MEMORY) as never);
    void wireWakeBridge(c, server, whenLive("wake", WAKE) as never);

    let trackerWired = false;
    let trackerReads = 0;
    wireDispatchTrackerOnRecovery(
      c,
      () => {
        trackerReads += 1;
        return trackerWired;
      },
      async () => {
        tried("tracker");
        trackerWired = persistenceIsLive(c);
        return trackerWired;
      }
    );

    const oauthRef: OAuthProviderRef = { current: undefined };
    await wireOAuthProvider(
      c,
      oauthRef,
      async () => (await whenLive("oauth", OAUTH)()) ?? undefined
    );

    const jobRuns: string[] = [];
    for (const name of STARTUP_JOBS) {
      void runWhenPersistenceLive(c, name, async () => {
        jobRuns.push(name);
      });
    }
    const schedulerHolder: SchedulerHolder<FakeScheduler> = { current: null, closed: false };
    const scheduler: FakeScheduler = { stop: async () => {} };
    let schedulerStarts = 0;
    void wireKnowledgeScheduler(
      c,
      schedulerHolder,
      async () => {
        tried("scheduler");
        return scheduler;
      },
      () => {
        schedulerStarts += 1;
        return true;
      }
    );
    await settle();

    // The outage outlasts the boot attempts and two container retries.
    await boot.retryNow();
    await boot.retryNow();
    for (const site of ["bundle", "memory", "wake", "oauth"]) {
      expect(attempts.get(site) ?? 0).toBeGreaterThanOrEqual(1);
    }
    expect(installed.bundles).toEqual([]);
    expect(installed.memory).toEqual([]);
    expect(installed.wake).toEqual([]);
    expect(oauthRef.current).toBeUndefined();
    expect(jobRuns).toEqual([]);
    expect(schedulerHolder.current).toBeNull();
    expect(trackerWired).toBe(false);
    expect([...getBootWiringStates().values()].every((s) => s === "pending")).toBe(true);

    boot.recover();
    await boot.retryNow();

    expect(installed.bundles).toEqual([BUNDLE]);
    expect(installed.memory).toEqual([MEMORY]);
    expect(installed.wake).toEqual([[WAKE.service, WAKE.resolver]]);
    expect(oauthRef.current).toBe(OAUTH);
    expect(jobRuns.sort()).toEqual([...STARTUP_JOBS].sort());
    expect(schedulerHolder.current).toBe(scheduler);
    expect(attempts.get("scheduler")).toBe(1);
    expect(schedulerStarts).toBe(1);
    // Wired by the recovery notification itself, not by a later tracker read.
    expect(trackerWired).toBe(true);
    expect(trackerReads).toBe(1);
    expect([...getBootWiringStates().values()].every((s) => s === "wired")).toBe(true);
  });

  test("a startup job waits until the container has rebuilt its dependents", async () => {
    const boot = await bootWithOutage();
    const c = boot.container;
    boot.recover();
    const release = boot.holdRebuild();
    await boot.retryNow();
    // Persistence is live; taskService is still being rebuilt.
    expect(persistenceIsLive(c)).toBe(true);
    expect(c.isRecovering("persistence")).toBe(true);

    const sawTaskService: boolean[] = [];
    void runWhenPersistenceLive(c, "startup-embedding-sweep", async () => {
      sawTaskService.push(boot.taskService().builtAgainstLive);
    });
    await settle();
    expect(sawTaskService).toEqual([]);

    release();
    await settle();
    expect(c.isRecovering("persistence")).toBe(false);
    expect(sawTaskService).toEqual([true]);
  });

  test("a recovery after shutdown began does not build or start the scheduler", async () => {
    const boot = await bootWithOutage();
    const holder: SchedulerHolder<FakeScheduler> = { current: null, closed: false };
    let builds = 0;
    let starts = 0;
    void wireKnowledgeScheduler(
      boot.container,
      holder,
      async () => {
        builds += 1;
        return { stop: async () => {} };
      },
      () => {
        starts += 1;
        return true;
      }
    );
    await settle();
    holder.closed = true;

    boot.recover();
    await boot.retryNow();
    expect(builds).toBe(0);
    expect(starts).toBe(0);
    expect(holder.current).toBeNull();
  });

  test("a shutdown that begins while the scheduler is being built leaves it unstarted", async () => {
    const boot = await bootWithOutage();
    const holder: SchedulerHolder<FakeScheduler> = { current: null, closed: false };
    let releaseBuild: () => void = () => {};
    const buildBlocked = new Promise<void>((resolve) => {
      releaseBuild = resolve;
    });
    let buildEntered = false;
    let starts = 0;
    void wireKnowledgeScheduler(
      boot.container,
      holder,
      async () => {
        buildEntered = true;
        await buildBlocked;
        return { stop: async () => {} };
      },
      () => {
        starts += 1;
        return true;
      }
    );
    await settle();
    expect(buildEntered).toBe(false);

    boot.recover();
    await boot.retryNow();
    expect(buildEntered).toBe(true);

    // Shutdown runs its stop step now, with nothing to stop yet.
    holder.closed = true;
    expect(holder.current).toBeNull();

    releaseBuild();
    await settle();
    expect(starts).toBe(0);
    expect(holder.current).toBeNull();
  });

  for (const mode of ["throw", "reject"]) {
    test(`the recovery waiter reports a listener failure (${mode})`, async () => {
      const boot = await bootWithOutage();
      const failure = new Error("listener failed");
      boot.container.onRecovered("persistence", () => {
        if (mode === "throw") throw failure;
        return Promise.reject(failure);
      });
      const release = boot.holdRebuild();
      boot.recover();
      await boot.retryNow();
      release();
      await expect(boot.container.waitForRecoveryListeners()).rejects.toBe(failure);
    });
  }

  for (const elapsedMs of [0, 5, 50]) {
    test(`a retry runs when the boot-time read comes ${elapsedMs} ms after the fixture started (mt#5770)`, async () => {
      const startMs = Date.parse("2026-01-01T00:00:00.000Z");
      setSystemTime(new Date(startMs));
      const boot = await bootWithOutage();
      // The boot-time read is itself a retry attempt, and its failure widens the delay to
      // the 20 s cap; a clock step measured only from fixture start lands inside that window
      // whenever the read came more than 1 ms later.
      setSystemTime(new Date(startMs + elapsedMs));
      const holder: SchedulerHolder<FakeScheduler> = { current: null, closed: false };
      let builds = 0;
      expect(
        await wireKnowledgeScheduler(
          boot.container,
          holder,
          async () => {
            builds += 1;
            return { stop: async () => {} };
          },
          () => true
        )
      ).toBe("pending");
      const release = boot.holdRebuild();
      try {
        boot.recover();
        // Throws if the retry was skipped and no rebuild started.
        await boot.retryNow();
        expect(boot.container.isRecovering("persistence")).toBe(true);
        expect(builds).toBe(0);
      } finally {
        release();
      }
      await boot.container.waitForRecoveryListeners();
      expect(boot.container.isRecovering("persistence")).toBe(false);
      expect(builds).toBe(1);
      expect(holder.current).not.toBeNull();
    });
  }

  test("a scheduler that fails to start is not published and is recorded as failed", async () => {
    const boot = await bootWithOutage();
    const holder: SchedulerHolder<FakeScheduler> = { current: null, closed: false };
    let starts = 0;
    const wiring = wireKnowledgeScheduler(
      boot.container,
      holder,
      async () => ({ stop: async () => {} }),
      () => {
        starts += 1;
        return false;
      }
    );
    // The boot attempt completes independently of the later recovery (mt#5735).
    expect(await wiring).toBe("pending");
    const release = boot.holdRebuild();
    boot.recover();
    await boot.retryNow();
    expect(starts).toBe(0);
    expect(boot.container.isRecovering("persistence")).toBe(true);
    expect(getBootWiringStates().get("knowledge-scheduler")).toBe("pending");
    release();
    await boot.container.waitForRecoveryListeners();
    expect(boot.container.isRecovering("persistence")).toBe(false);
    expect(starts).toBe(1);
    expect(holder.current).toBeNull();
    expect(getBootWiringStates().get("knowledge-scheduler")).toBe("failed");
  });
});
