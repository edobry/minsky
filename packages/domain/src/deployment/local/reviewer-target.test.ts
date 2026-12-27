/**
 * The `reviewer` deploy target, read from the real
 * `services/reviewer/deploy.config.ts`, against the local adapter.
 *
 * The Reviewer runs in the local Minikube cluster, and a new version comes in
 * only through `deploy/minikube/deploy.ts`. So `deployment_wait-for-latest` must
 * answer at once that the deploy is pending, naming the running commit, the
 * wanted commit and that command, and report success once the wanted commit
 * answers.
 */

import { describe, expect, test } from "bun:test";
import { join } from "path";
import type { LocalTargetConfig } from "../config";
import { resolveDeploymentConfig } from "../service-resolver";
import {
  LocalDeploymentAdapter,
  LocalRestartRequiredError,
  type HealthFetcher,
  type LocalAdapterHost,
} from "./adapter";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..", "..", "..");

const MERGE_SHA = "cda9c39e73cf0a1d1d8f8b5d6f6f1c2b3a4d5e6f";
const OLDER_SHA = "0707e8e7b0a1d1d8f8b5d6f6f1c2b3a4d5e6f7a8";
const MERGED_AT = "2026-12-23T01:00:00.000Z";
const BEFORE_MERGE = "2026-12-23T00:14:00.000Z";
const AFTER_MERGE = "2026-12-23T01:30:00.000Z";
const NOW = () => new Date("2026-12-23T02:00:00.000Z");

async function loadTarget(): Promise<LocalTargetConfig> {
  const { config } = await resolveDeploymentConfig("reviewer", REPO_ROOT);
  if (config.platform !== "local") {
    throw new Error(`expected a local target, got platform "${config.platform}"`);
  }
  return config;
}

/** A Reviewer `/health` body as the cluster's image reports it. */
function reviewerHealth(commit: string, startedAt: string): HealthFetcher {
  return async () => ({
    ok: true,
    status: 200,
    body: { service: "minsky-reviewer", status: "ok", commit, startedAt },
  });
}

/** A commit contains itself and, for the merged one, nothing older does. */
const contains = async (ancestor: string, descendant: string) => ancestor === descendant;

/** Fails the test if the adapter waits instead of answering. */
const noWaiting: LocalAdapterHost = {
  pid: 1,
  checkoutHead: async () => null,
  sleep: async () => {
    throw new Error("the check waited");
  },
  nowMs: () => 0,
};

/** The error of a check by a CLI caller, the one kind of caller that may wait. */
async function checkFailure(health: HealthFetcher, notBefore: string | undefined): Promise<Error> {
  const adapter = new LocalDeploymentAdapter(await loadTarget(), health, NOW, contains, noWaiting);
  const error = await adapter
    .waitForLatestDeployment({
      notBefore,
      expectCommitSha: MERGE_SHA,
      callerOutlivesRestart: true,
    })
    .then(
      () => null,
      (err: unknown) => err
    );
  expect(error).toBeInstanceOf(LocalRestartRequiredError);
  return error as Error;
}

describe("reviewer deploy target", () => {
  test.each([
    ["with the merge time, as the post-merge hint asks", MERGED_AT],
    ["with the merged commit alone", undefined],
  ])("an older commit answers at once that the deploy is pending, %s", async (_case, notBefore) => {
    const { message } = await checkFailure(reviewerHealth(OLDER_SHA, BEFORE_MERGE), notBefore);
    expect(message).toContain("pending");
    expect(message).toContain(OLDER_SHA);
    expect(message).toContain(MERGE_SHA);
    expect(message).toContain("deploy.ts --service reviewer");
    expect(message).toContain("Local production");
    // Nothing is updated or restarted by hand: the version arrives as an image.
    expect(message).not.toMatch(/restart|update the checkout/i);
    expect(message).not.toMatch(/tray|Reviewer daemon/i);
  });

  test("the merged commit in the health answer is SUCCESS", async () => {
    const adapter = new LocalDeploymentAdapter(
      await loadTarget(),
      reviewerHealth(MERGE_SHA, AFTER_MERGE),
      NOW,
      contains,
      noWaiting
    );
    const record = await adapter.waitForLatestDeployment({
      notBefore: MERGED_AT,
      expectCommitSha: MERGE_SHA,
    });
    expect(record).toMatchObject({ status: "SUCCESS", commitHash: MERGE_SHA });
  });

  test("declares no self-restart and no tray entry, on the cluster's port", async () => {
    const config = await loadTarget();
    expect(config.local.selfRestart).toBeUndefined();
    expect(config.local.trayDaemon).toBeUndefined();
    expect(config.local.port).toBe(51284);
  });
});
