/**
 * The ops daemon's restart-onto-new-code watcher (mt#5508). Driven step by
 * step through `tick()` with an injected clock, HEAD reader and diff; no timer
 * runs and no git is spawned, apart from the two parser tests that feed a
 * fake git runner.
 */
import { describe, expect, test } from "bun:test";
import {
  DISABLE_ENV_VAR,
  filesThatStaleTheOpsDaemon,
  gitChangedFiles,
  OpsStalenessExit,
  readGitHead,
  type StaleExitRequest,
} from "./staleness-exit";

const START = "1111111111111111111111111111111111111111";
const NEXT = "2222222222222222222222222222222222222222";
const LATER = "3333333333333333333333333333333333333333";
const START_MS = Date.parse("2026-12-20T03:00:00.000Z");
const CHECK_MS = 60_000;
const BUSY_CAP_MS = 45 * 60_000;
const LOOP_FILE = "src/commands/ops/package-lifecycle-tick.ts";

function watcher(
  overrides: {
    startCommit?: string | null;
    env?: Record<string, string | undefined>;
  } = {}
) {
  const world = {
    nowMs: START_MS,
    head: START as string | null,
    changed: [] as string[] | null,
    inflight: 0,
    diffs: 0,
  };
  const exits: StaleExitRequest[] = [];
  const logged: string[] = [];
  const staleness = new OpsStalenessExit({
    startCommit: overrides.startCommit === undefined ? START : overrides.startCommit,
    repoRoot: "/repo",
    inflightCount: () => world.inflight,
    requestExit: (request) => exits.push(request),
    log: {
      info: (message) => logged.push(message),
      warn: (message) => logged.push(message),
    },
    env: overrides.env ?? {},
    readHead: () => world.head,
    changedFiles: () => {
      world.diffs++;
      return world.changed;
    },
    now: () => world.nowMs,
    checkIntervalMs: CHECK_MS,
    busyCapMs: BUSY_CAP_MS,
  });
  return { staleness, world, exits, logged };
}

describe("filesThatStaleTheOpsDaemon", () => {
  test("anything the CLI entry loads counts: src and every package's src", () => {
    const files = [
      LOOP_FILE,
      "src/commands/ops/loop-host.ts",
      "src/adapters/shared/commands/tasks.ts",
      "packages/domain/src/tasks/task-service.ts",
      "packages/shared/src/logger.ts",
      "src/generated/completion-manifest.json",
    ];
    expect(filesThatStaleTheOpsDaemon(files)).toEqual(files);
  });

  test("dependency changes count", () => {
    expect(filesThatStaleTheOpsDaemon(["package.json", "bun.lock"])).toEqual([
      "package.json",
      "bun.lock",
    ]);
  });

  test("tests, the web frontend, the tray, docs and other services do not", () => {
    expect(
      filesThatStaleTheOpsDaemon([
        "src/commands/ops/start-command.test.ts",
        "packages/domain/src/tasks/task-service.spec.ts",
        "src/cockpit/web/pages/Services.tsx",
        "cockpit-tray/src-tauri/src/supervisor.rs",
        "docs/deployment-platforms.md",
        "services/reviewer/src/server.ts",
        "packages/domain/package.json",
        "scripts/verify-ops-loops-local.ts",
      ])
    ).toEqual([]);
  });
});

describe("OpsStalenessExit", () => {
  test("an unmoved checkout never asks for an exit and never diffs", () => {
    const { staleness, world, exits } = watcher();
    staleness.tick();
    world.nowMs += CHECK_MS;
    staleness.tick();
    expect(exits).toEqual([]);
    expect(world.diffs).toBe(0);
  });

  test("a move that touches loaded code exits at once when no tick is running", () => {
    const { staleness, world, exits } = watcher();
    world.head = NEXT;
    world.changed = [LOOP_FILE, "docs/x.md"];
    staleness.tick();
    expect(exits).toEqual([
      {
        reason: "idle",
        startCommit: START,
        currentCommit: NEXT,
        changedFiles: [LOOP_FILE],
        changedFileCount: 1,
        waitedMs: 0,
        inflightCount: 0,
      },
    ]);
  });

  test("it waits for a running tick and exits once the tick has settled", () => {
    const { staleness, world, exits } = watcher();
    world.head = NEXT;
    world.changed = [LOOP_FILE];
    world.inflight = 1;
    staleness.tick();
    expect(exits).toEqual([]);
    expect(staleness.isPending()).toBe(true);

    world.nowMs += 38_000;
    staleness.tick();
    expect(exits).toEqual([]);

    world.inflight = 0;
    world.nowMs += 2_000;
    staleness.tick();
    expect(exits.map((e) => [e.reason, e.waitedMs, e.inflightCount])).toEqual([
      ["idle", 40_000, 0],
    ]);
  });

  test("the exit is asked for once, however many steps follow", () => {
    const { staleness, world, exits } = watcher();
    world.head = NEXT;
    world.changed = [LOOP_FILE];
    staleness.tick();
    world.nowMs += CHECK_MS;
    staleness.tick();
    staleness.tick();
    expect(exits).toHaveLength(1);
    expect(staleness.isPending()).toBe(false);
  });

  test("a tick that never settles is waited for up to the cap, then the exit proceeds", () => {
    const { staleness, world, exits } = watcher();
    world.head = NEXT;
    world.changed = [LOOP_FILE];
    world.inflight = 1;
    staleness.tick();
    world.nowMs += BUSY_CAP_MS - 1;
    staleness.tick();
    expect(exits).toEqual([]);
    world.nowMs += 1;
    staleness.tick();
    expect(exits.map((e) => [e.reason, e.inflightCount])).toEqual([["busy_cap", 1]]);
  });

  test("a move that touches nothing the daemon loads is remembered and not diffed again", () => {
    const { staleness, world, exits } = watcher();
    world.head = NEXT;
    world.changed = ["docs/x.md", "cockpit-tray/src-tauri/src/menu.rs"];
    staleness.tick();
    world.nowMs += CHECK_MS;
    staleness.tick();
    expect(exits).toEqual([]);
    expect(world.diffs).toBe(1);

    world.head = LATER;
    world.changed = [LOOP_FILE];
    world.nowMs += CHECK_MS;
    staleness.tick();
    expect(exits.map((e) => e.currentCommit)).toEqual([LATER]);
  });

  test("HEAD is re-read once per check interval, not on every step", () => {
    const { staleness, world, exits } = watcher();
    staleness.tick();
    world.head = NEXT;
    world.changed = [LOOP_FILE];
    world.nowMs += CHECK_MS - 1;
    staleness.tick();
    expect(exits).toEqual([]);
    world.nowMs += 1;
    staleness.tick();
    expect(exits).toHaveLength(1);
  });

  test("when git cannot say what changed, nothing is decided and the next check asks again", () => {
    const { staleness, world, exits } = watcher();
    world.head = NEXT;
    world.changed = null;
    staleness.tick();
    expect(exits).toEqual([]);
    world.changed = [LOOP_FILE];
    world.nowMs += CHECK_MS;
    staleness.tick();
    expect(exits).toHaveLength(1);
  });

  test("an unreadable HEAD is not a move", () => {
    const { staleness, world, exits } = watcher();
    world.head = null;
    staleness.tick();
    expect(exits).toEqual([]);
    expect(world.diffs).toBe(0);
  });

  test("disabled by the variable, and outside a checkout", () => {
    const off = watcher({ env: { [DISABLE_ENV_VAR]: "1" } });
    expect(off.staleness.disabledReason()).toBe(`${DISABLE_ENV_VAR} is set`);
    expect(off.staleness.start()).toBe(false);
    off.world.head = NEXT;
    off.world.changed = [LOOP_FILE];
    off.staleness.tick();
    expect(off.exits).toEqual([]);

    const noCheckout = watcher({ startCommit: null });
    expect(noCheckout.staleness.start()).toBe(false);
    expect(noCheckout.logged).toEqual(["ops_staleness_exit.disabled"]);
  });

  test("a step that throws is logged and does not escape", () => {
    const { staleness, world, logged } = watcher();
    world.head = NEXT;
    world.changed = [LOOP_FILE];
    const broken = new OpsStalenessExit({
      startCommit: START,
      repoRoot: "/repo",
      inflightCount: () => {
        throw new Error("health unreadable");
      },
      requestExit: () => {},
      log: { info: (m) => logged.push(m), warn: (m) => logged.push(m) },
      env: {},
      readHead: () => NEXT,
      changedFiles: () => [LOOP_FILE],
      now: () => world.nowMs,
    });
    expect(() => broken.tick()).not.toThrow();
    expect(logged).toContain("ops_staleness_exit.tick_error");
    expect(staleness.isPending()).toBe(false);
  });
});

describe("git readers", () => {
  test("readGitHead returns the trimmed commit, and null when git fails or prints nothing", () => {
    expect(readGitHead("/repo", () => ({ exitCode: 0, stdout: `${START}\n` }))).toBe(START);
    expect(readGitHead("/repo", () => ({ exitCode: 128, stdout: "" }))).toBeNull();
    expect(readGitHead("/repo", () => ({ exitCode: 0, stdout: "\n" }))).toBeNull();
    expect(readGitHead("/repo", () => null)).toBeNull();
  });

  test("gitChangedFiles compares the whole tree without rename detection", () => {
    const calls: string[][] = [];
    const files = gitChangedFiles("/repo", START, NEXT, (args) => {
      calls.push([...args]);
      return { exitCode: 0, stdout: `${LOOP_FILE}\0src/naïve.ts\0` };
    });
    expect(files).toEqual([LOOP_FILE, "src/naïve.ts"]);
    expect(calls).toEqual([["diff", "--name-only", "--no-renames", "-z", START, NEXT, "--"]]);
    expect(gitChangedFiles("/repo", START, NEXT, () => ({ exitCode: 1, stdout: "" }))).toBeNull();
    expect(gitChangedFiles("/repo", START, NEXT, () => null)).toBeNull();
  });
});

describe("OpsStalenessExit: what /health says while a loop holds the restart", () => {
  test("reports the held time and the limit, and nothing once idle", () => {
    const { staleness, world } = watcher();
    world.head = NEXT;
    world.changed = [LOOP_FILE];
    world.inflight = 1;
    staleness.tick();
    world.nowMs += 90_000;

    expect(staleness.restartWait()).toEqual({
      waitsFor: "running-work",
      waitedSeconds: 90,
      maxWaitSeconds: BUSY_CAP_MS / 1000,
    });
    world.inflight = 0;
    expect(staleness.restartWait()).toBeNull();
  });
});
