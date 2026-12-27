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

type Reply = ({ ok: boolean; status: number; body: unknown } | "unreachable") & object;
type Step = Reply | "unreachable" | { reply: Reply | "unreachable"; takesMs: number };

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
const slow = (reply: Reply | "unreachable", takesMs: number): Step => ({ reply, takesMs });

/**
 * One fake monotonic clock, advanced by the host's sleeps and by health reads
 * that take time, and a health endpoint that answers from a script (the last
 * entry repeats). A read that would take longer than the timeout it was given
 * costs exactly that timeout and fails, like a real aborted fetch.
 */
function world(
  steps: Step[],
  overrides: Partial<LocalAdapterHost> = {},
  opts: { containsTakesMs?: number } = {}
): {
  fetch: HealthFetcher;
  host: LocalAdapterHost;
  contains: (
    ancestor: string,
    descendant: string,
    options?: { timeoutMs?: number }
  ) => Promise<boolean | null>;
  containsLimits: (number | undefined)[];
  reads: () => number;
  budgets: number[];
  slept: number[];
  elapsedMs: () => number;
} {
  let clock = 0;
  let reads = 0;
  const budgets: number[] = [];
  const slept: number[] = [];
  const containsLimits: (number | undefined)[] = [];
  return {
    budgets,
    slept,
    containsLimits,
    reads: () => reads,
    elapsedMs: () => clock,
    // Honours the time it is given, like the real check: asked to answer
    // sooner than it can, it uses exactly that time and cannot tell.
    contains: async (ancestor, descendant, options) => {
      const takesMs = opts.containsTakesMs ?? 0;
      const limitMs = options?.timeoutMs;
      containsLimits.push(limitMs);
      if (limitMs !== undefined && takesMs > limitMs) {
        clock += Math.max(0, limitMs);
        return null;
      }
      clock += takesMs;
      return contains(ancestor, descendant);
    },
    fetch: async (_url, timeoutMs) => {
      const step = steps[Math.min(reads, steps.length - 1)];
      reads += 1;
      budgets.push(timeoutMs);
      const reply = typeof step === "object" && "takesMs" in step ? step.reply : step;
      const takesMs = typeof step === "object" && "takesMs" in step ? step.takesMs : 0;
      if (takesMs > timeoutMs) {
        clock += timeoutMs;
        throw new Error("The operation timed out");
      }
      clock += takesMs;
      if (reply === undefined || reply === "unreachable") throw new Error("connect ECONNREFUSED");
      return reply;
    },
    host: {
      pid: THIS_PID,
      checkoutHead: async () => MERGE_SHA,
      sleep: async (ms) => {
        slept.push(ms);
        clock += ms;
      },
      nowMs: () => clock,
      ...overrides,
    },
  };
}

function adapterIn(w: ReturnType<typeof world>, config = SELF_RESTARTING): LocalDeploymentAdapter {
  return new LocalDeploymentAdapter(config, w.fetch, NOW, w.contains, w.host);
}

/** The phrase every self-check message carries. */
const CANNOT_WAIT_FOR_SELF = "cannot wait for its own restart";

const VERIFY = { notBefore: MERGED_AT, expectCommitSha: MERGE_SHA };

const rejection = (promise: Promise<unknown>): Promise<Error> =>
  promise.then(
    () => {
      throw new Error("expected a rejection");
    },
    (err: unknown) => err as Error
  );

const CLI = { ...VERIFY, callerOutlivesRestart: true };

describe("a caller that outlives the restart (the CLI)", () => {
  test("polls and returns the new instance once it runs the change", async () => {
    const w = world([oldInstance(), oldInstance(), "unreachable", newInstance()]);
    const record = await adapterIn(w).waitForLatestDeployment({
      ...CLI,
      pollIntervalSeconds: 10,
      timeoutSeconds: 600,
    });

    expect(record).toMatchObject({
      status: "SUCCESS",
      commitHash: MERGE_SHA,
      createdAt: NEW_START,
    });
    // First read, then one read after each of three sleeps.
    expect(w.reads()).toBe(4);
    expect(w.slept).toEqual([10_000, 10_000, 10_000]);
  });

  test("accepts a new instance on a later commit that contains the change", async () => {
    const w = world([oldInstance(), newInstance(LATER_SHA)]);
    const record = await adapterIn(w).waitForLatestDeployment(CLI);
    expect(record.commitHash).toBe(LATER_SHA);
  });

  test("an endpoint that is unreachable on the FIRST read is waited for too", async () => {
    // The call lands between the old process stopping and the new one
    // listening: the same refused connection the poll tolerates later.
    const w = world(["unreachable", "unreachable", newInstance()]);
    const record = await adapterIn(w).waitForLatestDeployment({ ...CLI, pollIntervalSeconds: 5 });

    expect(record).toMatchObject({ status: "SUCCESS", commitHash: MERGE_SHA });
    expect(w.reads()).toBe(3);
    expect(w.slept).toEqual([5_000, 5_000]);
  });

  test("waits no longer than the service's declared expectWithinSeconds", async () => {
    const w = world([oldInstance()]);
    const err = await rejection(
      adapterIn(w).waitForLatestDeployment({ ...CLI, pollIntervalSeconds: 50, timeoutSeconds: 600 })
    );

    expect(err).toBeInstanceOf(LocalRestartRequiredError);
    // 120s allowed: two full intervals, one sleep that arrives 2s before the
    // bound, then short steps through that last stretch.
    expect(w.slept).toEqual([50_000, 50_000, 18_000, 500, 500, 500, 250]);
    expect(w.elapsedMs()).toBeLessThanOrEqual(120_000);
    expect(err.message).toContain("It was given 120 seconds to restart on the change and did not.");
    expect(err.message).toContain("Do not ask the operator to restart it.");
    // A busy service can still be finishing work at the idle recheck.
    expect(err.message).not.toContain(START_COMMAND);
    expect(err.message).toContain("running calls");
  });

  test("waits no longer than the caller's timeout when that is the smaller", async () => {
    const w = world([oldInstance()]);
    const err = await rejection(
      adapterIn(w).waitForLatestDeployment({ ...CLI, pollIntervalSeconds: 10, timeoutSeconds: 25 })
    );

    expect(err).toBeInstanceOf(LocalRestartRequiredError);
    expect(w.slept).toEqual([10_000, 10_000, 3_000, 500, 500, 500, 250]);
    expect(w.elapsedMs()).toBeLessThanOrEqual(25_000);
    expect(err.message).toContain("It was given 25 seconds");
  });

  test("an instance that comes up in the last stretch before the bound is still seen", async () => {
    // 25s allowed at a 10s interval: stale at 10s, 20s and 23s, current from
    // 23.5s. Stopping at the first read of the last stretch would miss it.
    const w = world([oldInstance(), oldInstance(), oldInstance(), oldInstance(), newInstance()]);
    const record = await adapterIn(w).waitForLatestDeployment({
      ...CLI,
      pollIntervalSeconds: 10,
      timeoutSeconds: 25,
    });

    expect(record).toMatchObject({ status: "SUCCESS", commitHash: MERGE_SHA });
    expect(w.slept).toEqual([10_000, 10_000, 3_000, 500]);
    expect(w.elapsedMs()).toBeLessThanOrEqual(25_000);
  });

  test("the FIRST read is part of the time allowed, not a prelude to it", async () => {
    // A first read that would take 8s, with 5s allowed: it gets 5s, not the
    // usual 10s, and no second wait starts after it.
    const w = world([slow(oldInstance(), 8_000), newInstance()]);
    const record = await adapterIn(w).waitForLatestDeployment({
      ...CLI,
      pollIntervalSeconds: 1,
      timeoutSeconds: 5,
    });

    expect(w.budgets).toEqual([5_000]);
    expect(w.elapsedMs()).toBeLessThanOrEqual(5_000);
    expect(w.slept).toEqual([]);
    // Nothing conclusive was learned in the time allowed.
    expect(record.status).toBe("CRASHED");
  });

  test("a caller that may not wait still gives the first read the full health timeout", async () => {
    const w = world([newInstance()]);
    await adapterIn(w).waitForLatestDeployment({ ...VERIFY, timeoutSeconds: 5 });
    expect(w.budgets).toEqual([10_000]);
  });

  test("judging the FIRST answer is bounded too: a slow containment check is cut at the bound", async () => {
    // The new instance answers at once, on a later commit, so containment has
    // to be checked, and the check would take 30s with 20s allowed.
    const w = world([newInstance(LATER_SHA)], {}, { containsTakesMs: 30_000 });
    const err = await rejection(
      adapterIn(w).waitForLatestDeployment({ ...CLI, pollIntervalSeconds: 5, timeoutSeconds: 20 })
    );

    expect(w.elapsedMs()).toBeLessThanOrEqual(20_000);
    expect(w.containsLimits).toEqual([20_000]);
    expect(err).toBeInstanceOf(LocalRestartRequiredError);
    expect(err.message).toContain("Could not tell whether the local instance's commit");
    expect(w.slept).toEqual([]);
  });

  test("judging an answer during the poll is bounded too", async () => {
    // Stale on the first read (it predates notBefore, so no containment
    // check), then a new instance on a later commit whose check would take 30s.
    const w = world([oldInstance(), newInstance(LATER_SHA)], {}, { containsTakesMs: 30_000 });
    const err = await rejection(
      adapterIn(w).waitForLatestDeployment({ ...CLI, pollIntervalSeconds: 5, timeoutSeconds: 20 })
    );

    expect(w.elapsedMs()).toBeLessThanOrEqual(20_000);
    // Read at 5s; the check gets the 15s that are left and uses them all.
    expect(w.containsLimits).toEqual([15_000]);
    expect(err).toBeInstanceOf(LocalRestartRequiredError);
    expect(err.message).toContain("Could not tell whether the local instance's commit");
  });

  test("a containment check that ignores its limit still cannot carry success past the bound", async () => {
    // Defence in depth: an injected check that takes 30s whatever it is told.
    const w = world([newInstance(LATER_SHA)]);
    let clockBump = 0;
    const adapter = new LocalDeploymentAdapter(
      SELF_RESTARTING,
      w.fetch,
      NOW,
      async (ancestor, descendant) => {
        clockBump += 30_000;
        return contains(ancestor, descendant);
      },
      { ...w.host, nowMs: () => w.elapsedMs() + clockBump }
    );
    const err = await rejection(
      adapter.waitForLatestDeployment({ ...CLI, pollIntervalSeconds: 5, timeoutSeconds: 20 })
    );

    expect(err).toBeInstanceOf(LocalRestartRequiredError);
    expect(err.message).toContain("could not be established within the time allowed");
  });

  test("a caller that may not wait puts no time limit on the containment check", async () => {
    const w = world([newInstance(LATER_SHA)]);
    await adapterIn(w).waitForLatestDeployment(VERIFY);
    expect(w.containsLimits).toEqual([undefined]);
  });

  test("a status observer that never finishes does not hold a bounded wait", async () => {
    const w = world([oldInstance(), newInstance()]);
    const record = await adapterIn(w).waitForLatestDeployment({
      ...CLI,
      onStatusObserved: () => new Promise<void>(() => {}),
    });
    expect(record.status).toBe("SUCCESS");
  });

  test("a status observer that rejects late does not fail a bounded wait", async () => {
    const w = world([oldInstance(), newInstance()]);
    const record = await adapterIn(w).waitForLatestDeployment({
      ...CLI,
      onStatusObserved: async () => {
        throw new Error("observer failed");
      },
    });
    expect(record.status).toBe("SUCCESS");
  });

  test("slow health reads count against the bound: elapsed time, not sleeps", async () => {
    // Every read after the first takes 9s. Counting only sleeps, a 20s wait at
    // a 5s interval would run 4 x (5 + 9) = 56s.
    const w = world([oldInstance(), slow(oldInstance(), 9_000)]);
    const err = await rejection(
      adapterIn(w).waitForLatestDeployment({ ...CLI, pollIntervalSeconds: 5, timeoutSeconds: 20 })
    );

    expect(w.elapsedMs()).toBeLessThanOrEqual(20_000);
    // Read 2 starts at 5s with 10s allowed and ends at 14s. 6s are left, so the
    // final round sleeps 4s and gives the last read the 2s that remain.
    expect(w.slept).toEqual([5_000, 4_000]);
    expect(w.budgets.slice(1)).toEqual([10_000, 2_000]);
    // The last read was cut short by the bound, which says nothing about the
    // instance: the answer is still the last conclusive one, a reachable
    // instance that does not run the change.
    expect(err).toBeInstanceOf(LocalRestartRequiredError);
    expect(err.message).toContain("It was given 20 seconds to restart on the change and did not.");
  });

  test("no health read is given more time than is left", async () => {
    const w = world([oldInstance(), slow(oldInstance(), 3_000)]);
    await rejection(
      adapterIn(w).waitForLatestDeployment({ ...CLI, pollIntervalSeconds: 4, timeoutSeconds: 12 })
    );
    // After the first read: sleep 4 (t=4), read 3s (t=7), 5s left: final round
    // sleeps 3 (t=10) and the last read gets the remaining 2s.
    expect(w.budgets.slice(1)).toEqual([8_000, 2_000]);
    expect(w.elapsedMs()).toBeLessThanOrEqual(12_000);
  });

  test("an answer that arrives after the bound is not counted as success", async () => {
    // The new instance would answer, but only after the time allowed: the
    // read is cut at the bound, so the wait does not report SUCCESS.
    const w = world([oldInstance(), slow(newInstance(), 30_000)]);
    const err = await rejection(
      adapterIn(w).waitForLatestDeployment({ ...CLI, pollIntervalSeconds: 5, timeoutSeconds: 10 })
    );
    expect(err).toBeInstanceOf(LocalRestartRequiredError);
    expect(w.elapsedMs()).toBeLessThanOrEqual(10_000);
  });

  test("a clock that does not advance cannot keep the wait going", async () => {
    const w = world([oldInstance()], { nowMs: () => 0 });
    const err = await rejection(
      adapterIn(w).waitForLatestDeployment({ ...CLI, pollIntervalSeconds: 10, timeoutSeconds: 30 })
    );
    expect(err).toBeInstanceOf(LocalRestartRequiredError);
    expect(w.slept.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(30_000);
  });

  test("a refused connection on the last read is conclusive, unlike a read cut short", async () => {
    // Reachable and stale, then refusing connections (it has stopped): the
    // refusal fails fast inside its 2s, so it IS the last observation.
    const w = world([oldInstance(), oldInstance(), "unreachable"]);
    const record = await adapterIn(w).waitForLatestDeployment({
      ...CLI,
      pollIntervalSeconds: 5,
      timeoutSeconds: 12,
    });
    expect(record.status).toBe("CRASHED");
  });

  test("an instance still unreachable when the time is up is returned as CRASHED", async () => {
    const w = world([oldInstance(), "unreachable"]);
    const record = await adapterIn(w).waitForLatestDeployment({ ...CLI, timeoutSeconds: 20 });
    expect(record.status).toBe("CRASHED");
  });

  test("a throwing progress callback does not end the wait", async () => {
    const w = world([oldInstance(), newInstance()]);
    const record = await adapterIn(w).waitForLatestDeployment({
      ...CLI,
      onProgress: () => {
        throw new Error("transport gone");
      },
    });
    expect(record.status).toBe("SUCCESS");
  });

  test("a service without selfRestart is not polled: the restart command, at once", async () => {
    const w = world([oldInstance()]);
    const err = await rejection(adapterIn(w, MANUAL).waitForLatestDeployment(CLI));

    expect(err).toBeInstanceOf(LocalRestartRequiredError);
    expect(err.message).toContain("waiting will not help");
    expect(w.reads()).toBe(1);
    expect(w.slept).toEqual([]);
  });

  test("a service without selfRestart that is unreachable is CRASHED at once", async () => {
    const w = world(["unreachable", newInstance()]);
    const record = await adapterIn(w, MANUAL).waitForLatestDeployment(CLI);
    expect(record.status).toBe("CRASHED");
    expect(w.reads()).toBe(1);
    expect(w.slept).toEqual([]);
  });

  test("an instance already running the change is returned on the first read", async () => {
    const w = world([newInstance()]);
    const record = await adapterIn(w).waitForLatestDeployment(CLI);
    expect(record.status).toBe("SUCCESS");
    expect(w.reads()).toBe(1);
    expect(w.slept).toEqual([]);
  });
});

describe("a caller hosted by a long-lived server (MCP)", () => {
  test("is answered at once, with one health read and no sleep", async () => {
    const w = world([oldInstance(OTHER_PID), newInstance()]);
    const err = await rejection(
      adapterIn(w).waitForLatestDeployment({ ...VERIFY, timeoutSeconds: 600 })
    );

    expect(err).toBeInstanceOf(LocalRestartRequiredError);
    expect(err.message).toContain("This service restarts itself once the checkout");
    expect(err.message).toContain("run this check again in about 120 seconds");
    expect(w.reads()).toBe(1);
    expect(w.slept).toEqual([]);
  });

  test("an unreachable instance is CRASHED at once, not waited for", async () => {
    const w = world(["unreachable", newInstance()]);
    const record = await adapterIn(w).waitForLatestDeployment({ ...VERIFY, timeoutSeconds: 600 });
    expect(record.status).toBe("CRASHED");
    expect(w.reads()).toBe(1);
    expect(w.slept).toEqual([]);
  });
});

describe("the instance that answered is the checking process itself", () => {
  test("a checkout that lacks the change is named as behind, and nobody is told to wait", async () => {
    const w = world([oldInstance(THIS_PID)], { checkoutHead: async () => OLD_SHA });
    const err = await rejection(adapterIn(w).waitForLatestDeployment(VERIFY));

    expect(err).toBeInstanceOf(LocalCheckoutBehindError);
    expect(err.message).toContain(`The checkout it runs from is at ${OLD_SHA}`);
    expect(err.message).toContain(`does not contain ${MERGE_SHA}`);
    expect(err.message).toContain("the checkout is behind");
    expect(err.message).toContain("Do not ask the operator to restart it.");
    expect(err.message).not.toContain("seconds");
    expect(err.message).not.toContain("\n");
    expect(w.slept).toEqual([]);
  });

  test("a checkout that holds the change means the restart follows this call", async () => {
    const w = world([oldInstance(THIS_PID)], { checkoutHead: async () => LATER_SHA });
    const err = await rejection(adapterIn(w).waitForLatestDeployment(VERIFY));

    expect(err).toBeInstanceOf(LocalRestartRequiredError);
    expect((err as LocalRestartRequiredError).selfCheck).toEqual({ checkoutHoldsChange: true });
    expect(err.message).toContain("Its checkout already holds the change, so it restarts itself");
    expect(err.message).toContain(CANNOT_WAIT_FOR_SELF);
    expect(err.message).toContain("Run this check again in about 120 seconds.");
    expect(err.message).not.toContain(START_COMMAND);
    expect(err.message).toContain("running calls");
    expect(err.message).not.toContain("If that checkout is behind");
    expect(err.message).not.toContain("\n");
  });

  test("is never polled, even when the caller says it outlives the restart", async () => {
    // The CLI is a separate process, so this pairing should not occur. If it
    // does, waiting for one's own restart is still impossible.
    const w = world([oldInstance(THIS_PID), newInstance()]);
    const err = await rejection(adapterIn(w).waitForLatestDeployment(CLI));

    expect(err).toBeInstanceOf(LocalRestartRequiredError);
    expect(w.reads()).toBe(1);
    expect(w.slept).toEqual([]);
  });

  test("when git cannot name the checkout's HEAD, nothing is claimed about the checkout", async () => {
    const w = world([oldInstance(THIS_PID)], { checkoutHead: async () => null });
    const err = await rejection(adapterIn(w).waitForLatestDeployment(VERIFY));

    expect(err).toBeInstanceOf(LocalRestartRequiredError);
    expect((err as LocalRestartRequiredError).selfCheck).toEqual({ checkoutHoldsChange: false });
    expect(err.message).toContain(CANNOT_WAIT_FOR_SELF);
    expect(err.message).toContain("If that checkout is behind, update it");
    expect(err.message).not.toContain("already holds the change");
    expect(err.message).not.toContain(START_COMMAND);
    expect(err.message).toContain("running calls");
  });

  test("a checkout read that fails outright still ends in the self-check message", async () => {
    // The production reader answers null when git cannot be started. If a
    // host's reader throws all the same, that must not replace the diagnostic.
    const w = world([oldInstance(THIS_PID)], {
      checkoutHead: async () => {
        throw new Error("Executable not found in $PATH: git");
      },
    });
    const err = await rejection(adapterIn(w).waitForLatestDeployment(VERIFY));

    expect(err).toBeInstanceOf(LocalRestartRequiredError);
    expect((err as LocalRestartRequiredError).selfCheck).toEqual({ checkoutHoldsChange: false });
    expect(err.message).toContain(CANNOT_WAIT_FOR_SELF);
  });

  test("with no expected commit the checkout is not judged", async () => {
    let asked = 0;
    const w = world([oldInstance(THIS_PID)], {
      checkoutHead: async () => {
        asked += 1;
        return OLD_SHA;
      },
    });
    const err = await rejection(adapterIn(w).waitForLatestDeployment({ notBefore: MERGED_AT }));

    expect(err).toBeInstanceOf(LocalRestartRequiredError);
    expect(asked).toBe(0);
    expect(err.message).toContain("If that checkout is behind, update it");
  });

  test("an instance that reports another pid, or none, is not a self-check", async () => {
    for (const pid of [OTHER_PID, undefined]) {
      const w = world([oldInstance(pid)], { checkoutHead: async () => OLD_SHA });
      const err = await rejection(adapterIn(w).waitForLatestDeployment(VERIFY));
      expect(err).toBeInstanceOf(LocalRestartRequiredError);
      expect((err as LocalRestartRequiredError).selfCheck).toBeUndefined();
    }
  });
});
