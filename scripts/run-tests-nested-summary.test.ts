/* eslint-disable custom/no-real-fs-in-tests -- each test runs a real runner script over a real
   suite in a temp directory. What bun prints, and when it writes its JUnit report, is the
   contract under test. */
/**
 * A test may print a nested `bun test` summary. No runner may take that text for the result of
 * the process it started (mt#5639). Each case runs the runner's real entry point over a small
 * suite, so it covers the whole path from spawn to exit code.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { describe, expect, it } from "bun:test";
import { readTextFileSync } from "@minsky/shared/fs";
import { relatedTestEnv } from "./run-related-tests";
import { runWithBunReport } from "./run-tests-gated";
import type { describePart } from "./run-tests-main-sharded";
import { mergeChildEnv } from "./spawn-with-watchdog";

const REPO_ROOT = join(import.meta.dir, "..");
const SHARDED = "scripts/run-tests-main-sharded.ts";
const HOOKS = "scripts/run-tests-hooks.ts";
const COMPONENTS = "scripts/run-tests-components.ts";
const GATED = "scripts/run-tests-gated.ts";
const RELATED = "scripts/run-related-tests.ts";
const CLOCK_SHIFTED = "scripts/run-tests-clock-shifted.ts";

const E2E_TIMEOUT_MS = 60_000;
const NO_SUMMARY = "no completion summary";
const RAN_ONE = "Ran 1 tests across 1 file.";
const NESTED_FILE = "src/a-nested.test.ts";
const STOPS_FILE = "src/a-stops.test.ts";
const PASSING_FILE = "src/d-passes.test.ts";
const SKIPPED_FILE = "src/b-skipped.test.ts";
const NO_TESTS_FILE = "src/c-no-tests.test.ts";

/** What a passing nested `bun test` run writes to the stderr it inherits. */
const NESTED_SUMMARY =
  "\n 1 pass\n 0 fail\n 1 expect() calls\nRan 1 test across 1 file. [3.00ms]\n";

const PRINTS_NESTED = `
import { test } from "bun:test";
test("prints", () => { process.stderr.write(${JSON.stringify(NESTED_SUMMARY)}); });
`;

/** Ends the run early with exit 0 and no summary of its own, as the truncation defect does. */
const PRINTS_NESTED_THEN_STOPS = `
import { test } from "bun:test";
test("prints, then the run stops", () => {
  process.stderr.write(${JSON.stringify(NESTED_SUMMARY)});
  process.exit(0);
});
`;

const KILLS_ITS_RUN = `
import { test } from "bun:test";
test("is killed", () => { process.kill(process.pid, "SIGKILL"); });
`;

const PASSES = `
import { expect, test } from "bun:test";
test("passes", () => { expect(1).toBe(1); });
`;

const FAILS = `
import { expect, test } from "bun:test";
test("fails", () => { expect(1).toBe(2); });
`;

const ALL_SKIPPED = `
import { describe, test } from "bun:test";
describe.skip("not here", () => { test("a", () => {}); test("b", () => {}); });
`;

const NO_TESTS = "export {};\n";

/** A preload that adds its name to a list which the tests of its process can read. */
const PRELOADED = (name: string) => `(globalThis.preloaded ??= []).push("${name}");\n`;

/** In a git hook, variables such as GIT_DIR would send git to the real repository instead. */
const envWithoutGit = (extra: Record<string, string> = {}) =>
  mergeChildEnv(process.env, { ...relatedTestEnv(), ...extra });

/** Makes `cwd` a repository whose upstream branch has everything in it. */
function commitAsUpstream(cwd: string): void {
  const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
  for (const args of [
    ["init", "--quiet"],
    ["add", "--all"],
    [...identity, "commit", "--quiet", "--no-verify", "--message=base"],
    ["update-ref", "refs/remotes/origin/main", "HEAD"],
  ]) {
    const git = Bun.spawnSync(["git", ...args], { cwd, env: envWithoutGit(), stderr: "pipe" });
    if (!git.success) throw new Error(`git ${args.join(" ")}: ${git.stderr.toString()}`);
  }
}

/**
 * Runs `script` from a temp directory that holds only `suite`, a map of path to source. With
 * `changed`, that directory is a branch which changes these files of the suite.
 */
async function runOver(
  script: string,
  suite: Record<string, string>,
  {
    args = [],
    env = {},
    changed,
  }: { args?: string[]; env?: Record<string, string>; changed?: Record<string, string> } = {}
): Promise<{ exitCode: number; lastLines: string[]; stdout: string; stderr: string }> {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "nested-summary-")));
  const write = (files: Record<string, string>) => {
    for (const [path, source] of Object.entries(files)) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      writeFileSync(join(cwd, path), source);
    }
  };
  try {
    write({ "tests/setup.ts": NO_TESTS, "tests/dom-setup.ts": NO_TESTS, ...suite });
    // The gated runner starts this one by a path relative to its working directory.
    const child = "scripts/run-tests-main.ts";
    mkdirSync(join(cwd, "scripts"), { recursive: true });
    symlinkSync(join(REPO_ROOT, child), join(cwd, child));
    if (changed) {
      commitAsUpstream(cwd);
      write(changed);
    }
    const proc = Bun.spawn(["bun", join(REPO_ROOT, script), ...args], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      env: envWithoutGit(env),
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, lastLines: stdout.trimEnd().split("\n").slice(-2), stdout, stderr };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

/** `--ci-shards` keeps the fixture's timings out of this machine's duration cache. */
const runSharded = (suite: Record<string, string>, shardCount: number, args: string[] = []) =>
  runOver(SHARDED, suite, {
    args: ["--ci-shards", ...args],
    env: { TEST_SHARD_COUNT: String(shardCount) },
  });

const runGated = (suite: Record<string, string>) =>
  runOver(GATED, suite, { env: { MINSKY_PREPUSH_FULL_SUITE: "1" } });

describe("run-tests-main-sharded.ts", () => {
  it(
    "reports the shard's real failure and counts, not the nested summary's",
    async () => {
      const run = await runSharded(
        { [NESTED_FILE]: PRINTS_NESTED, "src/b-fails.test.ts": FAILS },
        1
      );
      expect(run.exitCode).toBe(1);
      expect(run.stderr).toContain("shard-0: bun test reported 1 failing test(s)");
      expect(run.lastLines).toEqual(["Ran 2 tests across 2 files.", "1 fail"]);
    },
    E2E_TIMEOUT_MS
  );

  it(
    "fails a shard that stops early with exit 0 after a nested passing summary",
    async () => {
      const run = await runSharded(
        { [STOPS_FILE]: PRINTS_NESTED_THEN_STOPS, "src/b-never-runs.test.ts": FAILS },
        1
      );
      expect(run.exitCode).toBe(1);
      expect(run.stderr).toContain(NO_SUMMARY);
      expect(run.lastLines[0]).toBe("Ran 0 tests across 0 files.");
    },
    E2E_TIMEOUT_MS
  );

  it(
    "fails a single-file shard that stops early, where the nested file count is the right one",
    async () => {
      const run = await runSharded({ [STOPS_FILE]: PRINTS_NESTED_THEN_STOPS }, 1);
      expect(run.exitCode).toBe(1);
      expect(run.stderr).toContain(NO_SUMMARY);
    },
    E2E_TIMEOUT_MS
  );

  it(
    "passes single-file shards that print a nested summary, skip everything, or hold no tests",
    async () => {
      const run = await runSharded(
        {
          [NESTED_FILE]: PRINTS_NESTED,
          [SKIPPED_FILE]: ALL_SKIPPED,
          [NO_TESTS_FILE]: NO_TESTS,
          [PASSING_FILE]: PASSES,
        },
        4
      );
      expect(run.lastLines).toEqual(["Ran 4 tests across 4 files.", "0 fail"]);
      expect(run.exitCode).toBe(0);
    },
    E2E_TIMEOUT_MS
  );

  it(
    "passes when a -t filter leaves tests out of bun's printed count",
    async () => {
      const run = await runSharded({ [NESTED_FILE]: PRINTS_NESTED, [PASSING_FILE]: PASSES }, 1, [
        "-t",
        "passes",
      ]);
      expect(run.lastLines).toEqual(["Ran 1 tests across 2 files.", "0 fail"]);
      expect(run.exitCode).toBe(0);
    },
    E2E_TIMEOUT_MS
  );

  it(
    "refuses a reporter flag, which would replace the report each shard is judged by",
    async () => {
      const run = await runSharded({ [PASSING_FILE]: PASSES }, 1, ["--reporter=dots"]);
      expect(run.exitCode).toBe(1);
      expect(run.stderr).toContain("--reporter and --reporter-outfile cannot be passed through");
    },
    E2E_TIMEOUT_MS
  );
});

describe("--part", () => {
  /** Runs both parts of `suite` and returns their exit codes and what they wrote for CI. */
  const runParts = async (script: string, suite: Record<string, string>, args: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), "part-output-"));
    const outputPath = join(dir, "output");
    writeFileSync(outputPath, "");
    try {
      const runs = await Promise.all(
        ["1/2", "2/2"].map((part) =>
          runOver(script, suite, {
            args: [...args, `--part=${part}`],
            env: { GITHUB_OUTPUT: outputPath, TEST_SHARD_COUNT: "1" },
          })
        )
      );
      const written = readTextFileSync(outputPath).split("\n").filter(Boolean).sort();
      const outputs = written.map((line) => {
        const [, name = "", value = ""] = /^([^=]+)=(.*)$/.exec(line) ?? [];
        return { name, ...(JSON.parse(value) as ReturnType<typeof describePart>) };
      });
      return { runs, outputs };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it.each([
    [SHARDED, "main", "src", ["--ci-shards"]],
    [HOOKS, "hooks", ".minsky/hooks", ["--shards=2"]],
  ])(
    "%s: each part runs its own files and says which",
    async (script, suiteName, dir, args) => {
      const suite = {
        [`${dir}/a.test.ts`]: PASSES,
        [`${dir}/b.test.ts`]: PRINTS_NESTED,
        [`${dir}/c.test.ts`]: PASSES,
      };
      const { runs, outputs } = await runParts(script, suite, args);

      expect(runs.map((run) => run.lastLines[0])).toEqual(["Ran 2 tests across 2 files.", RAN_ONE]);
      const { plan = [] } = outputs[0] ?? {};
      expect(plan).toHaveLength(2);
      expect(outputs).toEqual([
        { name: `${suiteName}-1`, part: 1, plan, ran: plan[0] ?? "", files: 2, tests: 2 },
        { name: `${suiteName}-2`, part: 2, plan, ran: plan[1] ?? "", files: 1, tests: 1 },
      ]);
    },
    E2E_TIMEOUT_MS
  );

  it.each([
    ["fails", FAILS],
    ["stops early with exit 0", PRINTS_NESTED_THEN_STOPS],
  ])(
    "a part that %s says nothing",
    async (_what, source) => {
      const suite = { "src/a.test.ts": PASSES, "src/b.test.ts": source };
      const { runs, outputs } = await runParts(SHARDED, suite, ["--ci-shards"]);

      expect(runs.map((run) => run.exitCode)).toEqual([0, 1]);
      expect(outputs.map(({ name }) => name)).toEqual(["main-1"]);
    },
    E2E_TIMEOUT_MS
  );
});

describe.each([
  { script: HOOKS, dir: ".minsky/hooks", preloaded: ["setup"] },
  { script: COMPONENTS, dir: "src/cockpit/web", preloaded: ["dom", "setup"] },
])("$script", ({ script, dir, preloaded }) => {
  const file = (name: string) => `${dir}/${name}.test.ts`;
  const healthy = {
    // As in the real one: plain `bun test` runs leave the component tests out.
    "bunfig.toml": '[test]\npathIgnorePatterns = ["src/cockpit/web/**"]\n',
    "tests/dom-setup.ts": PRELOADED("dom"),
    "tests/setup.ts": PRELOADED("setup"),
    [file("ok")]: `
import { expect, test } from "bun:test";
test("preloads", () => { expect(globalThis.preloaded).toEqual(${JSON.stringify(preloaded)}); });
`,
    [file("nested")]: PRINTS_NESTED,
  };
  const runFolder = (suite: Record<string, string>, args: string[] = ["--shards=3"]) =>
    runOver(script, { ...healthy, ...suite }, { args });

  it(
    "passes a healthy suite, or the one file it is asked for",
    async () => {
      const all = await runFolder({ [`${dir}/sub/other_spec.tsx`]: PASSES });
      expect(all).toMatchObject({
        exitCode: 0,
        lastLines: ["Ran 3 tests across 3 files.", "0 fail"],
      });

      const one = await runFolder({ [file("fails")]: FAILS }, [file("ok")]);
      expect(one).toMatchObject({
        exitCode: 0,
        lastLines: [RAN_ONE, "0 fail"],
      });
    },
    E2E_TIMEOUT_MS
  );

  it.each([
    ["stops early with exit 0", PRINTS_NESTED_THEN_STOPS, NO_SUMMARY],
    ["is killed", KILLS_ITS_RUN, "was killed"],
    ["reports a failure", FAILS, "reported 1 failing test(s)"],
  ])(
    "fails when one of its processes %s",
    async (_what, source, reason) => {
      const run = await runFolder({ [file("bad")]: source });
      expect(run.exitCode).toBe(1);
      expect(run.stderr).toContain(reason);
    },
    E2E_TIMEOUT_MS
  );
});

describe(COMPONENTS, () => {
  it(
    "leaves out the build output",
    async () => {
      const run = await runOver(COMPONENTS, {
        "src/cockpit/web/ok.test.tsx": PASSES,
        "src/cockpit/web/dist/built.test.js": FAILS,
      });
      expect(run).toMatchObject({
        exitCode: 0,
        lastLines: [RAN_ONE, "0 fail"],
      });
    },
    E2E_TIMEOUT_MS
  );
});

describe("run-tests-gated.ts", () => {
  it.each([
    [
      "stops early with exit 0 after a nested passing summary",
      { "src/mcp/stops.test.ts": PRINTS_NESTED_THEN_STOPS, "src/never-runs.test.ts": FAILS },
      NO_SUMMARY,
    ],
    ["is killed", { "src/mcp/killed.test.ts": KILLS_ITS_RUN }, NO_SUMMARY],
    [
      "leaves out a file of the list",
      {
        "bunfig.toml": '[test]\npathIgnorePatterns = ["src/mcp/**"]\n',
        [PASSING_FILE]: PASSES,
        "src/mcp/left-out.test.ts": PASSES,
      },
      "no result for 1 file(s) it was given: src/mcp/left-out.test.ts",
    ],
  ])(
    "fails a full run that %s",
    async (_what, suite: Record<string, string>, reason) => {
      const run = await runGated(suite);
      expect(run.exitCode).toBe(1);
      expect(run.stderr).toContain(reason);
    },
    E2E_TIMEOUT_MS
  );

  it(
    "fails a branch whose change breaks a src/mcp test, and runs no unaffected one",
    async () => {
      const run = await runOver(
        GATED,
        {
          // This fixture has no workspaces. A missing manifest triggers the full-suite fallback.
          "package.json": '{"workspaces":[]}',
          "src/domain/port.ts": "export const port = 1;\n",
          "src/mcp/server.test.ts": `
import { expect, test } from "bun:test";
import { port } from "../domain/port";
test("port", () => { expect(port).toBe(1); });
`,
          "src/mcp/unaffected.test.ts": PASSES,
          [PASSING_FILE]: PASSES,
        },
        {
          changed: { "src/domain/port.ts": "export const port = 2;\n" },
          // A full run of the real suite passes its own "1" on, and this one must follow the diff.
          env: { MINSKY_PREPUSH_FULL_SUITE: "" },
        }
      );
      expect(run.exitCode).toBe(1);
      expect(run.stderr).toContain("src/mcp/server.test.ts:");
      expect(run.stderr).toContain("Ran 1 test across 1 file.");
    },
    E2E_TIMEOUT_MS
  );

  it(
    "passes a healthy run whose tests print nested summaries",
    async () => {
      const run = await runGated({
        [NESTED_FILE]: PRINTS_NESTED,
        [SKIPPED_FILE]: ALL_SKIPPED,
        "src/mcp/nested.test.ts": PRINTS_NESTED,
        "src/mcp/no-tests.test.ts": NO_TESTS,
      });
      expect(run.exitCode).toBe(0);
    },
    E2E_TIMEOUT_MS
  );
});

describe(RELATED, () => {
  /** Runs the gate over `suite`, with every test file of the suite staged. */
  const runRelated = (suite: Record<string, string>) =>
    runOver(RELATED, suite, { args: Object.keys(suite) });

  it.each([
    ["the root", STOPS_FILE],
    ["the cockpit-web", "src/cockpit/web/a-stops.test.ts"],
    ["a service", "services/demo/src/a-stops.test.ts"],
  ])(
    "fails %s partition that stops early with exit 0 after a nested passing summary",
    async (_what, path) => {
      const run = await runRelated({ [path]: PRINTS_NESTED_THEN_STOPS });
      expect(run.stdout).toContain(NO_SUMMARY);
      expect(run.exitCode).toBe(1);
    },
    E2E_TIMEOUT_MS
  );

  it(
    "passes partitions that print a nested summary, skip everything, or hold no tests",
    async () => {
      const run = await runRelated({
        [NESTED_FILE]: PRINTS_NESTED,
        [SKIPPED_FILE]: ALL_SKIPPED,
        [NO_TESTS_FILE]: NO_TESTS,
        "services/demo/src/nested.test.ts": PRINTS_NESTED,
        "services/demo/src/skipped.test.ts": ALL_SKIPPED,
        "services/other/src/no-tests.test.ts": NO_TESTS,
      });
      expect(run.stdout).toContain("6 related test file(s) passed");
      expect(run.exitCode).toBe(0);
    },
    E2E_TIMEOUT_MS
  );
});

describe(CLOCK_SHIFTED, () => {
  const HOOK_FILE = ".minsky/hooks/a.test.ts";
  const runShifted = (suite: Record<string, string>) =>
    runOver(
      CLOCK_SHIFTED,
      {
        // The runner refuses to start unless its preload moves the clock.
        "tests/setup.ts": `
import { installClockShift } from ${JSON.stringify(join(REPO_ROOT, "tests/clock-shift"))};
installClockShift();
`,
        [PASSING_FILE]: PASSES,
        [HOOK_FILE]: PASSES,
        ...suite,
      },
      // Empty, so that a run in CI does not write to the real job summary.
      { env: { GITHUB_STEP_SUMMARY: "" } }
    );

  it.each([
    ["main", STOPS_FILE],
    ["hooks", HOOK_FILE],
  ])(
    "fails a %s phase that stops early with exit 0 after a nested passing summary",
    async (phase, path) => {
      const run = await runShifted({ [path]: PRINTS_NESTED_THEN_STOPS });
      expect(run.stdout).toContain(`FAIL  ${phase} suite`);
      expect(run.stdout).toContain(NO_SUMMARY);
      expect(run.exitCode).toBe(1);
    },
    E2E_TIMEOUT_MS
  );

  it(
    "passes phases that print a nested summary, skip everything, or hold no tests",
    async () => {
      const run = await runShifted({
        [NESTED_FILE]: PRINTS_NESTED,
        [SKIPPED_FILE]: ALL_SKIPPED,
        [NO_TESTS_FILE]: NO_TESTS,
        ".minsky/hooks/b-no-tests.test.ts": NO_TESTS,
      });
      expect(run.stdout).toContain("No wall-clock time bombs found");
      expect(run.exitCode).toBe(0);
    },
    E2E_TIMEOUT_MS
  );
});

describe("runWithBunReport", () => {
  it("gives each run its own absolute path, so an earlier run's report is never read", async () => {
    const XML = '<testsuites tests="0" skipped="0" failures="0"></testsuites>';
    const paths: string[] = [];
    const run = (write: boolean) =>
      runWithBunReport(async (args) => {
        const path = args.join(" ").split("--reporter-outfile=")[1] ?? "";
        paths.push(path);
        if (write) writeFileSync(path, XML);
      });

    const first = await run(true);
    const second = await run(false);
    const empty = await runWithBunReport(async (args) => {
      writeFileSync(args.join(" ").split("--reporter-outfile=")[1] ?? "", "");
    });

    expect(first.report).toEqual({ tests: 0, skipped: 0, failures: 0, files: [] });
    expect(second.report).toBeUndefined();
    expect(empty.report).toBeUndefined();
    expect(paths.map((path) => isAbsolute(path))).toEqual([true, true]);
    expect(new Set(paths).size).toBe(2);
    expect(() => readTextFileSync(paths[0] ?? "")).toThrow();
  });
});
