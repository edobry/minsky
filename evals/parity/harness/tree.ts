/**
 * Files on disk for the checks of code that reads the disk. Test files do not touch the file
 * system themselves; they call the functions here.
 *
 * `withTree` builds what `build_tree` in `parity/trees.py` builds from the same description, so
 * that Python and the port each read a tree of their own with the same content. Both sides hold
 * a description to the same limits, which keep every write and every read inside the temporary
 * folder: `askRefusal` here is `ask_refusal` there, and the two are compared like a port with
 * its original. The limits are listed at the top of `parity/trees.py`.
 *
 * `recordFiles` and `readRecord` find and read trial records where they lie, and write nothing.
 */
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  type Stats,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pyEncodeUtf8 } from "../py/text";
import { PyDict, PySet, PyTuple, type PyValue } from "../py/values";

const FOLDER = "folder";
const FILE = "file";
const LINK = "link";
const SLASH = "/";
const UP = "..";

type Kind = typeof FOLDER | typeof FILE | typeof LINK;

/** A description the checks may not use. It is no answer of the benchmark. */
export class TreeRefused extends Error {
  constructor(readonly word: string) {
    super(`this tree, root or name is refused (${word}): it could lead out of its folder`);
    this.name = "TreeRefused";
  }
}

function plain(parts: string[]): boolean {
  return parts.every((part) => part !== "" && part !== "." && part !== UP);
}

function isText(value: PyValue): value is string {
  return typeof value === "string" && !value.includes("\0") && value.isWellFormed();
}

/** The parts of a name in a tree, or null when it is no plain relative path. */
function nameParts(name: PyValue): string[] | null {
  if (!isText(name)) return null;
  const parts = name.split(SLASH);
  return plain(parts) ? parts : null;
}

/** Whether a link that lies `depth` folders deep may point at `target`. */
function targetStays(target: PyValue, depth: number): boolean {
  if (!isText(target) || target === "") return false;
  const parts = target.split(SLASH);
  let climbs = 0;
  while (climbs < parts.length && parts[climbs] === UP) climbs += 1;
  return climbs <= depth && plain(parts.slice(climbs));
}

/** What a name holds, or the word for what is wrong with it. */
function kindOf(held: PyValue, depth: number): string {
  if (held === null) return FOLDER;
  if (held instanceof Uint8Array) return FILE;
  if (typeof held === "string") return held.isWellFormed() ? FILE : "content";
  if (Array.isArray(held) && held.length === 1) {
    return targetStays(held[0] ?? null, depth) ? LINK : "target";
  }
  return "kind";
}

function isKind(word: string): word is Kind {
  return word === FOLDER || word === FILE || word === LINK;
}

/** What every name of a tree holds, or the word for what is wrong with the tree. */
function kindsOf(tree: PyValue): Map<string, Kind> | string {
  if (!(tree instanceof PyDict)) return "tree";
  const kinds = new Map<string, Kind>();
  for (const [name, held] of tree.entries()) {
    const parts = nameParts(name);
    if (parts === null) return "name";
    const kind = kindOf(held, parts.length - 1);
    if (!isKind(kind)) return kind;
    kinds.set(parts.join(SLASH), kind);
  }
  for (const name of kinds.keys()) {
    const parts = name.split(SLASH);
    for (let end = 1; end < parts.length; end += 1) {
      const above = kinds.get(parts.slice(0, end).join(SLASH));
      if (above === FILE || above === LINK) return "below";
    }
  }
  return kinds;
}

interface Place {
  stack: string[];
  throughLink: boolean;
}

/** Where the parts of `text` lead from a place in the tree, or null when they lead out. */
function walk(kinds: Map<string, Kind>, text: string, from: Place): Place | null {
  const stack = [...from.stack];
  let { throughLink } = from;
  for (const part of text.split(SLASH)) {
    if (part === "" || part === ".") continue;
    if (part === UP) {
      if (throughLink || stack.length === 0) return null;
      stack.pop();
      continue;
    }
    stack.push(part);
    throughLink = throughLink || kinds.get(stack.join(SLASH)) === LINK;
  }
  return { stack, throughLink };
}

/** The names a Python loop over `relpaths` goes through; none for a value no such loop reads. */
function asked(relpaths: PyValue): readonly PyValue[] {
  if (typeof relpaths === "string") return Array.from(relpaths);
  if (Array.isArray(relpaths)) return relpaths;
  if (relpaths instanceof PyTuple) return relpaths.items;
  if (relpaths instanceof PySet) return relpaths.values();
  if (relpaths instanceof PyDict) return relpaths.keys();
  return [];
}

/** The word for what is wrong with a described tree, or null when it may be built. */
export function refusal(tree: PyValue): string | null {
  const kinds = kindsOf(tree);
  return typeof kinds === "string" ? kinds : null;
}

/**
 * The word for what is wrong with a tree, a root or the names asked under it, or null. Only
 * what could lead out of the folder is refused. A name that is no str is left to the function
 * under test, which raises for it before it reads anything.
 */
export function askRefusal(tree: PyValue, root: PyValue, relpaths: PyValue): string | null {
  const kinds = kindsOf(tree);
  if (typeof kinds === "string") return kinds;
  if (typeof root !== "string" || (root !== "" && !root.startsWith(SLASH))) return "root";
  const place = walk(kinds, root, { stack: [], throughLink: false });
  if (place === null) return "root";
  for (const name of asked(relpaths)) {
    if (typeof name !== "string") continue;
    if (name.startsWith(SLASH) || walk(kinds, name, place) === null) return "asked";
  }
  return null;
}

/** Writes a described tree into a fresh folder. The caller has checked that it may be built. */
function buildTree(folder: string, tree: PyDict): void {
  for (const [name, held] of tree.entries()) {
    const path = join(folder, String(name));
    mkdirSync(dirname(path), { recursive: true });
    if (held === null) mkdirSync(path, { recursive: true });
    else if (Array.isArray(held)) symlinkSync(String(held[0]), path);
    else if (typeof held === "string") writeFileSync(path, pyEncodeUtf8(held));
    else if (held instanceof Uint8Array) writeFileSync(path, held);
  }
}

/**
 * Runs `run` on a fresh temporary folder holding the described tree, and removes the folder.
 * Throws TreeRefused, and builds nothing, for a description that may not be built.
 */
export function withTree<T>(tree: PyValue, run: (folder: string) => T): T {
  const folder = freshFolder(tree);
  try {
    buildTree(folder.path, folder.tree);
    return run(folder.path);
  } finally {
    rmSync(folder.path, { recursive: true, force: true });
  }
}

/**
 * `withTree` for a `run` that is not done when it returns, such as one that asks Python about
 * the files: the folder stays until the promise settles.
 */
export async function withTreeKept<T>(
  tree: PyValue,
  run: (folder: string) => Promise<T>
): Promise<T> {
  const folder = freshFolder(tree);
  try {
    buildTree(folder.path, folder.tree);
    return await run(folder.path);
  } finally {
    rmSync(folder.path, { recursive: true, force: true });
  }
}

/**
 * A new, empty temporary folder for a tree that may be built. Throws TreeRefused otherwise.
 * The path is the folder's own, with no link in it (the temporary folder of macOS lies behind
 * one), so that what is found below the folder has a path that starts with the folder's.
 */
function freshFolder(tree: PyValue): { path: string; tree: PyDict } {
  const word = refusal(tree);
  if (word !== null || !(tree instanceof PyDict)) throw new TreeRefused(word ?? "tree");
  return { path: physical(mkdtempSync(join(tmpdir(), "parity-tree-"))), tree };
}

/**
 * Like `withTree`, for a check that asks for names under a root: `run` gets the folder's path
 * with `root` added as text. Throws TreeRefused when the root or a name could lead out.
 */
export function withAskedTree<T>(
  tree: PyValue,
  root: PyValue,
  relpaths: PyValue,
  run: (root: string) => T
): T {
  const word = askRefusal(tree, root, relpaths);
  if (word !== null || typeof root !== "string") throw new TreeRefused(word ?? "root");
  return withTree(tree, (folder) => run(`${folder}${root}`));
}

/** A folder named to look for records in is not one that may be searched. */
export class RootRefused extends Error {
  constructor(
    /** The folder's position among those given, from 0. */
    readonly position: number,
    /** `link`, `missing` or `no folder`. */
    readonly word: string
  ) {
    super(`record folder ${position}: ${word}`);
    this.name = "RootRefused";
  }
}

const HERE = "/.";

/**
 * A root as it was spelled, with `cwd` put before a relative one. No part is taken out of the
 * spelling: `missing/../jobs` stays that, and the operating system, which looks up each part
 * in turn, finds no such folder. Collapsing `..` as text would name `jobs` instead, and with
 * a link in the way a folder the spelling does not lead to.
 *
 * Only what names the same folder in every case is taken off the end: slashes, and `/.`.
 * With one of those the operating system would look through a link, which is then not seen.
 */
function spelled(cwd: string, root: string): string {
  let path = root.startsWith(SLASH) ? root : `${cwd}${SLASH}${root}`;
  for (;;) {
    if (path.length > 1 && path.endsWith(SLASH)) path = path.slice(0, -1);
    else if (path.endsWith(HERE)) path = path.slice(0, -HERE.length) || SLASH;
    else return path;
  }
}

/**
 * The path of what the operating system finds at a spelling, with no link and no `..` in it.
 * `realpathSync.native` asks the operating system; plain `realpathSync` takes `..` out of the
 * spelling as text first, and then finds another folder or none.
 */
function physical(path: string): string {
  return realpathSync.native(path);
}

/** What lies at a path, a link taken for itself, or null when nothing does. */
function kindAt(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    // A part of the path is missing, or is a file where a folder has to be.
    const code = (error as { code?: unknown }).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

/**
 * The folder a root names, as the operating system finds it from the spelling. Refused when
 * the name the spelling ends in is a link, also one to a folder: nothing is read through a
 * link, whether it was found on the way or handed in. Refused as well when nothing is there or
 * it is no folder. Links and `..` above that last name are the operating system's to follow.
 *
 * The answer is the folder's own path, with no link and no `..` in it: the search goes by the
 * folder's real name, and a record reached by two spellings is one record.
 */
function searchRoot(cwd: string, root: string, position: number): string {
  const path = spelled(cwd, root);
  // No name at all names nothing, as for the operating system. It is not the working folder.
  const kind = root === "" ? null : kindAt(path);
  if (kind === null) throw new RootRefused(position, "missing");
  if (kind.isSymbolicLink()) throw new RootRefused(position, "link");
  if (!kind.isDirectory()) throw new RootRefused(position, "no folder");
  return physical(path);
}

/**
 * Every record below the folders given: a regular file called `name` that lies directly in a
 * folder called `folder`. Sorted, and given by the path of the file itself, with no link in
 * it. A root may be given with a trailing slash or relative to `cwd`, and may itself be the
 * folder called `folder`. A link is never followed and is never a record: not to a folder,
 * and not to a file, which could be a pipe or lie anywhere. A root is looked up as it is
 * spelled (`searchRoot`): one that is itself a link is refused with RootRefused, and so is one
 * that is missing or no folder. Every root is checked before any is read.
 */
export function recordFiles(
  folders: string[],
  folder: string,
  name: string,
  cwd: string = process.cwd()
): string[] {
  // A set: roots that lie inside one another reach the same record more than once.
  const found = new Set<string>();
  const pending = folders.map((root, position) => searchRoot(cwd, root, position));
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    for (const entry of readdirSync(next, { withFileTypes: true })) {
      const path = join(next, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile() && entry.name === name && basename(next) === folder) found.add(path);
    }
  }
  return [...found].sort();
}

/** The bytes of a record, in one read. */
export function readRecord(path: string): Uint8Array {
  return readFileSync(path);
}
