/**
 * A service that is only waiting for its safe moment to restart is not
 * overdue; one that should have restarted and did not still is (mt#5830).
 * The service says what it is waiting for, and its limit, on its health body.
 * Everything is injected: no network, no git, no clock.
 */
import { describe, expect, test } from "bun:test";
import {
  createServiceRuntimeReader,
  type ServiceRuntimeTarget,
  type StalenessReading,
} from "./service-runtime";

const RUNNING = "a".repeat(40);
const HEAD = "b".repeat(40);
const POLL_MS = 30_000;
const BOUND_SECONDS = 120;
/** The bound plus the one poll the card adds to it. */
const ALLOWANCE_MS = BOUND_SECONDS * 1000 + POLL_MS;
const START = 1_800_000_000_000;
const STARTED_AT = "2026-12-22T10:00:00.000Z";
const MINUTE = 60_000;

const BEHIND: StalenessReading = { state: "behind", files: ["src/mcp/server.ts"], head: HEAD };

const TARGET: ServiceRuntimeTarget = {
  processHealthUrl: "http://127.0.0.1:1/health",
  publicHealthUrl: null,
  restartCommand: null,
  restartExpectedWithinSeconds: BOUND_SECONDS,
};

/** A card over a service that stays behind and reports whatever `report` says at each poll. */
function card() {
  const clock = { now: START };
  let body: Record<string, unknown> = {};
  const reader = createServiceRuntimeReader({
    probe: async () => ({ ok: true, statusCode: 200, body }),
    checkStaleness: async () => BEHIND,
    now: () => clock.now,
    pollIntervalMs: POLL_MS,
  });
  return {
    /** Read the card `atMs` after the first read. */
    async read(atMs: number, restartWait?: unknown, startedAt = STARTED_AT) {
      clock.now = START + atMs;
      body = { commit: RUNNING, startedAt, ...(restartWait ? { restartWait } : {}) };
      return (await reader.read(TARGET)).payload;
    },
  };
}

/** What the MCP daemon reports: it looks for new code only when a request arrives. */
const onRequest = (secondsSinceCheck: number | null) => ({
  waitsFor: "request",
  checkIntervalSeconds: 60,
  secondsSinceCheck,
});

/** What the reviewer and ops daemons report while running work holds the restart. */
const onWork = (waitedSeconds: number) => ({
  waitsFor: "running-work",
  waitedSeconds,
  maxWaitSeconds: 2080,
});

describe("a service that is only waiting", () => {
  test("an idle MCP server far past the bound is waiting for a request, not overdue", async () => {
    const service = card();
    await service.read(0, onRequest(null));
    const payload = await service.read(60 * MINUTE, onRequest(null));

    expect(payload.anomalies.restartOverdue).toBe(false);
    expect(payload.checkout?.waiting).toBe("request");
  });

  test("a check made before the checkout could be seen does not count as asked", async () => {
    const service = card();
    await service.read(0, onRequest(5));
    // Last asked an hour ago less five seconds: that was before the checkout moved.
    const payload = await service.read(60 * MINUTE, onRequest(3605));

    expect(payload.anomalies.restartOverdue).toBe(false);
    expect(payload.checkout?.waiting).toBe("request");
  });

  test("a reviewer busy past the bound is waiting for running work, not overdue", async () => {
    const service = card();
    await service.read(0, onWork(0));
    const payload = await service.read(25 * MINUTE, onWork(25 * 60));

    expect(payload.anomalies.restartOverdue).toBe(false);
    expect(payload.checkout?.waiting).toBe("running-work");
  });
});

describe("a service that should have restarted and did not", () => {
  test("one that reports no reason to wait alarms after the bound and a poll", async () => {
    const service = card();
    await service.read(0);
    expect((await service.read(ALLOWANCE_MS)).anomalies.restartOverdue).toBe(false);

    const payload = await service.read(ALLOWANCE_MS + 1);
    expect(payload.anomalies.restartOverdue).toBe(true);
    expect(payload.checkout?.waiting).toBeNull();
  });

  test("an MCP server asked after the checkout moved alarms from that request", async () => {
    const service = card();
    await service.read(0, onRequest(null));
    // A request 90s in, seen ten seconds later.
    const asked = await service.read(100_000, onRequest(10));
    expect(asked.checkout?.waiting).toBeNull();
    expect(asked.anomalies.restartOverdue).toBe(false);

    // Later requests must not keep pushing the limit out.
    expect((await service.read(90_000 + ALLOWANCE_MS, onRequest(1))).anomalies.restartOverdue).toBe(
      false
    );
    expect(
      (await service.read(90_000 + ALLOWANCE_MS + 1, onRequest(1))).anomalies.restartOverdue
    ).toBe(true);
  });

  test("a replaced MCP server has to be asked again before it can be overdue", async () => {
    const service = card();
    await service.read(0, onRequest(null));
    await service.read(100_000, onRequest(10));
    const replaced = await service.read(60 * MINUTE, onRequest(null), "2026-12-22T10:30:00.000Z");

    expect(replaced.anomalies.restartOverdue).toBe(false);
    expect(replaced.checkout?.waiting).toBe("request");
  });

  test("a service still holding past its own limit alarms after the bound", async () => {
    const service = card();
    await service.read(0, onWork(0));
    await service.read(2079_000, onWork(2079));
    const held = await service.read(2079_000 + ALLOWANCE_MS, onWork(3000));
    expect(held.anomalies.restartOverdue).toBe(false);
    expect(held.checkout?.waiting).toBeNull();

    const payload = await service.read(2079_000 + ALLOWANCE_MS + 1, onWork(3001));
    expect(payload.anomalies.restartOverdue).toBe(true);
  });

  test("work finishing starts the ordinary bound, not an immediate alarm", async () => {
    const service = card();
    await service.read(0, onWork(0));
    await service.read(25 * MINUTE, onWork(25 * 60));
    expect((await service.read(25 * MINUTE + ALLOWANCE_MS)).anomalies.restartOverdue).toBe(false);
    expect((await service.read(25 * MINUTE + ALLOWANCE_MS + 1)).anomalies.restartOverdue).toBe(
      true
    );
  });
});
