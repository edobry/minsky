/**
 * The check of a combination on real git repositories and real programs, all of them small and in a
 * temporary folder. What is tested here is what git and a child process do, which no fake can show.
 */
/* eslint-disable custom/no-real-fs-in-tests -- see above: a real git needs real folders */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import type { MergeTarget } from "../../repository/index";
import {
  checkCombination,
  judge,
  runCommand,
  type CombinationCheckDeps,
  type Verdict,
} from "./combination-check";
import { runGit } from "./combined-tree";
import { ManualClock, settle } from "./test-support";

const CONFIG = ".minsky/config.yaml";
const PASSED: Verdict = { outcome: "passed", notes: [] };

/** Stands for the real script: a rule for all files, and the tests. Exit 1 when either fails. */
const CHECK = `
import { existsSync, readdirSync, readFileSync, writeFileSync } from "fs";
const failures = [];
const rule = existsSync("rules/forbidden.txt") ? readFileSync("rules/forbidden.txt", "utf8").trim() : "";
for (const file of readdirSync("src")) {
  if (rule && readFileSync("src/" + file, "utf8").includes(rule)) {
    failures.push({ check: "lint", what: "src/" + file, details: [rule + " is forbidden"] });
  }
}
const tests = Bun.spawnSync(["bun", "test", "./src"], { stdout: "ignore", stderr: "pipe" });
if (tests.exitCode !== 0) {
  const names = [...tests.stderr.toString().matchAll(/\\(fail\\) (.*?) \\[/g)].map((m) => m[1]);
  failures.push({ check: "tests", what: "src", details: names });
}
writeFileSync(process.env.MERGE_CHECK_RESULT, JSON.stringify({ failures }));
process.exit(failures.length > 0 ? 1 : 0);
`;

/** The state from which both sides start. */
const COMMON = {
  [CONFIG]: 'merge:\n  combinationCheck:\n    command: "bun check.ts"\n',
  "check.ts": CHECK,
  "src/count.ts": "export const count = (list: string[]) => list.length;\n",
  "src/count.test.ts": testOf("count", 2),
};

function testOf(name: string, expected: number): string {
  return `import { expect, test } from "bun:test";
import { count } from "./count";
test("${name}", () => expect(count(["a", "b"])).toBe(${expected}));\n`;
}

type Files = Record<string, string>;

let folder: string;
let clone: string;
let userConfig: Record<string, unknown>;
let clock: ManualClock;
let deps: CombinationCheckDeps;
let leftBehind: (() => Promise<void>)[];
let treesSeen: string[];

function git(...args: string[]): string {
  const identity = ["-c", "user.name=Test", "-c", "user.email=test@localhost"];
  const env = { PATH: process.env.PATH, HOME: folder, GIT_CONFIG_NOSYSTEM: "1" };
  const output = execFileSync("git", [...identity, ...args], { cwd: clone, env, stdio: "pipe" });
  return output.toString().trim();
}

function commit(files: Files): string {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(clone, name)), { recursive: true });
    writeFileSync(join(clone, name), text);
  }
  git("add", "--all");
  git("commit", "--quiet", "--message", Object.keys(files).join(", "));
  return git("rev-parse", "HEAD");
}

beforeAll(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), "combination-check-test-")));
});
afterAll(() => rmSync(folder, { recursive: true, force: true }));

beforeEach(() => {
  clone = mkdtempSync(join(folder, "clone-"));
  git("init", "--quiet");
  userConfig = {};
  clock = new ManualClock();
  leftBehind = [];
  treesSeen = [];
  deps = {
    clock,
    git: runGit,
    run: (command, options) => {
      treesSeen.push(options.cwd);
      return runCommand(command, options);
    },
    readUserConfig: () => userConfig,
  };
});

/** What a merge does once the next one has the turn. */
async function cleanUp(): Promise<void> {
  for (const work of leftBehind.splice(0)) await work();
}
afterEach(cleanUp);

/** Two sides that start from the same commit. */
function sides(pullRequest: Files, base: Files, common: Files = COMMON): MergeTarget {
  const start = commit(common);
  const headSha = commit(pullRequest);
  git("checkout", "--quiet", "--detach", start);
  return { baseRef: "main", baseSha: commit(base), headSha };
}

async function check(target: MergeTarget, signal?: AbortSignal): Promise<Verdict> {
  return checkCombination(
    {
      target,
      source: { url: clone, clone },
      limitMs: 60_000,
      signal,
      afterwards: (work) => leftBehind.push(work),
    },
    deps
  );
}

const RULE: Files = { "rules/forbidden.txt": "var x" };
const OFFENDER: Files = { "src/new.js": "var x = 1;\n" };

describe("two sides that are fine alone and not together", () => {
  test.each([
    ["the pull request brings the rule, the base the file", RULE, OFFENDER],
    ["the base brings the rule, the pull request the file", OFFENDER, RULE],
  ])("%s", async (_name, pullRequest, base) => {
    expect(await check(sides(pullRequest, base))).toMatchObject({
      outcome: "failed",
      failures: [{ check: "lint", what: "src/new.js", details: ["var x is forbidden"] }],
    });
  });

  const CHANGED: Files = {
    "src/count.ts": "export const count = (list: string[]) => new Set(list).size - 1;\n",
    "src/count.test.ts": testOf("count", 1),
  };
  const OLD_BEHAVIOR: Files = { "src/other.test.ts": testOf("counts both", 2) };

  test.each([
    ["the pull request changes a function, the base tests how it was", CHANGED, OLD_BEHAVIOR],
    ["the base changes a function, the pull request tests how it was", OLD_BEHAVIOR, CHANGED],
  ])("%s", async (_name, pullRequest, base) => {
    expect(await check(sides(pullRequest, base))).toMatchObject({
      outcome: "failed",
      failures: [{ check: "tests", what: "src", details: ["counts both"] }],
    });
  });

  test("the same lines on both sides: names the file", async () => {
    const change = (value: number): Files => ({
      "src/count.ts": `export const count = ${value};\n`,
    });
    expect(await check(sides(change(1), change(2)))).toMatchObject({
      outcome: "failed",
      failures: [{ check: "merge", what: "src/count.ts" }],
    });
    expect(treesSeen).toEqual([]);
  });
});

test("two sides that fit pass, and the copy goes away afterwards", async () => {
  const target = sides({ "src/a.txt": "a" }, { "src/b.txt": "b" });
  expect(await check(target)).toEqual(PASSED);
  const [tree = ""] = treesSeen;
  expect(existsSync(join(tree, "src/a.txt")) && existsSync(join(tree, "src/b.txt"))).toBe(true);
  await cleanUp();
  expect(existsSync(dirname(tree))).toBe(false);
});

test("the clone of the session stays as it was", async () => {
  const target = sides({ "src/a.txt": "a" }, { "src/b.txt": "b" });
  const state = (): string => [git("status"), git("for-each-ref"), git("worktree", "list")].join();
  const before = state();
  await check(target);
  expect(state()).toBe(before);
});

test("works without a clone to borrow from", async () => {
  const target = sides(RULE, OFFENDER);
  const source = { url: clone };
  const afterwards = (work: () => Promise<void>): void => void leftBehind.push(work);
  const request = { target, source, limitMs: 60_000, afterwards };
  expect((await checkCombination(request, deps)).outcome).toBe("failed");
});

describe("no check is needed", () => {
  test("when the pull request has all of the base", async () => {
    const baseSha = commit(COMMON);
    const target = { baseRef: "main", baseSha, headSha: commit({ "src/a.txt": "a" }) };
    expect(await check(target)).toEqual({ outcome: "not-needed", why: "contains-base" });
  });

  test("when the base branch names no command, whatever the pull request says", async () => {
    const { [CONFIG]: _, ...withoutConfig } = COMMON;
    const target = sides({ [CONFIG]: COMMON[CONFIG] }, OFFENDER, withoutConfig);
    expect(await check(target)).toEqual({ outcome: "not-needed", why: "no-command" });
  });

  test("when the user has switched it off, at once and without a look at the code", async () => {
    userConfig = { merge: { combinationCheck: { enabled: false } } };
    const target = { baseRef: "main", baseSha: "nothing", headSha: "nothing" };
    expect(await check(target)).toEqual({ outcome: "not-needed", why: "switched-off" });
  });
});

test("a pull request cannot take the check away from itself", async () => {
  const weaker = { [CONFIG]: "merge:\n  combinationCheck:\n    enabled: false\n" };
  const verdict = await check(sides({ ...weaker, ...RULE }, OFFENDER));
  expect(verdict.outcome).toBe("failed");
});

describe("a check without a result is no pass", () => {
  const withCommand = (command: string, more = ""): Files => ({
    ...COMMON,
    [CONFIG]: `merge:\n  combinationCheck:\n    command: "${command}"\n${more}`,
  });
  const run = (common: Files): Promise<Verdict> =>
    check(sides({ "src/a.txt": "a" }, { "src/b.txt": "b" }, common));

  test("the program is not there", async () => {
    const verdict = await run(withCommand("no-such-program"));
    expect(verdict).toMatchObject({ outcome: "did-not-run" });
    expect((verdict as { reason: string }).reason).toContain("exit code 127");
  });

  test("the program dies", async () => {
    expect(await run(withCommand("kill -9 $$"))).toMatchObject({ outcome: "did-not-run" });
  });

  test("the settings make no sense", async () => {
    const verdict = await run({ ...COMMON, [CONFIG]: "merge:\n  combinationCheck: 7\n" });
    expect(verdict).toMatchObject({ outcome: "did-not-run" });
  });

  test("a commit is missing", async () => {
    const target = { baseRef: "main", baseSha: "1".repeat(40), headSha: commit(COMMON) };
    const verdict = await check(target);
    expect(verdict).toMatchObject({ outcome: "did-not-run" });
    expect((verdict as { reason: string }).reason).toContain("fetch both commits");
  });

  /** Resolves when the command has started, so that no test has to guess how long that takes. */
  function whenStarted(): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    const { run: original } = deps;
    deps.run = (...args) => {
      const running = original(...args);
      resolve();
      return running;
    };
    return promise;
  }

  test("it takes too long: stopped at its own limit", async () => {
    const started = whenStarted();
    const verdict = run(withCommand("sleep 600", "    timeoutSeconds: 20\n"));
    await started;
    await clock.advance(20_000);
    expect(await verdict).toMatchObject({ outcome: "did-not-run" });
    expect(((await verdict) as { reason: string }).reason).toContain("longer than 20 seconds");
  });

  test("the caller cancels: stopped at once", async () => {
    const started = whenStarted();
    const caller = new AbortController();
    const target = sides({ "src/a.txt": "a" }, { "src/b.txt": "b" }, withCommand("sleep 600"));
    const verdict = check(target, caller.signal);
    await started;
    await settle();
    caller.abort();
    expect(((await verdict) as { reason: string }).reason).toContain("cancelled");
  });
});

test("the program sees no secret of this process, and a home folder of its own", async () => {
  const seen = join(folder, "environment.txt");
  const command = `env > ${seen}; ls -A $HOME >> ${seen}`;
  const config = { [CONFIG]: `merge:\n  combinationCheck:\n    command: "${command}"\n` };
  const secret = "MERGE_TEST_SECRET";
  process.env[secret] = "do not pass on";
  try {
    const target = sides({ "src/a.txt": "a" }, { "src/b.txt": "b" }, { ...COMMON, ...config });
    expect(await check(target)).toEqual(PASSED);
    const names = (await Bun.file(seen).text())
      .split("\n")
      .map((line) => line.split("=")[0] ?? "")
      // The shell adds the first ones by itself, and `tests/setup.ts` the last three to every
      // program that a test starts.
      .filter(
        (name) =>
          !/^(|PWD|OLDPWD|SHLVL|_|__CF.*|BUN_OPTIONS|MINSKY_TEST_.*|BUN_RUNTIME_TRANSPILER_CACHE_PATH)$/.test(
            name
          )
      );
    expect(names).not.toContain(secret);
    const allowed = /^(HOME|PATH|SHELL|TMPDIR|LANG|LC_ALL|LC_CTYPE|TZ|BUN_INSTALL_CACHE_DIR)$/;
    const others = names.filter((name) => !allowed.test(name)).sort();
    expect(others).toEqual([
      "MERGE_CHECK_BASE",
      "MERGE_CHECK_HEAD",
      "MERGE_CHECK_MERGE_BASE",
      "MERGE_CHECK_RESULT",
    ]);
  } finally {
    delete process.env[secret];
  }
});

describe("exit code and result have to agree", () => {
  const failure = { check: "lint", what: "a.ts", details: [], baseCommits: [] };
  const nothing = { failures: [], notes: [] };

  test("exit 0 with a named failure is no pass", () => {
    expect(judge("x", 0, "", { ...nothing, failures: [failure] }).outcome).toBe("did-not-run");
  });
  test("exit 0 with a problem is no pass", () => {
    expect(judge("x", 0, "", { ...nothing, problem: "no space" }).outcome).toBe("did-not-run");
  });
  test("exit 1 of a plain command, without a result, quotes its last lines", () => {
    expect(judge("make check", 1, "line 1\n\nboom\n", undefined)).toMatchObject({
      outcome: "failed",
      failures: [{ what: "make check", details: ["line 1", "boom"] }],
    });
  });
});
