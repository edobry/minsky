/**
 * The `minsky-ops` deploy target, read from the real
 * `services/minsky-ops/deploy.config.ts`, against the local adapter.
 *
 * The service's health URL is the ops daemon's own `/health`. This file pins
 * that the declaration and that body together give `deployment_wait-for-latest` what it
 * needs: SUCCESS for an ops daemon started after the merge on a commit that
 * contains it, and "it restarts itself, check again" (never "ask for a
 * restart") for one that has not restarted yet.
 */

import { describe, expect, test } from "bun:test";
import { join } from "path";
import type { LocalTargetConfig } from "../config";
import { resolveDeploymentConfig } from "../service-resolver";
import { LocalDeploymentAdapter, LocalRestartRequiredError, type HealthFetcher } from "./adapter";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..", "..", "..");

const MERGE_SHA = "5cde784505f1bb80625a0a4f082c65a8348c6bc4";
const DAEMON_SHA = "30a23ef217b986466c942a11543817d3be2e4f56";
const MERGED_AT = "2026-12-20T04:00:00.000Z";
const NOW = () => new Date("2026-12-20T05:00:00.000Z");

async function loadTarget(): Promise<LocalTargetConfig> {
  const { config } = await resolveDeploymentConfig("minsky-ops", REPO_ROOT);
  if (config.platform !== "local") {
    throw new Error(`expected a local target, got platform "${config.platform}"`);
  }
  return config;
}

/** An ops daemon `/health` body as `src/commands/ops/local-daemon.ts` builds it. */
function opsDaemonHealth(startedAt: string): HealthFetcher {
  return async () => ({
    ok: true,
    status: 200,
    body: {
      service: "minsky-ops",
      status: "ok",
      host: "minsky-ops-daemon",
      commit: DAEMON_SHA,
      pid: 4242,
      processStartedAtMs: Date.parse(startedAt),
      restartPending: false,
      loops: [],
    },
  });
}

/** The daemon's commit contains the merge. */
const contains = async (ancestor: string, descendant: string) =>
  ancestor === MERGE_SHA && descendant === DAEMON_SHA;

describe("minsky-ops deploy target", () => {
  test("reads the ops daemon's own health route and names its tray entry", async () => {
    const config = await loadTarget();
    expect(config.healthUrl).toBe("http://127.0.0.1:48767/health");
    expect(config.local.port).toBe(48767);
    expect(config.local.trayDaemon).toBe("ops");
  });

  test("an ops daemon started after the merge on a commit containing it is SUCCESS", async () => {
    const startedAt = "2026-12-20T04:01:30.000Z";
    const adapter = new LocalDeploymentAdapter(
      await loadTarget(),
      opsDaemonHealth(startedAt),
      NOW,
      contains
    );
    const record = await adapter.waitForLatestDeployment({
      notBefore: MERGED_AT,
      expectCommitSha: MERGE_SHA,
    });
    expect(record).toMatchObject({
      status: "SUCCESS",
      commitHash: DAEMON_SHA,
      createdAt: startedAt,
    });
  });

  test("an ops daemon that has not restarted yet yields 'it restarts itself'", async () => {
    const adapter = new LocalDeploymentAdapter(
      await loadTarget(),
      opsDaemonHealth("2026-12-20T01:00:00.000Z"),
      NOW,
      contains
    );
    const error = await adapter
      .waitForLatestDeployment({ notBefore: MERGED_AT, expectCommitSha: MERGE_SHA })
      .then(
        () => null,
        (err: unknown) => err
      );
    expect(error).toBeInstanceOf(LocalRestartRequiredError);
    expect((error as Error).message).toContain("This service restarts itself");
    expect((error as Error).message).toContain("Do not ask the operator to restart it.");
  });

  test("declares that the service restarts itself", async () => {
    const config = await loadTarget();
    expect(config.local.selfRestart?.expectWithinSeconds).toBe(120);
    expect(config.local.selfRestart?.how).toContain("the tray respawns it");
  });
});
