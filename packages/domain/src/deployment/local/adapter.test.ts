import { describe, expect, test } from "bun:test";
import type { LocalTargetConfig } from "../config";
import { resolveAdapter } from "../registry";
import "./index";
import { LocalDeploymentAdapter, LocalRestartRequiredError, type HealthFetcher } from "./adapter";

const CONFIG: LocalTargetConfig = {
  platform: "local",
  healthUrl: "https://host.example.ts.net/health",
  local: {
    startCommand: "bun scripts/local-start.ts",
    workingDirectory: "services/reviewer",
    port: 3000,
    publicUrl: "https://host.example.ts.net",
  },
};

const SHA = "0e183c30d1eb55338539af70c011e2852a2c86a2";
const STARTED = "2026-12-17T10:56:13.000Z";
const NOW = () => new Date("2026-12-17T17:00:00.000Z");

function healthy(body: Record<string, unknown>): HealthFetcher {
  return async () => ({ ok: true, status: 200, body });
}

describe("LocalDeploymentAdapter.getLatestDeploymentStatus", () => {
  test("maps the instance's commit and start time onto the deployment record", async () => {
    const adapter = new LocalDeploymentAdapter(
      CONFIG,
      healthy({ service: "minsky-reviewer", commit: SHA, startedAt: STARTED }),
      NOW
    );
    const record = await adapter.getLatestDeploymentStatus();
    expect(record).toMatchObject({
      id: `local:${STARTED}`,
      status: "SUCCESS",
      commitHash: SHA,
      createdAt: STARTED,
      url: "https://host.example.ts.net",
    });
  });

  test("an unreachable instance is CRASHED", async () => {
    const adapter = new LocalDeploymentAdapter(
      CONFIG,
      async () => {
        throw new Error("connect ECONNREFUSED");
      },
      NOW
    );
    expect((await adapter.getLatestDeploymentStatus()).status).toBe("CRASHED");
  });

  test("a non-200 health response is CRASHED", async () => {
    const adapter = new LocalDeploymentAdapter(
      CONFIG,
      async () => ({ ok: false, status: 404, body: null }),
      NOW
    );
    expect((await adapter.getLatestDeploymentStatus()).status).toBe("CRASHED");
  });

  test("an instance predating the identity fields reports no commit and an unknown id", async () => {
    const adapter = new LocalDeploymentAdapter(CONFIG, healthy({ status: "ok" }), NOW);
    const record = await adapter.getLatestDeploymentStatus();
    expect(record.status).toBe("SUCCESS");
    expect(record.commitHash).toBeNull();
    expect(record.id).toBe("local:unknown");
  });
});

describe("LocalDeploymentAdapter.waitForLatestDeployment", () => {
  test("an instance started before notBefore needs a restart, reported without waiting", async () => {
    let calls = 0;
    const adapter = new LocalDeploymentAdapter(
      CONFIG,
      async () => {
        calls += 1;
        return { ok: true, status: 200, body: { commit: SHA, startedAt: STARTED } };
      },
      NOW
    );
    const err = await adapter
      .waitForLatestDeployment({ notBefore: "2026-12-17T16:48:04Z", timeoutSeconds: 600 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LocalRestartRequiredError);
    expect((err as Error).message).toContain("bun scripts/local-start.ts");
    expect((err as Error).message).toContain("services/reviewer");
    // One health read, no polling loop.
    expect(calls).toBe(1);
  });

  test("an instance started after notBefore is returned", async () => {
    const adapter = new LocalDeploymentAdapter(
      CONFIG,
      healthy({ commit: SHA, startedAt: "2026-12-17T16:55:00.000Z" }),
      NOW
    );
    const record = await adapter.waitForLatestDeployment({ notBefore: "2026-12-17T16:48:04Z" });
    expect(record.status).toBe("SUCCESS");
  });

  test("an unreachable instance is returned as CRASHED rather than as a restart request", async () => {
    const adapter = new LocalDeploymentAdapter(
      CONFIG,
      async () => {
        throw new Error("timeout");
      },
      NOW
    );
    const record = await adapter.waitForLatestDeployment({ notBefore: "2026-12-17T16:48:04Z" });
    expect(record.status).toBe("CRASHED");
  });
});

describe("local adapter registration", () => {
  test("a local config resolves to the local adapter", () => {
    expect(resolveAdapter(CONFIG)).toBeInstanceOf(LocalDeploymentAdapter);
  });
});

test("getDeploymentLogs says where a local deployment's output goes", async () => {
  const adapter = new LocalDeploymentAdapter(CONFIG, healthy({}), NOW);
  await expect(adapter.getDeploymentLogs("local:x", "deploy")).rejects.toThrow(
    "keeps no log store"
  );
});
