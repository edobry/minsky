/**
 * Tests the arithmetic and the buffer layout without a file system, so they also run on Linux.
 */
import { describe, expect, test } from "bun:test";
import {
  categoryOf,
  ENTRY,
  measureFolder,
  parseEntries,
  SizeCounter,
  type Entry,
} from "./measure-private-size";

const VREG = 1;
const VDIR = 2;

/** One entry as `getattrlistbulk` packs it. */
function packEntry(entry: {
  name: string;
  type: number;
  fileId?: bigint;
  cloneId?: bigint;
  allocated?: bigint;
  private?: bigint;
  error?: number;
}): Buffer {
  const name = Buffer.from(`${entry.name}\0`);
  const length = Math.ceil((ENTRY.NAMES + name.length) / 8) * 8;
  const packed = Buffer.alloc(length);
  packed.writeUInt32LE(length, ENTRY.LENGTH);
  packed.writeUInt32LE(entry.error ?? 0, ENTRY.ERROR);
  packed.writeInt32LE(ENTRY.NAMES - ENTRY.NAME_REFERENCE, ENTRY.NAME_REFERENCE);
  packed.writeUInt32LE(name.length, ENTRY.NAME_REFERENCE + 4);
  packed.writeUInt32LE(entry.type, ENTRY.OBJTYPE);
  packed.writeBigUInt64LE(entry.fileId ?? 0n, ENTRY.FILEID);
  packed.writeBigInt64LE(entry.allocated ?? 0n, ENTRY.ALLOCSIZE);
  packed.writeBigInt64LE(entry.private ?? 0n, ENTRY.PRIVATESIZE);
  packed.writeBigUInt64LE(entry.cloneId ?? 0n, ENTRY.CLONEID);
  name.copy(packed, ENTRY.NAMES);
  return packed;
}

function file(name: string, id: bigint, cloneId: bigint, allocated: number, own: number): Entry {
  return { name, kind: "file", fileId: id, cloneId, allocated, private: own };
}

function folder(name: string): Entry {
  return { name, kind: "folder", fileId: 0n, cloneId: 0n, allocated: 0, private: 0 };
}

describe("parseEntries", () => {
  test("reads entries of different length one after the other", () => {
    const buffer = Buffer.concat([
      packEntry({
        name: "a-longer-name.js",
        type: VREG,
        fileId: 7n,
        cloneId: 5n,
        allocated: 8192n,
        private: 4096n,
      }),
      packEntry({ name: "lib", type: VDIR, fileId: 8n }),
    ]);

    const { entries, unreadable } = parseEntries(buffer, 2);

    expect(unreadable).toBe(0);
    expect(entries[0]).toEqual(file("a-longer-name.js", 7n, 5n, 8192, 4096));
    expect(entries[1]).toMatchObject({ name: "lib", kind: "folder" });
  });

  test("counts an entry that carries an error instead of using its sizes", () => {
    const buffer = Buffer.concat([
      packEntry({ name: "denied", type: VREG, allocated: 4096n, error: 13 }),
      packEntry({ name: "ok", type: VREG, fileId: 1n }),
    ]);

    const { entries, unreadable } = parseEntries(buffer, 2);

    expect(unreadable).toBe(1);
    expect(entries.map((entry) => entry.name)).toEqual(["ok"]);
  });
});

describe("categoryOf", () => {
  test("keeps everything below node_modules and .git in that category", () => {
    expect(categoryOf("node_modules", "other")).toBe("node_modules");
    expect(categoryOf(".git", "node_modules")).toBe("node_modules");
    expect(categoryOf("objects", "git")).toBe("git");
    expect(categoryOf("src", "other")).toBe("other");
  });
});

describe("measureFolder", () => {
  const tree: Record<string, Entry[]> = {
    "/ws1": [file("own.ts", 1n, 1n, 100, 100), folder("node_modules")],
    "/ws1/node_modules": [file("shared.js", 2n, 50n, 1000, 0)],
    "/ws2": [folder("node_modules")],
    "/ws2/node_modules": [
      file("shared.js", 3n, 50n, 1000, 0),
      file("hard-link.js", 3n, 50n, 1000, 0),
    ],
  };
  const listFolder = (path: string) => ({ entries: tree[path] ?? [], unreadable: 0 });

  test("counts a clone as distinct data once over all folders, and a hard link not at all", () => {
    const counter = new SizeCounter();

    const first = measureFolder("/ws1", listFolder, counter);
    const second = measureFolder("/ws2", listFolder, counter);

    expect(first.sizes.other).toEqual({ files: 1, du: 100, private: 100, distinct: 100 });
    expect(first.sizes.node_modules).toEqual({ files: 1, du: 1000, private: 0, distinct: 1000 });
    expect(second.sizes.node_modules).toEqual({ files: 1, du: 1000, private: 0, distinct: 0 });
  });

  test("reports what could not be read", () => {
    const measured = measureFolder(
      "/ws",
      () => ({ entries: [], unreadable: 1 }),
      new SizeCounter()
    );

    expect(measured.unreadable).toBe(1);
  });
});
