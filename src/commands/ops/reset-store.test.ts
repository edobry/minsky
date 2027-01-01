import { describe, expect, test } from "bun:test";
import { readPrivateReset, writePrivateReset, type ResetCacheIo } from "./reset-store";

const ROOT = "/private-data";
const WRITE_ERROR = "Cannot write Codex reset cache";
const sample = { now: 20 };
function parse(input: unknown) {
  if (typeof input !== "object" || !input || !("now" in input) || input.now !== 20)
    throw new Error("do not echo");
  return sample;
}

function memory() {
  let stored = JSON.stringify(sample);
  const published: string[] = [];
  const target = {
    uid: 4,
    mode: 0o600,
    nlink: 1,
    isFile: () => true,
    isDirectory: () => false,
    get size() {
      return stored.length;
    },
  };
  const dir = { ...target, mode: 0o700, isDirectory: () => true, isFile: () => false };
  const io: ResetCacheIo = {
    dir: ROOT,
    uid: 4,
    realpath: (p) => p,
    lstat: (p) => (p === ROOT ? dir : target),
    open: () => 7,
    fstat: () => target,
    read: (_fd, bytes, offset) => {
      const b = new TextEncoder().encode(stored.substring(offset));
      bytes.set(b, offset);
      return b.length;
    },
    write: (_fd, data) => {
      stored = data;
    },
    close: () => {},
    sync: () => {},
    unlink: () => {},
    nonce: () => "one",
    rename: (_from, to) => {
      published.push(to);
    },
  };
  return { io, target, published };
}

describe("fixed private reset destinations", () => {
  test("keeps the observation head separate from validated historical pages", async () => {
    const { io, published } = memory();
    await writePrivateReset("observations", sample, parse, io);
    await writePrivateReset({ page: 2 }, sample, parse, io);
    expect(published).toEqual([
      `${ROOT}/codex-observations.json`,
      `${ROOT}/codex-observations-2.json`,
    ]);
    for (const page of [-1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(writePrivateReset({ page }, sample, parse, io)).rejects.toThrow(WRITE_ERROR);
    }
    expect(published).toHaveLength(2);
  });

  test("separates public notice cursors and signed-in decisions, both validated", async () => {
    const { io, published } = memory();
    for (const purpose of ["notice", "pace"] as const) {
      await writePrivateReset(purpose, sample, parse, io);
      expect(await readPrivateReset(purpose, parse, io)).toEqual(sample);
    }
    expect(published).toEqual([`${ROOT}/codex-reset-notice.json`, `${ROOT}/codex-reset-pace.json`]);
  });
  test("malformed data or a linked target cannot publish a decision", async () => {
    const { io, target, published } = memory();
    await expect(writePrivateReset("pace", { now: 10 }, parse, io)).rejects.toThrow(WRITE_ERROR);
    target.nlink = 2;
    await expect(readPrivateReset("pace", parse, io)).rejects.toThrow(
      "Cannot read Codex reset cache"
    );
    await expect(writePrivateReset("pace", sample, parse, io)).rejects.toThrow(WRITE_ERROR);
    expect(published).toEqual([]);
  });
});
