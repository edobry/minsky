import { describe, expect, it } from "bun:test";
import { FULL_SUITE_PER_TEST_TIMEOUT_MS } from "./spawn-with-watchdog";
import {
  discoverTestFiles,
  EXCLUDE_DIR_PREFIXES,
  shouldExclude,
  toBunTestArgs,
} from "./run-tests-main";

/* eslint-disable custom/no-real-fs-in-tests -- the discoverTestFiles cross-collision invariant
   test below walks the REAL repo file tree (readdirSync/statSync) to check every discovered
   test-file path against EXCLUDE_DIR_PREFIXES; exercising real fs traversal against the actual
   repo IS the contract under test (the invariant only means something against real, current
   paths), mirroring scripts/run-tests-main-sharded.test.ts's identical justification for the
   same rule. The process-boundary tests also need a real, isolated tree so
   the runner can discover just the probe and its child can load it. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The real, currently-existing file pair in this repo whose relative paths
// exhibit the substring collision this file's tests reproduce (see
// scripts/run-tests-main-sharded.ts's header docstring / this file's own
// header docstring "Cross-file substring-collision hardening" for the full
// explanation): `REAL_COLLISION_SHORT_PATH` is a literal substring of
// `REAL_COLLISION_LONG_PATH`.
const REAL_COLLISION_SHORT_PATH = "src/composition/container.test.ts";

// mt#3704: derived from the shared constant so this fixture does not become a
// second place the number has to be kept in step. NOTE this is the args THIS
// TEST spawns bun with, not an assertion about what the runner produces — the
// single-sourcing guard is `per-test-timeout-single-source.test.ts`.
const BUN_TEST_PRELOAD_ARGS = [
  "--preload",
  "./tests/setup.ts",
  `--timeout=${FULL_SUITE_PER_TEST_TIMEOUT_MS}`,
];

describe("shouldExclude", () => {
  it("excludes an exact prefix path and anything nested under it", () => {
    expect(shouldExclude("src/cockpit/web")).toBe(true);
    expect(shouldExclude("src/cockpit/web/App.test.ts")).toBe(true);
    expect(shouldExclude("src/cockpit/web/lib/entity-codec.test.ts")).toBe(true);
  });

  it("does not exclude a sibling directory that merely shares a prefix string", () => {
    expect(shouldExclude("src/cockpit/web-dist.test.ts")).toBe(false);
  });

  it("includes a regular src file", () => {
    expect(shouldExclude("src/domain/tasks.test.ts")).toBe(false);
  });
});

describe("toBunTestArgs", () => {
  it("prefixes every file path with ./", () => {
    expect(toBunTestArgs(["src/a.test.ts", "src/b.test.ts"])).toEqual([
      "./src/a.test.ts",
      "./src/b.test.ts",
    ]);
  });

  it("returns an empty array for an empty input", () => {
    expect(toBunTestArgs([])).toEqual([]);
  });

  it("is idempotent -- does not double-prefix a path that already starts with ./, ../, or /", () => {
    expect(toBunTestArgs(["./src/a.test.ts"])).toEqual(["./src/a.test.ts"]);
    expect(toBunTestArgs(["../src/a.test.ts"])).toEqual(["../src/a.test.ts"]);
    expect(toBunTestArgs(["/abs/src/a.test.ts"])).toEqual(["/abs/src/a.test.ts"]);
  });
});

describe("discoverTestFiles", () => {
  it("lists every src/mcp test file, at any depth (mt#5868)", () => {
    const expected = [...new Bun.Glob("src/mcp/**/*.test.ts").scanSync(".")].sort();
    expect(expected.some((f) => f.startsWith("src/mcp/stdio-proxy/"))).toBe(true);
    expect(discoverTestFiles().filter((f) => f.startsWith("src/mcp/"))).toEqual(expected);
  });
});

describe("discoverTestFiles / shouldExclude (mt#3014 substring-collision invariant)", () => {
  it("never returns a file under any EXCLUDE_DIR_PREFIXES directory", () => {
    const files = discoverTestFiles();
    for (const prefix of EXCLUDE_DIR_PREFIXES) {
      expect(files.some((f) => f === prefix || f.startsWith(`${prefix}/`))).toBe(false);
    }
  });

  it(
    "structural invariant: no included file's path is a literal substring of an excluded " +
      "file's path (would leak an excluded file into run-tests-main.ts's bun test invocation " +
      "even WITHOUT the ./-prefix fix -- this test documents that today's file tree has zero " +
      "such collisions, so a future addition that introduces one fails loudly here)",
    () => {
      const included = discoverTestFiles();
      const includedSet = new Set(included);

      // Walk the whole repo (minus bun's hard-excluded node_modules/.git) the
      // same way scripts/run-tests-main.ts's own `walk` does, but WITHOUT
      // applying shouldExclude, to get at least the candidate pool bun itself
      // would consider (it leaves out bunfig.toml's pathIgnorePatterns).
      const { readdirSync, statSync } = require("node:fs") as typeof import("node:fs");
      const { join, relative } = require("node:path") as typeof import("node:path");

      function walkAll(dir: string, out: string[]): void {
        let entries: string[];
        try {
          entries = readdirSync(dir);
        } catch {
          return;
        }
        for (const entry of entries) {
          const full = join(dir, entry);
          const rel = relative(".", full).split("\\").join("/");
          if (rel === "node_modules" || rel.startsWith("node_modules/")) continue;
          if (rel === ".git" || rel.startsWith(".git/")) continue;
          let info: ReturnType<typeof statSync>;
          try {
            info = statSync(full);
          } catch {
            continue;
          }
          if (info.isDirectory()) walkAll(full, out);
          else if (entry.endsWith(".test.ts")) out.push(rel);
        }
      }

      const allFiles: string[] = [];
      walkAll(".", allFiles);
      const excludedFiles = allFiles.filter((f) => !includedSet.has(f));

      const collisions: Array<{ excluded: string; matchedArg: string }> = [];
      for (const excluded of excludedFiles) {
        for (const inc of included) {
          if (excluded.includes(inc)) {
            collisions.push({ excluded, matchedArg: inc });
          }
        }
      }

      expect(collisions).toEqual([]);
    }
  );
});

describe(
  "cross-file substring-collision: the real src/composition/container.test.ts collision " +
    "(mt#3014, mirrors scripts/run-tests-main-sharded.test.ts's already-validated repro)",
  () => {
    it("an UN-prefixed positional arg leaks the sibling file in (the bug this fix closes)", async () => {
      const proc = Bun.spawn(["bun", "test", ...BUN_TEST_PRELOAD_ARGS, REAL_COLLISION_SHORT_PATH], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stderr] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
      // Both files ran -- 2 files, not 1 -- demonstrating the un-prefixed collision.
      expect(/Ran \d+ tests? across 2 files?/.test(stderr)).toBe(true);
    }, 30000);

    it("the ./-prefixed positional arg (this fix's toBunTestArgs) runs ONLY the intended file", async () => {
      const [prefixedArg] = toBunTestArgs([REAL_COLLISION_SHORT_PATH]);
      if (prefixedArg === undefined) {
        throw new Error("internal: toBunTestArgs returned an empty array");
      }
      const proc = Bun.spawn(["bun", "test", ...BUN_TEST_PRELOAD_ARGS, prefixedArg], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stderr] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
      expect(/Ran \d+ tests? across 1 files?/.test(stderr)).toBe(true);
      // Explicit singular-form check (R1 review, mt#3014): the loose "files?"
      // regex above would still match a regression to plural "1 files" (bun
      // never actually emits that grammatically-inconsistent form, but the
      // regex alone wouldn't catch a typo/logic bug that produced it) --
      // assert the EXACT singular text bun emits for a genuinely single-file
      // run.
      expect(stderr).toContain("across 1 file.");
    }, 30000);
  }
);

describe("the main runner's wall-clock budget", () => {
  // Exercise both subprocess boundaries. Checking only the runner's own budget
  // would miss an override inherited by tests that resolve unrelated deadlines.
  const watchdog = join(import.meta.dir, "spawn-with-watchdog.ts");
  const nestedBudget = (expectedTotal: number) => `import { expect, test } from "bun:test";
import { resolveWatchdogBudgetMs, WATCHDOG_BUDGETS_MS } from ${JSON.stringify(watchdog)};
test("nested budget", () => {
  expect(process.env.DEBUG_TESTS).toBe("1");
  expect(resolveWatchdogBudgetMs(WATCHDOG_BUDGETS_MS.RELATED_TESTS_TOTAL)).toBe(${expectedTotal});
  expect(resolveWatchdogBudgetMs(WATCHDOG_BUDGETS_MS.RELATED_TESTS_PARTITION)).toBe(60_000);
});`;

  function runProbe(override: string | undefined, probe = nestedBudget(90_000)) {
    const root = mkdtempSync(join(tmpdir(), "main-budget-"));
    try {
      mkdirSync(join(root, "tests"));
      mkdirSync(join(root, "src"));
      writeFileSync(join(root, "tests/setup.ts"), "");
      writeFileSync(join(root, "src/budget.test.ts"), probe);
      const result = Bun.spawnSync(
        [process.execPath, "--no-env-file", join(import.meta.dir, "run-tests-main.ts")],
        {
          cwd: root,
          env: {
            PATH: process.env.PATH,
            DEBUG_TESTS: "1",
            MINSKY_TEST_WATCHDOG_MS: override,
          },
          timeout: 20_000,
          stdout: "pipe",
          stderr: "pipe",
        }
      );
      return { code: result.exitCode, output: result.stdout.toString() + result.stderr.toString() };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("keeps the normal budgets when no caller allowance is set", () => {
    const run = runProbe(undefined);
    expect(run.output).toContain("(pass) nested budget");
    expect(run.code).toBe(0);
  }, 30_000);

  it("consumes a raised caller allowance before starting the tests", () => {
    const run = runProbe("2700000");
    expect(run.output).toContain("(pass) nested budget");
    expect(run.code).toBe(0);
  }, 30_000);

  it("a failed child fails the run", () => {
    const run = runProbe("2700000", nestedBudget(90_001));
    expect(run.output).toContain("(fail) nested budget");
    expect(run.code).toBe(1);
  }, 30_000);

  it("stops the tests when the caller's allowance runs out", () => {
    // The child ends by itself after 10 s and would pass. The default is 15 minutes.
    const run = runProbe(
      "1000",
      `import { test } from "bun:test";
test("outlives the allowance", () => Bun.sleep(10_000), 15_000);`
    );
    expect(run.output).toContain("::error::");
    expect(run.output).toContain("run-tests-main.ts");
    expect(run.output).not.toContain("(pass) outlives the allowance");
    expect(run.code).toBeGreaterThan(0);
  }, 30_000);

  // A direct run of the related-test gate keeps its own deliberate override.
  function gatePartitionBudget(override: string | undefined): unknown {
    const root = mkdtempSync(join(tmpdir(), "related-budget-"));
    try {
      mkdirSync(join(root, "src"));
      writeFileSync(join(root, "src/foo.ts"), "export const foo = 1;\n");
      writeFileSync(
        join(root, "src/foo.test.ts"),
        'import { foo } from "./foo";\ntest("foo", () => foo);\n'
      );
      const gate = join(import.meta.dir, "run-related-tests.ts");
      writeFileSync(
        join(root, "probe.ts"),
        `import { runFastRelatedTestGate } from ${JSON.stringify(gate)};
const budgets: unknown[] = [];
await runFastRelatedTestGate(["src/foo.ts"], ${JSON.stringify(root)}, {
  runBunTest: async (_files, _preload, _ignore, _cwd, budgetMs) => {
    budgets.push(budgetMs);
    return { exitCode: 1, combined: "", report: undefined, timedOut: true,
      elapsedMs: 0, budgetMs: budgetMs ?? 0, timeoutMessage: "stopped" };
  },
});
console.log("BUDGETS " + JSON.stringify(budgets));`
      );
      const result = Bun.spawnSync([process.execPath, "--no-env-file", join(root, "probe.ts")], {
        cwd: root,
        env: { PATH: process.env.PATH, MINSKY_TEST_WATCHDOG_MS: override },
        timeout: 20_000,
        stdout: "pipe",
        stderr: "pipe",
      });
      const line = /^BUDGETS (.+)$/m.exec(result.stdout.toString())?.[1];
      return line === undefined ? result.stderr.toString() : JSON.parse(line)[0];
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("the related-test gate hands an explicit override to its partition", () => {
    expect(gatePartitionBudget(undefined)).toBe(60_000);
    const budget = gatePartitionBudget("30000");
    expect(budget).toBeGreaterThan(29_000);
    expect(budget).toBeLessThanOrEqual(30_000);
  }, 45_000);
});
