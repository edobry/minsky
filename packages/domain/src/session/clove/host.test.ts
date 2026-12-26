import { describe, expect, test } from "bun:test";
import { assertOwned, checkLockFile } from "./host";
import { decode, generationPaths } from "./seed";
import {
  checkClone,
  identifyBacking,
  verifyInnerRepo,
  volumePaths,
  type Reservation,
} from "./volume";

const ID = "73be0190-d906-4978-9ec6-ef409ca4e355";
const ROOT = "/state/clove";
const SOURCE = "f".repeat(40);
const REQUEST: Reservation = {
  id: ID,
  generation: ID,
  sourceCommit: SOURCE,
  targetCommit: SOURCE,
  profile: "a".repeat(32),
  ...volumePaths(ROOT, ID),
};
const CLONE = {
  name: ID,
  path: REQUEST.mountPath,
  branch: ID,
  mounted: true,
  golden_generation: 1,
  failed_steps: [],
};
const DEVICE = "/dev/disk11s1";
const UUID = "D248F8DC-523A-4819-8F47-32DADE42B0B4";
const BACKING = `${generationPaths(ROOT, REQUEST.profile, ID).state}/clones/${ID}/image.asif`;
const OWNER = 501;
const IMAGE = `================================================
image-path      : ${BACKING}
/dev/disk11\tGUID_partition_scheme\t
${DEVICE}\tApple_APFS\t${REQUEST.mountPath}
`;
const DISK = { device: DEVICE, mount: REQUEST.mountPath, uuid: UUID };

describe("Clove host evidence", () => {
  test("requires a private lock inode with one owner and a stable directory entry", () => {
    const lock = { uid: OWNER, mode: 0o600, nlink: 1, dev: 3n, ino: 7n, regular: true };
    checkLockFile(lock, lock, OWNER);
    for (const changed of [
      { uid: 0 },
      { mode: 0o644 },
      { nlink: 2 },
      { regular: false },
      { dev: 4n },
      { ino: 8n },
    ]) {
      expect(() => checkLockFile({ ...lock, ...changed }, lock, OWNER)).toThrow("lock");
      expect(() => checkLockFile(lock, { ...lock, ...changed }, OWNER)).toThrow("lock");
    }
  });

  test("does not expose private content when rejecting malformed JSON", () => {
    expect(() => decode("private malformed output")).toThrow(/^Invalid Clove JSON$/);
    expect(() => checkClone(decode("{}"), REQUEST)).toThrow("clone");
  });

  test("requires the exact requested mount, branch and generation", () => {
    checkClone(CLONE, REQUEST);
    for (const change of [
      { path: `${REQUEST.mountPath}/other` },
      { name: "other" },
      { branch: "main" },
      { mounted: false },
      { failed_steps: ["warm"] },
      { golden_generation: 2 },
      { removing_when_free: true },
      { issue: "broken" },
    ]) {
      expect(() => checkClone({ ...CLONE, ...change }, REQUEST)).toThrow("clone");
    }
  });

  test("requires an owner-controlled, canonical, non-shared control file", () => {
    const file = { uid: OWNER, mode: 0o600, nlink: 1, canonical: BACKING };
    assertOwned(BACKING, file, OWNER, "file");
    for (const change of [
      { uid: OWNER + 1 },
      { mode: 0o666 },
      { nlink: 2 },
      { canonical: "/unexpected" },
    ]) {
      expect(() => assertOwned(BACKING, { ...file, ...change }, OWNER, "file")).toThrow("owner");
    }
  });

  test("binds the device to exactly one mounted image and a persistent volume UUID", () => {
    expect(identifyBacking(IMAGE, DISK, REQUEST.mountPath, BACKING)).toEqual({
      device: DEVICE,
      volumeUUID: UUID,
      backingPath: BACKING,
    });
    for (const invalid of [
      IMAGE.replace(BACKING, "/elsewhere"),
      IMAGE.replace(DEVICE, "/dev/disk12s1"),
      IMAGE.replace(REQUEST.mountPath, `${REQUEST.mountPath}-other`),
      IMAGE + IMAGE,
      "",
    ]) {
      expect(() => identifyBacking(invalid, DISK, REQUEST.mountPath, BACKING)).toThrow("backing");
    }
    for (const wrong of [{ uuid: "" }, { mount: ROOT }, { device: "/dev/null" }]) {
      expect(() =>
        identifyBacking(IMAGE, { ...DISK, ...wrong }, REQUEST.mountPath, BACKING)
      ).toThrow("backing");
    }
  });

  const blob = "c".repeat(40);
  const tree = "d".repeat(40);
  const ancestor = "e".repeat(40);
  const deletedBlob = "a".repeat(40);
  const root = REQUEST.repoPath;
  const facts = {
    root,
    gitDir: `${root}/.git`,
    head: SOURCE,
    commits: SOURCE,
    reachable: [SOURCE, tree, blob].join("\n"),
    stored: [blob, tree, SOURCE].join("\n"),
    status: "",
    remotes: "",
    alternates: false,
    installed: true,
  };

  test("rejects an earlier commit and deleted blob even if both remain reachable", () => {
    const history = [facts.reachable, ancestor, deletedBlob].join("\n");
    const copied = {
      ...facts,
      commits: `${SOURCE}\n${ancestor}`,
      reachable: history,
      stored: history,
    };

    expect(() => verifyInnerRepo(copied, REQUEST)).toThrow("checkout");
  });

  test("rejects unreachable objects, a missing object or a malformed inventory", () => {
    for (const stored of [
      `${facts.stored}\n${ancestor}`,
      `${facts.stored}\n${deletedBlob}`,
      `${facts.stored}\n${blob}`,
      [SOURCE, tree].join("\n"),
      "",
    ]) {
      expect(() => verifyInnerRepo({ ...facts, stored }, REQUEST)).toThrow("checkout");
    }
    const malformed = `${facts.stored}\ntruncated`;
    expect(() =>
      verifyInnerRepo({ ...facts, reachable: malformed, stored: malformed }, REQUEST)
    ).toThrow("checkout");
  });

  test("rejects linked Git metadata, a missing install or changes left by a failed warm", () => {
    verifyInnerRepo(facts, REQUEST);
    for (const change of [
      { gitDir: "/outer/.git/worktrees/x" },
      { head: "b".repeat(40) },
      { status: "M bun.lock" },
      { remotes: "origin" },
      { alternates: true },
      { installed: false },
    ]) {
      expect(() => verifyInnerRepo({ ...facts, ...change }, REQUEST)).toThrow("checkout");
    }
  });
});
