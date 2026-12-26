import { describe, expect, test } from "bun:test";
import {
  deletionCommand,
  deletingPath,
  directoryRemains,
  removeDirectory,
  runInDirectoryOrder,
  type RemoveDirectoryFs,
} from "./directory-jobs";

const WORKSPACE = "/sessions/one";
const DOOMED = deletingPath(WORKSPACE);

/** Directories in memory. Each delete waits for the test to let it finish. */
function fakeFs(present: string[]) {
  const directories = new Set(present);
  const calls: string[] = [];
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const fs: RemoveDirectoryFs = {
    isManaged: () => false,
    rename: async (from, to) => {
      calls.push(`rename ${from}`);
      if (!directories.delete(from)) {
        throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
      }
      if (directories.has(to)) throw Object.assign(new Error("ENOTEMPTY"), { code: "ENOTEMPTY" });
      directories.add(to);
    },
    removeTree: async (path) => {
      calls.push(`remove ${path}`);
      if (!directories.has(path)) return;
      await held;
      directories.delete(path);
    },
  };
  return { directories, calls, fs, release };
}

/** Let everything run that is not waiting for the test. */
const settle = () => Bun.sleep(5);

describe("removeDirectory", () => {
  test.each([WORKSPACE, DOOMED])("rechecks ownership after waiting to remove %s", async (path) => {
    const { fs, calls, release } = fakeFs([path]);
    release();
    let managed = false;
    const earlier = runInDirectoryOrder(WORKSPACE, async () => {
      managed = true;
    });
    const removal = removeDirectory(path, { ...fs, isManaged: () => managed });

    await earlier;
    await expect(removal).rejects.toThrow("managed");
    expect(calls).toEqual([]);
  });

  test("refuses to rename when ownership appeared during prior cleanup", async () => {
    const { fs, calls, release } = fakeFs([WORKSPACE]);
    release();
    const removal = removeDirectory(WORKSPACE, {
      ...fs,
      isManaged: () => calls.length > 0,
    });

    await expect(removal).rejects.toThrow("managed");
    expect(calls).toEqual([`remove ${DOOMED}`]);
  });

  test("protects a renamed tree that became managed before recursive removal", async () => {
    const { fs, directories, release } = fakeFs([WORKSPACE]);
    release();
    const removal = removeDirectory(WORKSPACE, {
      ...fs,
      isManaged: (path) => path === DOOMED && directories.has(path),
    });

    await expect(removal).rejects.toThrow("managed");
    expect([...directories]).toEqual([DOOMED]);
  });

  test("isolates the deletion from signals to the server process group", () => {
    expect(deletionCommand(DOOMED)).toMatchObject({
      cmd: ["rm", "-rf", "--", DOOMED],
      detached: true,
    });
  });

  test("takes the directory out of its place before it deletes anything", async () => {
    const { directories, fs, release } = fakeFs([WORKSPACE]);

    const removal = removeDirectory(WORKSPACE, fs);
    await settle();
    expect([...directories]).toEqual([DOOMED]);

    release();
    await removal;
    expect([...directories]).toEqual([]);
  });

  test("finishes a delete that was interrupted", async () => {
    const { directories, fs, release } = fakeFs([DOOMED]);
    release();

    await removeDirectory(WORKSPACE, fs);

    expect([...directories]).toEqual([]);
  });

  test("deletes the remains when given their own path", async () => {
    const { directories, calls, fs, release } = fakeFs([DOOMED]);
    release();

    await removeDirectory(DOOMED, fs);

    expect([...directories]).toEqual([]);
    expect(calls).toEqual([`remove ${DOOMED}`]);
  });

  test("deletes a directory whose earlier delete left remains", async () => {
    const { directories, fs, release } = fakeFs([WORKSPACE, DOOMED]);
    release();

    await removeDirectory(WORKSPACE, fs);

    expect([...directories]).toEqual([]);
  });

  test("lets two deletes of one directory both succeed, after it is gone", async () => {
    const { directories, fs, release } = fakeFs([WORKSPACE]);
    const both = [removeDirectory(WORKSPACE, fs), removeDirectory(WORKSPACE, fs)];
    await settle();

    release();
    await Promise.all(both);

    expect([...directories]).toEqual([]);
  });

  test("fails when the directory cannot be moved, and leaves it alone", async () => {
    const { calls, fs } = fakeFs([]);
    const denied = Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });

    const failure = await removeDirectory(WORKSPACE, {
      ...fs,
      rename: () => Promise.reject(denied),
    }).catch((error: unknown) => error);

    expect(failure).toBe(denied);
    expect(calls).toEqual([`remove ${DOOMED}`]);
  });
});

describe("directoryRemains", () => {
  test("sees a directory, and what an interrupted delete left of it", () => {
    const onDisk = (path: string) => (candidate: string) => candidate === path;

    expect(directoryRemains(WORKSPACE, onDisk(WORKSPACE))).toBe(true);
    expect(directoryRemains(WORKSPACE, onDisk(DOOMED))).toBe(true);
    expect(directoryRemains(WORKSPACE, onDisk("/sessions/two"))).toBe(false);
  });
});

describe("runInDirectoryOrder", () => {
  /** Start a job that ends when the test says so. */
  function start(directory: string, name: string, log: string[]) {
    let end = () => {};
    const held = new Promise<void>((resolve) => (end = resolve));
    const done = runInDirectoryOrder(directory, async () => {
      log.push(`${name} starts`);
      await held;
      log.push(`${name} ends`);
      return name;
    });
    return { done, end };
  }

  test("holds a job back until an earlier one on the same directory has ended", async () => {
    const log: string[] = [];
    const first = start(WORKSPACE, "install", log);
    const second = start(WORKSPACE, "delete", log);
    await settle();
    expect(log).toEqual(["install starts"]);

    second.end();
    first.end();

    expect(await Promise.all([first.done, second.done])).toEqual(["install", "delete"]);
    expect(log).toEqual(["install starts", "install ends", "delete starts", "delete ends"]);
  });

  test("treats a directory and one inside it as the same", async () => {
    const log: string[] = [];
    const nested = start(`${WORKSPACE}/services/reviewer`, "nested install", log);
    const outer = start(WORKSPACE, "delete", log);
    await settle();
    expect(log).toEqual(["nested install starts"]);

    outer.end();
    nested.end();
    await Promise.all([nested.done, outer.done]);
  });

  test("runs jobs on different directories at the same time", async () => {
    const log: string[] = [];
    const one = start(WORKSPACE, "one", log);
    const other = start(`${WORKSPACE}-b`, "other", log);
    await settle();
    expect(log).toEqual(["one starts", "other starts"]);

    one.end();
    other.end();
    await Promise.all([one.done, other.done]);
  });

  test("goes on after a job that failed", async () => {
    const failing = runInDirectoryOrder(WORKSPACE, () => Promise.reject(new Error("no space")));
    const next = runInDirectoryOrder(WORKSPACE, async () => "ran");

    expect(await failing.catch((error: unknown) => error)).toEqual(new Error("no space"));
    expect(await next).toBe("ran");
  });
});
