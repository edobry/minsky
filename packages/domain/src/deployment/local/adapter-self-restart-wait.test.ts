/**
 * Tests for how the local adapter treats a self-restarting service that is not
 * yet running the change (mt#5382): when it waits, when it must not, and what
 * it says when the instance that answered is the process running the check.
 */
import { describe, expect, test } from "bun:test";
import type { LocalTargetConfig } from "../config";
import {
  LocalCheckoutBehindError,
  LocalDeploymentAdapter,
  LocalRestartRequiredError,
  type HealthFetcher,
  type LocalAdapterHost,
} from "./adapter";

const START_COMMAND = "minsky mcp restart --execute";
const HOW = "on a tool call after the checkout's HEAD has moved";

const SELF_RESTARTING: LocalTargetConfig = {
  platform: "local",
  healthUrl: "http://127.0.0.1:48765/health",
  local: {
    startCommand: START_COMMAND,
    workingDirectory: ".",
    port: 48765,
    publicUrl: "http://127.0.0.1:48765",
    selfRestart: { how: HOW, expectWithinSeconds: 120 },
  },
};

const MANUAL: LocalTargetConfig = {
  ...SELF_RESTARTING,
  local: { ...SELF_RESTARTING.local, selfRestart: undefined },
};

const OLD_SHA = "e6abd4983d6974e721abd50f37dcbc04123ce1b0";
const MERGE_SHA = "d3d368d81c11b0c25a9b71e8215428574ce24d3f";
const LATER_SHA = "1111111111111111111111111111111111111111";
const MERGED_AT = "2026-12-19T17:24:38Z";
const OLD_START = "2026-12-19T16:34:09.551Z";
const NEW_START = "2026-12-19T17:25:22.725Z";
const NOW = () => new Date("2026-12-19T17:25:00.000Z");
const THIS_PID = 4242;
const OTHER_PID = 777;

/** MERGE_SHA is contained in itself and in LATER_SHA; nothing contains it otherwise. */
const contains = async (ancestor: string, descendant: string) =>
  ancestor === MERGE_SHA && (descendant === MERGE_SHA || descendant === LATER_SHA);

type Reply = { ok: boolean; status: number; body: unknown } | "unreachable";

const oldInstance = (pid?: number): Reply => ({
  ok: true,
  status: 200,
  body: { commit: OLD_SHA, startedAt: OLD_START, ...(pid !== undefined ? { pid } : {}) },
});
const newInstance = (commit = MERGE_SHA): Reply => ({
  ok: true,
  status: 200,
  body: { commit, startedAt: NEW_START, pid: 9001 },
});

/** A health endpoint that answers from a script; the last entry repeats. */
function scripted(replies: Reply[]): { fetch: HealthFetcher; reads: () => number } {
  let reads = 0;
  return {
    fetch: async () => {
      const reply = replies[Math.min(reads, replies.length - 1)];
      reads += 1;
      if (reply === undefined || reply === "unreachable") throw new Error("connect ECONNREFUSED");
      return reply;
    },
    reads: () => reads,
  };
}

function host(overrides: Partial<LocalAdapterHost> = {}): {
  host: LocalAdapterHost;
  slept: number[];
} {
  const slept: number[] = [];
  return {
    slept,
    host: {
      pid: THIS_PID,
      checkoutHead: async () => MERGE_SHA,
      sleep: async (ms) => {
        slept.push(ms);
      },
      ...overrides,
    },
  };
}

const VERIFY = { notBefore: MERGED_AT, expectCommitSha: MERGE_SHA };

const rejection = (promise: Promise<unknown>): Promise<Error> =>
  promise.then(
    () => {
      throw new Error("expected a rejection");
    },
    (err: unknown) => err as Error
  );

describe("a caller that outlives the restart (the CLI)", () => {
  test("polls and returns the new instance once it runs the change", async () => {
    const health = scripted([oldInstance(), oldInstance(), "unreachable", newInstance()]);
    const { host: h, slept } = host();
    const adapter = new LocalDeploymentAdapter(SELF_RESTARTING, health.fetch, NOW, contains, h);

    const record = await adapter.waitForLatestDeployment({
      ...VERIFY,
      callerOutlivesRestart: true,
      pollIntervalSeconds: 10,
      timeoutSeconds: 600,
    });

    expect(record).toMatchObject({
      status: "SUCCESS",
      commitHash: MERGE_SHA,
      createdAt: NEW_START,
    });
    // First read, then one read after each of three sleeps.
    expect(health.reads()).toBe(4);
    expect(slept).toEqual([10_000, 10_000, 10_000]);
  });

  test("accepts a new instance on a later commit that contains the change", async () => {
    const health = scripted([oldInstance(), newInstance(LATER_SHA)]);
    const adapter = new LocalDeploymentAdapter(
      SELF_RESTARTING,
      health.fetch,
      NOW,
      contains,
      host().host
    );
    const record = await adapter.waitForLatestDeployment({
      ...VERIFY,
      callerOutlivesRestart: true,
    });
    expect(record.commitHash).toBe(LATER_SHA);
  });

  test("waits no longer than the service's declared expectWithinSeconds", async () => {
    const health = scripted([oldInstance()]);
    const { host: h, slept } = host();
    const adapter = new LocalDeploymentAdapter(SELF_RESTARTING, health.fetch, NOW, contains, h);

    const err = await rejection(
      adapter.waitForLatestDeployment({
        ...VERIFY,
        callerOutlivesRestart: true,
        pollIntervalSeconds: 50,
        timeoutSeconds: 600,
      })
    );

    expect(err).toBeInstanceOf(LocalRestartRequiredError);
    // 120s allowed: 50 + 50 + 20, never past the bound.
    expect(slept).toEqual([50_000, 50_000, 20_000]);
    expect(err.message).toContain("It was checked for 120 seconds and did not restart");
    expect(err.message).toContain("Do not ask the operator to restart it.");
    expect(err.message).toContain(`\`${START_COMMAND}\` forces one.`);
  });

  test("waits no longer than the caller's timeout when that is the smaller", async () => {
    const health = scripted([oldInstance()]);
    const { host: h, slept } = host();
    const adapter = new LocalDeploymentAdapter(SELF_RESTARTING, health.fetch, NOW, contains, h);

    const err = await rejection(
      adapter.waitForLatestDeployment({
        ...VERIFY,
        callerOutlivesRestart: true,
        pollIntervalSeconds: 10,
        timeoutSeconds: 25,
      })
    );

    expect(err).toBeInstanceOf(LocalRestartRequiredError);
    expect(slept).toEqual([10_000, 10_000, 5_000]);
    expect(err.message).toContain("It was checked for 25 seconds");
  });

  test("an instance still unreachable when the time is up is returned as CRASHED", async () => {
    const health = scripted([oldInstance(), "unreachable"]);
    const adapter = new LocalDeploymentAdapter(
      SELF_RESTARTING,
      health.fetch,
      NOW,
      contains,
      host().host
    );
    const record = await adapter.waitForLatestDeployment({
      ...VERIFY,
      callerOutlivesRestart: true,
      timeoutSeconds: 20,
    });
    expect(record.status).toBe("CRASHED");
  });

  test("a throwing progress callback does not end the wait", async () => {
    const health = scripted([oldInstance(), newInstance()]);
    const adapter = new LocalDeploymentAdapter(
      SELF_RESTARTING,
      health.fetch,
      NOW,
      contains,
      host().host
    );
    const record = await adapter.waitForLatestDeployment({
      ...VERIFY,
      callerOutlivesRestart: true,
      onProgress: () => {
        throw new Error("transport gone");
      },
    });
    expect(record.status).toBe("SUCCESS");
  });

  test("a service without selfRestart is not polled: the restart command, at once", async () => {
    const health = scripted([oldInstance()]);
    const { host: h, slept } = host();
    const adapter = new LocalDeploymentAdapter(MANUAL, health.fetch, NOW, contains, h);

    const err = await rejection(
      adapter.waitForLatestDeployment({ ...VERIFY, callerOutlivesRestart: true })
    );

    expect(err).toBeInstanceOf(LocalRestartRequiredError);
    expect(err.message).toContain("waiting will not help");
    expect(health.reads()).toBe(1);
    expect(slept).toEqual([]);
  });

  test("an instance already running the change is returned on the first read", async () => {
    const health = scripted([newInstance()]);
    const { host: h, slept } = host();
    const adapter = new LocalDeploymentAdapter(SELF_RESTARTING, health.fetch, NOW, contains, h);
    const record = await adapter.waitForLatestDeployment({
      ...VERIFY,
      callerOutlivesRestart: true,
    });
    expect(record.status).toBe("SUCCESS");
    expect(health.reads()).toBe(1);
    expect(slept).toEqual([]);
  });
});

describe("a caller hosted by a long-lived server (MCP)", () => {
  test("is answered at once, with one health read and no sleep", async () => {
    const health = scripted([oldInstance(OTHER_PID), newInstance()]);
    const { host: h, slept } = host();
    const adapter = new LocalDeploymentAdapter(SELF_RESTARTING, health.fetch, NOW, contains, h);

    const err = await rejection(
      adapter.waitForLatestDeployment({ ...VERIFY, timeoutSeconds: 600 })
    );

    expect(err).toBeInstanceOf(LocalRestartRequiredError);
    expect(err.message).toContain("This service restarts itself once the checkout");
    expect(err.message).toContain("run this check again in about 120 seconds");
    expect(health.reads()).toBe(1);
    expect(slept).toEqual([]);
  });
});

describe("the instance that answered is the checking process itself", () => {
  test("a checkout that lacks the change is named as behind, and nobody is told to wait", async () => {
    const health = scripted([oldInstance(THIS_PID)]);
    const { host: h, slept } = host({ checkoutHead: async () => OLD_SHA });
    const adapter = new LocalDeploymentAdapter(SELF_RESTARTING, health.fetch, NOW, contains, h);

    const err = await rejection(adapter.waitForLatestDeployment(VERIFY));

    expect(err).toBeInstanceOf(LocalCheckoutBehindError);
    expect(err.message).toContain(`The checkout it runs from is at ${OLD_SHA}`);
    expect(err.message).toContain(`does not contain ${MERGE_SHA}`);
    expect(err.message).toContain("the checkout is behind");
    expect(err.message).toContain("Do not ask the operator to restart it.");
    expect(err.message).not.toContain("seconds");
    expect(err.message).not.toContain("\n");
    expect(slept).toEqual([]);
  });

  test("a checkout that holds the change means the restart follows this call", async () => {
    const health = scripted([oldInstance(THIS_PID)]);
    const adapter = new LocalDeploymentAdapter(
      SELF_RESTARTING,
      health.fetch,
      NOW,
      contains,
      host({ checkoutHead: async () => LATER_SHA }).host
    );

    const err = await rejection(adapter.waitForLatestDeployment(VERIFY));

    expect(err).toBeInstanceOf(LocalRestartRequiredError);
    expect((err as LocalRestartRequiredError).selfCheck).toEqual({ checkoutHoldsChange: true });
    expect(err.message).toContain("Its checkout already holds the change, so it restarts itself");
    expect(err.message).toContain("cannot wait for its own restart");
    expect(err.message).toContain("Run this check again in about 120 seconds.");
    expect(err.message).not.toContain("If that checkout is behind");
    expect(err.message).not.toContain("\n");
  });

  test("is never polled, even when the caller says it outlives the restart", async () => {
    // The CLI is a separate process, so this pairing should not occur. If it
    // does, waiting for one's own restart is still impossible.
    const health = scripted([oldInstance(THIS_PID), newInstance()]);
    const { host: h, slept } = host();
    const adapter = new LocalDeploymentAdapter(SELF_RESTARTING, health.fetch, NOW, contains, h);

    const err = await rejection(
      adapter.waitForLatestDeployment({ ...VERIFY, callerOutlivesRestart: true })
    );

    expect(err).toBeInstanceOf(LocalRestartRequiredError);
    expect(health.reads()).toBe(1);
    expect(slept).toEqual([]);
  });

  test("when git cannot name the checkout's HEAD, nothing is claimed about the checkout", async () => {
    const health = scripted([oldInstance(THIS_PID)]);
    const adapter = new LocalDeploymentAdapter(
      SELF_RESTARTING,
      health.fetch,
      NOW,
      contains,
      host({ checkoutHead: async () => null }).host
    );

    const err = await rejection(adapter.waitForLatestDeployment(VERIFY));

    expect(err).toBeInstanceOf(LocalRestartRequiredError);
    expect((err as LocalRestartRequiredError).selfCheck).toEqual({ checkoutHoldsChange: false });
    expect(err.message).toContain("cannot wait for its own restart");
    expect(err.message).toContain("If that checkout is behind, update it");
    expect(err.message).not.toContain("already holds the change");
  });

  test("with no expected commit the checkout is not judged", async () => {
    let asked = 0;
    const health = scripted([oldInstance(THIS_PID)]);
    const adapter = new LocalDeploymentAdapter(
      SELF_RESTARTING,
      health.fetch,
      NOW,
      contains,
      host({
        checkoutHead: async () => {
          asked += 1;
          return OLD_SHA;
        },
      }).host
    );

    const err = await rejection(adapter.waitForLatestDeployment({ notBefore: MERGED_AT }));

    expect(err).toBeInstanceOf(LocalRestartRequiredError);
    expect(asked).toBe(0);
    expect(err.message).toContain("If that checkout is behind, update it");
  });

  test("an instance that reports another pid, or none, is not a self-check", async () => {
    for (const pid of [OTHER_PID, undefined]) {
      const health = scripted([oldInstance(pid)]);
      const adapter = new LocalDeploymentAdapter(
        SELF_RESTARTING,
        health.fetch,
        NOW,
        contains,
        host({ checkoutHead: async () => OLD_SHA }).host
      );
      const err = await rejection(adapter.waitForLatestDeployment(VERIFY));
      expect(err).toBeInstanceOf(LocalRestartRequiredError);
      expect((err as LocalRestartRequiredError).selfCheck).toBeUndefined();
    }
  });
});
