import { describe, expect, test } from "bun:test";
import {
  fixtureCompletion,
  checkPreparation,
  checkSource,
  readTarget,
  localEligibility,
  checkRuntime,
} from "./local";
import {
  confirmRevision,
  confirmUpdateTarget,
  firstCompletion,
  NEEDS_VERIFICATION,
  readCompletion,
} from "./completion";
import {
  ensureInstallScratch,
  checkCompilerLink,
  checkInstallOutputs,
  privateBunEnvironment,
} from "./local-install";

const ROOT = "/state";
const SOURCE = "/trusted/minsky";
const ORIGIN = "https://github.com/edobry/minsky";
const NAME = "task/mt-7";
const ID = "850e7ec7-2bc9-4d43-bb18-ce9ca0a04d5b";
const BUN = "/tools/bun";
const REQUEST = {
  id: ID,
  logicalPath: `${ROOT}/sessions/${ID}`,
  recoverFromRemoteBranch: false,
  branchName: NAME,
  repository: ORIGIN,
};
const ENV = { platform: "darwin", arch: "arm64", bunVersion: "1.5.0", executable: BUN };
const SOURCE_PROOF = {
  root: SOURCE,
  gitDir: `${SOURCE}/.git`,
  shallow: "false",
  literal: ORIGIN,
  fetch: ORIGIN,
  push: ORIGIN,
};
const MAIN = "a".repeat(40);

describe("local Clove setup", () => {
  test("refuses a fixture completion adapter outside a private smoke root", () => {
    for (const path of [
      ROOT,
      "/tmp/minsky-clove-smoke-abc",
      "/private/tmp/minsky-clove-smoke-abc/other",
    ]) {
      expect(() => fixtureCompletion(path, () => {})).toThrow(
        "Expected an isolated Clove smoke fixture"
      );
    }
  });

  test("declines other platforms, installer overrides and mismatched logical paths", () => {
    expect(localEligibility(REQUEST, ROOT, ENV)).toBeUndefined();
    expect(localEligibility(REQUEST, ROOT, { ...ENV, platform: "linux" })).toBe(
      "unsupported-runtime"
    );
    expect(localEligibility({ ...REQUEST, skipInstall: true }, ROOT, ENV)).toBe("install-disabled");
    expect(localEligibility({ ...REQUEST, packageManager: "npm" }, ROOT, ENV)).toBe(
      "unsupported-installer"
    );
    expect(localEligibility({ ...REQUEST, logicalPath: SOURCE }, ROOT, ENV)).toBe("workspace-path");
    expect(() => checkRuntime({ ...ENV, executable: "/tools/minsky" })).toThrow();
  });

  test("requires the expected full reference clone and a single unmodified GitHub origin", () => {
    expect(() => checkSource(SOURCE, ORIGIN, SOURCE_PROOF)).not.toThrow();
    expect(() => checkSource(SOURCE, `${ORIGIN}.git`, SOURCE_PROOF)).not.toThrow();
    for (const patch of [
      { shallow: "true" },
      { root: "/other" },
      { gitDir: "/other/.git" },
      { fetch: "https://example.com/other" },
      { literal: `${ORIGIN}\n${ORIGIN}` },
      { push: "https://example.com/other" },
    ]) {
      expect(() => checkSource(SOURCE, ORIGIN, { ...SOURCE_PROOF, ...patch })).toThrow();
    }
  });

  test("checks the exact branch before the authenticated discovery request", async () => {
    const calls: string[][] = [];
    const get = async (...args: string[]) => {
      calls.push(args);
      return args[0] === "check-ref-format" ? `${NAME}\n` : `${MAIN}\trefs/heads/main\n`;
    };
    expect(await readTarget(NAME, get)).toEqual({ main: MAIN });
    expect(calls).toEqual([
      ["check-ref-format", "--branch", NAME],
      ["ls-remote", "--refs", "origin", "refs/heads/main", `refs/heads/${NAME}`],
    ]);
    await expect(readTarget("@{-1}", get)).rejects.toThrow();
    expect(calls.filter(([verb]) => verb === "ls-remote")).toHaveLength(1);
  });

  test("a package tree alone cannot certify successful preparation", () => {
    const owner = { id: ID, targetCommit: MAIN };
    expect(() => checkPreparation(JSON.stringify(owner), owner)).not.toThrow();
    for (const stale of ["", "{}", JSON.stringify({ ...owner, targetCommit: "b".repeat(40) })]) {
      expect(() => checkPreparation(stale, owner)).toThrow();
    }
  });

  test("only completed work on this allocation survives a process restart", () => {
    const owner = { id: ID, targetCommit: MAIN, generation: ID, backingId: "1:2" };
    const receipt = {
      ...owner,
      state: "ready" as const,
      revision: 1,
      commit: MAIN,
      branchName: NAME,
      repository: ORIGIN,
    };
    expect(firstCompletion(owner, { ...REQUEST, commit: MAIN })).toEqual(receipt);
    expect(readCompletion(JSON.stringify(receipt), owner)).toEqual(receipt);
    for (const stale of [
      "",
      "{}",
      JSON.stringify({ id: ID, targetCommit: MAIN }),
      JSON.stringify({ ...receipt, state: "updating" }),
      JSON.stringify({ ...receipt, state: NEEDS_VERIFICATION }),
      JSON.stringify({ ...receipt, backingId: "1:3" }),
      JSON.stringify({ ...receipt, revision: -1 }),
      JSON.stringify({ ...receipt, commit: "invalid" }),
      JSON.stringify({ ...receipt, targetCommit: `${"a".repeat(39)}b` }),
    ]) {
      expect(() => readCompletion(stale, owner)).toThrow();
    }
  });

  describe("claiming a workspace update", () => {
    const owner = { id: ID, targetCommit: MAIN, generation: ID, backingId: "1:2" };
    const ready = firstCompletion(owner, { ...REQUEST, commit: MAIN });
    const input = { ...REQUEST, commit: "b".repeat(40) };
    const target = async (change?: string, retry = false) => {
      const git = async (verb: string, ...args: string[]) => {
        if (verb === "rev-parse" && args.includes("MERGE_HEAD"))
          return change === "merge" ? MAIN : "";
        if (verb === "ls-files" && args.includes("--unmerged"))
          return change === "index" ? "unmerged" : "";
        if (verb === "rev-parse") return change === "head" ? MAIN : input.commit;
        if (verb === "symbolic-ref") return `refs/heads/${change === "branch" ? "other" : NAME}\n`;
        if (verb === "remote") {
          const direction = args.includes("--push") ? "push" : "fetch";
          return change === direction ? "elsewhere\n" : `${ORIGIN}\n`;
        }
        throw new Error("The dirty index and worktree must be available to stash");
      };
      const raw = {
        ...ready,
        ...(retry && { state: NEEDS_VERIFICATION }),
        ...(change === "record" && { branchName: "other" }),
        ...(change === "owner" && { backingId: "obsolete" }),
        ...(change === "active" && { state: "updating" }),
        ...(change === "incomplete" && { state: "needs-install" }),
      };
      return confirmUpdateTarget(SOURCE, input, JSON.stringify(raw), owner, git);
    };

    test("keeps the installed baseline when the current commit and local inputs differ", async () => {
      await expect(target()).resolves.toEqual(ready);
    });

    test("a finished update permits verification on the same volume but no dispatch", async () => {
      const checkpoint = await target(undefined, true);
      expect(checkpoint).toEqual({ ...ready, state: NEEDS_VERIFICATION });
      expect(() => readCompletion(JSON.stringify(checkpoint), owner)).toThrow();
    });

    test("keeps a failed install available for repair but ineligible for dispatch", async () => {
      const checkpoint = await target("incomplete");
      expect(checkpoint).toEqual({ ...ready, state: "needs-install" });
      expect(() => readCompletion(JSON.stringify(checkpoint), owner)).toThrow();
    });

    // mt#6583: a conflict can be recorded immediately, but a retry must wait for resolution.
    test.each(["merge", "index"])("refuses a new claim with an unresolved %s", async (change) => {
      await expect(target(change, true)).rejects.toThrow(/merge/i);
    });

    test.each(["branch", "head", "fetch", "push", "record", "owner", "active"])(
      "refuses a changed %s without permitting a claim",
      async (change) => {
        await expect(target(change)).rejects.toThrow();
        await expect(target(change, true)).rejects.toThrow();
      }
    );
  });

  describe("live install inputs", () => {
    const manifest = "package.json";
    const member = "packages/domain/package.json";
    const files = [manifest, "bun.lock", "bunfig.toml", member];
    const emptyBlob = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";
    const expected = { branchName: NAME, repository: ORIGIN, commit: MAIN };
    const sameInputs = async () => "matching-inputs";

    function checkout(head = MAIN) {
      const entries = new Map(files.map((path) => [path, "file"]));
      entries.set("packages", "directory");
      entries.set("packages/domain", "directory");
      entries.set("packages/tsgo", "directory");
      entries.set("src", "directory");
      entries.set("src/main.ts", "file");
      entries.set("node_modules", "directory");
      entries.set(".git", "directory");
      const index = new Map(files.map((path) => [path, emptyBlob]));
      const changes = new Map<string, string>();
      const git = async (verb: string) => {
        switch (verb) {
          case "rev-parse":
            return `${head}\n`;
          case "symbolic-ref":
            return `refs/heads/${NAME}\n`;
          case "remote":
            return `${ORIGIN}\n`;
          case "ls-tree":
            return files.map((path) => `100644 blob ${emptyBlob}\t${path}\0`).join("");
          case "ls-files":
            return [...index].map(([path, oid]) => `100644 ${oid} 0\t${path}\0`).join("");
          default:
            throw new Error("Unexpected repository read");
        }
      };
      const disk = {
        async entries(dir: string) {
          const prefix = dir === SOURCE ? "" : `${dir.slice(SOURCE.length + 1)}/`;
          if (prefix === ".git/" || prefix === "node_modules/") throw new Error("Private files");
          return [...entries]
            .filter(([path]) => path.startsWith(prefix) && !path.slice(prefix.length).includes("/"))
            .map(([path, kind]) => ({ name: path.slice(prefix.length), kind }));
        },
        async read(file: string) {
          const path = file.slice(SOURCE.length + 1);
          if (!files.includes(path)) throw new Error("Unexpected file read");
          return { bytes: new TextEncoder().encode(changes.get(path) ?? ""), mode: 0o644 };
        },
      };
      const check = (reuse: boolean, compare = sameInputs) =>
        confirmRevision(SOURCE, expected, reuse, git, compare, disk);
      return { entries, changes, index, check };
    }

    test("allows later source commits on reuse but requires exact HEAD for publication", async () => {
      const { check, changes } = checkout("b".repeat(40));
      await expect(check(false)).rejects.toThrow();
      await check(true);
      for (const reason of ["inputs-changed", "git-read-failed"]) {
        await expect(check(true, async () => reason)).rejects.toThrow();
      }
      changes.set(member, "new dependency");
      await expect(check(true)).rejects.toThrow(/install input/i);
    });

    test.each([true, false])(
      "refuses an unstaged dependency change at the recorded HEAD (reuse %s)",
      async (reuse) => {
        const { changes, check } = checkout();
        changes.set(manifest, JSON.stringify({ dependencies: { missing: "1.0.0" } }));
        await expect(check(reuse)).rejects.toThrow(/install input/i);
      }
    );

    test("allows unrelated staged and unstaged source edits", async () => {
      const { changes, index, check } = checkout();
      index.set("src/main.ts", MAIN);
      changes.set("src/main.ts", "pending edits");
      await expect(check(true)).resolves.toBeUndefined();
      await expect(check(false)).resolves.toBeUndefined();
    });

    test("refuses staged changes even if the disk bytes match the original", async () => {
      const { index, check } = checkout();
      index.set(member, MAIN);
      await expect(check(true)).rejects.toThrow(/install input/i);
    });

    test.each(["added", "deleted"])(
      "refuses a staged %s input with unchanged disk contents",
      async (change) => {
        const { index, check } = checkout();
        if (change === "added") index.set("services/other/package.json", MAIN);
        else index.delete(member);
        await expect(check(true)).rejects.toThrow(/install input/i);
      }
    );

    test("refuses deleted inputs", async () => {
      const { entries, check } = checkout();
      entries.delete(member);
      await expect(check(true)).rejects.toThrow(/install input/i);
    });

    test.each([
      [".npmrc", "file"],
      ["packages/domain/bunfig.toml", "file"],
      ["src/package.json", "file"],
      ["src/project.patch", "file"],
      ["packages/tsgo/tsgo.js", "file"],
      ["bunfig.toml", "directory"],
      [member, "symlink"],
      ["packages/other", "symlink"],
      ["bun.lock", "other"],
    ])("refuses an extra or non-regular %s even when ignored", async (path, kind) => {
      const { entries, check } = checkout();
      entries.set(path, kind);
      await expect(check(true)).rejects.toThrow(/install input/i);
    });
  });

  describe("private installer scratch after a clean reinstall", () => {
    const modules = "/worker/node_modules";
    const root = `${modules}/.minsky-install`;
    const home = `${root}/home`;
    const saved = `${root}/packages`;
    function disk() {
      const entries = new Map([[modules, { dev: 7, mode: 0o755 }]]);
      const created: string[] = [];
      const files = {
        absent: (path: string) => !entries.has(path),
        create(path: string, mode: number) {
          if (entries.has(path)) throw new Error("Already exists");
          created.push(path);
          entries.set(path, { dev: 7, mode });
        },
        directory(path: string) {
          const observed = entries.get(path);
          if (!observed) throw new Error("Missing or unowned");
          return observed;
        },
      };
      return { entries, created, files };
    }

    test("recreates only missing private verification directories", () => {
      const { files, created, entries } = disk();
      ensureInstallScratch(modules, 7, "verify", files);
      expect(created).toEqual([root, home]);
      expect(entries.get(home)?.mode).toBe(0o700);
      expect(entries.get(root)?.mode).toBe(0o700);
      ensureInstallScratch(modules, 7, "verify", files);
      expect(created).toEqual([root, home]);
      entries.delete(home);
      ensureInstallScratch(modules, 7, "verify", files);
      expect(created).toEqual([root, home, home]);
    });

    test("preparation still requires an exclusive tree", () => {
      const { files, created } = disk();
      ensureInstallScratch(modules, 7, "prepare", files);
      expect(created).toEqual([root, home, saved]);
      expect(() => ensureInstallScratch(modules, 7, "prepare", files)).toThrow();
    });

    test("checks ownership, privacy and device before creating any child", () => {
      for (const invalid of [
        { dev: 8, mode: 0o700 },
        { dev: 7, mode: 0o755 },
      ]) {
        const { files, created, entries } = disk();
        entries.set(root, invalid);
        expect(() => ensureInstallScratch(modules, 7, "verify", files)).toThrow();
        expect(created).toEqual([]);
      }
      const { files, created, entries } = disk();
      entries.set(modules, { dev: 8, mode: 0o755 });
      expect(() => ensureInstallScratch(modules, 7, "verify", files)).toThrow();
      expect(created).toEqual([]);
      entries.delete(modules);
      expect(() => ensureInstallScratch(modules, 7, "verify", files)).toThrow();
      expect(created).toEqual([]);
    });
  });

  test("uses a private cache and no inherited installer or hook overrides", () => {
    const home = "/worker/repo/.git/install";
    const env = privateBunEnvironment(home, BUN);
    expect(env.PATH.split(":")[0]).toBe("/tools");
    expect(env.BUN_INSTALL_CACHE_DIR).toBe(`${home}/cache`);
    expect(env.HOME).toBe(home);
    expect(Object.keys(env)).not.toContain("HUSKY");
    expect(Object.keys(env)).not.toContain("BUN_CONFIG_NO_VERIFY");
  });

  test("accepts only the executable compiler inside the worker's own workspace", () => {
    const target = `${SOURCE}/packages/tsgo/tsgo.js`;
    expect(() => checkCompilerLink(SOURCE, target, 0o755)).not.toThrow();
    for (const path of [`${SOURCE}/scripts/cli-entry.ts`, `/another${target}`]) {
      expect(() => checkCompilerLink(SOURCE, path, 0o755)).toThrow(/compiler/);
    }
    expect(() => checkCompilerLink(SOURCE, target, 0o644)).toThrow(/compiler/);
  });

  test("requires executable CLI and Husky hooks under the checked-out root", () => {
    const valid = { hooksPath: ".husky/_", cliExecutable: true, hooksExecutable: true };
    expect(() => checkInstallOutputs(valid)).not.toThrow();
    for (const change of [
      { cliExecutable: false },
      { hooksExecutable: false },
      { hooksPath: "/tmp" },
    ]) {
      expect(() => checkInstallOutputs({ ...valid, ...change })).toThrow();
    }
  });
});
