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
import { dirname, join } from "node:path";
import { describe, expect, it } from "bun:test";

const REPO_ROOT = join(import.meta.dir, "..");
const SHARDED = "scripts/run-tests-main-sharded.ts";
const HOOKS = "scripts/run-tests-hooks.ts";
const COMPONENTS = "scripts/run-tests-components.ts";
const GATED = "scripts/run-tests-gated.ts";
const MCP_ISOLATED = "scripts/run-tests-mcp-isolated.ts";

const E2E_TIMEOUT_MS = 60_000;
const NO_SUMMARY = "no completion summary";
const NESTED_FILE = "src/a-nested.test.ts";
const STOPS_FILE = "src/a-stops.test.ts";
const PASSING_FILE = "src/d-passes.test.ts";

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

/** Runs `script` from a temp directory that holds only `suite`, a map of path to source. */
async function runOver(
  script: string,
  suite: Record<string, string>,
  { args = [], env = {} }: { args?: string[]; env?: Record<string, string> } = {}
): Promise<{ exitCode: number; lastLines: string[]; stderr: string }> {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "nested-summary-")));
  try {
    const preloads = { "tests/setup.ts": NO_TESTS, "tests/dom-setup.ts": NO_TESTS };
    for (const [path, source] of Object.entries({ ...preloads, ...suite })) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      writeFileSync(join(cwd, path), source);
    }
    // The gated runner starts the other two by a path relative to its working directory.
    mkdirSync(join(cwd, "scripts"), { recursive: true });
    for (const child of ["scripts/run-tests-main.ts", MCP_ISOLATED]) {
      symlinkSync(join(REPO_ROOT, child), join(cwd, child));
    }
    const proc = Bun.spawn(["bun", join(REPO_ROOT, script), ...args], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...env },
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, lastLines: stdout.trimEnd().split("\n").slice(-2), stderr };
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
          "src/b-skipped.test.ts": ALL_SKIPPED,
          "src/c-no-tests.test.ts": NO_TESTS,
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
        lastLines: ["Ran 1 tests across 1 file.", "0 fail"],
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
        lastLines: ["Ran 1 tests across 1 file.", "0 fail"],
      });
    },
    E2E_TIMEOUT_MS
  );
});

describe("run-tests-gated.ts", () => {
  it(
    "fails a main suite that stops early with exit 0 after a nested passing summary",
    async () => {
      const run = await runGated({
        [STOPS_FILE]: PRINTS_NESTED_THEN_STOPS,
        "src/b-never-runs.test.ts": FAILS,
        "src/mcp/ok.test.ts": PASSES,
      });
      expect(run.exitCode).toBe(1);
      expect(run.stderr).toContain(NO_SUMMARY);
    },
    E2E_TIMEOUT_MS
  );

  it(
    "passes a healthy run whose tests print nested summaries",
    async () => {
      const run = await runGated({
        [NESTED_FILE]: PRINTS_NESTED,
        "src/b-skipped.test.ts": ALL_SKIPPED,
        "src/mcp/nested.test.ts": PRINTS_NESTED,
        "src/mcp/no-tests.test.ts": NO_TESTS,
      });
      expect(run.exitCode).toBe(0);
    },
    E2E_TIMEOUT_MS
  );
});

describe("run-tests-mcp-isolated.ts", () => {
  it(
    "fails a file that stops early with exit 0 after a nested passing summary",
    async () => {
      const run = await runOver(MCP_ISOLATED, {
        "src/mcp/ok.test.ts": PASSES,
        "src/mcp/stops.test.ts": PRINTS_NESTED_THEN_STOPS,
      });
      expect(run.exitCode).toBe(1);
      expect(run.stderr).toContain(`src/mcp/stops.test.ts: ${NO_SUMMARY}`);
    },
    E2E_TIMEOUT_MS
  );
});
