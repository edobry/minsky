/**
 * Getting a pushed commit ready, with real git in repositories that the test makes, and what the
 * programs of a check may see of this machine.
 */
/* eslint-disable custom/no-real-fs-in-tests -- git and the records work on real folders */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import type { Exec } from "../merge-combination/install";
import { checkCommit } from "./commit";
import { cleanEnvironment, startPrograms, STOPPED } from "./environment";
import { lockIn } from "./lock";
import {
  checkOut,
  ensurePackages,
  fetchCommit,
  gitWith,
  listBranches,
  readBranches,
  readTree,
} from "./tree";
import { readRecordLines, readRecords, storeIn, type CheckRecord } from "./watch";

const DOMAIN_PACKAGE = "packages/domain/package.json";
const REPO = join(import.meta.dir, "..", "..");

let folder: string;
let origin: string;
const programs = () => startPrograms(cleanEnvironment(join(folder, "home")));

function write(root: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
}

async function commit(message: string): Promise<string> {
  const git = gitWith(programs().exec);
  const who = ["-c", "user.name=Test", "-c", "user.email=test@localhost"];
  await git(origin, "add", "--all");
  await git(origin, ...who, "commit", "--quiet", "--no-verify", "-m", message);
  return (await git(origin, "rev-parse", "HEAD")).trim();
}

beforeEach(async () => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), "push-check-tree-test-")));
  origin = join(folder, "origin");
  mkdirSync(join(folder, "home"));
  mkdirSync(origin);
  await gitWith(programs().exec)(origin, "init", "--quiet", "--initial-branch=main");
  write(origin, {
    ".gitignore": "node_modules\n",
    "package.json": "{}",
    "src/kept.ts": "export const kept = 1;\n",
    "src/changed.ts": "export const changed = 1;\n",
    "src/removed.ts": "export const removed = 1;\n",
  });
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

describe("a pushed commit", () => {
  test("is fetched, put into the work tree, and compared with the base it started from", async () => {
    const base = await commit("base");
    const git = gitWith(programs().exec);
    await git(origin, "checkout", "--quiet", "-b", "task/one");
    write(origin, { "src/changed.ts": "export const changed = 2;\n", "src/added.ts": "" });
    rmSync(join(origin, "src/removed.ts"));
    const head = await commit("push");
    // The base moves on meanwhile. The push is still compared with where it started.
    await git(origin, "checkout", "--quiet", "main");
    write(origin, { "src/later.ts": "" });
    const later = await commit("later on main");

    expect(readBranches(await listBranches(git, folder, origin))).toEqual({
      main: later,
      "task/one": head,
    });

    const [mirror, tree] = [join(folder, "mirror.git"), join(folder, "tree")];
    const fetched = await fetchCommit(git, mirror, origin, head, "main");
    expect(fetched).toMatchObject({ base: later, mergeBase: base });
    expect(new Date(fetched.committedAt).getTime()).not.toBeNaN();

    await checkOut(git, mirror, tree, head);
    const state = await readTree(git, tree, fetched.mergeBase);
    expect(state.changed.toSorted()).toEqual(["src/added.ts", "src/changed.ts", "src/removed.ts"]);
    expect(state.removed).toEqual(["src/removed.ts"]);
    expect(state.files.toSorted()).toEqual(
      [".gitignore", "package.json", "src/added.ts", "src/changed.ts", "src/kept.ts"].toSorted()
    );
    // Only a file that the push left alone has a content that is known from before.
    expect(state.contentOf("src/kept.ts")).toMatch(/^[0-9a-f]{40}$/);
    expect(state.contentOf("src/changed.ts")).toBeUndefined();
    expect(state.contentOf("src/added.ts")).toBeUndefined();
  });

  test("the work tree says which repository it is of, as a clone does", async () => {
    await commit("base");
    const git = gitWith(programs().exec);
    const [mirror, tree] = [join(folder, "mirror.git"), join(folder, "tree")];
    const head = (await git(origin, "rev-parse", "HEAD")).trim();
    await fetchCommit(git, mirror, origin, head, "main");
    await checkOut(git, mirror, tree, head);
    expect((await git(tree, "remote", "get-url", "origin")).trim()).toBe(origin);
  });

  test("the next one reuses the work tree: packages stay, leftovers of a test go", async () => {
    const first = await commit("first");
    write(origin, { "src/second.ts": "" });
    const second = await commit("second");
    const git = gitWith(programs().exec);
    const [mirror, tree] = [join(folder, "mirror.git"), join(folder, "tree")];

    await fetchCommit(git, mirror, origin, first, "main");
    await checkOut(git, mirror, tree, first);
    write(tree, { "node_modules/some/index.js": "", "left-by-a-test.txt": "", "src/kept.ts": "x" });

    await fetchCommit(git, mirror, origin, second, "main");
    await checkOut(git, mirror, tree, second);
    expect(existsSync(join(tree, "node_modules/some/index.js"))).toBe(true);
    expect(existsSync(join(tree, "left-by-a-test.txt"))).toBe(false);
    expect(existsSync(join(tree, "src/second.ts"))).toBe(true);
    expect((await readTree(git, tree, second)).changed).toEqual([]);
  });

  test("changes that are not committed and new files count too", async () => {
    const base = await commit("base");
    write(origin, { "src/changed.ts": "export const changed = 3;\n", "src/new.ts": "" });
    const state = await readTree(gitWith(programs().exec), origin, base);
    expect(state.changed.toSorted()).toEqual(["src/changed.ts", "src/new.ts"]);
    expect(state.files).toContain("src/new.ts");
  });
});

describe("packages", () => {
  let installs: number;
  const exec: Exec = async (command) => {
    if (command.join(" ").startsWith("bun install")) installs += 1;
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  const files = ["package.json", "bun.lock", DOMAIN_PACKAGE, "src/kept.ts"];

  beforeEach(() => {
    installs = 0;
    write(origin, { "bun.lock": "1", [DOMAIN_PACKAGE]: "{}", "node_modules/x": "" });
  });

  test("are installed once, and again only when a file that names them has changed", async () => {
    expect(await ensurePackages(exec, origin, files)).toMatchObject({ installed: true });
    expect(await ensurePackages(exec, origin, files)).toMatchObject({ installed: false });
    write(origin, { "src/kept.ts": "export const kept = 2;\n" });
    expect(await ensurePackages(exec, origin, files)).toMatchObject({ installed: false });
    expect(installs).toBe(1);

    write(origin, { [DOMAIN_PACKAGE]: '{ "dependencies": {} }' });
    expect(await ensurePackages(exec, origin, files)).toMatchObject({ installed: true });
    write(origin, { "bun.lock": "2" });
    expect(await ensurePackages(exec, origin, files)).toMatchObject({ installed: true });
    expect(installs).toBe(3);
  });

  test("an installation that failed is tried again", async () => {
    const failing: Exec = async () => ({ exitCode: 1, stdout: "", stderr: "no network" });
    expect((await ensurePackages(failing, origin, files)).problem).toContain("no network");
    expect(await ensurePackages(exec, origin, files)).toMatchObject({ installed: true });
  });

  test("after one that failed, the packages before it are not taken for right again", async () => {
    expect(await ensurePackages(exec, origin, files)).toMatchObject({ installed: true });
    // Other packages, and their installation stops half-way: what is there now fits nothing.
    write(origin, { [DOMAIN_PACKAGE]: '{ "dependencies": { "other": "1" } }' });
    const failing: Exec = async () => ({ exitCode: 1, stdout: "", stderr: "stopped" });
    expect((await ensurePackages(failing, origin, files)).problem).toContain("stopped");
    // The files of the first commit again.
    write(origin, { [DOMAIN_PACKAGE]: "{}" });
    expect(await ensurePackages(exec, origin, files)).toMatchObject({ installed: true });
    expect(installs).toBe(2);
  });

  test("a bun.lock that does not fit is found every time, not only the first", async () => {
    const mismatch: Exec = async (command) => {
      // Only installations: the compile that follows each one is a command too, and counted
      // with them it made 6 where the two installations of each of the two checks make 4.
      if (command[1] === "install") installs += 1;
      return command.includes("--frozen-lockfile")
        ? { exitCode: 1, stdout: "", stderr: "error: lockfile had changes, but is frozen" }
        : { exitCode: 0, stdout: "", stderr: "" };
    };
    for (const _time of [1, 2]) {
      const { findings, problem } = await ensurePackages(mismatch, origin, files);
      expect(problem).toBeUndefined();
      expect(findings).toMatchObject([{ check: "dependencies", file: "bun.lock" }]);
    }
    expect(installs).toBe(4);
  });
});

describe("the files that are compiled from .minsky/", () => {
  const GENERATES = "bun run src/cli.ts compile";
  const files = ["package.json", "bun.lock"];
  const BROKEN_RULE = { kind: "rule", name: "made-up-rule", reason: "its frontmatter is not YAML" };
  let commands: string[];
  /** What the fake compile reports as left out, with exit code 0 as the real one. */
  let leftOut: (typeof BROKEN_RULE)[];
  const exec: Exec = async (command) => {
    // The compile comes with `env` and the place for its report in front.
    const reportPath = /^COMPILE_REPORT_FILE=(.+)$/.exec(command[1] ?? "")?.[1];
    commands.push((reportPath === undefined ? command : command.slice(2)).join(" "));
    if (reportPath !== undefined) {
      writeFileSync(reportPath, JSON.stringify({ skippedSources: leftOut }));
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };

  beforeEach(() => {
    commands = [];
    leftOut = [];
    write(origin, { "bun.lock": "1", "node_modules/x": "" });
  });

  test("a compile that exits 0 and left a source out is a check without a result", async () => {
    leftOut = [BROKEN_RULE];
    const { problem, installed } = await ensurePackages(exec, origin, files);
    expect(installed).toBe(true);
    expect(problem).toContain("left out 1 source(s) that cannot be read");
    expect(problem).toContain("rule made-up-rule: its frontmatter is not YAML");
    // The packages were right, and the source is asked about again at the next check.
    const again = await ensurePackages(exec, origin, files);
    expect(again).toMatchObject({ installed: false });
    expect(again.problem).toContain("rule made-up-rule");
  });

  test("are written on every check, after the packages, also when those are kept", async () => {
    expect(await ensurePackages(exec, origin, files)).toMatchObject({ installed: true });
    expect(commands).toEqual(["bun install --no-progress --frozen-lockfile", GENERATES]);

    commands = [];
    expect(await ensurePackages(exec, origin, files)).toEqual({ findings: [], installed: false });
    expect(commands).toEqual([GENERATES]);
  });

  test("that cannot be written are a check without a result, and the packages stay right", async () => {
    const failing: Exec = async (command, cwd) =>
      command.at(-1) === "compile"
        ? { exitCode: 1, stdout: "", stderr: "the command line does not load" }
        : exec(command, cwd);
    const { problem, installed } = await ensurePackages(failing, origin, files);
    expect(installed).toBe(true);
    expect(problem).toContain("generating the files compiled from .minsky/ failed (exit code 1)");
    expect(problem).toContain("the command line does not load");
    expect(await ensurePackages(exec, origin, files)).toEqual({ findings: [], installed: false });
  });

  test("are not written when the packages could not be installed", async () => {
    const failing: Exec = async (command, cwd) =>
      command[1] === "install"
        ? { exitCode: 1, stdout: "", stderr: "no network" }
        : exec(command, cwd);
    expect((await ensurePackages(failing, origin, files)).problem).toContain("no network");
    expect(commands).toEqual([]);
  });

  test("with real git and this repository's compile: an ignored file follows the commit, and a rule that broke is said", async () => {
    // A made-up repository whose command line is this repository's, so the compile is this
    // code. It writes one file, `CLAUDE.md`, which git ignores there.
    const rule = (body: string): string =>
      `---\ndescription: A made-up rule\nalwaysApply: true\n---\n\n# Made-up rule\n\n${body}\n`;
    const RULE = ".minsky/rules/made-up-rule.mdc";
    write(origin, {
      ".gitignore": "node_modules\nCLAUDE.md\n",
      ".minsky/config.yaml": "compile:\n  targets:\n    - claude.md\n",
      [RULE]: rule("BODY-ONE"),
      "src/cli.ts": `import ${JSON.stringify(join(REPO, "src", "cli.ts"))};\n`,
    });
    const first = await commit("first");
    write(origin, { [RULE]: rule("BODY-TWO") });
    const second = await commit("second");
    write(origin, { [RULE]: "---\ndescription: [unclosed\n---\n\n# Made-up rule\n\nBODY-THREE\n" });
    const third = await commit("a rule source that cannot be read");

    // The programs of a push check: a cleaned environment and an empty home folder.
    const real = programs().exec;
    const compileExits: number[] = [];
    // Only the installation is a fake: the made-up repository has no packages to install.
    const mixed: Exec = async (command, cwd) => {
      if (command[1] === "install") return exec(command, cwd);
      const ended = await real(command, cwd);
      if (command.at(-1) === "compile") compileExits.push(ended.exitCode);
      return ended;
    };
    const git = gitWith(real);
    const [mirror, tree] = [join(folder, "mirror.git"), join(folder, "tree")];
    const generated = (): string => String(readFileSync(join(tree, "CLAUDE.md")));

    await fetchCommit(git, mirror, origin, first, "main");
    await checkOut(git, mirror, tree, first);
    // A new work tree has no generated file: git does not know it.
    expect(existsSync(join(tree, "CLAUDE.md"))).toBe(false);
    write(tree, { "node_modules/x": "" });
    expect(await ensurePackages(mixed, tree, files)).toEqual({ findings: [], installed: true });
    expect(generated()).toContain("BODY-ONE");

    await fetchCommit(git, mirror, origin, second, "main");
    await checkOut(git, mirror, tree, second);
    // The checkout left the ignored file alone: it is still that of the first commit.
    expect(generated()).toContain("BODY-ONE");
    expect(await ensurePackages(mixed, tree, files)).toEqual({ findings: [], installed: false });
    expect(generated()).toContain("BODY-TWO");

    await fetchCommit(git, mirror, origin, third, "main");
    await checkOut(git, mirror, tree, third);
    const broken = await ensurePackages(mixed, tree, files);
    // The compile ended with exit code 0 all three times, and kept the file of the second commit.
    expect(compileExits).toEqual([0, 0, 0]);
    expect(generated()).toContain("BODY-TWO");
    expect(broken.problem).toContain("left out 1 source(s) that cannot be read");
    expect(broken.problem).toContain("rule made-up-rule: ");
  }, 120_000);
});

describe("one check at a time in a state folder", () => {
  const state = () => join(folder, "state");
  const everyoneRuns = () => true;

  test("a second process is told who has it, until the first lets go", () => {
    const first = lockIn(state(), 101, everyoneRuns);
    expect(lockIn(state(), 202, everyoneRuns)).toEqual({ heldBy: 101 });
    if (!("release" in first)) throw new Error("the first one did not get it");
    first.release();
    expect(lockIn(state(), 202, everyoneRuns)).toHaveProperty("release");
  });

  test("what a process that is gone left behind is taken over", () => {
    expect(lockIn(state(), 101, everyoneRuns)).toHaveProperty("release");
    expect(lockIn(state(), 202, (pid) => pid !== 101)).toHaveProperty("release");
    expect(lockIn(state(), 303, everyoneRuns)).toEqual({ heldBy: 202 });
  });

  test("a lock file without a holder in it holds nothing, and no helper file stays", () => {
    mkdirSync(state(), { recursive: true });
    writeFileSync(join(state(), "check.lock"), "");
    expect(lockIn(state(), 202, everyoneRuns)).toHaveProperty("release");
    expect(lockIn(state(), 303, everyoneRuns)).toEqual({ heldBy: 202 });
    expect(readdirSync(state())).toEqual(["check.lock"]);
  });

  test("a state folder that cannot be used is a check without a result, not an exception", async () => {
    // A file where the folder should be.
    writeFileSync(state(), "");
    const fakes = startPrograms({}, [], () => {
      throw new Error("nothing may start");
    });
    const settings = { state: state(), processes: 2, types: "tsgo" as const, niceness: 0 };
    const result = await checkCommit(settings, fakes, "a".repeat(40), { url: origin });
    expect(result.verdict).toBe("no-result");
    expect(result.busy).toBeUndefined();
    expect(result.problem).toBeTruthy();
  });

  test("a check of a commit starts nothing while another one has the folder", async () => {
    const started: string[] = [];
    const fakes = startPrograms({}, [], (command) => {
      started.push(command.join(" "));
      return { stop: () => {}, result: Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }) };
    });
    const settings = { state: state(), processes: 2, types: "tsgo" as const, niceness: 0 };
    // Held by this very process, which is running for sure.
    const held = lockIn(state());
    const result = await checkCommit(settings, fakes, "a".repeat(40), { url: origin });
    expect(result).toMatchObject({ verdict: "no-result", busy: true });
    expect(result.problem).toContain(`process ${process.pid} is checking a commit`);
    expect(started).toEqual([]);

    if ("release" in held) held.release();
    const after = await checkCommit(settings, fakes, "a".repeat(40), { url: origin });
    expect(after.busy).toBeUndefined();
    expect(started.length).toBeGreaterThan(0);
    // And it let go again, whatever became of the check.
    expect(lockIn(state())).toHaveProperty("release");
  });
});

describe("what the programs of a check see", () => {
  const own = {
    PATH: "/usr/bin",
    HOME: "/Users/someone",
    TMPDIR: "/tmp/x",
    LANG: "en_US.UTF-8",
    GITHUB_TOKEN: "secret",
    ANTHROPIC_API_KEY: "secret",
    DATABASE_URL: "postgres://live",
    MINSKY_SESSION_DB: "postgres://live",
    SSH_AUTH_SOCK: "/tmp/agent",
  };

  test("an empty home folder and nothing that names a secret, a database or a service", () => {
    const env = cleanEnvironment("/state/home", own);
    expect(env).toMatchObject({ HOME: "/state/home", PATH: "/usr/bin", TMPDIR: "/tmp/x" });
    expect(Object.keys(env).toSorted()).toEqual(
      [
        ...["AGENT", "BUN_INSTALL_CACHE_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_TERMINAL_PROMPT"],
        ...["HOME", "HUSKY", "LANG", "NO_COLOR", "PATH", "TMPDIR"],
      ].toSorted()
    );
    expect(Object.values(env).join(" ")).not.toMatch(/secret|postgres|someone\/(?!\.bun)/);
  });

  test("a real program gets exactly these, whatever this process has", async () => {
    process.env.PUSH_CHECK_TEST_SECRET = "secret";
    try {
      const { exec } = startPrograms(cleanEnvironment(join(folder, "home"), own));
      const { stdout } = await exec(["/usr/bin/env"], folder);
      expect(stdout).toContain(`HOME=${join(folder, "home")}`);
      expect(stdout).not.toMatch(/secret|postgres/);
    } finally {
      delete process.env.PUSH_CHECK_TEST_SECRET;
    }
  });

  test("a time zone for one kind of program, and a prefix for all", async () => {
    const started = startPrograms(cleanEnvironment(join(folder, "home"), own), [
      "/usr/bin/env",
      "A=1",
    ]);
    const { stdout } = await started.with({ TZ: "Pacific/Kiritimati" })(["/usr/bin/env"], folder);
    expect(stdout).toContain("TZ=Pacific/Kiritimati");
    expect(stdout).toContain("A=1");
    expect(started.mostAtOnce()).toBe(1);
    expect(started.running()).toBe(0);
  });
});

describe("the whole way of one commit, with real git and programs that are fakes", () => {
  test("a bun.lock that does not fit the package.json files fails the push", async () => {
    write(origin, { "scripts/ci/test-shard-weights.json": "{}", "bun.lock": "1" });
    await commit("base");
    const git = gitWith(programs().exec);
    await git(origin, "checkout", "--quiet", "-b", "task/one");
    write(origin, { "package.json": '{ "dependencies": { "other": "1" } }' });
    const head = await commit("another package, and the lockfile forgotten");

    const real = startPrograms(cleanEnvironment(join(folder, "home")));
    const state = join(folder, "state");
    const answers = (command: string[], cwd: string) => {
      const line = command.join(" ");
      // Only the pushed files have the fault. The base they started from is in order.
      if (line.includes("--frozen-lockfile") && cwd === join(state, "tree")) {
        return { exitCode: 1, stdout: "", stderr: "error: lockfile had changes, but is frozen" };
      }
      return { exitCode: 0, stdout: command[0]?.endsWith("/eslint") ? "[]" : "", stderr: "" };
    };
    const mixed = startPrograms({}, [], (command, cwd) => ({
      stop: () => {},
      result:
        command[0] === "git" ? real.exec(command, cwd) : Promise.resolve(answers(command, cwd)),
    }));
    const settings = { state, processes: 2, types: "tsgo" as const, niceness: 0 };

    for (const _time of [1, 2]) {
      const result = await checkCommit(settings, mixed, head, { url: origin });
      expect(result.problem).toBeUndefined();
      expect(result.verdict).toBe("fail");
      expect(result.failures).toEqual([
        {
          check: "dependencies",
          file: "bun.lock",
          details: ["does not fit the package.json files, run bun install"],
        },
      ]);
      // The look at the base has tidied up after itself.
      expect(existsSync(join(state, "base"))).toBe(false);
    }
  });
});

describe("stopping", () => {
  test("ends a real program that runs, and starts none after it", async () => {
    const started = startPrograms(cleanEnvironment(join(folder, "home")));
    // It would run for an hour. The test ends when it is ended, however long that takes.
    const running = started.exec(["/bin/sleep", "3600"], folder);
    started.stopAll();
    expect((await running).exitCode).not.toBe(0);
    await expect(started.exec(["/usr/bin/true"], folder)).rejects.toThrow(STOPPED);
  });
});

describe("the records", () => {
  const record = (head: string): CheckRecord => ({
    ...{ branch: "task/one", head, seenAt: "2026-12-23T10:00:00.000Z" },
    ...{ endedAt: "2026-12-23T10:00:09.000Z", loadAtSeen: 3, loadAtEnd: 4, heldForLoadMs: 0 },
    ...{ pollMs: 10_000, verdict: "pass", failures: [], notes: [], parts: [], testFiles: 2 },
  });

  test("survive a restart: a new store in the same folder knows what was checked", () => {
    const first = storeIn(join(folder, "state"));
    expect(first.readState()).toEqual({ waiting: {} });
    first.append(record("a".repeat(40)));
    first.append(record("b".repeat(40)));
    first.writeState({ heads: { main: "0" }, waiting: {} });

    const second = storeIn(join(folder, "state"));
    expect([...second.checked()]).toEqual(["a".repeat(40), "b".repeat(40)]);
    expect(second.readState()).toEqual({ heads: { main: "0" }, waiting: {} });
    expect(readRecords(join(folder, "state"))).toHaveLength(2);
  });

  test("a line that a crash cut short is counted and left out, and the next record is whole", () => {
    const state = join(folder, "state");
    const first = storeIn(state);
    first.append(record("a".repeat(40)));
    // The machine went down in the middle of the second record.
    appendFileSync(join(state, "checks.jsonl"), '{"branch":"task/one","head":"bbbb');

    const second = storeIn(state);
    expect([...second.checked()]).toEqual(["a".repeat(40)]);
    second.append(record("c".repeat(40)));
    const { records, unreadable } = readRecordLines(state);
    expect(records.map(({ head }) => head)).toEqual(["a".repeat(40), "c".repeat(40)]);
    expect(unreadable).toBe(1);
  });
});
