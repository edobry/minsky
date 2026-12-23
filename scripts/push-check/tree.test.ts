/**
 * Getting a pushed commit ready, with real git in repositories that the test makes, and what the
 * programs of a check may see of this machine.
 */
/* eslint-disable custom/no-real-fs-in-tests -- git and the records work on real folders */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import type { Exec } from "../merge-combination/install";
import { cleanEnvironment, startPrograms } from "./environment";
import {
  checkOut,
  ensurePackages,
  fetchCommit,
  gitWith,
  listBranches,
  readBranches,
  readTree,
} from "./tree";
import { readRecords, storeIn, type CheckRecord } from "./watch";

const DOMAIN_PACKAGE = "packages/domain/package.json";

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
});
