/**
 * Files on disk for the checks of code that reads the disk. Test files do not touch the file
 * system themselves; they call the functions here.
 *
 * `withTree` builds what `build_tree` in `parity/accounting_adapter.py` builds from the same
 * description, so that Python and the port each read a tree of their own with the same content.
 * `recordFiles` and `readRecord` find and read trial records where they lie, and write nothing.
 */
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pyEncodeUtf8 } from "../py/text";
import { PyDict, type PyValue } from "../py/values";

function describedLink(content: PyValue): string | null {
  if (!Array.isArray(content)) return null;
  const [target] = content;
  if (content.length !== 1 || typeof target !== "string") {
    throw new Error("a link is described by a list holding the one path it points to");
  }
  return target;
}

/**
 * Writes a described tree into a folder. A key is a path inside it. Its value is a str or bytes
 * for a file with that content, null for a folder, and a one-item list for a link to the path
 * named.
 */
function buildTree(folder: string, tree: PyValue): void {
  if (!(tree instanceof PyDict)) throw new Error("a tree is described by a dict");
  for (const [name, content] of tree.entries()) {
    if (typeof name !== "string") throw new Error("a path in a described tree is a str");
    const path = join(folder, name);
    mkdirSync(dirname(path), { recursive: true });
    const target = describedLink(content);
    if (content === null) mkdirSync(path, { recursive: true });
    else if (target !== null) symlinkSync(target, path);
    else if (typeof content === "string") writeFileSync(path, pyEncodeUtf8(content));
    else if (content instanceof Uint8Array) writeFileSync(path, content);
    else throw new Error("a file in a described tree holds a str or bytes");
  }
}

/** Runs `run` on a fresh temporary folder holding the described tree, and removes the folder. */
export function withTree<T>(tree: PyValue, run: (folder: string) => T): T {
  const folder = mkdtempSync(join(tmpdir(), "parity-tree-"));
  try {
    buildTree(folder, tree);
    return run(folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/**
 * Every file below the folders whose last two parts are `<folder>/<name>`, sorted. A link to a
 * folder is not followed.
 */
export function recordFiles(folders: string[], folder: string, name: string): string[] {
  const found: string[] = [];
  const pending = [...folders];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    for (const entry of readdirSync(next, { withFileTypes: true })) {
      const path = join(next, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (entry.name === name && next.endsWith(`/${folder}`)) found.push(path);
    }
  }
  return found.sort();
}

export function readRecord(path: string): Uint8Array {
  return readFileSync(path);
}
