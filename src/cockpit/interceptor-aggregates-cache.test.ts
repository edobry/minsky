/**
 * When the interceptor figures are computed, and what a request gets (mt#5955).
 *
 * The figures themselves are compared with the former queries on a real Postgres
 * in `tests/integration/interceptor-aggregates.testcontainer.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import {
  fetchGuardDetail,
  OnDemandSnapshot,
  type RefreshOutcome,
} from "./interceptor-aggregates-cache";

const MINUTE = 60_000;
/** Long enough for a refresh that is already settled, short enough for one that never is. */
const WAIT_MS = 20;

/** A snapshot holder on a clock the test moves, with a refresh the test scripts. */
function setup(refresh: (run: number) => Promise<RefreshOutcome<string>>) {
  const state = { runs: 0, nowMs: Date.parse("2026-12-22T12:00:00Z") };
  const figures = new OnDemandSnapshot(
    () => refresh(++state.runs),
    WAIT_MS,
    () => state.nowMs
  );
  return {
    figures,
    runs: () => state.runs,
    pass: (ms: number) => {
      state.nowMs += ms;
    },
  };
}

const succeeds = async (run: number) => ({ ok: true, snapshot: `result ${run}` });
const never = new Promise<never>(() => {});

describe("OnDemandSnapshot", () => {
  test("computes nothing while nobody asks", async () => {
    const { runs, pass } = setup(succeeds);
    pass(24 * 60 * MINUTE);
    await Bun.sleep(WAIT_MS);
    expect(runs()).toBe(0);
  });

  test("the first request waits for the first result", async () => {
    const refresh = Promise.withResolvers<RefreshOutcome<string>>();
    const { figures } = setup(() => refresh.promise);
    const asked = figures.get();
    refresh.resolve({ ok: true, snapshot: "result 1" });
    expect(await asked).toBe("result 1");
  });

  test("a result is reused for five minutes and then renewed", async () => {
    const { figures, runs, pass } = setup(succeeds);
    await figures.get();
    pass(5 * MINUTE - 1);
    expect(await figures.get()).toBe("result 1");
    expect(runs()).toBe(1);
    pass(1);
    expect(await figures.get()).toBe("result 2");
  });

  test("two requests at once start one computation and get the same result", async () => {
    const refresh = Promise.withResolvers<RefreshOutcome<string>>();
    const { figures, runs } = setup(() => refresh.promise);
    const asked = [figures.get(), figures.get()];
    refresh.resolve({ ok: true, snapshot: "result 1" });
    expect(await Promise.all(asked)).toEqual(["result 1", "result 1"]);
    expect(runs()).toBe(1);
  });

  test("a slow refresh does not hold the request; a later one gets its result", async () => {
    const slow = Promise.withResolvers<RefreshOutcome<string>>();
    const { figures, runs } = setup(() => slow.promise);
    expect(await figures.get()).toBeNull();
    slow.resolve({ ok: true, snapshot: "slow result" });
    expect(await figures.get()).toBe("slow result");
    expect(runs()).toBe(1);
  });

  for (const [how, failed] of [
    ["reports a failure", async () => ({ ok: false })],
    [
      "throws",
      async () => {
        throw new Error("connection lost");
      },
    ],
  ] as const) {
    test(`the last good result stays when a refresh ${how}`, async () => {
      const { figures, runs, pass } = setup((run) => (run === 1 ? succeeds(run) : failed()));
      await figures.get();
      pass(5 * MINUTE);
      expect(await figures.get()).toBe("result 1");
      expect(runs()).toBe(2);
    });
  }

  test("repeated failures are retried less and less often, but never given up", async () => {
    const { figures, runs, pass } = setup(async () => ({ ok: false }));
    const minutesOfRuns: number[] = [];
    for (let minute = 0; minute <= 125; minute++) {
      const before = runs();
      await figures.get();
      if (runs() > before) minutesOfRuns.push(minute);
      pass(MINUTE);
    }
    expect(minutesOfRuns).toEqual([0, 5, 15, 30, 55, 90, 125]);
  });

  test("a refresh without a database keeps the last result and is not a failure", async () => {
    const { figures, runs, pass } = setup((run) =>
      run === 1 ? succeeds(run) : Promise.resolve({ ok: true })
    );
    for (let i = 0; i < 5; i++) {
      expect(await figures.get()).toBe("result 1");
      pass(5 * MINUTE);
    }
    expect(runs()).toBe(5);
  });

  test("a refresh that never ends is given up on, and its late result is ignored", async () => {
    const stuck = Promise.withResolvers<RefreshOutcome<string>>();
    const { figures, runs, pass } = setup((run) => (run === 1 ? stuck.promise : succeeds(run)));
    expect(await figures.get()).toBeNull();
    pass(6 * MINUTE);
    expect(await figures.get()).toBeNull();
    expect(runs()).toBe(1);
    pass(1);
    expect(await figures.get()).toBe("result 2");
    stuck.resolve({ ok: true, snapshot: "older result" });
    await Bun.sleep(1);
    expect(await figures.get()).toBe("result 2");
  });

  test("the wait is bounded for every request, not only for the one that started the refresh", async () => {
    const { figures, runs } = setup(() => never);
    expect(await Promise.all([figures.get(), figures.get()])).toEqual([null, null]);
    expect(runs()).toBe(1);
  });
});

/**
 * A database holding one guard's lifetime row, if any, and nothing in the
 * window. Each query is told apart by the columns it selects.
 */
function lifetimeOnlyDb(totalFires: number) {
  const rows = (columns: Record<string, unknown> | undefined) =>
    columns && "totalFires" in columns && totalFires > 0
      ? [{ guardName: "quiet-guard", totalFires, firstFireAt: null, lastFireAt: null }]
      : [];
  const query = (columns?: Record<string, unknown>) => {
    const answer = () => Promise.resolve(rows(columns));
    const chain = {
      from: () => chain,
      where: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      groupBy: answer,
      then: (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
        answer().then(resolve, reject),
    };
    return chain;
  };
  const db = { select: query };
  return async () =>
    db as unknown as Awaited<ReturnType<Parameters<typeof fetchGuardDetail>[1] & {}>>;
}

describe("fetchGuardDetail without a snapshot", () => {
  const noSnapshot = async () => null;

  test("a guard that fired before the window is not reported as unknown", async () => {
    const detail = await fetchGuardDetail("quiet-guard", lifetimeOnlyDb(340), noSnapshot);

    expect(detail.snapshotComputedAt).toBeNull();
    expect(detail.unknownToFireLog).toBe(false);
    expect(detail.row?.fireLog.lifetime.totalFires).toBe(340);
    expect(detail.row?.fireLog.window.fires).toBe(0);
  });

  test("a guard with no record at all still gets a row of measured zeros", async () => {
    const detail = await fetchGuardDetail("quiet-guard", lifetimeOnlyDb(0), noSnapshot);

    expect(detail.unknownToFireLog).toBe(true);
    expect(detail.row?.fireLog.lifetime.totalFires).toBe(0);
  });
});
