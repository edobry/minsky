/**
 * mt#5355: `/health` reports boot wiring sites that are not live.
 *
 * Each test drives the real wiring helper and renders its issues through the
 * same builder the route calls, so the payload and the state it reports cannot
 * drift apart.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { PersistenceHealthStatus } from "@minsky/domain/persistence/health";
import { TsyringeContainer } from "@minsky/domain/composition/container";
import {
  KnowledgeSyncScheduler,
  type SchedulerSource,
} from "@minsky/domain/knowledge/ingestion/scheduler";
import type { SyncRunnerDeps } from "@minsky/domain/knowledge/ingestion/sync-runner";
import { startScheduler } from "../commands/mcp/scheduler-wiring";
import { wireKnowledgeScheduler } from "./boot-persistence-consumers";
import {
  getBootWiringIssues,
  resetBootWiringStatesForTests,
  wireOnPersistence,
} from "./boot-persistence-wiring";
import { bootWithDegradedPersistence, HEALTHY } from "./boot-persistence-test-fixtures";
import { buildMcpHealthResponse } from "./health-payload";

const SCHEDULER = "knowledge-scheduler";
const NOW = "2026-12-17T00:00:00.000Z";
const CONNECTED: PersistenceHealthStatus = { healthy: true, mode: "connected" };

afterEach(() => resetBootWiringStatesForTests());

function healthBody(): Record<string, unknown> {
  return buildMcpHealthResponse(
    CONNECTED,
    NOW,
    undefined,
    undefined,
    undefined,
    getBootWiringIssues()
  ).body as unknown as Record<string, unknown>;
}

describe("MCP /health boot wiring (mt#5355)", () => {
  test("a scheduler whose start fails is reported as failed, with its reason", async () => {
    const c = new TsyringeContainer();
    c.register("persistence" as never, () => HEALTHY as never);
    await c.initialize();

    // The real scheduler site: it builds the scheduler, calls `start`, and
    // derives the failure outcome itself when `start` reports failure.
    const holder = { current: null as { stop(): Promise<void> } | null, closed: false };
    const state = await wireKnowledgeScheduler(
      c,
      holder,
      async () => ({ stop: async () => {} }),
      () => false
    );

    expect(state).toBe("failed");
    expect(holder.current).toBeNull();
    expect(healthBody().bootWiring).toEqual([
      {
        site: SCHEDULER,
        state: "failed",
        reason: "knowledge sync scheduler start() threw; see the [scheduler] warning",
      },
    ]);
  });

  test("the real scheduler, given a schedule that never fires, is reported as failed", async () => {
    const c = new TsyringeContainer();
    c.register("persistence" as never, () => HEALTHY as never);
    await c.initialize();

    // Feb 30 is a valid cron expression with no fire time inside the lookahead,
    // so the real `start()` throws; `startScheduler` is the production start step.
    const holder = { current: null as KnowledgeSyncScheduler | null, closed: false };
    await wireKnowledgeScheduler(
      c,
      holder,
      async () =>
        new KnowledgeSyncScheduler({
          sources: [
            {
              name: "never-fires",
              provider: {} as SchedulerSource["provider"],
              schedule: "0 0 30 2 *",
            },
          ],
          deps: {} as SyncRunnerDeps,
        }),
      startScheduler
    );

    expect(holder.current).toBeNull();
    expect(healthBody().bootWiring).toEqual([
      {
        site: SCHEDULER,
        state: "failed",
        reason: "knowledge sync scheduler start() threw; see the [scheduler] warning",
      },
    ]);
  });

  test("a recorded empty failure reason is still reported", async () => {
    const c = new TsyringeContainer();
    c.register("persistence" as never, () => HEALTHY as never);
    await c.initialize();
    await wireOnPersistence(c, SCHEDULER, async () => ({ failed: "" }));

    expect(healthBody().bootWiring).toEqual([{ site: SCHEDULER, state: "failed", reason: "" }]);
  });

  test("a site still waiting for persistence is reported as pending, without a reason", async () => {
    const c = await bootWithDegradedPersistence();
    await wireOnPersistence(c, "wake-bridge", async () => false);

    expect(healthBody().bootWiring).toEqual([{ site: "wake-bridge", state: "pending" }]);
  });

  test("failed and pending sites are listed together", async () => {
    const c = await bootWithDegradedPersistence();
    await wireOnPersistence(c, SCHEDULER, async () => ({ failed: "bad cron" }));
    await wireOnPersistence(c, "wake-bridge", async () => false);

    expect(healthBody().bootWiring).toEqual([
      { site: SCHEDULER, state: "failed", reason: "bad cron" },
      { site: "wake-bridge", state: "pending" },
    ]);
  });

  test("a wired site adds nothing to the payload", async () => {
    const c = new TsyringeContainer();
    c.register("persistence" as never, () => HEALTHY as never);
    await c.initialize();
    await wireOnPersistence(c, "wake-bridge", async () => true);

    expect("bootWiring" in healthBody()).toBe(false);
  });

  test("a caller that supplies no issues gets no field", () => {
    const body = buildMcpHealthResponse(CONNECTED, NOW).body as unknown as Record<string, unknown>;
    expect("bootWiring" in body).toBe(false);
  });

  test("reporting a failed site changes neither the status code nor ready", async () => {
    const c = new TsyringeContainer();
    c.register("persistence" as never, () => HEALTHY as never);
    await c.initialize();
    await wireOnPersistence(c, SCHEDULER, async () => ({ failed: "bad cron" }));

    const { statusCode, body } = buildMcpHealthResponse(
      CONNECTED,
      NOW,
      undefined,
      undefined,
      undefined,
      getBootWiringIssues()
    );
    expect(statusCode).toBe(200);
    expect(body.ready).toBe(true);
  });
});
