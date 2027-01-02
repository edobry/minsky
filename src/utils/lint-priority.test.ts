/* eslint-disable custom/no-real-fs-in-tests -- exercise real OS locks in a fresh private directory */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  POLL_MS,
  runInLintPlace,
  takeMachineSlotSync,
  VALIDATE_PLACE_WAIT_MS,
} from "./machine-slots";

let places: { dir: string; defaultLimit: number };
beforeEach(() => {
  places = { dir: mkdtempSync(join(tmpdir(), "lint-priority-")), defaultLimit: 1 };
});
afterEach(() => rmSync(places.dir, { recursive: true, force: true }));

function hold() {
  const place = takeMachineSlotSync({ ...places, waitUntil: 0 });
  expect(place.held).toBe(true);
  return place;
}

test("a merge takes the next free place before an ordinary waiter already polling", async () => {
  const first = hold();
  const order: string[] = [];
  const retry = Promise.withResolvers<void>();
  const mergeTurn = Promise.withResolvers<void>();
  const last = Promise.withResolvers<void>();
  let released = false;
  const ordinary = runInLintPlace(places, async () => order.push("ordinary"), {
    now: () => 0,
    sleep: () => {
      if (!released) return retry.promise;
      mergeTurn.resolve();
      return last.promise;
    },
  });
  const merge = runInLintPlace(
    places,
    async () => order.push("merge"),
    { now: () => 0, sleep: () => mergeTurn.promise },
    undefined,
    "merge"
  );
  first.release();
  released = true;
  retry.resolve();
  // In the absence of priority the ordinary run can enter and finish immediately.
  void ordinary.then(() => mergeTurn.resolve());
  await merge;
  last.resolve();
  await ordinary;
  expect(order).toEqual(["merge", "ordinary"]);
});

test("the merge releases priority while it runs so the second configured place works", async () => {
  writeFileSync(join(places.dir, "limit"), "2");
  const neverWait = {
    now: () => 0,
    sleep: async () => {
      throw new Error("the other place is free");
    },
  };
  const merge = await runInLintPlace(
    places,
    () => runInLintPlace(places, async () => 9, neverWait),
    neverWait,
    undefined,
    "merge"
  );
  expect(merge.result.result).toBe(9);
  expect(merge.result.ranWithoutPlace).toBeUndefined();
});

test("one merge getting a place preserves the next waiting merge's priority", async () => {
  const order: string[] = [];
  const first = hold();
  const queued = Promise.withResolvers<void>();
  const clock = { now: () => 0, sleep: () => queued.promise };
  const waiting = runInLintPlace(
    places,
    async () => order.push("waiting merge"),
    clock,
    undefined,
    "merge"
  );
  first.release();

  const other = await runInLintPlace(
    places,
    async () => order.push("another merge"),
    {
      now: () => 0,
      sleep: async () => {
        throw new Error("a queued merge must not exclude another merge");
      },
    },
    undefined,
    "merge"
  );
  expect(other.ranWithoutPlace).toBeUndefined();
  const ordinary = runInLintPlace(places, async () => order.push("ordinary"), {
    now: () => 0,
    sleep: async () => {
      queued.resolve();
      await waiting;
    },
  });
  // Also finish the waiting merge if an incorrect admission let the ordinary run through.
  queued.resolve();
  await Promise.all([waiting, ordinary]);
  expect(order).toEqual(["another merge", "waiting merge", "ordinary"]);
});

test("a broken priority file still respects the machine limit", async () => {
  mkdirSync(join(places.dir, "merge-priority.db"));
  const first = hold();
  let at = 0;
  const clock = {
    now: () => at,
    sleep: async (ms: number) => {
      at += ms;
      first.release();
    },
  };
  const run = await runInLintPlace(places, async () => 11, clock, undefined, "merge");
  expect(run).toEqual({ result: 11, waitedForPlaceMs: POLL_MS, priorityUnavailable: true });
});

test("a collision cannot extend the deadline to search for another announcement file", () => {
  const db = new Database(join(places.dir, "merge-priority.db"), { create: true });
  let now = 0;
  try {
    db.run("BEGIN EXCLUSIVE");
    // The first probe consumed the only millisecond available for waiting.
    const result = takeMachineSlotSync({
      ...places,
      lint: "merge",
      clock: {
        now: () => now++,
        sleep: () => {
          throw new Error("the deadline has already passed");
        },
      },
      waitUntil: 1,
    });
    result.release();
    expect(result.without).toBe("wait-limit");
  } finally {
    db.close();
  }
});

test("a merge past the deadline runs once, reports it and leaves no priority behind", async () => {
  const first = hold();
  let at = 0;
  let runs = 0;
  const clock = {
    now: () => at,
    sleep: async () => {
      at = VALIDATE_PLACE_WAIT_MS;
    },
  };
  try {
    const run = await runInLintPlace(places, async () => ++runs, clock, undefined, "merge");
    expect(run).toEqual({
      result: 1,
      waitedForPlaceMs: VALIDATE_PLACE_WAIT_MS,
      ranWithoutPlace: "wait-limit",
    });
    expect(runs).toBe(1);
  } finally {
    first.release();
  }
  expect((await runInLintPlace(places, async () => 3, clock)).ranWithoutPlace).toBeUndefined();
});

test("losing the wait does not strand the merge's priority", async () => {
  const first = hold();
  const clock = {
    now: () => 0,
    sleep: async () => {
      throw new Error("interrupted");
    },
  };
  try {
    await expect(runInLintPlace(places, async () => 1, clock, undefined, "merge")).rejects.toThrow(
      "interrupted"
    );
  } finally {
    first.release();
  }
  expect((await runInLintPlace(places, async () => 3, clock)).result).toBe(3);
});
