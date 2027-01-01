/** The background build that git's post-merge hook starts (mt#5975). */
/* eslint-disable custom/no-real-fs-in-tests -- the record is a file that other processes read */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUILD_LIMIT_MS,
  lastBuildPath,
  lastBuildProblem,
  readLastBuild,
  type LastBuild,
} from "../../packages/shared/src/last-build";
import { buildUntilCurrent } from "../../scripts/build-after-merge";
import { clockShiftSource } from "../clock-shift";

const REPO = join(import.meta.dir, "../..");
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "minsky-build-after-merge-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const leave = (last: LastBuild) => writeFileSync(lastBuildPath(root), JSON.stringify(last));
const BUILD = { commit: "0123456789abcdef", startedAt: new Date().toISOString() };

/** Runs the loop on a checkout that `during` can move while a build runs. */
function runLoop(during: (move: (commit: string) => void) => string | null) {
  let commit = "first";
  const built: string[] = [];
  buildUntilCurrent({
    root,
    pid: process.pid,
    head: () => commit,
    build: () => {
      built.push(commit);
      return during((next) => (commit = next));
    },
  });
  return built;
}

test("builds again when a merge moved the checkout during a build", () => {
  const merges = ["second", "third"];
  const built = runLoop((move) => {
    const next = merges.shift();
    if (next) move(next);
    return null;
  });
  expect(built).toEqual(["first", "second", "third"]);
  expect(readLastBuild(root)).toMatchObject({ commit: "third" });
  expect(lastBuildProblem(root)).toBeNull();
});

test("starts nothing while another process builds", () => {
  leave({ ...BUILD, pid: process.ppid });
  expect(runLoop(() => null)).toEqual([]);
  expect(readLastBuild(root)?.pid).toBe(process.ppid);
});

test("takes over from a build that is long over its limit, whoever has its process id now", () => {
  const startedAt = new Date(Date.now() - 2 * BUILD_LIMIT_MS).toISOString();
  leave({ ...BUILD, startedAt, pid: process.ppid });
  expect(lastBuildProblem(root)).toContain("was stopped");
  expect(runLoop(() => null)).toEqual(["first"]);
});

test("takes over from a process that was stopped", () => {
  leave({ ...BUILD, pid: Bun.spawnSync(["true"]).pid });
  expect(runLoop(() => null)).toEqual(["first"]);
});

describe("what it says about the last build", () => {
  test("a failed one: which, and why", () => {
    runLoop(() => "see the log");
    expect(lastBuildProblem(root)).toMatch(/^the build of first, .* failed: see the log$/);
  });

  test("a stopped one", () => {
    leave({ ...BUILD, pid: 1 });
    expect(lastBuildProblem(root, () => "dead")).toBe(
      `the build of 012345678, started ${BUILD.startedAt}, was stopped before it was done`
    );
  });

  test("nothing while it runs, or when none ever ran", () => {
    expect(lastBuildProblem(root)).toBeNull();
    leave({ ...BUILD, pid: 1 });
    expect(lastBuildProblem(root, () => "alive")).toBeNull();
  });
});

test("the build outlives the git command that started it", async () => {
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(
      ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
      { cwd: root, stderr: "pipe", timeout: 10_000 }
    );
    if (!result.success) throw new Error(result.stderr.toString());
  };
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ scripts: { build: "sleep 2 && echo done > built.txt" } })
  );
  git("init", "--quiet");
  git("add", "package.json");
  git("commit", "--quiet", "--no-verify", "--message", "first");

  // As git runs its hook: a shell that waits for the script. Then all of it is killed.
  const command = `bun ${join(REPO, "scripts/build-after-merge.ts")}; sleep 30`;
  const hook = spawn("sh", ["-c", command], { cwd: root, detached: true, stdio: "ignore" });
  const hookEnded = new Promise((resolve) => hook.once("exit", resolve));
  const deadline = performance.now() + 20_000;
  const until = async (condition: () => boolean) => {
    while (!condition() && performance.now() < deadline) await Bun.sleep(50);
    expect(condition()).toBe(true);
  };
  await until(() => readLastBuild(root) !== null);
  process.kill(-Number(hook.pid), "SIGKILL");
  await hookEnded;
  expect(existsSync(join(root, "built.txt"))).toBe(false);

  await until(() => readLastBuild(root)?.finishedAt !== undefined);
  expect(String(readFileSync(join(root, "built.txt"), "utf8"))).toBe("done\n");
  expect(lastBuildProblem(root)).toBeNull();
}, 30_000);

test("only the local operator sees the build log and diagnostic fields", () => {
  const log = "/Users/invented/private/build.log";
  // Poll in a separate process so requests cannot change this process's watchdog count.
  // It judges the times written here, so it gets this process's clock.
  const probe = `
    ${clockShiftSource()}
    await import("./src/reflect-polyfill");
    const { mountHealthRoutes } = await import("./src/cockpit/routes/health");
    const routes = new Map();
    const root = process.argv.at(-1);
    mountHealthRoutes({ get: (path, handler) => routes.set(path, handler) }, {
      indexHtml: null,
      serverDirname: root,
      availableWidgets: new Map(),
      repoRoot: root,
      refreshDb: async () => {},
      launchJobWatch: { current: () => ({ state: "not-checked", slowed: [], checkedAt: null }) },
    });
    routes.get("/api/health")({}, { json: (value) => console.log(JSON.stringify(value)) });
  `;
  const readHealth = () => {
    const result = Bun.spawnSync(["bun", "-e", probe, root], {
      cwd: REPO,
      stderr: "pipe",
      timeout: 10_000,
    });
    if (!result.success) throw new Error(result.stderr.toString());
    const body = result.stdout.toString();
    expect(body).not.toMatch(/private|invented/);
    return JSON.parse(body);
  };
  const failed = {
    pid: 23,
    commit: "private-commit",
    startedAt: BUILD.startedAt,
    finishedAt: BUILD.startedAt,
    error: `private-diagnostic see ${log}`,
  };
  leave(failed);
  expect(lastBuildProblem(root)).toContain(log);
  expect(readHealth()).toMatchObject({
    page: { present: true, buildProblem: "The last build failed." },
  });

  writeFileSync(lastBuildPath(root), JSON.stringify({ ...failed, commit: null }));
  expect(readHealth()).toMatchObject({ status: "ok" });
  // A process that is alive on every machine, so that only the age can tell the build is over.
  const startedAt = new Date(Date.now() - 2 * BUILD_LIMIT_MS).toISOString();
  leave({ ...BUILD, pid: process.pid, startedAt });
  expect(readHealth()).toMatchObject({ page: { buildProblem: "The last build was interrupted." } });
  leave({ ...BUILD, pid: 23, finishedAt: BUILD.startedAt });
  expect(readHealth()).toMatchObject({ page: { buildProblem: null } });
});

test("a malformed start time cannot let a live PID block a fresh build", () => {
  leave({ pid: process.pid, commit: "invalid", startedAt: "private-start" });
  expect(runLoop(() => null)).toEqual(["first"]);
  expect(readLastBuild(root)?.commit).toBe("first");
});
