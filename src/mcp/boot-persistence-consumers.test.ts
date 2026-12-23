/**
 * mt#5325: the daemon's boot-time persistence consumers, wired in the order
 * `start-command.ts` wires them, against a real container whose persistence
 * is down at boot. Each builder reads the container's persistence and produces
 * its service only once it is live, as the real builders do.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { OAuthIdentityProvider } from "@minsky/domain/oauth/types";
import {
  attachBundleServer,
  type BootConsumerServer,
  type InstructionsBundleHolder,
  type OAuthProviderRef,
  wireInstructionsBundle,
  wireMemoryEnrichment,
  wireOAuthProvider,
  wireWakeBridge,
} from "./boot-persistence-consumers";
import { resetBootWiringStatesForTests, runWhenPersistenceLive } from "./boot-persistence-wiring";
import {
  bootWithDegradedPersistence,
  persistenceIsLive,
  settle,
} from "./boot-persistence-test-fixtures";

const MEMORY = { kind: "memory-service" };
const WAKE = { service: { kind: "wake-service" }, resolver: { kind: "wake-resolver" } };
const OAUTH = { kind: "oauth-provider" } as unknown as OAuthIdentityProvider;
const BUNDLE = "## Memory bundle";
const STARTUP_JOBS = [
  "startup-embedding-sweep",
  "startup-transcript-ingest",
  "disconnect-event-sweep",
];

type RecordingServer = BootConsumerServer & {
  memory: unknown[];
  wake: unknown[][];
  bundles: string[];
};

/** Records what the wiring installed, through the same setters MinskyMCPServer exposes. */
function recordingServer(): RecordingServer {
  const server = {
    memory: [] as unknown[],
    wake: [] as unknown[][],
    bundles: [] as string[],
    setMemoryService(s: unknown) {
      server.memory.push(s);
    },
    setWakeService(s: unknown, r: unknown) {
      server.wake.push([s, r]);
    },
    setInstructionsBundle(b: string) {
      server.bundles.push(b);
    },
  };
  return server as unknown as RecordingServer;
}

afterEach(() => resetBootWiringStatesForTests());

describe("daemon boot-time persistence consumers (mt#5325)", () => {
  test("every consumer is live after the database recovers, with no restart", async () => {
    const c = await bootWithDegradedPersistence();
    const live =
      <T>(value: T) =>
      async () =>
        persistenceIsLive(c) ? value : null;

    // 1. Bundle, composed before the server exists.
    const holder: InstructionsBundleHolder = {};
    const bundleSaw: boolean[] = [];
    await wireInstructionsBundle(
      c,
      async () => {
        bundleSaw.push(persistenceIsLive(c));
        return persistenceIsLive(c) ? BUNDLE : null;
      },
      holder
    );
    // The first composition met the outage (its read is what starts the
    // container's retry, so the recovery attempt may already have run).
    expect(bundleSaw[0]).toBe(false);

    // 2. Server constructed (with no bundle), then attached.
    const server = recordingServer();
    attachBundleServer(holder, server);

    // 3. Memory + wake (fire-and-forget at boot), OAuth, startup jobs.
    void wireMemoryEnrichment(c, server, live(MEMORY) as never);
    void wireWakeBridge(c, server, live(WAKE) as never);
    const oauthRef: OAuthProviderRef = { current: undefined };
    await wireOAuthProvider(c, oauthRef, async () => (persistenceIsLive(c) ? OAUTH : undefined));
    const jobRuns: string[] = [];
    for (const name of STARTUP_JOBS) {
      void runWhenPersistenceLive(c, name, async () => {
        jobRuns.push(name);
      });
    }
    await settle();

    // The boot reads above already started the container's retry, so some
    // consumers may be live by now. Recovery is then completed by a DB-backed
    // call, as in the daemon.
    c.get("persistence" as never);
    await settle();

    expect(server.bundles).toEqual([BUNDLE]);
    expect(server.memory).toEqual([MEMORY]);
    expect(server.wake).toEqual([[WAKE.service, WAKE.resolver]]);
    expect(oauthRef.current).toBe(OAUTH);
    expect(jobRuns.sort()).toEqual([...STARTUP_JOBS].sort());
  });

  test("a bundle composed before the server is attached is installed on attach", async () => {
    const c = await bootWithDegradedPersistence();
    const holder: InstructionsBundleHolder = {};
    await wireInstructionsBundle(c, async () => (persistenceIsLive(c) ? BUNDLE : null), holder);

    c.get("persistence" as never);
    await settle();
    expect(holder.bundle).toBe(BUNDLE);

    const server = recordingServer();
    attachBundleServer(holder, server);
    expect(server.bundles).toEqual([BUNDLE]);
  });

  test("consumers wired at a healthy boot are installed once", async () => {
    const c = await bootWithDegradedPersistence();
    c.get("persistence" as never);
    await settle();
    expect(persistenceIsLive(c)).toBe(true);

    const server = recordingServer();
    await wireMemoryEnrichment(c, server, async () => MEMORY as never);
    c.get("persistence" as never);
    await settle();

    expect(server.memory).toEqual([MEMORY]);
  });
});
