import { describe, expect, test } from "bun:test";
import {
  DISABLE_ENV_VAR,
  StalenessExit,
  discoverSourceRoots,
  exitForRestart,
  gitChangedFiles,
  isRuntimeSourceFile,
  type ChangedFilesFn,
  type SourceRootsFs,
  type StaleExitRequest,
  type StalenessExitOptions,
} from "./staleness-exit";

const START = "a".repeat(40);
const NEXT = "b".repeat(40);
const LATER = "c".repeat(40);
const REVIEWER_ROOT = "services/reviewer/src/";
const DOMAIN_ROOT = "packages/domain/src/";
const REVIEWER_FILE = `${REVIEWER_ROOT}server.ts`;
const REVIEWER_TEST_FILE = `${REVIEWER_ROOT}server.test.ts`;
const DOMAIN_FILE = `${DOMAIN_ROOT}errors/index.ts`;

interface Harness {
  watcher: StalenessExit;
  exits: StaleExitRequest[];
  logs: Array<{ message: string; fields: Record<string, unknown> }>;
  diffCalls: Array<{ from: string; to: string; roots: readonly string[] }>;
  state: { head: string | null; changed: string[] | null; inflight: number; now: number };
}

function harness(overrides: Partial<StalenessExitOptions> = {}): Harness {
  const state: Harness["state"] = { head: START, changed: [], inflight: 0, now: 1_000_000 };
  const exits: StaleExitRequest[] = [];
  const logs: Harness["logs"] = [];
  const diffCalls: Harness["diffCalls"] = [];
  const changedFiles: ChangedFilesFn = (_root, from, to, roots) => {
    diffCalls.push({ from, to, roots });
    return state.changed;
  };
  const watcher = new StalenessExit({
    startCommit: START,
    inflightCount: () => state.inflight,
    requestExit: (request) => exits.push(request),
    log: {
      info: (message, fields) => logs.push({ message, fields }),
      warn: (message, fields) => logs.push({ message, fields }),
    },
    repoRoot: "/repo",
    env: {},
    readHead: () => state.head,
    changedFiles,
    discoverRoots: () => [REVIEWER_ROOT, DOMAIN_ROOT],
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

  test("a moved HEAD that changed nothing under the source roots is not stale", () => {
    const h = harness();
    h.state.head = NEXT;
    h.state.changed = [];
    h.watcher.tick();
    expect(h.diffCalls).toEqual([{ from: START, to: NEXT, roots: [REVIEWER_ROOT, DOMAIN_ROOT] }]);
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
    expect(h.diffCalls[1]).toMatchObject({ from: START, to: LATER });
  });

  test("a moved HEAD that changed only test files is not stale", () => {
    const h = harness();
    h.state.head = NEXT;
    h.state.changed = [REVIEWER_TEST_FILE, `${DOMAIN_ROOT}tasks/__fixtures__/sample.ts`];
    h.watcher.tick();
    expect(h.exits).toEqual([]);
    expect(h.watcher.isPending()).toBe(false);
  });

  test("a moved HEAD that changed a reviewer source file exits at once when idle", () => {
    const h = harness();
    h.state.head = NEXT;
    h.state.changed = [REVIEWER_FILE, REVIEWER_TEST_FILE];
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

  test("a change under a workspace package's src is stale too", () => {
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
    h.state.changed = Array.from({ length: 25 }, (_, i) => `services/reviewer/src/f${i}.ts`);
    h.watcher.tick();
    expect(h.exits[0]?.changedFiles.length).toBe(10);
    expect(h.exits[0]?.changedFileCount).toBe(25);
  });
});

describe("StalenessExit: waiting for reviews", () => {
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

  test("start runs the tick on a timer, and stop ends it", async () => {
    const h = harness({ idlePollMs: 5 });
    h.state.head = NEXT;
    h.state.changed = [REVIEWER_FILE];
    expect(h.watcher.start()).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(h.exits.length).toBe(1);
    h.watcher.stop();
  });
});

describe("discoverSourceRoots", () => {
  function fakeFs(packages: Record<string, boolean> | null): SourceRootsFs {
    return {
      listDirectories: () => {
        if (packages === null) throw new Error("ENOENT");
        return Object.keys(packages);
      },
      isDirectory: (path) => {
        const name = path.split("/").at(-2) ?? "";
        return packages?.[name] ?? false;
      },
    };
  }

  const OWN_ROOTS = [
    REVIEWER_ROOT,
    "services/reviewer/scripts/local-start.ts",
    "services/reviewer/scripts/local-start-lib.ts",
  ];

  test("the reviewer's own roots plus every package with a src directory, sorted", () => {
    const roots = discoverSourceRoots("/repo", fakeFs({ shared: true, domain: true, docs: false }));
    expect(roots).toEqual([...OWN_ROOTS, DOMAIN_ROOT, "packages/shared/src/"]);
  });

  test("a package nobody named in code is discovered", () => {
    const roots = discoverSourceRoots("/repo", fakeFs({ "zzz-future": true }));
    expect(roots).toContain("packages/zzz-future/src/");
  });

  test("a missing packages directory leaves the reviewer's own roots", () => {
    expect(discoverSourceRoots("/repo", fakeFs(null))).toEqual(OWN_ROOTS);
  });

  test("a directory name that could be read as pathspec magic is skipped", () => {
    const roots = discoverSourceRoots(
      "/repo",
      fakeFs({ ":(exclude)x": true, "a b": true, "ok-1.2_x": true })
    );
    expect(roots).toEqual([...OWN_ROOTS, "packages/ok-1.2_x/src/"]);
  });

  test("this repository's own layout resolves to real directories", () => {
    const repoRoot = `${import.meta.dir}/../../..`;
    const roots = discoverSourceRoots(repoRoot);
    expect(roots).toContain(DOMAIN_ROOT);
    expect(roots).toContain("packages/shared/src/");
  });
});

describe("isRuntimeSourceFile", () => {
  test.each([
    REVIEWER_FILE,
    "services/reviewer/scripts/local-start.ts",
    DOMAIN_FILE,
    "packages/shared/src/deployment/config.ts",
    "packages/domain/src/prompts/review.md",
    "packages/domain/src/latest/contest.ts",
  ])("%p is runtime source", (path) => {
    expect(isRuntimeSourceFile(path)).toBe(true);
  });

  test.each([
    REVIEWER_TEST_FILE,
    "packages/domain/src/parser.spec.ts",
    "packages/domain/src/ui/widget.test.tsx",
    "packages/domain/src/x.test.mts",
    "packages/domain/src/transcripts/__fixtures__/sample.ts",
    "packages/domain/src/detectors/__tests__/helper.ts",
    "packages/domain/src/tests/__mocks__/db.ts",
    "packages/domain/src/repo/fixtures/seed.ts",
    "fixtures/top-level.ts",
  ])("%p is not runtime source", (path) => {
    expect(isRuntimeSourceFile(path)).toBe(false);
  });
});

describe("gitChangedFiles against this repository", () => {
  const repoRoot = `${import.meta.dir}/../../..`;

  test("an empty root list is answered without running git", () => {
    expect(gitChangedFiles(repoRoot, START, NEXT, [])).toEqual([]);
  });

  test("a commit that is not in the checkout is null, not an empty list", () => {
    expect(gitChangedFiles(repoRoot, START, NEXT, [REVIEWER_ROOT])).toBeNull();
  });

  test("a commit compared with itself has no changed files", () => {
    expect(gitChangedFiles(repoRoot, "HEAD", "HEAD", [REVIEWER_ROOT])).toEqual([]);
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
