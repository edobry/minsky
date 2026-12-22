#!/usr/bin/env bun
/**
 * Shows how much disk space folders really take on macOS, where `du` counts the blocks that APFS
 * clones share once per clone. Reads metadata only: it opens folders, never files, and changes
 * nothing.
 *
 *   bun scripts/measure-private-size.ts ~/.local/state/minsky/sessions/*
 *
 * For each folder, and for its `node_modules`, git data and everything else:
 *   du        what `du` adds up
 *   private   what deleting the files would free now: blocks no other file shares
 *   distinct  the data behind them with every clone and hard link counted once, over all folders
 *
 * Not included: the file system's own bookkeeping, about 350 bytes per file or folder. A local
 * Time Machine snapshot holds blocks too and makes `private` smaller.
 *
 * Exit 1 when a folder could not be read, because the totals are then too small.
 */
import { closeSync, openSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { dlopen, FFIType, ptr } from "bun:ffi";

/** From macOS `sys/attr.h` and `sys/vnode.h`. */
const ATTR_BIT_MAP_COUNT = 5;
const COMMON = {
  NAME: 0x00000001,
  OBJTYPE: 0x00000008,
  FILEID: 0x02000000,
  ERROR: 0x20000000,
  RETURNED_ATTRS: 0x80000000,
};
const FILE = { LINKCOUNT: 0x1, ALLOCSIZE: 0x4 };
const EXTENDED = { PRIVATESIZE: 0x8, CLONEID: 0x100 };
/** Return a value for every requested attribute, so that all entries have the same layout. */
const FSOPT_PACK_INVAL_ATTRS = 0x8;
const FSOPT_ATTR_CMN_EXTENDED = 0x20;
const VREG = 1;
const VDIR = 2;

/** Byte positions in one entry. The attributes come in the order of their bits, 4-byte aligned. */
export const ENTRY = {
  LENGTH: 0,
  ERROR: 24,
  NAME_REFERENCE: 28,
  OBJTYPE: 36,
  FILEID: 40,
  ALLOCSIZE: 52,
  PRIVATESIZE: 60,
  CLONEID: 68,
  NAMES: 76,
} as const;

const RESULT_BUFFER_BYTES = 256 * 1024;

export interface Entry {
  name: string;
  kind: "file" | "folder" | "other";
  fileId: bigint;
  cloneId: bigint;
  allocated: number;
  private: number;
}

/** Read `count` entries from a buffer that `getattrlistbulk` filled. `unreadable` had an error. */
export function parseEntries(
  buffer: Buffer,
  count: number
): { entries: Entry[]; unreadable: number } {
  const entries: Entry[] = [];
  let unreadable = 0;
  let start = 0;
  for (let i = 0; i < count; i++) {
    const at = (offset: number) => start + offset;
    if (buffer.readUInt32LE(at(ENTRY.ERROR)) !== 0) {
      unreadable++;
    } else {
      const nameStart = at(ENTRY.NAME_REFERENCE) + buffer.readInt32LE(at(ENTRY.NAME_REFERENCE));
      const nameLength = buffer.readUInt32LE(at(ENTRY.NAME_REFERENCE) + 4) - 1; // ends in NUL
      const type = buffer.readUInt32LE(at(ENTRY.OBJTYPE));
      entries.push({
        name: buffer.toString("utf8", nameStart, nameStart + nameLength),
        kind: type === VREG ? "file" : type === VDIR ? "folder" : "other",
        fileId: buffer.readBigUInt64LE(at(ENTRY.FILEID)),
        cloneId: buffer.readBigUInt64LE(at(ENTRY.CLONEID)),
        allocated: Number(buffer.readBigInt64LE(at(ENTRY.ALLOCSIZE))),
        private: Number(buffer.readBigInt64LE(at(ENTRY.PRIVATESIZE))),
      });
    }
    start += buffer.readUInt32LE(at(ENTRY.LENGTH));
  }
  return { entries, unreadable };
}

export const CATEGORIES = ["node_modules", "git", "other"] as const;
export type Category = (typeof CATEGORIES)[number];

/** The category of a folder: everything below a `node_modules` or `.git` belongs to that one. */
export function categoryOf(folderName: string, parent: Category): Category {
  if (parent !== "other") return parent;
  if (folderName === "node_modules") return "node_modules";
  return folderName === ".git" ? "git" : "other";
}

export interface Sizes {
  files: number;
  du: number;
  private: number;
  distinct: number;
}

/** Adds files up. One instance covers all folders, so that shared data counts as distinct once. */
export class SizeCounter {
  private readonly files = new Set<bigint>();
  private readonly clones = new Set<bigint>();

  add(sizes: Sizes, entry: Entry): void {
    if (this.files.has(entry.fileId)) return; // another hard link to a file already counted
    this.files.add(entry.fileId);
    sizes.files++;
    sizes.du += entry.allocated;
    sizes.private += entry.private;
    if (this.clones.has(entry.cloneId)) return;
    this.clones.add(entry.cloneId);
    sizes.distinct += entry.allocated;
  }
}

type ListFolder = (path: string) => { entries: Entry[]; unreadable: number };

function openFolderLister(): ListFolder {
  const { symbols } = dlopen("libSystem.B.dylib", {
    getattrlistbulk: {
      args: [FFIType.i32, FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.u64],
      returns: FFIType.i32,
    },
  });
  // struct attrlist: u16 count, u16 reserved, then one u32 per group:
  // common, volume, folder, file, extended.
  const request = Buffer.alloc(24);
  request.writeUInt16LE(ATTR_BIT_MAP_COUNT, 0);
  request.writeUInt32LE(
    Object.values(COMMON).reduce((sum, bit) => sum + bit, 0),
    4
  );
  request.writeUInt32LE(FILE.LINKCOUNT + FILE.ALLOCSIZE, 16);
  request.writeUInt32LE(EXTENDED.PRIVATESIZE + EXTENDED.CLONEID, 20);
  const result = Buffer.alloc(RESULT_BUFFER_BYTES);
  const options = FSOPT_PACK_INVAL_ATTRS + FSOPT_ATTR_CMN_EXTENDED;

  return (path) => {
    const all: Entry[] = [];
    let unreadable = 0;
    let fd: number;
    try {
      fd = openSync(path, "r");
    } catch {
      // intentional-swallow: counted, and a non-zero count makes the script exit 1
      return { entries: all, unreadable: 1 };
    }
    try {
      for (;;) {
        const count = symbols.getattrlistbulk(
          fd,
          ptr(request),
          ptr(result),
          result.length,
          options
        );
        if (count === 0) break;
        if (count < 0) {
          unreadable++;
          break;
        }
        const page = parseEntries(result, count);
        for (const entry of page.entries) all.push(entry);
        unreadable += page.unreadable;
      }
    } finally {
      closeSync(fd);
    }
    return { entries: all, unreadable };
  };
}

export type FolderSizes = Record<Category, Sizes>;

/** Measure one folder with everything below it. Does not follow symbolic links. */
export function measureFolder(
  root: string,
  listFolder: ListFolder,
  counter: SizeCounter
): { sizes: FolderSizes; unreadable: number } {
  const none = (): Sizes => ({ files: 0, du: 0, private: 0, distinct: 0 });
  const sizes: FolderSizes = { node_modules: none(), git: none(), other: none() };
  let unreadable = 0;
  const pending = [{ path: root, category: categoryOf(basename(root), "other") }];
  for (let folder = pending.pop(); folder; folder = pending.pop()) {
    const { path, category } = folder;
    const listed = listFolder(path);
    unreadable += listed.unreadable;
    for (const entry of listed.entries) {
      if (entry.kind === "file") counter.add(sizes[category], entry);
      else if (entry.kind === "folder") {
        pending.push({ path: join(path, entry.name), category: categoryOf(entry.name, category) });
      }
    }
  }
  return { sizes, unreadable };
}

function formatRow(label: string, category: string, sizes: Sizes): string {
  const megabytes = [sizes.du, sizes.private, sizes.distinct].map((bytes) =>
    (bytes / 1e6).toFixed(1).padStart(12)
  );
  return `${category.padEnd(13)}${String(sizes.files).padStart(9)}${megabytes.join("")}  ${label}`;
}

function main(folders: string[]): number {
  if (folders.length === 0) {
    console.error("Usage: bun scripts/measure-private-size.ts <folder> [<folder> ...]");
    return 2;
  }
  if (process.platform !== "darwin") {
    console.error("This reads APFS clone data and works on macOS only.");
    return 2;
  }
  const listFolder = openFolderLister();
  const counter = new SizeCounter();
  const total: FolderSizes = {
    node_modules: { files: 0, du: 0, private: 0, distinct: 0 },
    git: { files: 0, du: 0, private: 0, distinct: 0 },
    other: { files: 0, du: 0, private: 0, distinct: 0 },
  };
  let unreadable = 0;
  console.log("category         files       du MB  private MB distinct MB  folder");
  for (const folder of folders) {
    const measured = measureFolder(resolve(folder), listFolder, counter);
    unreadable += measured.unreadable;
    for (const category of CATEGORIES) {
      const sizes = measured.sizes[category];
      if (sizes.files > 0) console.log(formatRow(folder, category, sizes));
      for (const key of ["files", "du", "private", "distinct"] as const) {
        total[category][key] += sizes[key];
      }
    }
  }
  for (const category of CATEGORIES) console.log(formatRow("TOTAL", category, total[category]));
  if (unreadable > 0) {
    console.error(`${unreadable} folders or files could not be read. The totals are too small.`);
    return 1;
  }
  return 0;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
