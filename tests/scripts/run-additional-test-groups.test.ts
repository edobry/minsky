import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createIsolatedServices } from "../../src/utils/test-utils/isolated-services";
import {
  FEWEST_FILES_TO_SPLIT,
  findSplitFault,
  splitAdditionalFiles,
} from "../../scripts/run-additional-test-groups";
import { additionalTestArgs, runGate, runStep, type StepRun } from "../../scripts/run-tests-gated";

describe("splitAdditionalFiles", () => {
  const ROOMY = { cores: 16, load: 2 };
  const listOf = (count: number) =>
    Array.from({ length: count }, (_, i) => `src/f${String(i).padStart(3, "0")}.test.ts`);
  const LARGE = listOf(FEWEST_FILES_TO_SPLIT);

  test("splits a large list in two halves that hold each file once, the same way each time", () => {
    const groups = splitAdditionalFiles(LARGE, {}, ROOMY, {});
    expect(groups.map((group) => group.length)).toEqual([113, 113]);
    expect(findSplitFault(LARGE, groups)).toBeUndefined();
    expect(splitAdditionalFiles(LARGE, {}, ROOMY, {})).toEqual(groups);
  });

  test("puts slow files in different groups", () => {
    const [slow = "", alsoSlow = ""] = LARGE;
    const weights = { [slow]: 9000, [alsoSlow]: 8000 };
    const groups = splitAdditionalFiles(LARGE, {}, ROOMY, weights);
    expect(groups.map((group) => group.includes(slow))).toEqual([true, false]);
    expect(groups.map((group) => group.includes(alsoSlow))).toEqual([false, true]);
  });

  test.each([
    ["the list is empty", [], {}, ROOMY],
    ["the list is smaller than the measured one", LARGE.slice(1), {}, ROOMY],
    ["it runs in CI", LARGE, { CI: "true" }, ROOMY],
    ["the caller allows one process", LARGE, { TEST_SHARD_COUNT: "1" }, ROOMY],
    ["the caller pads a limit of one", LARGE, { TEST_SHARD_COUNT: "01" }, ROOMY],
    ["the worker limit is invalid", LARGE, { TEST_SHARD_COUNT: "2.5" }, ROOMY],
    ["no load reading is available", LARGE, {}, { cores: 16, load: NaN }],
    ["the core count is unknown", LARGE, {}, { cores: NaN, load: 1 }],
    ["the machine has one core", LARGE, {}, { cores: 1, load: 0 }],
    ["the machine is busy", LARGE, {}, { cores: 16, load: 14.1 }],
  ])("keeps one group when %s", (_when, files, env, host) => {
    expect(splitAdditionalFiles(files, env, host, {})).toEqual([files]);
  });

  test("a repeated path is found, however the list was split", () => {
    const files = [...LARGE, LARGE[0] ?? ""];
    const groups = splitAdditionalFiles(files, {}, ROOMY, {});
    expect(groups).toHaveLength(2);
    expect(findSplitFault(files, groups)).toContain("src/f000.test.ts");
  });
});

describe("two groups as real bun processes", () => {
  const E2E_TIMEOUT_MS = 60_000;
  const GROUPS = [
    ["a.test.ts", "b.test.ts"],
    ["c.test.ts", "d.test.ts"],
  ];
  const FILES = GROUPS.flat();
  const PASSES = 'import { expect, test } from "bun:test"; test("ok", () => expect(1).toBe(1));';

  /** A test file that notes its process, then runs `body`. `until` waits for a condition. */
  const source = (name: string, body: string) => `
import { test } from "bun:test";
const note = (name: string) => Bun.file(import.meta.dir + "/" + name + ".pid");
const until = async (done: () => Promise<boolean>) => { while (!(await done())) await Bun.sleep(20); };
const gone = async (name: string) => {
  if (!(await note(name).exists())) return false;
  const pid = Number(await note(name).text());
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try { process.kill(pid, 0); return false; } catch (error) {
    if (error.code !== "ESRCH") throw error;
    return true;
  }
};
await Bun.write(note("${name}"), String(process.pid));
test("${name}", async () => { ${body} });
`;

  test("a missing process id cannot count as proof that a worker exited", () => {
    expect(() => isAlive(NaN)).toThrow("invalid worker pid");
  });

  function isAlive(pid: number): boolean {
    if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("invalid worker pid");
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
      return false;
    }
  }

  /** Runs the gate's additional step over `a` and `c`, one in each group, beside plain files. */
  async function runPair(a: string, c: string) {
    const fixture = createIsolatedServices();
    const { cwd, env } = fixture.place();
    const contents: Record<string, string> = {
      "bunfig.toml": "[test]\nrandomize = true\n",
      "tests/setup.ts": "export {};\n",
      "a.test.ts": source("a", a),
      "b.test.ts": PASSES,
      "c.test.ts": source("c", c),
      "d.test.ts": PASSES,
    };
    const runs: StepRun[] = [];
    try {
      await Promise.all(
        Object.entries(contents).map(([name, text]) => Bun.write(join(cwd, name), text))
      );
      const failure = await runGate({
        plan: { base: "HEAD", reason: "" },
        allTests: FILES,
        folderTests: FILES,
        splitFiles: () => GROUPS,
        runMain: async () => ({
          output:
            "--changed: 1 changed file, but no test files are affected\n\n" +
            " 0 pass\n 0 fail\nRan 0 tests across 0 files. [1.00ms]\n",
          exitCode: 0,
          report: undefined,
        }),
        runFiles: async (files, limit) => {
          const run = await runStep("a group", additionalTestArgs(files), limit, env, cwd);
          runs.push(run);
          return run;
        },
        say: () => {},
      });
      const pids = await Promise.all(
        ["a", "c"].map(async (name) => Number(await Bun.file(join(cwd, `${name}.pid`)).text()))
      );
      return { failure, runs, pids, alive: pids.filter(isAlive) };
    } finally {
      await fixture.stop();
    }
  }

  test(
    "overlap, shuffle, and report every file of the list once",
    async () => {
      // Each waits for the other to have started, so one after the other would never finish.
      const { failure, runs, pids, alive } = await runPair(
        'await until(() => note("c").exists());',
        'await until(() => note("a").exists());'
      );
      expect(failure).toBeUndefined();
      expect(runs.flatMap((run) => run.report?.files ?? []).sort()).toEqual(FILES);
      expect(runs.map((run) => run.report?.tests)).toEqual([2, 2]);
      for (const run of runs) expect(run.output).toMatch(/^ *--seed=\d+$/m);
      expect(new Set(pids).size).toBe(2);
      expect(alive).toEqual([]);
    },
    E2E_TIMEOUT_MS
  );

  test.each([
    ["fails a test", 'throw new Error("planted");', "1 failing test(s)"],
    ["stops early with exit 0", "process.exit(0);", "no completion summary"],
    ["is killed", 'process.kill(process.pid, "SIGKILL");', "no completion summary"],
  ])(
    "the gate waits for the first group and fails when the second %s",
    async (_what, fault, reason) => {
      // The first group ends only after the process of the second is gone.
      const { failure, runs, alive } = await runPair('await until(() => gone("c"));', fault);
      expect(failure).toContain(`group 2 of 2: `);
      expect(failure).toContain(reason);
      expect(failure).not.toContain("group 1 of 2");
      expect(runs).toHaveLength(2);
      expect(alive).toEqual([]);
    },
    E2E_TIMEOUT_MS
  );
});
