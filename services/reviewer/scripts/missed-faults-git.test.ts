/* eslint-disable custom/no-real-fs-in-tests -- the subject is what git answers, so it needs a real repository in a temporary folder */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileEntriesOf } from "../src/missed-faults-replay";
import { isLeftOutFile } from "../src/missed-faults-scoring";
import { environmentWithoutGit, mergedChanges, parseTreeEntries } from "./missed-faults-git";

const LEFT_OUT = [
  "bun.lock",
  "tools/.hidden/uv.lock",
  "infra/package-lock.json",
  "src/__snapshots__/a.txt",
  "src/a.test.ts.snap",
  "db/migrations/pg/meta/0001_snapshot.json",
];
const KEPT = ["src/snapshot-store.ts", "src/lock.ts", "src/new name.ts"];

let root: string;
let mergeCommit: string;
let firstCommit: string;

function git(...args: string[]): string {
  const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
  const result = Bun.spawnSync(["git", ...identity, "-c", "commit.gpgsign=false", ...args], {
    cwd: root,
    env: { ...environmentWithoutGit(), GIT_CONFIG_NOSYSTEM: "1", HOME: root },
  });
  if (!result.success) throw new Error(`git ${args.join(" ")}: ${String(result.stderr)}`);
  return String(result.stdout).trim();
}

function write(path: string, content: string | Uint8Array): void {
  mkdirSync(join(root, dirname(path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

function commit(message: string): string {
  git("add", "-A");
  git("commit", "-m", message);
  return git("rev-parse", "HEAD");
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "missed-faults-git-"));
  git("init", "-b", "main");
  write("src/base.ts", "const a = 1;\n");
  firstCommit = commit("first");

  git("checkout", "-b", "topic");
  for (const path of [...LEFT_OUT, ...KEPT]) write(path, "added on the branch\n");
  write("image.bin", new Uint8Array([1, 0, 2]));
  symlinkSync("src/base.ts", join(root, "link.ts"));
  symlinkSync("src", join(root, "link-to-folder"));
  commit("branch work");

  git("checkout", "main");
  write("src/only-on-main.ts", "not part of the change\n");
  commit("main moved on");
  git("merge", "--no-ff", "-m", "merge", "topic");
  mergeCommit = git("rev-parse", "HEAD");

  write("src/base.ts", "changed after the merge\n");
  commit("later");
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

const targetAt = (commitId: string) => ({ prNumber: 1, mergeCommit: commitId });
const tools = () => mergedChanges(root).toolsFor(targetAt(mergeCommit));

describe("readDiff", () => {
  test("holds what the merge brought to its first parent, without the left-out files", () => {
    const diff = mergedChanges(root).readDiff(targetAt(mergeCommit)) ?? "";
    const files = fileEntriesOf(diff).map((file) => file.filename);
    expect(files.sort()).toEqual([...KEPT, "image.bin", "link-to-folder", "link.ts"].sort());
  });

  test("is null for a commit that is not in the clone, and for one without a parent", () => {
    expect(mergedChanges(root).readDiff(targetAt("f".repeat(40)))).toBeNull();
    expect(mergedChanges(root).readDiff(targetAt(firstCommit))).toBeNull();
  });
});

describe("isLeftOutFile", () => {
  test("names the same files that git leaves out of the diff", () => {
    expect(LEFT_OUT.filter((path) => !isLeftOutFile(path))).toEqual([]);
    expect(KEPT.filter(isLeftOutFile)).toEqual([]);
  });
});

describe("toolsFor", () => {
  test("reads a file as it is at the merge commit", async () => {
    expect(await tools().readFile("./src/base.ts")).toEqual({
      kind: "text",
      content: "const a = 1;\n",
      truncated: false,
    });
    expect(await tools().readFile("image.bin")).toMatchObject({ kind: "binary", size: 3 });
    expect(await tools().readFile("link.ts")).toMatchObject({ content: "const a = 1;\n" });
  });

  test("lists a folder and the root", async () => {
    const names = async (path: string) =>
      (await tools().listDirectory(path))?.map((entry) => entry.name);
    expect(await names("src")).toContain("only-on-main.ts");
    expect(await names(".")).toContain("image.bin");
    expect(await tools().listDirectory("")).toContainEqual({ name: "src", type: "dir" });
  });

  test("answers null only for a path that does not exist", async () => {
    expect(await tools().readFile("src/absent.ts")).toBeNull();
    expect(await tools().listDirectory("absent")).toBeNull();
  });

  test("raises an error for a path of the wrong type, as the Reviewer's tools do", async () => {
    await expect(tools().readFile("src")).rejects.toThrow("is a directory, not a file");
    await expect(tools().readFile("link-to-folder")).rejects.toThrow("type=symlink");
    await expect(tools().listDirectory("src/base.ts")).rejects.toThrow("is not a directory");
  });
});

describe("parseTreeEntries", () => {
  test("names the direct children with their type", () => {
    const listing =
      "100644 blob 1\tsrc/a b.ts\x00040000 tree 2\tsrc/lib\x00" +
      "120000 blob 3\tsrc/link\x00160000 commit 4\tsrc/module\x00";
    expect(parseTreeEntries(listing)).toEqual([
      { name: "a b.ts", type: "file" },
      { name: "lib", type: "dir" },
      { name: "link", type: "symlink" },
      { name: "module", type: "submodule" },
    ]);
  });
});
