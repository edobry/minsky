/**
 * `readMarkerOutcome` tells a missing marker from one that fails the safety checks (mt#5583).
 * All filesystem access is injected; no real file is touched.
 */
import { describe, expect, test } from "bun:test";
import { readMarkerOutcome, type MarkerIo } from "./conductor-marker";

const NAME = "claude-refresh.json";
const UID = 501;
const enoent = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });

function io(overrides: Partial<MarkerIo> = {}): MarkerIo {
  return {
    dir: "/state",
    uid: UID,
    lstat: () => ({ isDirectory: () => true, uid: UID, mode: 0o40700 }),
    open: () => 3,
    fstat: () => ({ isFile: () => true, size: 2, nlink: 1, uid: UID, mode: 0o100600 }),
    read: () => "{}",
    close: () => undefined,
    ...overrides,
  };
}

describe("readMarkerOutcome", () => {
  test("a private file is read", () => {
    expect(readMarkerOutcome(NAME, io())).toEqual({ kind: "ok", raw: "{}" });
  });

  test("no state directory and no file are both missing", () => {
    const gone = () => {
      throw enoent();
    };
    expect(readMarkerOutcome(NAME, io({ lstat: gone }))).toEqual({ kind: "missing" });
    expect(readMarkerOutcome(NAME, io({ open: gone }))).toEqual({ kind: "missing" });
  });

  test("files and directories that fail the safety checks are unsafe, not missing", () => {
    const file = (over: object) => () => ({
      isFile: () => true,
      size: 2,
      nlink: 1,
      uid: UID,
      mode: 0o100600,
      ...over,
    });
    const cases: MarkerIo[] = [
      io({ fstat: file({ mode: 0o100644 }) }),
      io({ fstat: file({ size: 8193 }) }),
      io({ fstat: file({ nlink: 2 }) }),
      io({ fstat: file({ uid: UID + 1 }) }),
      io({ fstat: file({ isFile: () => false }) }),
      io({ lstat: () => ({ isDirectory: () => true, uid: UID, mode: 0o40755 }) }),
      io({ lstat: () => ({ isDirectory: () => true, uid: UID + 1, mode: 0o40700 }) }),
      io({ lstat: () => ({ isDirectory: () => false, uid: UID, mode: 0o40700 }) }),
      io({
        open: () => {
          throw Object.assign(new Error("ELOOP"), { code: "ELOOP" });
        },
      }),
      io({
        open: () => {
          throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        },
      }),
    ];
    for (const c of cases) expect(readMarkerOutcome(NAME, c)).toEqual({ kind: "unsafe" });
  });

  test("the descriptor is closed after every read", () => {
    const closed: number[] = [];
    readMarkerOutcome(NAME, io({ close: (fd) => void closed.push(fd) }));
    readMarkerOutcome(
      NAME,
      io({
        close: (fd) => void closed.push(fd),
        read: () => "",
        fstat: () => ({ isFile: () => false, size: 0, nlink: 1, uid: UID, mode: 0 }),
      })
    );
    expect(closed).toEqual([3, 3]);
  });
});
