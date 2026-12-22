/**
 * Tests for the runtime facts both service status cards share (mt#5483):
 * process versus public reachability, the self-reported commit and start time,
 * the behind-the-checkout clock against the declared restart bound, and schema
 * state. Everything is injected: no network, no git, no clock.
 */
import { describe, expect, test } from "bun:test";
import {
  createServiceRuntimeReader,
  type EndpointProbe,
  type ServiceRuntimeDeps,
  type ServiceRuntimeTarget,
  type StalenessReading,
} from "./service-runtime";

const PROCESS_URL = "http://127.0.0.1:3000/health";
const PUBLIC_URL = "https://reviewer.example.ts.net/health";
const RUNNING = "d3d368d81c11b0c25a9b71e8215428574ce24d3f";
const HEAD = "1057e11bff4e18b224f2d272c9e8e0daaf2b189e";
const POLL_MS = 30_000;
const BOUND_SECONDS = 120;
const START = 1_800_000_000_000;

const TWO_ENDPOINTS: ServiceRuntimeTarget = {
  processHealthUrl: PROCESS_URL,
  publicHealthUrl: PUBLIC_URL,
  restartCommand: "the tray menu's Reviewer daemon → Restart",
  restartExpectedWithinSeconds: BOUND_SECONDS,
};
const ONE_ENDPOINT: ServiceRuntimeTarget = { ...TWO_ENDPOINTS, publicHealthUrl: null };

const HEALTHY_BODY = { status: "ok", commit: RUNNING, startedAt: "2026-12-19T23:26:03.419Z" };
const UP: EndpointProbe = { ok: true, statusCode: 200, body: HEALTHY_BODY };
const DOWN: EndpointProbe = { ok: false, statusCode: null };
const BEHIND: StalenessReading = { state: "behind", files: ["src/mcp/server.ts"], head: HEAD };
const CURRENT: StalenessReading = { state: "current", head: RUNNING };

function reader(over: Partial<ServiceRuntimeDeps> & { clock?: { now: number } } = {}) {
  const clock = over.clock ?? { now: START };
  const probed: string[] = [];
  const deps: ServiceRuntimeDeps = {
    probe: async () => UP,
    checkStaleness: async () => CURRENT,
    now: () => clock.now,
    pollIntervalMs: POLL_MS,
    ...over,
  };
  const wrapped: ServiceRuntimeDeps = {
    ...deps,
    probe: async (url) => {
      probed.push(url);
      return deps.probe(url);
    },
  };
  return { runtime: createServiceRuntimeReader(wrapped), clock, probed };
}

describe("reachability", () => {
  test("loopback 200 and public failing: the payload tells the two apart", async () => {
    const { runtime } = reader({
      probe: async (url) => (url === PUBLIC_URL ? { ok: false, statusCode: 502 } : UP),
    });
    const { payload } = await runtime.read(TWO_ENDPOINTS);

    expect(payload.reachability.process).toEqual({ url: PROCESS_URL, ok: true, statusCode: 200 });
    expect(payload.reachability.public).toEqual({ url: PUBLIC_URL, ok: false, statusCode: 502 });
    expect(payload.anomalies.publicUnreachable).toBe(true);
    // The process answered, so its self-reported facts still render.
    expect(payload.runningCommit).toBe(RUNNING);
  });

  test("process down is not reported as a public-URL fault", async () => {
    const { runtime } = reader({ probe: async () => DOWN });
    const { payload } = await runtime.read(TWO_ENDPOINTS);

    expect(payload.reachability.process.ok).toBe(false);
    expect(payload.anomalies.publicUnreachable).toBe(false);
    expect(payload.runningCommit).toBeNull();
    expect(payload.checkout).toBeNull();
  });

  test("a service whose public entry point is the process endpoint is probed once and has one row", async () => {
    const { runtime, probed } = reader();
    const { payload } = await runtime.read(ONE_ENDPOINT);

    expect(probed).toEqual([PROCESS_URL]);
    expect(payload.reachability.public).toBeNull();
    expect(payload.anomalies.publicUnreachable).toBe(false);
  });

  test("only the public URL answers (a cockpit on another machine): its body supplies the facts", async () => {
    const { runtime } = reader({ probe: async (url) => (url === PUBLIC_URL ? UP : DOWN) });
    const { payload } = await runtime.read(TWO_ENDPOINTS);

    expect(payload.reachability.process.ok).toBe(false);
    expect(payload.runningCommit).toBe(RUNNING);
    expect(payload.startedAt).toBe(HEALTHY_BODY.startedAt);
  });

  test("a probe seam that rejects reads as unreachable instead of failing the read", async () => {
    const { runtime } = reader({
      probe: async () => {
        throw new Error("boom");
      },
    });
    const { payload } = await runtime.read(ONE_ENDPOINT);
    expect(payload.reachability.process).toEqual({ url: PROCESS_URL, ok: false, statusCode: null });
  });
});

describe("behind the checkout", () => {
  test("current: a checkout row with no clock and no anomaly", async () => {
    const { runtime } = reader();
    const { payload } = await runtime.read(ONE_ENDPOINT);

    expect(payload.checkout).toEqual({
      state: "current",
      head: RUNNING,
      behindForMs: null,
      waiting: null,
      restartExpectedWithinSeconds: BOUND_SECONDS,
      restartCommand: TWO_ENDPOINTS.restartCommand,
    });
    expect(payload.anomalies.restartOverdue).toBe(false);
  });

  test("behind: the anomaly fires only after the declared bound plus one poll has elapsed", async () => {
    const { runtime, clock } = reader({ checkStaleness: async () => BEHIND });

    const first = (await runtime.read(ONE_ENDPOINT)).payload;
    expect(first.checkout?.state).toBe("behind");
    expect(first.checkout?.behindForMs).toBe(0);
    expect(first.anomalies.restartOverdue).toBe(false);

    // Exactly at bound + poll: still inside the allowance.
    clock.now = START + BOUND_SECONDS * 1000 + POLL_MS;
    expect((await runtime.read(ONE_ENDPOINT)).payload.anomalies.restartOverdue).toBe(false);

    clock.now += 1;
    const overdue = (await runtime.read(ONE_ENDPOINT)).payload;
    expect(overdue.anomalies.restartOverdue).toBe(true);
    expect(overdue.checkout?.behindForMs).toBe(BOUND_SECONDS * 1000 + POLL_MS + 1);
    expect(overdue.checkout?.restartCommand).toBe(TWO_ENDPOINTS.restartCommand);
  });

  test("catching up clears the clock, so a later lapse starts counting again", async () => {
    let staleness: StalenessReading = BEHIND;
    const { runtime, clock } = reader({ checkStaleness: async () => staleness });

    await runtime.read(ONE_ENDPOINT);
    clock.now = START + 10 * 60_000;
    expect((await runtime.read(ONE_ENDPOINT)).payload.anomalies.restartOverdue).toBe(true);

    staleness = CURRENT;
    expect((await runtime.read(ONE_ENDPOINT)).payload.anomalies.restartOverdue).toBe(false);

    staleness = BEHIND;
    const again = (await runtime.read(ONE_ENDPOINT)).payload;
    expect(again.checkout?.behindForMs).toBe(0);
    expect(again.anomalies.restartOverdue).toBe(false);
  });

  test("a slow earlier read that finishes last does not put back a clock a later read cleared", async () => {
    // The first read's comparison is held open; the second, asked for while
    // the first is still out, sees the restarted service as current.
    let releaseFirst: (reading: StalenessReading) => void = () => {};
    const firstComparison = new Promise<StalenessReading>((resolve) => {
      releaseFirst = resolve;
    });
    let asked = 0;
    const { runtime, clock } = reader({
      checkStaleness: async () => {
        asked += 1;
        if (asked === 1) return firstComparison;
        return asked === 2 ? CURRENT : BEHIND;
      },
    });

    const first = runtime.read(ONE_ENDPOINT);
    clock.now = START + POLL_MS;
    const second = runtime.read(ONE_ENDPOINT);
    releaseFirst(BEHIND);
    const [firstReading, secondReading] = await Promise.all([first, second]);

    // Applied in the order asked: behind, then current.
    expect(firstReading.payload.checkout?.state).toBe("behind");
    expect(secondReading.payload.checkout?.state).toBe("current");

    // A later lapse counts from when IT was first seen, not from before the recovery.
    clock.now = START + 10 * POLL_MS;
    const third = await runtime.read(ONE_ENDPOINT);
    expect(third.payload.checkout?.behindForMs).toBe(0);
    expect(third.payload.anomalies.restartOverdue).toBe(false);
  });

  test("a read that fails does not block the reads queued behind it", async () => {
    let calls = 0;
    const { runtime } = reader({
      now: () => {
        calls += 1;
        if (calls === 1) throw new Error("clock unavailable");
        return START;
      },
    });
    await expect(runtime.read(ONE_ENDPOINT)).rejects.toThrow("clock unavailable");
    expect((await runtime.read(ONE_ENDPOINT)).payload.reachability.process.ok).toBe(true);
  });

  test("a service that declares no restart bound shows behind and never the anomaly", async () => {
    const { runtime, clock } = reader({ checkStaleness: async () => BEHIND });
    const target = { ...ONE_ENDPOINT, restartExpectedWithinSeconds: null };

    await runtime.read(target);
    clock.now = START + 24 * 60 * 60_000;
    const { payload } = await runtime.read(target);
    expect(payload.checkout?.state).toBe("behind");
    expect(payload.anomalies.restartOverdue).toBe(false);
  });

  test("a comparison that cannot be made renders no checkout row and no anomaly", async () => {
    const unknown = reader({
      checkStaleness: async () => ({ state: "unknown", reason: "no git", head: null }),
    });
    expect((await unknown.runtime.read(ONE_ENDPOINT)).payload.checkout).toBeNull();

    const throwing = reader({
      checkStaleness: async () => {
        throw new Error("boom");
      },
    });
    const { payload } = await throwing.runtime.read(ONE_ENDPOINT);
    expect(payload.checkout).toBeNull();
    expect(payload.anomalies.restartOverdue).toBe(false);

    const unwired = reader({ checkStaleness: undefined });
    expect((await unwired.runtime.read(ONE_ENDPOINT)).payload.checkout).toBeNull();
  });
});

describe("schema state", () => {
  const withSchema = (schema: unknown): EndpointProbe => ({
    ok: true,
    statusCode: 200,
    body: { ...HEALTHY_BODY, schema },
  });

  test("a service that reports no schema has no row and no anomaly", async () => {
    const { payload } = await reader().runtime.read(ONE_ENDPOINT);
    expect(payload.schema).toBeNull();
    expect(payload.anomalies.schemaNotCurrent).toBe(false);
  });

  test("current is a row and not an anomaly", async () => {
    const { runtime } = reader({ probe: async () => withSchema({ state: "current" }) });
    const { payload } = await runtime.read(ONE_ENDPOINT);
    expect(payload.schema).toEqual({ state: "current" });
    expect(payload.anomalies.schemaNotCurrent).toBe(false);
  });

  test("behind is an anomaly at once and carries the apply command the service names", async () => {
    const { runtime } = reader({
      probe: async () =>
        withSchema({
          state: "behind",
          pendingTags: ["0123_x"],
          apply: "minsky persistence migrate --execute",
        }),
    });
    const { payload } = await runtime.read(ONE_ENDPOINT);
    expect(payload.schema).toEqual({
      state: "behind",
      pendingTags: ["0123_x"],
      apply: "minsky persistence migrate --execute",
    });
    expect(payload.anomalies.schemaNotCurrent).toBe(true);
  });

  test("unknown counts only once it has lasted a poll interval (a fresh instance has not read its ledger yet)", async () => {
    const { runtime, clock } = reader({
      probe: async () => withSchema({ state: "unknown", reason: "first read pending" }),
    });
    expect((await runtime.read(ONE_ENDPOINT)).payload.anomalies.schemaNotCurrent).toBe(false);
    clock.now = START + POLL_MS;
    expect((await runtime.read(ONE_ENDPOINT)).payload.anomalies.schemaNotCurrent).toBe(true);
  });

  test("a replacement process gets its own grace period", async () => {
    const unknownFrom = (startedAt: string): EndpointProbe => ({
      ok: true,
      statusCode: 200,
      body: {
        ...HEALTHY_BODY,
        startedAt,
        schema: { state: "unknown", reason: "first read pending" },
      },
    });
    let current = unknownFrom("2026-12-19T23:26:03.419Z");
    const { runtime, clock } = reader({ probe: async () => current });

    expect((await runtime.read(ONE_ENDPOINT)).payload.anomalies.schemaNotCurrent).toBe(false);

    // The instance restarted between polls; its first answer is unknown too.
    current = unknownFrom("2026-12-19T23:26:40.000Z");
    clock.now = START + POLL_MS;
    expect((await runtime.read(ONE_ENDPOINT)).payload.anomalies.schemaNotCurrent).toBe(false);

    // Still unknown a poll later, from the same instance: now it counts.
    clock.now = START + 2 * POLL_MS;
    expect((await runtime.read(ONE_ENDPOINT)).payload.anomalies.schemaNotCurrent).toBe(true);
  });
});
