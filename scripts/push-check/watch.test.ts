/** The watcher of the trial, with a clock, branches and checks that the test moves by hand. */
import { beforeEach, describe, expect, test } from "bun:test";
import { reportState } from "../push-check-lookback";
import { readSettings } from "../push-check-watch";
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
const D = "d".repeat(40);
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
/** What a check answers. */
let answer: (head: string) => CommitCheck;
let branchesFail: boolean;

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
  answer = passed;
  branchesFail = false;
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
    atLoad: 1,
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
      branches: async () => {
        if (branchesFail) throw new Error("no network");
        return { ...heads };
      },
      load: () => load,
      check: async (head, processes) => {
        checks.push({ head, processes });
        now += CHECK_TAKES;
        duringCheck();
        return answer(head);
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
    whileAsleep = [() => Object.assign(heads, { "task/one": B, "task/two": D })];
    // While the first check runs, the other branch gets one more commit.
    let pushes = 0;
    duringCheck = () => {
      pushes += 1;
      if (pushes === 1) heads["task/two"] = C;
    };
    await run(4);
    expect(checks.map(({ head }) => head)).toEqual([B, C]);
    // What was replaced is not lost: the report can count the pushes that got no answer.
    expect(records.map(({ head, verdict, branch }) => [head, verdict, branch])).toEqual([
      [B, "pass", "task/one"],
      [D, "replaced", "task/two"],
      [C, "pass", "task/two"],
    ]);
    expect(records[1]).toMatchObject({ testFiles: 0, seenAt: "2026-12-23T10:00:10.000Z" });
  });

  test("a branch that goes while its commit waits leaves a record too", async () => {
    whileAsleep = [() => Object.assign(heads, { "task/one": B, "task/two": D }), () => {}];
    duringCheck = () => delete heads["task/two"];
    await run(3);
    expect(records.map(({ head, verdict }) => [head, verdict])).toEqual([
      [B, "pass"],
      [D, "replaced"],
    ]);
  });

  test("two branches that waited with the same commit and both moved on: one record", async () => {
    heads["task/two"] = MAIN;
    heads["task/three"] = MAIN;
    whileAsleep = [() => Object.assign(heads, { "task/one": B, "task/two": D, "task/three": D })];
    duringCheck = () => Object.assign(heads, { "task/two": C, "task/three": C });
    await run(5);
    expect(records.map(({ head, verdict }) => [head, verdict])).toEqual([
      [B, "pass"],
      [D, "replaced"],
      [C, "pass"],
    ]);
  });

  test("two branches that get the same commit at once: one check, one record", async () => {
    heads["task/two"] = MAIN;
    whileAsleep = [() => Object.assign(heads, { "task/one": B, "task/two": B })];
    await run(5);
    expect(checks).toEqual([{ head: B, processes: 6 }]);
    expect(records).toHaveLength(1);
  });

  test("the same, when the branches cannot be read after the first check", async () => {
    heads["task/two"] = MAIN;
    whileAsleep = [() => Object.assign(heads, { "task/one": B, "task/two": B })];
    duringCheck = () => (branchesFail = true);
    await run(5);
    expect(checks).toHaveLength(1);
    expect(records).toHaveLength(1);
  });

  test("a commit with a record that the state still calls waiting is not checked again", async () => {
    // The watcher died after it wrote the record and before it wrote the state.
    whileAsleep = [() => (heads["task/one"] = B)];
    await run(3);
    expect(records).toHaveLength(1);
    // Also when the branches cannot be read, so that nothing sorts the state out on the way.
    for (const fails of [true, false]) {
      state.waiting["task/one"] = { head: B, seenAt: now, loadAtSeen: 5 };
      branchesFail = fails;
      await run(3);
      expect(checks).toHaveLength(1);
      expect(records).toHaveLength(1);
      expect(state.waiting).toEqual({});
    }
  });

  test("while another check has the folder the commit keeps its turn, without a record", async () => {
    whileAsleep = [() => (heads["task/one"] = B), () => (answer = passed)];
    answer = (head) => ({
      ...passed(head),
      ...{ verdict: "no-result", busy: true, problem: "process 7 is checking a commit" },
    });
    await run(4);
    expect(checks.map(({ head }) => head)).toEqual([B, B]);
    expect(records.map(({ verdict }) => verdict)).toEqual(["pass"]);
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

describe("the record of a check", () => {
  test("has the first verdict with its time, the final one, and why a test was found late", async () => {
    const late = {
      ...{ check: "tests", file: "src/lazy.test.ts", details: ["lazy > loads"] },
      ...{ steps: 3, atLoad: false, step: 2 as const, edge: "lazy" as const },
    };
    answer = (head) => ({
      ...passed(head),
      verdict: "fail",
      failures: [late],
      first: { verdict: "pass", ms: 12_300, testFiles: 36, failed: [] },
    });
    await run(1);
    heads["task/one"] = B;
    await run(2);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      head: B,
      verdict: "fail",
      first: { verdict: "pass", ms: 12_300, testFiles: 36 },
      failures: [{ file: "src/lazy.test.ts", step: 2, edge: "lazy", steps: 3 }],
    });
  });

  test("of a check without a first verdict has none, as the records from before", async () => {
    await run(1);
    heads["task/one"] = B;
    await run(2);
    expect(records[0]).toMatchObject({ head: B, verdict: "pass" });
    expect(records[0] && "first" in records[0]).toBe(false);
    expect(records[0] && "firstOnly" in records[0]).toBe(false);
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

  test("holds back everything that waits, not only the commit whose turn it is", async () => {
    heads["task/two"] = MAIN;
    whileAsleep = [
      () => {
        Object.assign(heads, { "task/one": B, "task/two": C });
        load = 90;
      },
      () => {},
      () => {},
      () => (load = 20),
    ];
    await run(7);
    expect(checks.map(({ head }) => head)).toEqual([B, C]);
    // Both for the 30 seconds of load. The second one then waited for the first check, which
    // is not time that the load held it back.
    expect(records.map(({ heldForLoadMs }) => heldForLoadMs)).toEqual([30_000, 30_000]);
  });

  test("gives up everything that waited through the same busy time, at the same time", async () => {
    heads["task/two"] = MAIN;
    load = 90;
    whileAsleep = [() => Object.assign(heads, { "task/one": B, "task/two": C })];
    await run(9);
    expect(checks).toEqual([]);
    expect(
      records.map(({ head, verdict, heldForLoadMs, endedAt }) => [
        head,
        verdict,
        heldForLoadMs,
        endedAt,
      ])
    ).toEqual([
      [B, "not-run", 60_000, "2026-12-23T10:01:10.000Z"],
      [C, "not-run", 60_000, "2026-12-23T10:01:10.000Z"],
    ]);
  });

  test("two busy times add up, and the quiet time between them does not count", async () => {
    heads["task/two"] = MAIN;
    whileAsleep = [
      () => {
        Object.assign(heads, { "task/one": B, "task/two": C });
        load = 90;
      },
      () => (load = 20),
      () => {},
      () => (load = 20),
    ];
    // Busy again while a check runs.
    duringCheck = () => (load = 90);
    await run(7);
    expect(checks.map(({ head }) => head)).toEqual([B, C]);
    // 10 seconds for both, then 7 seconds of the first check that do not count, then 20 more
    // for the one that still waited.
    expect(records.map(({ heldForLoadMs }) => heldForLoadMs)).toEqual([10_000, 30_000]);
  });

  test("the time the watcher was not running is not held against a commit", async () => {
    load = 90;
    whileAsleep = [() => (heads["task/one"] = B)];
    await run(3);
    expect(state.waiting["task/one"]?.heldSince).toBeDefined();

    // Hours later, still busy: the patience starts where it stood, not hours in.
    now += 5 * 3_600_000;
    await run(2);
    expect(records).toEqual([]);
    await run(9);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ verdict: "not-run", heldForLoadMs: 60_000 });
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

describe("the settings of a trial", () => {
  const given = {
    ...{ "poll-seconds": "10", processes: "6", "max-load": "40", "patience-minutes": "20" },
    ...{ nice: "10", types: "tsgo", base: "main" },
  };

  test("are read as they were given", () => {
    expect(readSettings(given)).toMatchObject({
      types: "tsgo",
      niceness: 10,
      settings: {
        pollMs: 10_000,
        baseBranch: "main",
        limits: { processes: 6, maxLoad: 40, patienceMs: 1_200_000 },
      },
    });
  });

  test.each([
    ["max-load", "abc"],
    ["processes", "abc"],
    ["processes", "0"],
    ["poll-seconds", ""],
    ["patience-minutes", "-1"],
    ["nice", "ten"],
  ])("a typing mistake in --%s is refused: %p", (name, value) => {
    expect(() => readSettings({ ...given, [name]: value })).toThrow(`--${name} needs a number`);
  });

  test("another type checker than the two is refused", () => {
    expect(() => readSettings({ ...given, types: "tsc" })).toThrow("--types is tsgo");
  });
});

// Only a Bun executable is available. A non-directory state root cannot hold a checkout,
// a watcher log, or saved results. No credentials or live state paths reach the child.
describe("retired quick-check commands", () => {
  const check = "scripts/check-push.ts";
  const watchCommand = "scripts/push-check-watch.ts";
  const lookback = "scripts/push-check-lookback.ts";
  const unavailable = "/dev/null";

  function invoke(args: string[]) {
    return Bun.spawnSync([process.execPath, "--no-env-file", ...args], {
      env: { PATH: unavailable, HOME: unavailable, XDG_STATE_HOME: unavailable },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5000,
    });
  }

  test.each([
    [check],
    [check, "--head", A, "--against", B],
    [check, "--first-only"],
    [watchCommand, "start", "--until", "2099-01-01"],
    [watchCommand, "run", "--until", "2099-01-01"],
    [watchCommand, "stop"],
    [watchCommand, "status"],
    [lookback, "times"],
    [lookback, "report", "times"],
    [lookback, "collect", "--help"],
    [lookback, "step-one"],
    [lookback, "collect", "--logs", unavailable],
    [lookback, "failures", "--from", unavailable],
  ])("refuses %s %s without producing a result", (...args) => {
    const child = invoke(args);
    expect(child.exitCode).toBe(2);
    expect(child.stdout.length).toBe(0);
    expect(child.stderr.length).toBeGreaterThan(0);
  });

  test("reads the timing report without creating a state directory", () => {
    const child = invoke([lookback, "report", "--state", unavailable]);
    expect(child.exitCode).toBe(0);
    expect(child.stdout.length).toBeGreaterThan(0);
    expect(child.stderr.length).toBe(0);
  });

  test("accepts the archive option on either side of the report command", () => {
    expect(reportState(["--state", unavailable, "report"])).toBe(unavailable);
    expect(reportState(["report", `--state=${unavailable}`])).toBe(unavailable);
  });
});
