/**
 * What `check-merge-combination.ts` makes of the results of its programs. The programs are fakes;
 * `packages/domain/src/session/merge-turn/combination-check.test.ts` runs real ones.
 */
/* eslint-disable custom/no-real-fs-in-tests -- the script reads the files of a checked-out tree */
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join, relative } from "path";
import { takeMachineSlotSync } from "../../src/utils/machine-slots";
import type { Exec } from "./install";
import { checkCombinedTree, mergeLint } from "./run";

const COMMITS = { mergeBase: "common0", base: "base000", head: "head000" };
const CHANGED = "src/count.ts";
const TEST = "src/count.test.ts";
const OTHER = "src/other.ts";
const ADDS_UP = "count > adds up";

/** What the programs find in one of the two trees, by file. */
interface Tree {
  failing: Record<string, string[]>;
  /** Test files that pass from the second time on. */
  random?: string[];
  types: Record<string, string>;
  /** A message for each time that the linter finds it. */
  lint: Record<string, string[]>;
  unformatted: string[];
}

let folder: string;
let combined: Tree;
let base: Tree;
let changedByPullRequest: string[];
let changedByBase: string[];
let commands: string[];
/** Set to let a program end without a result. */
let broken: string | undefined;
let brokenIn: "combined" | "base" | undefined;
const GENERATES = "bun run src/cli.ts compile";
const NO_BASE = "could not look at the base alone";
const BROKEN_RULE = { kind: "rule", name: "made-up-rule", reason: "its frontmatter is not YAML" };
/** The sources that the compile of a tree leaves out, with exit code 0. */
let leftOut: { combined?: (typeof BROKEN_RULE)[]; base?: (typeof BROKEN_RULE)[] };
/** Set for a compile from before the report existed: it writes none. */
let silent: boolean;
const isCheck = (line: string): boolean => /bun test|eslint|prettier|tsgo/.test(line);

const nothing = (): Tree => ({ failing: {}, types: {}, lint: {}, unformatted: [] });

beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), "merge-combination-test-")));
  combined = nothing();
  base = nothing();
  changedByPullRequest = [CHANGED];
  changedByBase = [OTHER];
  commands = [];
  broken = undefined;
  brokenIn = undefined;
  leftOut = {};
  silent = false;
  write({
    "package.json": '{ "scripts": {} }',
    "scripts/ci/test-shard-weights.json": "{}",
    [CHANGED]: 'import { other } from "./other";\nexport const count = other;\n',
    [OTHER]: "export const other = 1;\n",
    [TEST]: 'import { count } from "./count";\ntest("adds up", () => count);\n',
    "src/unrelated.test.ts": 'test("nothing to do with it", () => {});\n',
  });
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

function write(files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    const path = join(folder, "combined", name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
}

const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });

function filesIn(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)));
}

/** Bun: a report, and the lines at the end that have to agree with it. */
function runBunTest(command: string[], tree: Tree) {
  const files = command.filter((arg) => arg.startsWith("./") && arg.includes(".test."));
  const names = files.map((file) => file.slice(2));
  const suites = names.map((file) => {
    const failing = tree.failing[file] ?? [];
    if (tree.random?.includes(file)) delete tree.failing[file];
    const cases = failing.map((name) => {
      const [describe, title] = name.split(" > ");
      return `<testcase name="${title}" classname="${describe}" file="${file}"><failure type="x" /></testcase>`;
    });
    return {
      failures: cases.length,
      xml: `<testsuite file="${file}">${cases.join("")}</testsuite>`,
    };
  });
  const failures = suites.reduce((sum, suite) => sum + suite.failures, 0);
  const tests = names.length + failures;
  const reportPath = command.find((arg) => arg.startsWith("--reporter-outfile="))?.split("=")[1];
  const attributes = `tests="${tests}" skipped="0" failures="${failures}"`;
  const xml = suites.map((suite) => suite.xml).join("");
  writeFileSync(reportPath ?? "", `<testsuites ${attributes}>${xml}</testsuites>`);
  const summary = `${failures} fail\nRan ${tests} tests across ${names.length} files\n`;
  return { exitCode: failures > 0 ? 1 : 0, stdout: "", stderr: ` ${summary}` };
}

const exec: Exec = async (command, cwd) => {
  // The compile comes with `env` and the place for its report in front.
  const reportPath = /^COMPILE_REPORT_FILE=(.+)$/.exec(command[1] ?? "")?.[1];
  const line = (reportPath === undefined ? command : command.slice(2)).join(" ");
  const tree = cwd.startsWith(join(folder, "base")) ? base : combined;
  commands.push(`${tree === base ? "base" : "combined"}: ${line}`);
  const isBrokenHere = brokenIn === undefined || tree === (brokenIn === "base" ? base : combined);
  if (broken !== undefined && line.includes(broken) && isBrokenHere) {
    return { exitCode: 134, stdout: "", stderr: "out of memory" };
  }
  if (line.startsWith("git diff")) {
    if (line.includes("--diff-filter=D")) return ok();
    return ok((line.endsWith(COMMITS.head) ? changedByPullRequest : changedByBase).join("\n"));
  }
  if (line.startsWith("git ls-files")) return ok(filesIn(cwd).join("\n"));
  if (line.startsWith("git worktree add")) {
    cpSync(cwd, join(folder, "base"), { recursive: true });
    return ok();
  }
  if (line.startsWith("git log")) return ok("abc1234 feat: Count differently");
  if (line.startsWith("bun install")) return ok();
  if (line === GENERATES) {
    // As the real compile: exit code 0 also with a source left out, which only the report says.
    const skippedSources = leftOut[tree === base ? "base" : "combined"] ?? [];
    if (reportPath !== undefined && !silent) {
      writeFileSync(reportPath, JSON.stringify({ skippedSources }));
    }
    return ok();
  }
  if (line.startsWith("bun test")) return runBunTest(command, tree);
  if (line.includes("tsgo")) {
    const errors = Object.entries(tree.types).map(([file, text]) => `${file}(3,1): error ${text}`);
    return { ...ok(errors.join("\n")), exitCode: errors.length > 0 ? 2 : 0 };
  }
  if (line.includes("eslint")) {
    const results = Object.entries(tree.lint).map(([file, found]) => ({
      filePath: join(cwd, file),
      messages: found.map((message, i) => ({ ruleId: "custom/new-rule", line: 7 + i, message })),
    }));
    return { ...ok(JSON.stringify(results)), exitCode: results.length > 0 ? 1 : 0 };
  }
  if (line.includes("prettier")) {
    return { ...ok(tree.unformatted.join("\n")), exitCode: tree.unformatted.length > 0 ? 1 : 0 };
  }
  throw new Error(`the test does not know: ${line}`);
};

const places = () => ({ dir: join(folder, "places"), defaultLimit: 1 });

function check(run: Exec = exec) {
  const root = join(folder, "combined");
  return checkCombinedTree(root, { findings: [] }, join(folder, "base"), COMMITS, run, places);
}

test.each(["base", "pull request", "neither"])(
  "only full lint takes a place, rules changed on %s",
  async (side) => {
    if (side === "base") changedByBase.push("eslint.config.js");
    if (side === "pull request") changedByPullRequest.push("eslint-rules/example.js");
    combined.lint[OTHER] = ["keep me"];
    const observed: { full: boolean; free: boolean }[] = [];
    const result = await check(async (command, cwd) => {
      if (command[0] === "node_modules/.bin/eslint") {
        const probe = takeMachineSlotSync({ ...places(), waitUntil: 0 });
        observed.push({ full: command.includes("--concurrency"), free: probe.held });
        probe.release();
      }
      return exec(command, cwd);
    });
    expect(result.failures).toMatchObject([
      { check: "lint", what: OTHER, details: ["line 7: keep me (custom/new-rule)"] },
    ]);
    expect(observed).toEqual([
      { full: side !== "neither", free: side === "neither" },
      { full: false, free: true },
    ]);
  }
);

test("a full lint that dies without JSON still blocks the merge and releases its place", async () => {
  changedByBase.push("eslint.config.js");
  broken = "node_modules/.bin/eslint";
  expect((await check()).problem).toContain("lint ended with exit code 134");
  const probe = takeMachineSlotSync({ ...places(), waitUntil: 0 });
  probe.release();
  expect(probe.held).toBe(true);
});

test("merge lint skips empty selections, takes priority for full runs and keeps warnings", async () => {
  const seen: string[][] = [];
  const run: Exec = async (args) => {
    seen.push(args);
    const messages = [{ line: 3, ruleId: "example", message: "a warning", severity: 1 }];
    return ok(JSON.stringify([{ filePath: join(folder, OTHER), messages }]));
  };
  expect(await mergeLint(run, folder, [], places)).toEqual({ findings: [] });
  expect(seen).toHaveLength(0);
  const holder = takeMachineSlotSync({ ...places(), waitUntil: 0 });
  const pending = mergeLint(run, folder, undefined, places);
  holder.release();
  // Before yielding to the queued merge, an ordinary caller tries the now-free place.
  const probe = takeMachineSlotSync({ ...places(), lint: "ordinary", waitUntil: 0 });
  probe.release();
  const result = await pending;
  expect(holder.held).toBe(true);
  expect(probe.without).toBe("wait-limit");
  expect(result.findings).toMatchObject([
    { check: "lint", file: OTHER, details: [{ text: "line 3: a warning (example)" }] },
  ]);
  expect(seen).toHaveLength(1);
  expect(seen[0]).toContain("--concurrency");
});

test("nothing fails: passes, and does not look at the base", async () => {
  expect(await check()).toEqual({ notes: [] });
  expect(commands.filter((line) => line.startsWith("base"))).toEqual([]);
});

test("the generated files are written before any check, in the combination and in the base", async () => {
  // A failure, so that the base is looked at too.
  combined.failing[TEST] = [ADDS_UP];
  await check();
  for (const tree of ["combined", "base"]) {
    const here = commands.filter((line) => line.startsWith(`${tree}: `));
    const generated = here.indexOf(`${tree}: ${GENERATES}`);
    expect(generated).toBeGreaterThanOrEqual(0);
    expect(here.findIndex(isCheck)).toBeGreaterThan(generated);
  }
  // In the base after its packages: the compile is the code of that tree and needs them.
  const inBase = commands.filter((line) => line.startsWith("base: bun "));
  expect(inBase[0]).toContain("bun install");
  expect(inBase.find((line) => !line.includes("bun install"))).toBe(`base: ${GENERATES}`);
});

test("generated files that cannot be written: a problem, and no check runs on what is there", async () => {
  broken = "src/cli.ts compile";
  const { problem } = await check();
  expect(problem).toContain("generating the files compiled from .minsky/ failed (exit code 134)");
  expect(problem).toContain("out of memory");
  expect(commands.filter(isCheck)).toEqual([]);
});

test("a compile that exits 0 and left a source out: a problem that names it, and no check", async () => {
  leftOut.combined = [BROKEN_RULE];
  const { problem } = await check();
  expect(problem).toContain("left out 1 source(s) that cannot be read");
  expect(problem).toContain("rule made-up-rule: its frontmatter is not YAML");
  expect(commands.filter(isCheck)).toEqual([]);
});

test("the base's compile exits 0 and left a source out: a problem, and not a pass", async () => {
  combined.failing[TEST] = [ADDS_UP];
  leftOut.base = [BROKEN_RULE];
  const { problem, failures } = await check();
  expect(failures).toBeUndefined();
  expect(problem).toContain(NO_BASE);
  expect(problem).toContain("rule made-up-rule: its frontmatter is not YAML");
  expect(commands.filter((line) => line.startsWith("base: ") && isCheck(line))).toEqual([]);
});

test("a compile from before the report existed writes none: nothing counts as left out", async () => {
  silent = true;
  expect(await check()).toEqual({ notes: [] });
});

test("the base's generated files cannot be written: a problem, and not a pass", async () => {
  combined.failing[TEST] = [ADDS_UP];
  brokenIn = "base";
  broken = "src/cli.ts compile";
  const { problem } = await check();
  expect(problem).toContain(NO_BASE);
  expect(problem).toContain("generating the files compiled from .minsky/ failed");
  expect(commands.filter((line) => line.startsWith("base: ") && isCheck(line))).toEqual([]);
});

test("runs the tests that both sides reach, and no others", async () => {
  await check();
  const testRuns = commands.filter((line) => line.includes("bun test"));
  expect(testRuns).toHaveLength(1);
  expect(testRuns[0]).toContain(`./${TEST}`);
  expect(testRuns[0]).not.toContain("unrelated");
});

test("a test that fails only in the combination: named, with the commit of the base", async () => {
  combined.failing[TEST] = [ADDS_UP];
  expect(await check()).toEqual({
    failures: [
      {
        check: "tests",
        what: TEST,
        details: [ADDS_UP],
        baseCommits: ["abc1234 feat: Count differently"],
      },
    ],
    notes: [],
  });
});

test("a base that is red already does not stop the pull request, and is noted", async () => {
  combined.failing[TEST] = [ADDS_UP];
  base.failing[TEST] = [ADDS_UP];
  combined.lint[OTHER] = ["not like this"];
  base.lint[OTHER] = ["not like this"];
  combined.types[OTHER] = "TS1234: No.";
  base.types[OTHER] = "TS1234: No.";
  const { failures, notes } = await check();
  expect(failures).toEqual([]);
  expect(notes).toHaveLength(3);
  expect(notes?.[0]).toContain("fails on the base branch already (base000)");
});

test("a red base does not hide what the pull request adds in the same file", async () => {
  combined.failing[TEST] = [ADDS_UP, "count > starts at zero"];
  base.failing[TEST] = [ADDS_UP];
  expect((await check()).failures).toMatchObject([
    { what: TEST, details: ["count > starts at zero"] },
  ]);
});

test("the same fault a second time is a new one, also in a file that is red already", async () => {
  combined.lint[OTHER] = ["not like this", "not like this"];
  base.lint[OTHER] = ["not like this"];
  expect((await check()).failures).toMatchObject([
    { check: "lint", what: OTHER, details: ["line 8: not like this (custom/new-rule)"] },
  ]);
});

test("a project whose types cannot be checked here is named when a side touches it", async () => {
  write({
    "package.json": '{ "scripts": { "typecheck:infra": "tsgo --noEmit -p infra/tsconfig.json" } }',
    "infra/package.json": "{}",
    "infra/tsconfig.json": "{}",
  });
  expect((await check()).notes).toEqual([]);
  changedByBase = [OTHER, "infra/index.ts"];
  expect((await check()).notes?.[0]).toContain("infra/tsconfig.json were not checked");
});

test("a failure that does not repeat is random: noted, and not a failure", async () => {
  combined.failing[TEST] = [ADDS_UP];
  combined.random = [TEST];
  expect(await check()).toEqual({
    notes: [`${TEST} failed once and passed alone: a random failure`],
  });
});

test("lint, types and format each count", async () => {
  combined.lint[CHANGED] = ["not like this"];
  combined.types[CHANGED] = "TS2322: Type 'a' is not assignable.";
  combined.unformatted = [CHANGED];
  expect((await check()).failures).toMatchObject([
    { check: "lint", what: CHANGED, details: ["line 7: not like this (custom/new-rule)"] },
    { check: "format", what: CHANGED },
    { check: "types", what: CHANGED, details: ["line 3: TS2322: Type 'a' is not assignable."] },
  ]);
});

test.each(["eslint", "tsgo", "prettier"])("%s ends without a result: a problem", async (name) => {
  broken = name;
  expect((await check()).problem).toContain("exit code 134: out of memory");
});

test("test processes that die, on the base too: a problem, and not a base that is red", async () => {
  broken = "bun test";
  expect((await check()).problem).toContain(`${TEST} does not run to its end`);
});

test("a test file that dies only in the combination fails", async () => {
  brokenIn = "combined";
  broken = "bun test";
  expect((await check()).failures).toMatchObject([{ check: "tests", what: TEST }]);
});

test("the base cannot be looked at: a problem, and not a pass", async () => {
  combined.failing[TEST] = [ADDS_UP];
  broken = "bun install";
  expect((await check()).problem).toContain(NO_BASE);
});
