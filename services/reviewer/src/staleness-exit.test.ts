import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { filesThatRestart } from "@minsky/domain/deployment/restart-rule";
import { clock } from "@minsky/shared/test-support/fake-clock";
import {
  DISABLE_ENV_VAR,
  StalenessExit,
  exitForRestart,
  gitChangedFiles,
  makeGitChangedFiles,
  type ChangedFilesFn,
  type StaleExitRequest,
  type StalenessExitOptions,
} from "./staleness-exit";

const START = "a".repeat(40);
const NEXT = "b".repeat(40);
const LATER = "c".repeat(40);
const REVIEWER_FILE = "services/reviewer/src/server.ts";
const REVIEWER_TEST_FILE = "services/reviewer/src/server.test.ts";
const DOMAIN_FILE = "packages/domain/src/errors/index.ts";
const DOCS_FILE = "docs/notes.md";
const MCP_FILE = "src/mcp/server.ts";
/** This checkout: the watcher follows the reviewer's imports in it. */
const CHECKOUT = join(import.meta.dir, "..", "..", "..");

interface Harness {
  watcher: StalenessExit;
  exits: StaleExitRequest[];
  logs: Array<{ message: string; fields: Record<string, unknown> }>;
  diffCalls: Array<{ from: string; to: string }>;
  state: {
    head: string | null;
    changed: string[] | null;
    inflight: number;
    now: number;
    held: boolean;
  };
}

function harness(overrides: Partial<StalenessExitOptions> = {}): Harness {
  const state: Harness["state"] = {
    head: START,
    changed: [],
    inflight: 0,
    now: 1_000_000,
    held: false,
  };
  const exits: StaleExitRequest[] = [];
  const logs: Harness["logs"] = [];
  const diffCalls: Harness["diffCalls"] = [];
  const changedFiles: ChangedFilesFn = (_root, from, to) => {
    diffCalls.push({ from, to });
    return state.changed;
  };
  const watcher = new StalenessExit({
    startCommit: START,
    inflightCount: () => state.inflight,
    onPending: () => {
      state.held = true;
    },
    requestExit: (request) => exits.push(request),
    log: {
      info: (message, fields) => logs.push({ message, fields }),
      warn: (message, fields) => logs.push({ message, fields }),
    },
    repoRoot: "/repo",
    env: {},
    readHead: () => state.head,
    changedFiles,
    // The real rule, answering at once; the tests of a slower answer bring their own.
    staleFiles: (files) => filesThatRestart("reviewer", files, CHECKOUT),
    now: () => state.now,
    checkIntervalMs: 60_000,
    idlePollMs: 2_000,
    busyCapMs: 600_000,
    ...overrides,
  });
  return { watcher, exits, logs, diffCalls, state };
}

describe("StalenessExit: detecting staleness", () => {
  test("an unmoved HEAD is never stale and is never diffed", () => {
    const h = harness();
    h.watcher.tick();
    h.state.now += 60_000;
    h.watcher.tick();
    expect(h.exits).toEqual([]);
    expect(h.diffCalls).toEqual([]);
    expect(h.watcher.isPending()).toBe(false);
  });

  test("a moved HEAD whose commits do not touch the reviewer is not stale", () => {
    const h = harness();
    h.state.head = NEXT;
    h.state.changed = [DOCS_FILE, MCP_FILE, "cockpit-tray/src-tauri/src/main.rs"];
    h.watcher.tick();
    expect(h.diffCalls).toEqual([{ from: START, to: NEXT }]);
    expect(h.exits).toEqual([]);
    expect(h.watcher.isPending()).toBe(false);
  });

  test("a HEAD already found harmless is not diffed again, but a later HEAD is", () => {
    const h = harness();
    h.state.head = NEXT;
    h.watcher.tick();
    h.state.now += 60_000;
    h.watcher.tick();
    expect(h.diffCalls.length).toBe(1);

    h.state.head = LATER;
    h.state.now += 60_000;
    h.watcher.tick();
    // Compared against the START commit again, so the comparison is cumulative.
    expect(h.diffCalls[1]).toEqual({ from: START, to: LATER });
  });

  test("a reviewer source change exits at once when idle, reporting only the files that count", () => {
    const h = harness();
    h.state.head = NEXT;
    h.state.changed = [DOCS_FILE, REVIEWER_FILE];
    h.watcher.tick();
    expect(h.exits).toEqual([
      {
        reason: "idle",
        startCommit: START,
        currentCommit: NEXT,
        changedFiles: [REVIEWER_FILE],
        changedFileCount: 1,
        waitedMs: 0,
        inflightCount: 0,
      },
    ]);
  });

  test("a test-only reviewer change does not end the reviewer", () => {
    // Nor does the check after the merge wait for it: both use one rule.
    const h = harness();
    h.state.head = NEXT;
    h.state.changed = [REVIEWER_TEST_FILE];
    h.watcher.tick();
    expect(h.exits).toEqual([]);
  });

  test("a workspace package source change is stale too", () => {
    const h = harness();
    h.state.head = NEXT;
    h.state.changed = [DOMAIN_FILE];
    h.watcher.tick();
    expect(h.exits.length).toBe(1);
    expect(h.exits[0]?.changedFiles).toEqual([DOMAIN_FILE]);
  });

  test("HEAD is re-read at most once per check interval", () => {
    let reads = 0;
    const h = harness({
      readHead: () => {
        reads += 1;
        return START;
      },
    });
    h.watcher.tick();
    h.state.now += 2_000;
    h.watcher.tick();
    h.state.now += 2_000;
    h.watcher.tick();
    expect(reads).toBe(1);
    h.state.now += 60_000;
    h.watcher.tick();
    expect(reads).toBe(2);
  });

  test("the reported file list is capped while the count is not", () => {
    const h = harness();
    h.state.head = NEXT;
    h.state.changed = Array.from(
      { length: 25 },
      (_, i) => `services/reviewer/migrations/pg/${i}.sql`
    );
    h.watcher.tick();
    expect(h.exits[0]?.changedFiles.length).toBe(10);
    expect(h.exits[0]?.changedFileCount).toBe(25);
  });
});

describe("StalenessExit: waiting for reviews", () => {
  test("no more reviews are started once a restart is due, and not before", () => {
    const h = harness();
    h.state.inflight = 2;
    h.state.head = NEXT;
    h.state.changed = [DOCS_FILE];
    h.watcher.tick();
    expect(h.state.held).toBe(false);

    h.state.head = LATER;
    h.state.changed = [REVIEWER_FILE];
    h.state.now += 60_000;
    h.watcher.tick();
    expect(h.state.held).toBe(true);
    expect(h.exits).toEqual([]);
  });

  test("a stale reviewer with reviews in flight does not exit until they finish", () => {
    const h = harness();
    h.state.head = NEXT;
    h.state.changed = [REVIEWER_FILE];
    h.state.inflight = 2;
    h.watcher.tick();
    expect(h.watcher.isPending()).toBe(true);
    expect(h.exits).toEqual([]);

    h.state.now += 2_000;
    h.state.inflight = 1;
    h.watcher.tick();
    expect(h.exits).toEqual([]);

    h.state.now += 2_000;
    h.state.inflight = 0;
    h.watcher.tick();
    expect(h.exits.length).toBe(1);
    expect(h.exits[0]).toMatchObject({ reason: "idle", waitedMs: 4_000, inflightCount: 0 });
  });

  test("the exit is requested exactly once", () => {
    const h = harness();
    h.state.head = NEXT;
    h.state.changed = [REVIEWER_FILE];
    h.watcher.tick();
    h.state.now += 60_000;
    h.watcher.tick();
    h.watcher.tick();
    expect(h.exits.length).toBe(1);
  });

  test("a reviewer that is never idle exits at the cap, reporting what is in flight", () => {
    const h = harness();
    h.state.head = NEXT;
    h.state.changed = [REVIEWER_FILE];
    h.state.inflight = 1;
    h.watcher.tick();

    h.state.now += 599_999;
    h.watcher.tick();
    expect(h.exits).toEqual([]);

    h.state.now += 1;
    h.watcher.tick();
    expect(h.exits.length).toBe(1);
    expect(h.exits[0]).toMatchObject({ reason: "busy_cap", waitedMs: 600_000, inflightCount: 1 });
  });

  test("a pending exit is not re-evaluated against a later HEAD", () => {
    const h = harness();
    h.state.head = NEXT;
    h.state.changed = [REVIEWER_FILE];
    h.state.inflight = 1;
    h.watcher.tick();
    const diffsWhenPending = h.diffCalls.length;

    h.state.head = LATER;
    h.state.changed = [];
    h.state.now += 60_000;
    h.state.inflight = 0;
    h.watcher.tick();
    expect(h.diffCalls.length).toBe(diffsWhenPending);
    expect(h.exits[0]).toMatchObject({ reason: "idle", currentCommit: NEXT });
  });
});

describe("StalenessExit: failing safe", () => {
  test("an unreadable HEAD is not stale", () => {
    const h = harness();
    h.state.head = null;
    h.watcher.tick();
    expect(h.exits).toEqual([]);
    expect(h.diffCalls).toEqual([]);
  });

  test("a diff git cannot answer is not stale, and is asked again at the next check", () => {
    const h = harness();
    h.state.head = NEXT;
    h.state.changed = null;
    h.watcher.tick();
    expect(h.exits).toEqual([]);
    expect(h.watcher.isPending()).toBe(false);

    h.state.changed = [REVIEWER_FILE];
    h.state.now += 60_000;
    h.watcher.tick();
    expect(h.exits.length).toBe(1);
  });

  test("a throwing dependency is logged and does not escape the tick", () => {
    const h = harness({
      readHead: () => {
        throw new Error("git exploded");
      },
    });
    expect(() => h.watcher.tick()).not.toThrow();
    expect(h.exits).toEqual([]);
    expect(h.logs.at(-1)).toMatchObject({
      message: "staleness_exit.tick_error",
      fields: { error: expect.stringContaining("git exploded") },
    });
  });

  test("a process with no start commit does not watch", () => {
    const h = harness({ startCommit: null });
    expect(h.watcher.disabledReason()).toBe("the process did not start from a git checkout");
    expect(h.watcher.start()).toBe(false);
    h.state.head = NEXT;
    h.state.changed = [REVIEWER_FILE];
    h.watcher.tick();
    expect(h.exits).toEqual([]);
    expect(h.diffCalls).toEqual([]);
    expect(h.logs[0]?.message).toBe("staleness_exit.disabled");
  });

  test.each(["1", "true", " TRUE "])("the kill switch %p disables the watcher", (value) => {
    const h = harness({ env: { [DISABLE_ENV_VAR]: value } });
    expect(h.watcher.disabledReason()).toBe(`${DISABLE_ENV_VAR} is set`);
    expect(h.watcher.start()).toBe(false);
    h.state.head = NEXT;
    h.state.changed = [REVIEWER_FILE];
    h.watcher.tick();
    expect(h.exits).toEqual([]);
  });

  test.each(["", "0", "false"])("the kill switch value %p leaves the watcher on", (value) => {
    const h = harness({ env: { [DISABLE_ENV_VAR]: value } });
    expect(h.watcher.disabledReason()).toBeNull();
  });

  test("start runs the tick on a timer, and stop ends it", () => {
    clock.useFakeTimers();
    try {
      const h = harness({ idlePollMs: 2_000 });
      h.state.head = NEXT;
      h.state.changed = [REVIEWER_FILE];
      expect(h.watcher.start()).toBe(true);
      clock.advanceTimersByTime(1_999);
      expect(h.exits.length).toBe(0);
      clock.advanceTimersByTime(1);
      expect(h.exits.length).toBe(1);

      const stopped = harness({ idlePollMs: 2_000 });
      stopped.state.head = NEXT;
      stopped.state.changed = [REVIEWER_FILE];
      expect(stopped.watcher.start()).toBe(true);
      stopped.watcher.stop();
      clock.advanceTimersByTime(10_000);
      expect(stopped.diffCalls).toEqual([]);
      expect(stopped.exits).toEqual([]);
    } finally {
      clock.useRealTimers();
    }
  });
});

describe("StalenessExit: working out which files the reviewer loads", () => {
  test("goes on beside the other work, and a later step acts on the result", async () => {
    let answer: (files: string[]) => void = () => {};
    let questions = 0;
    const h = harness({
      staleFiles: () => {
        questions += 1;
        return new Promise<string[]>((resolve) => {
          answer = resolve;
        });
      },
    });
    h.state.head = NEXT;
    h.state.changed = [REVIEWER_FILE];
    h.watcher.tick();
    // A decision that outlasts the check interval is not started a second time.
    h.state.now += 120_000;
    h.watcher.tick();
    expect(questions).toBe(1);
    expect(h.state.held).toBe(false);

    answer([REVIEWER_FILE]);
    await h.watcher.settled();
    expect(h.watcher.isPending()).toBe(true);
    expect(h.state.held).toBe(true);
    expect(h.exits).toEqual([]);
    h.watcher.tick();
    // Counted from when the restart was known to be due.
    expect(h.exits.map(({ reason, waitedMs }) => ({ reason, waitedMs }))).toEqual([
      { reason: "idle", waitedMs: 0 },
    ]);
  });

  test("a rule that fails makes the reviewer stale, because old code would go unnoticed", async () => {
    for (const staleFiles of [
      () => {
        throw new Error("EACCES");
      },
      () => Promise.reject(new Error("EACCES")),
    ]) {
      const h = harness({ staleFiles });
      h.state.head = NEXT;
      h.state.changed = [REVIEWER_FILE];
      h.watcher.tick();
      await h.watcher.settled();
      h.watcher.tick();
      expect(h.exits.map(({ changedFiles }) => changedFiles)).toEqual([[REVIEWER_FILE]]);
      expect(h.logs.map(({ message }) => message)).toContain("staleness_exit.decision_error");
    }
  });

  test("by default it follows the imports in the checkout it watches", async () => {
    // Nothing can be followed in /repo, so every source file counts there, tests included.
    const h = harness({ staleFiles: undefined });
    h.state.head = NEXT;
    h.state.changed = [DOCS_FILE, REVIEWER_TEST_FILE];
    h.watcher.tick();
    await h.watcher.settled();
    h.watcher.tick();
    expect(h.exits[0]?.changedFiles).toEqual([REVIEWER_TEST_FILE]);
  });
});

describe("makeGitChangedFiles", () => {
  test("diffs the whole tree with rename detection off and unquoted paths", () => {
    const calls: Array<{ args: readonly string[]; cwd: string }> = [];
    const changed = makeGitChangedFiles((args, cwd) => {
      calls.push({ args, cwd });
      // What git prints for a package deleted between the two commits.
      return { exitCode: 0, stdout: "packages/gone/src/index.ts\0docs/notes.md\0" };
    })("/repo", START, NEXT);
    // No pathspec after `--`: a pathspec built from the directories that exist
    // now would leave out a package the update removed.
    expect(calls).toEqual([
      { args: ["diff", "--name-only", "--no-renames", "-z", START, NEXT, "--"], cwd: "/repo" },
    ]);
    expect(changed).toEqual(["packages/gone/src/index.ts", DOCS_FILE]);
  });

  test("a failing git is null, not an empty list", () => {
    expect(
      makeGitChangedFiles(() => ({ exitCode: 128, stdout: "" }))("/repo", START, NEXT)
    ).toBeNull();
    expect(makeGitChangedFiles(() => null)("/repo", START, NEXT)).toBeNull();
  });
});

describe("gitChangedFiles against this repository", () => {
  const repoRoot = `${import.meta.dir}/../../..`;

  test("a commit that is not in the checkout is null, not an empty list", () => {
    expect(gitChangedFiles(repoRoot, START, NEXT)).toBeNull();
  });

  test("a commit compared with itself has no changed files", () => {
    expect(gitChangedFiles(repoRoot, "HEAD", "HEAD")).toEqual([]);
  });

  test("a directory that is not a checkout is null", () => {
    expect(gitChangedFiles("/", "HEAD", "HEAD")).toBeNull();
  });
});

describe("exitForRestart", () => {
  const request: StaleExitRequest = {
    reason: "idle",
    startCommit: START,
    currentCommit: NEXT,
    changedFiles: [REVIEWER_FILE],
    changedFileCount: 1,
    waitedMs: 0,
    inflightCount: 0,
  };

  function deps(gracefulShutdown: () => Promise<void>) {
    const calls: string[] = [];
    const exits: number[] = [];
    const logged: Array<{ level: string; message: string; fields: Record<string, unknown> }> = [];
    const record = (level: string) => (message: string, fields: Record<string, unknown>) => {
      logged.push({ level, message, fields });
    };
    return {
      calls,
      exits,
      logged,
      deps: {
        gracefulShutdown: async () => {
          calls.push("shutdown");
          await gracefulShutdown();
        },
        exit: (code: number) => {
          calls.push("exit");
          exits.push(code);
        },
        log: { info: record("info"), warn: record("warn"), error: record("error") },
      },
    };
  }

  test("shuts down gracefully, then exits 0 so the supervisor respawns without counting a crash", async () => {
    const d = deps(async () => {});
    await exitForRestart(request, d.deps);
    expect(d.calls).toEqual(["shutdown", "exit"]);
    expect(d.exits).toEqual([0]);
    expect(d.logged[0]).toMatchObject({
      level: "warn",
      message: "staleness_exit.exiting",
      fields: { reason: "idle", startCommit: START, currentCommit: NEXT },
    });
  });

  test("a shutdown that throws still exits, with code 1", async () => {
    const d = deps(async () => {
      throw new Error("drain failed");
    });
    await exitForRestart(request, d.deps);
    expect(d.exits).toEqual([1]);
    expect(d.logged.at(-1)).toMatchObject({
      level: "error",
      message: "staleness_exit.shutdown_error",
      fields: { error: expect.stringContaining("drain failed") },
    });
  });
});

describe("StalenessExit: what /health says while a review holds the restart", () => {
  function stale(overrides: Partial<StalenessExitOptions> = {}) {
    const h = harness({ drainTimeoutMs: 280_000, ...overrides });
    h.state.head = NEXT;
    h.state.changed = ["services/reviewer/src/server.ts"];
    return h;
  }

  test("reports how long it has held, and the wait plus the drain as the limit", () => {
    const h = stale();
    expect(h.watcher.restartWait()).toBeNull();
    h.state.inflight = 2;
    h.watcher.tick();
    h.state.now += 90_000;

    expect(h.watcher.restartWait()).toEqual({
      waitsFor: "running-work",
      waitedSeconds: 90,
      maxWaitSeconds: 880,
    });
  });

  test("keeps reporting through the drain, on the same clock", () => {
    const h = stale();
    h.state.inflight = 1;
    h.watcher.tick();
    h.state.now += 600_000;
    h.watcher.tick();

    expect(h.exits.map((exit) => exit.reason)).toEqual(["busy_cap"]);
    expect(h.watcher.restartWait()).toEqual({
      waitsFor: "running-work",
      waitedSeconds: 600,
      maxWaitSeconds: 880,
    });
  });

  test("reports nothing once no work is running", () => {
    const h = stale();
    h.watcher.tick();

    expect(h.exits).toHaveLength(1);
    expect(h.watcher.restartWait()).toBeNull();
  });
});
