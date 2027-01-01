/**
 * The `minsky-mcp` deploy target, read from the real
 * `services/minsky-mcp/deploy.config.ts` (mt#5336), against the local adapter.
 *
 * The adapter's own behaviour is covered in `adapter.test.ts` with a synthetic
 * config. This file pins the DECLARATION: that resolving `minsky-mcp` the way
 * `deployment_wait-for-latest` does yields a local target on the daemon's
 * loopback port, and that the two outcomes after a merge are the ones the task
 * names: SUCCESS when the daemon booted after the merge from a commit
 * containing it, and a restart instruction (not a wait) when it did not.
 */

import { describe, expect, test } from "bun:test";
import { join } from "path";
import type { LocalTargetConfig } from "../config";
import { resolveDeploymentConfig } from "../service-resolver";
import { LocalDeploymentAdapter, LocalRestartRequiredError, type HealthFetcher } from "./adapter";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..", "..", "..");

const MERGE_SHA = "5cde784505f1bb80625a0a4f082c65a8348c6bc4";
const DAEMON_SHA = "30a23ef217b986466c942a11543817d3be2e4f56";
const MERGED_AT = "2026-12-17T17:40:24.000Z";
const NOW = () => new Date("2026-12-17T21:00:00.000Z");

async function loadTarget(): Promise<LocalTargetConfig> {
  const { config } = await resolveDeploymentConfig("minsky-mcp", REPO_ROOT);
  if (config.platform !== "local") {
    throw new Error(`expected a local target, got platform "${config.platform}"`);
  }
  return config;
}

/** A daemon `/health` body as `src/mcp/health-payload.ts` builds it. */
function daemonHealth(startedAt: string): HealthFetcher {
  return async () => ({
    ok: true,
    status: 200,
    body: { status: "ok", service: "minsky-mcp", commit: DAEMON_SHA, startedAt },
  });
}

/** The daemon's commit contains the merge. */
const contains = async (ancestor: string, descendant: string) =>
  ancestor === MERGE_SHA && descendant === DAEMON_SHA;

describe("minsky-mcp deploy target (mt#5336)", () => {
  test("declares the local daemon, not the retired Railway app", async () => {
    const config = await loadTarget();
    expect(config.healthUrl).toBe("http://127.0.0.1:48765/health");
    expect(config.local.port).toBe(48765);
    expect(config.local.startCommand).toBe("minsky mcp restart --execute");
    // Retained for moving back, unread while the target is local.
    expect(config.railway?.serviceId).toBe("a7c5195f-55de-472a-87e4-34e921a15171");
  });

  test("SC1: a daemon booted after the merge from a commit containing it is SUCCESS", async () => {
    const adapter = new LocalDeploymentAdapter(
      await loadTarget(),
      daemonHealth("2026-12-17T17:53:36.049Z"),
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
      createdAt: "2026-12-17T17:53:36.049Z",
      url: "http://127.0.0.1:48765",
    });
  });

  test("SC2: a daemon booted before the merge yields the restart instruction", async () => {
    const adapter = new LocalDeploymentAdapter(
      await loadTarget(),
      daemonHealth("2026-12-17T10:00:00.000Z"),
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
    expect((error as Error).message).toContain("before 2026-12-17T17:40:24.000Z");
    // The short recheck can land while the daemon is still finishing calls.
    expect((error as Error).message).not.toContain("minsky mcp restart --execute");
    expect((error as Error).message).toContain("61 minutes");
    expect((error as Error).message).toContain("restartWait");
    // The daemon restarts itself once the checkout moves, so the instruction is
    // to update the checkout and check again, never to ask for a restart.
    expect((error as Error).message).toContain("This service restarts itself");
    expect((error as Error).message).toContain("Do not ask the operator to restart it.");
    expect((error as Error).message).not.toContain("waiting will not help");
  });

  test("declares that the daemon restarts itself", async () => {
    const config = await loadTarget();
    expect(config.local.selfRestart?.expectWithinSeconds).toBe(120);
    expect(config.local.selfRestart?.how).toContain("the tray respawns it");
  });
});
