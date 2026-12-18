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

    await wireOnPersistence(c, SCHEDULER, async () => ({
      failed: "knowledge sync scheduler start() threw; see the [scheduler] warning",
    }));

    expect(healthBody().bootWiring).toEqual([
      {
        site: SCHEDULER,
        state: "failed",
        reason: "knowledge sync scheduler start() threw; see the [scheduler] warning",
      },
    ]);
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

    expect(getBootWiringIssues()).toEqual([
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
