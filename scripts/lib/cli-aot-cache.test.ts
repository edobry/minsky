import { expect, test } from "bun:test";
import {
  buildId,
  selectedBinary,
  readyToRetry,
  fileIdentity,
  freshRevision,
} from "./cli-aot-cache";

const head = "a".repeat(40);
const key = buildId(head);
const directory = "/source/dist-native/linked-cli";
const name = "minsky-52f3bb98-cb0a-4057-ba8c-f6e1797dca53";
const binary = `${directory}/${name}`;
const facts = {
  isFile: () => true,
  nlink: 1n,
  uid: 12n,
  mode: 0o100700n,
  size: 50n,
  dev: 2n,
  ino: 42n,
  ctimeNs: 100n,
  mtimeNs: 55n,
};
const stamp = fileIdentity(facts, 12n);
const active = JSON.stringify({ key, name, stamp });

test("only the verified executable and exact runtime can be selected", () => {
  expect(stamp).toBeString();
  expect(selectedBinary(directory, key, active, () => stamp)).toBe(binary);
  for (const other of [buildId("b".repeat(40)), `${key}-different-runtime`]) {
    expect(selectedBinary(directory, other, active, () => stamp)).toBeUndefined();
  }
  for (const delta of [
    { isFile: () => false },
    { nlink: 2n },
    { uid: 13n },
    { mode: 0o100600n },
    { mode: 0o100777n },
    { dev: 3n },
    { size: 51n },
    { ino: 43n },
    { ctimeNs: 101n },
    { mtimeNs: 56n },
  ]) {
    expect(
      selectedBinary(directory, key, active, () => fileIdentity({ ...facts, ...delta }, 12n))
    ).toBeUndefined();
  }
  expect(selectedBinary(directory, key, active, () => undefined)).toBeUndefined();
});

test("no arbitrary file paths, missing identities or invalid records", () => {
  const records = [
    "",
    "{",
    "null",
    "[]",
    "{}",
    JSON.stringify({ key, name }),
    ...["../../other", binary, `${name}.other`, "minsky-aot", "minsky-a/b"].map((path) =>
      JSON.stringify({ key, name: path, stamp })
    ),
  ];
  for (const record of records) {
    expect(selectedBinary(directory, key, record, () => stamp)).toBeUndefined();
  }
});

test("only suppress repeated attempts on the same revision within their limit", () => {
  const inFlight = JSON.stringify({ key, retryAt: 200 });
  expect(readyToRetry(key, inFlight, 199)).toBe(false);
  expect(readyToRetry(key, inFlight, 200)).toBe(true);
  expect(readyToRetry("new", inFlight, 199)).toBe(true);
  expect(readyToRetry(key, "{}", 199)).toBe(true);
  expect(readyToRetry(key, "broken", 199)).toBe(true);
  expect(readyToRetry(key, JSON.stringify({ key, retryAt: Number.MAX_SAFE_INTEGER }), 199)).toBe(
    true
  );
});

test("Git reads the linked checkout without a caller's worktree or global overrides", () => {
  const seen: string[] = [];
  const root = "/real checkout";
  const revision = freshRevision(root, (cwd, args, environment) => {
    seen.push(cwd);
    expect(args).toContain("--porcelain=v2");
    expect(args).toContain("--untracked-files=all");
    expect(environment).not.toHaveProperty("GIT_DIR");
    expect(environment).not.toHaveProperty("GIT_WORK_TREE");
    expect(environment).not.toHaveProperty("GIT_CONFIG_COUNT");
    return `# branch.oid ${head}\0# branch.head main\0`;
  });
  expect(revision).toBe(head);
  expect(seen).toEqual([root]);
  expect(freshRevision(root, () => undefined)).toBeUndefined();
});
