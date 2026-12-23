/** The watcher of the trial, with a clock, branches and checks that the test moves by hand. */
import { beforeEach, describe, expect, test } from "bun:test";
import type { CommitCheck } from "./commit";
import { readBranches } from "./tree";
import {
  processesAt,
  watch,
  type CheckRecord,
  type Limits,
  type Store,
  type WatchState,
} from "./watch";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const MAIN = "0".repeat(40);
const POLL = 10_000;
const CHECK_TAKES = 7_000;
const LIMITS: Limits = { cores: 16, processes: 6, maxLoad: 40, patienceMs: 60_000 };

let now: number;
let load: number;
let heads: Record<string, string>;
let checks: { head: string; processes: number }[];
let records: CheckRecord[];
let state: WatchState;
let stopped: boolean;
/** What happens while the watcher sleeps, in order: one entry for each sleep. */
let whileAsleep: (() => void)[];
/** What happens while a check runs. */
let duringCheck: () => void;

beforeEach(() => {
  now = Date.parse("2026-12-23T10:00:00Z");
  load = 5;
  heads = { main: MAIN, "task/one": A };
  checks = [];
  records = [];
  state = { waiting: {} };
  stopped = false;
  whileAsleep = [];
  duringCheck = () => {};
});

const store: Store = {
  readState: () => structuredClone(state),
  writeState: (next) => {
    state = structuredClone(next);
  },
  checked: () => new Set(records.map(({ head }) => head)),
  append: (record) => {
    records.push(record);
  },
};

const passed = (head: string): CommitCheck => ({
  head,
  verdict: "pass",
  failures: [],
  notes: [],
  parts: [{ part: "types", ms: 3_000, busyMs: 3_000, programs: 1 }],
  selection: {
    everything: [],
    tests: ["a.test.ts"],
    reached: 1,
    always: 0,
    bySteps: [0, 1],
    lint: 1,
    format: 1,
    filesRead: 2,
  },
});

/** Runs the watcher for `sleeps` looks at the branches after the first. */
async function run(sleeps: number, limits = LIMITS): Promise<void> {
  let left = sleeps;
  await watch(
    {
      now: () => now,
      sleep: async (ms) => {
        now += ms;
        whileAsleep.shift()?.();
        left -= 1;
        if (left <= 0) stopped = true;
      },
      branches: async () => ({ ...heads }),
      load: () => load,
      check: async (head, processes) => {
        checks.push({ head, processes });
        now += CHECK_TAKES;
        duringCheck();
        return passed(head);
      },
      store,
      stopped: () => stopped,
      log: () => {},
    },
    { until: now + 3_600_000, pollMs: POLL, baseBranch: "main", limits }
  );
  stopped = false;
}

describe("which commits get a check", () => {
  test("only branches of the repository itself, never the pull request of a fork", () => {
    const listed = [
      `${A}\trefs/heads/task/one`,
      `${B}\trefs/pull/7/head`,
      `${C}\trefs/tags/v1`,
      `${MAIN}\trefs/heads/main`,
    ].join("\n");
    expect(readBranches(listed)).toEqual({ "task/one": A, main: MAIN });
  });

  test("nothing that was there before the watcher first looked", async () => {
    await run(2);
    expect(checks).toEqual([]);
  });

  test("a commit that is pushed afterwards, once", async () => {
    whileAsleep = [() => (heads["task/one"] = B)];
    await run(4);
    expect(checks).toEqual([{ head: B, processes: 6 }]);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      branch: "task/one",
      head: B,
      verdict: "pass",
      seenAt: "2026-12-23T10:00:10.000Z",
      startedAt: "2026-12-23T10:00:10.000Z",
      endedAt: "2026-12-23T10:00:17.000Z",
      loadAtStart: 5,
      heldForLoadMs: 0,
      processes: 6,
      pollMs: POLL,
      testFiles: 1,
    });
  });

  test("a new branch too, and never the base branch", async () => {
    whileAsleep = [() => Object.assign(heads, { "task/two": C, main: B })];
    await run(3);
    expect(checks.map(({ head }) => head)).toEqual([C]);
  });

  test("the newest commit of a branch takes the place of one that still waits", async () => {
    heads["task/two"] = MAIN;
    whileAsleep = [() => Object.assign(heads, { "task/one": B, "task/two": B })];
    // While the first check runs, the other branch gets two more commits.
    let pushes = 0;
    duringCheck = () => {
      pushes += 1;
      if (pushes === 1) heads["task/two"] = C;
    };
    await run(4);
    expect(checks.map(({ head }) => head)).toEqual([B, C]);
  });

  test("not again after a restart, and not when another branch has the same commit", async () => {
    whileAsleep = [() => (heads["task/one"] = B)];
    await run(2);
    expect(checks).toHaveLength(1);

    whileAsleep = [() => (heads["task/copy"] = B)];
    await run(3);
    expect(checks).toHaveLength(1);
    expect(records).toHaveLength(1);
  });

  test("a commit that was pushed while the watcher was down", async () => {
    await run(1);
    heads["task/one"] = B;
    await run(2);
    expect(checks.map(({ head }) => head)).toEqual([B]);
  });

  test("a check that was stopped half-way leaves no record and runs again", async () => {
    whileAsleep = [() => (heads["task/one"] = B)];
    duringCheck = () => (stopped = true);
    await run(5);
    expect(records).toEqual([]);

    duringCheck = () => {};
    await run(2);
    expect(checks.map(({ head }) => head)).toEqual([B, B]);
    expect(records).toHaveLength(1);
    // It was seen before the stop, and that is when the waiting began.
    expect(records[0]?.seenAt).toBe("2026-12-23T10:00:10.000Z");
  });

  test("it ends by itself at the time it was given", async () => {
    const until = now + 25_000;
    let sleeps = 0;
    await watch(
      {
        now: () => now,
        sleep: async (ms) => {
          now += ms;
          sleeps += 1;
        },
        branches: async () => heads,
        load: () => load,
        check: async (head) => passed(head),
        store,
        stopped: () => false,
        log: () => {},
      },
      { until, pollMs: POLL, baseBranch: "main", limits: LIMITS }
    );
    expect(sleeps).toBe(3);
  });
});

describe("a busy machine", () => {
  test("gets fewer programs", async () => {
    expect(processesAt(16, LIMITS)).toBe(6);
    expect(processesAt(17, LIMITS)).toBe(2);
    expect(processesAt(17, { ...LIMITS, processes: 1 })).toBe(1);

    load = 30;
    whileAsleep = [() => (heads["task/one"] = B)];
    await run(3);
    expect(checks).toEqual([{ head: B, processes: 2 }]);
  });

  test("holds a commit back, and the record says for how long", async () => {
    whileAsleep = [
      () => {
        heads["task/one"] = B;
        load = 90;
      },
      () => {},
      () => (load = 20),
    ];
    await run(5);
    expect(checks).toEqual([{ head: B, processes: 2 }]);
    expect(records[0]).toMatchObject({ loadAtSeen: 90, loadAtStart: 20, heldForLoadMs: 20_000 });
  });

  test("gives a commit up when it stays busy, and records that", async () => {
    load = 90;
    whileAsleep = [() => (heads["task/one"] = B)];
    await run(9);
    expect(checks).toEqual([]);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      head: B,
      verdict: "not-run",
      problem: "the load stayed above 40 for 1 minutes",
      heldForLoadMs: 60_000,
      testFiles: 0,
    });
  });
});
