import { describe, expect, test } from "bun:test";
import type { LocalTargetConfig } from "../config";
import { resolveAdapter } from "../registry";
import "./index";
import {
  LocalDeploymentAdapter,
  LocalRestartRequiredError,
  LocalSchemaNotCurrentError,
  type HealthFetcher,
  localRestartRemedy,
} from "./adapter";

const START_COMMAND = "bun scripts/local-start.ts";
const WORKING_DIRECTORY = "services/reviewer";

const CONFIG: LocalTargetConfig = {
  platform: "local",
  healthUrl: "https://host.example.ts.net/health",
  local: {
    startCommand: START_COMMAND,
    workingDirectory: WORKING_DIRECTORY,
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

  test("reads the start time from processStartedAtMs when startedAt is absent (cockpit, mt#5485)", async () => {
    const adapter = new LocalDeploymentAdapter(
      CONFIG,
      healthy({ service: "minsky-cockpit", commit: SHA, processStartedAtMs: Date.parse(STARTED) }),
      NOW
    );
    const record = await adapter.getLatestDeploymentStatus();
    expect(record.createdAt).toBe(STARTED);
    expect(record.id).toBe(`local:${STARTED}`);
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
    expect((err as Error).message).toContain(START_COMMAND);
    expect((err as Error).message).toContain(WORKING_DIRECTORY);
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

describe("LocalDeploymentAdapter.waitForLatestDeployment identity (mt#5327 review)", () => {
  const OTHER = "b".repeat(40);
  const started = { commit: SHA, startedAt: "2026-12-17T16:55:00.000Z" };

  async function rejection(p: Promise<unknown>): Promise<Error> {
    const err = await p.then(
      () => null,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(LocalRestartRequiredError);
    return err as Error;
  }

  test("an instance that does not report its start time is not taken as started after notBefore", async () => {
    const adapter = new LocalDeploymentAdapter(CONFIG, healthy({ status: "ok", commit: SHA }), NOW);
    const err = await rejection(
      adapter.waitForLatestDeployment({ notBefore: "2026-12-17T16:48:04Z" })
    );
    expect(err.message).toContain("does not report when it started");
    expect(err.message).toContain(START_COMMAND);
  });

  test("a running commit that contains the expected one is returned", async () => {
    const asked: Array<[string, string]> = [];
    const adapter = new LocalDeploymentAdapter(CONFIG, healthy(started), NOW, async (a, d) => {
      asked.push([a, d]);
      return true;
    });
    const record = await adapter.waitForLatestDeployment({ expectCommitSha: OTHER });
    expect(record.commitHash).toBe(SHA);
    expect(asked).toEqual([[OTHER, SHA]]);
  });

  test("the expected commit itself is accepted without asking git", async () => {
    const adapter = new LocalDeploymentAdapter(CONFIG, healthy(started), NOW, async () => {
      throw new Error("should not be asked");
    });
    const record = await adapter.waitForLatestDeployment({ expectCommitSha: SHA.slice(0, 9) });
    expect(record.status).toBe("SUCCESS");
  });

  test("a running commit that does not contain the expected one needs a restart", async () => {
    const adapter = new LocalDeploymentAdapter(CONFIG, healthy(started), NOW, async () => false);
    const err = await rejection(adapter.waitForLatestDeployment({ expectCommitSha: OTHER }));
    expect(err.message).toContain("does not contain");
    expect(err.message).toContain(WORKING_DIRECTORY);
  });

  test("containment git cannot answer fails rather than passing", async () => {
    const adapter = new LocalDeploymentAdapter(CONFIG, healthy(started), NOW, async () => null);
    const err = await rejection(adapter.waitForLatestDeployment({ expectCommitSha: OTHER }));
    expect(err.message).toContain("Could not tell");
  });

  test("an instance that reports no commit cannot satisfy expectCommitSha", async () => {
    const adapter = new LocalDeploymentAdapter(
      CONFIG,
      healthy({ startedAt: "2026-12-17T16:55:00.000Z" }),
      NOW
    );
    const err = await rejection(adapter.waitForLatestDeployment({ expectCommitSha: OTHER }));
    expect(err.message).toContain("does not report its commit");
  });
});

describe("LocalDeploymentAdapter.waitForLatestDeployment schema status (mt#5388)", () => {
  const FRESH = "2026-12-17T16:55:00.000Z";
  const NOT_BEFORE = "2026-12-17T16:48:04Z";
  const wait = (body: Record<string, unknown>, notBefore = NOT_BEFORE) =>
    new LocalDeploymentAdapter(CONFIG, healthy({ commit: SHA, startedAt: FRESH, ...body }), NOW)
      .waitForLatestDeployment({ notBefore })
      .catch((e: unknown) => e);

  test("pending migrations fail the wait, naming them and the command", async () => {
    const err = await wait({
      schema: { state: "behind", pending: 1, pendingTags: ["0122_new_table"] },
    });
    expect(err).toBeInstanceOf(LocalSchemaNotCurrentError);
    expect((err as LocalSchemaNotCurrentError).kind).toBe("behind");
    expect((err as Error).message).toContain("0122_new_table");
    expect((err as Error).message).toContain("minsky persistence migrate --execute");
  });

  test("pending migrations are counted when named, and not reported as zero when none are", async () => {
    const unnamed = await wait({ schema: { state: "behind", pendingTags: [] } });
    expect(unnamed).toBeInstanceOf(LocalSchemaNotCurrentError);
    expect((unnamed as Error).message).toContain("is running, but migration(s) shipped with it");

    const named = await wait({ schema: { state: "behind", pendingTags: ["0122_new_table"] } });
    expect((named as Error).message).toContain("is running, but 1 migration(s) shipped with it");
  });

  test("a schema the instance could not check fails the wait without telling anyone to migrate", async () => {
    const err = await wait({ schema: { state: "unknown", reason: "ledger read timed out" } });
    expect(err).toBeInstanceOf(LocalSchemaNotCurrentError);
    expect((err as LocalSchemaNotCurrentError).kind).toBe("unknown");
    expect((err as Error).message).toContain("ledger read timed out");
    expect((err as Error).message).not.toContain("migrate --execute");
    expect((err as Error).message).toContain("minsky persistence check");
  });

  test("a 200 from a daemon that is connected but not ready does not pass on a missing check", async () => {
    // What the route emits when its readiness probe failed and it has no
    // earlier reading: HTTP 200, `ready: false`, and an explicit `unknown`.
    const err = await wait({
      status: "ok",
      ready: false,
      schema: { state: "unknown", reason: "not checked: the database is not serving queries" },
    });
    expect(err).toBeInstanceOf(LocalSchemaNotCurrentError);
  });

  test("a current schema is returned", async () => {
    expect(await wait({ schema: { state: "current" } })).toMatchObject({ status: "SUCCESS" });
  });

  test("an instance that reports no schema status is returned as before", async () => {
    expect(await wait({})).toMatchObject({ status: "SUCCESS" });
  });

  test("a stale instance is told to restart, not to migrate", async () => {
    const err = await wait(
      { schema: { state: "behind", pending: 1, pendingTags: ["0122_new_table"] } },
      "2026-12-17T16:58:00Z"
    );
    expect(err).toBeInstanceOf(LocalRestartRequiredError);
  });

  test("the status read does not report pending migrations as a failure", async () => {
    const record = await new LocalDeploymentAdapter(
      CONFIG,
      healthy({ commit: SHA, startedAt: FRESH, schema: { state: "behind", pendingTags: [] } }),
      NOW
    ).getLatestDeploymentStatus();
    expect(record.status).toBe("SUCCESS");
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

describe("a local service that restarts itself", () => {
  const SELF_RESTART = {
    how: "it checks the checkout once a minute and exits when idle; the tray respawns it",
    expectWithinSeconds: 120,
  };
  const SELF_RESTARTING: LocalTargetConfig = {
    ...CONFIG,
    local: { ...CONFIG.local, selfRestart: SELF_RESTART },
  };

  async function staleError(config: LocalTargetConfig): Promise<LocalRestartRequiredError> {
    const adapter = new LocalDeploymentAdapter(
      config,
      healthy({ commit: SHA, startedAt: STARTED }),
      NOW
    );
    const err = await adapter
      .waitForLatestDeployment({ notBefore: "2026-12-17T16:48:04Z" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LocalRestartRequiredError);
    return err as LocalRestartRequiredError;
  }

  test("is told to update the checkout and check again, and not to ask the operator", async () => {
    const err = await staleError(SELF_RESTARTING);
    expect(err.message).toContain("so it is not running this change.");
    expect(err.message).toContain(
      `This service restarts itself once the checkout that holds \`${WORKING_DIRECTORY}\` contains the change: ${SELF_RESTART.how}.`
    );
    expect(err.message).toContain("run this check again in about 120 seconds");
    expect(err.message).toContain("Do not ask the operator to restart it.");
    // Ten minutes warrants a check, while running calls can still hold the restart.
    expect(err.message).toContain("still not restarted 10 minutes after");
    expect(err.message).toContain("running calls");
    expect(err.message).not.toContain("restart failed");
    expect(err.message).not.toContain(START_COMMAND);
    expect(err.message).not.toContain("waiting will not help");
    expect(err.selfRestart).toEqual(SELF_RESTART);
  });

  test("the message is one line, because the CLI prints only the first", async () => {
    const err = await staleError(SELF_RESTARTING);
    expect(err.message).not.toContain("\n");
  });

  test("a service that does not declare it keeps the restart instruction unchanged", async () => {
    const err = await staleError(CONFIG);
    expect(err.message).toContain(
      "A merge does not reach a local deployment by itself, so waiting will not help: " +
        `update the checkout that holds \`${WORKING_DIRECTORY}\`, then restart it with \`${START_COMMAND}\`.`
    );
    expect(err.message).not.toContain("restarts itself");
    expect(err.selfRestart).toBeUndefined();
  });

  test("the overdue threshold is five times the expected delay, in whole minutes", () => {
    const remedy = (expectWithinSeconds: number) =>
      localRestartRemedy("cmd", "dir", { how: "h", expectWithinSeconds });
    expect(remedy(60)).toContain("still not restarted 5 minutes after");
    expect(remedy(90)).toContain("still not restarted 8 minutes after");
    expect(remedy(1)).toContain("still not restarted 1 minutes after");
    expect(remedy(60)).not.toContain("`cmd`");
  });
});
