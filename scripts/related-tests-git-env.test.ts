/**
 * mt#5381: the pre-commit related-test gate must not hand a git hook's
 * repository-local environment to the tests it runs.
 *
 * `git commit -a` runs hooks with `GIT_INDEX_FILE` pointing at a temporary
 * index. Real-git tests that build their own throwaway repositories then wrote
 * their objects into THAT index, and the commit failed building its tree on an
 * entry (`a.txt`) that was never staged.
 */
/* eslint-disable custom/no-real-fs-in-tests -- the runner spawns a real `bun test` on a real file; a per-run mkdtemp keeps the rule's fixed-path race from applying. */
import { describe, test, expect, afterEach } from "bun:test";
import { execFileSync } from "child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { mergeChildEnv, spawnWithWatchdog } from "./spawn-with-watchdog";
import { GIT_REPO_LOCAL_ENV_VARS, relatedTestEnv, runBunTest } from "./run-related-tests";
import { stripAnsi } from "./run-tests-main-sharded";
import { reportsSeed } from "./test-order-seed";

const LEAK = "/nonexistent/hook-temporary-index";
/** The test order of the real test file that the gate's runner is started on below. */
const NESTED_SEED = 31;
const saved = process.env.GIT_INDEX_FILE;

afterEach(() => {
  if (saved === undefined) delete process.env.GIT_INDEX_FILE;
  else process.env.GIT_INDEX_FILE = saved;
});

describe("mergeChildEnv (mt#5381)", () => {
  test("a key set to undefined is removed, not inherited", () => {
    const merged = mergeChildEnv({ KEEP: "1", DROP: "x" }, { DROP: undefined, ADD: "2" });
    expect(merged).toEqual({ KEEP: "1", ADD: "2" });
    expect("DROP" in merged).toBe(false);
  });
});

describe("related-test child environment (mt#5381)", () => {
  test("relatedTestEnv unsets every repo-local git variable and keeps AGENT", () => {
    const env = relatedTestEnv();
    expect(env.AGENT).toBe("1");
    for (const name of GIT_REPO_LOCAL_ENV_VARS) {
      expect(name in env).toBe(true);
      expect(env[name]).toBeUndefined();
    }
  });

  test("AT: runBunTest does not hand a leaked GIT_INDEX_FILE to the tests it runs", async () => {
    // The production path: the gate's own runner, against a test that fails
    // if it can see the hook's index.
    const dir = mkdtempSync(join(tmpdir(), "mt5381-related-env-"));
    try {
      const preload = join(dir, "preload.ts");
      writeFileSync(preload, "");
      const probeTest = join(dir, "probe.test.ts");
      writeFileSync(
        probeTest,
        [
          `import { test, expect } from "bun:test";`,
          `test("no inherited index", () => {`,
          `  expect(process.env.GIT_INDEX_FILE).toBeUndefined();`,
          `});`,
        ].join("\n")
      );
      process.env.GIT_INDEX_FILE = LEAK;
      const result = await runBunTest([probeTest], preload, undefined, dir, 30000);
      expect(result.combined).toContain("1 pass");
      expect(result.exitCode).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("AT2: the gate runs real-git tests without touching a leaked temporary index", async () => {
    // The spec's acceptance test: a hook-style temporary index, the gate's own
    // runner, and a test file that builds real repositories (`a.txt` among them).
    const dir = mkdtempSync(join(tmpdir(), "mt5381-temp-index-"));
    try {
      const indexFile = join(dir, "index");
      // The fixture's own git commands must not inherit a hook's repo-local
      // variables either: run inside `git commit`, they would otherwise act on
      // the committing repository.
      const isolated: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined && !GIT_REPO_LOCAL_ENV_VARS.includes(k)) isolated[k] = v;
      }
      const env = { ...isolated, GIT_INDEX_FILE: indexFile };
      execFileSync("git", ["init", "-q", join(dir, "repo")], { env: isolated });
      writeFileSync(join(dir, "repo", "staged.txt"), "staged\n");
      execFileSync("git", ["-C", join(dir, "repo"), "add", "staged.txt"], { env });
      const before = readFileSync(indexFile);

      process.env.GIT_INDEX_FILE = indexFile;
      const result = await runBunTest(
        ["./packages/domain/src/git/status-operations.test.ts"],
        "./tests/setup.ts",
        undefined,
        undefined,
        120000,
        NESTED_SEED
      );

      // The order of this nested run is the seed's, not one that bun draws anew each time: the
      // seed of the run around it would otherwise not repeat this test.
      expect({
        exitCode: result.exitCode,
        shuffledWithItsSeed: reportsSeed(stripAnsi(result.combined), NESTED_SEED),
      }).toEqual({ exitCode: 0, shuffledWithItsSeed: true });
      expect(readFileSync(indexFile).equals(before)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a leaked GIT_INDEX_FILE does not reach a child given relatedTestEnv", async () => {
    process.env.GIT_INDEX_FILE = LEAK;
    const probe = "console.log(JSON.stringify(process.env.GIT_INDEX_FILE ?? null))";

    const leaked = await spawnWithWatchdog(["bun", "-e", probe], {
      budgetMs: 15000,
      env: { AGENT: "1" },
    });
    // Precondition: the old `env: { AGENT: "1" }` shape DOES pass it through.
    expect(leaked.stdout.trim()).toBe(JSON.stringify(LEAK));

    const result = await spawnWithWatchdog(["bun", "-e", probe], {
      budgetMs: 15000,
      env: relatedTestEnv(),
    });
    expect(result.stdout.trim()).toBe("null");
  });
});
