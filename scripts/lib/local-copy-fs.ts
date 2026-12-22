/**
 * Copy-on-write tree copies for the local copy (mt#5827): `cp -c` on macOS,
 * skipping dependency folders and special files.
 */
import { chmodSync, lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { SKIPPED_DIR_NAMES } from "./local-copy-sources";

const COPY_TIMEOUT_MS = 10 * 60_000;
const COPY_ATTEMPTS = 3;
const BATCH = 500;

/** Copies `sources` to `dest`. Throws when anything was not copied. */
export type Copier = (sources: string[], dest: string) => Promise<void>;

export const cpCopier: Copier = async (sources, dest) => {
  // `-c` asks for clonefile(2). It is a macOS flag; elsewhere (CI) the copy is plain.
  const clone = process.platform === "darwin" ? ["-c"] : [];
  const child = Bun.spawn(["cp", ...clone, "-p", "-R", "-P", "--", ...sources, dest], {
    stdout: "ignore",
    stderr: "pipe",
    timeout: COPY_TIMEOUT_MS,
  });
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  if (code !== 0) {
    throw new Error(`cp exited ${code}: ${stderr.trim().split("\n").slice(0, 5).join("; ")}`);
  }
};

interface Tree {
  /** Nothing below needs skipping, so the folder is copied in one call. */
  whole: boolean;
  leaves: string[];
  dirs: { name: string; tree: Tree }[];
}

export interface Scan {
  tree: Tree;
  files: number;
  skipped: string[];
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export function scanTree(root: string): Scan {
  const skipped: string[] = [];
  let files = 0;
  const visit = (dir: string): Tree => {
    const tree: Tree = { whole: true, leaves: [], dirs: [] };
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      // intentional-swallow: a folder deleted during the scan has nothing left to copy.
      if (isMissing(error)) return { ...tree, whole: false };
      throw error;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIPPED_DIR_NAMES.has(entry.name)) {
          skipped.push(path);
          tree.whole = false;
          continue;
        }
        const child = visit(path);
        tree.whole = tree.whole && child.whole;
        tree.dirs.push({ name: entry.name, tree: child });
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        files++;
        tree.leaves.push(entry.name);
      } else {
        // Sockets and pipes hold no saved data.
        skipped.push(path);
        tree.whole = false;
      }
    }
    return tree;
  };
  return { tree: visit(root), files, skipped };
}

async function copyScanned(src: string, dest: string, tree: Tree, copy: Copier): Promise<void> {
  if (tree.whole) return copy([src], dest);
  mkdirSync(dest, { mode: 0o700 });
  for (let i = 0; i < tree.leaves.length; i += BATCH) {
    await copy(
      tree.leaves.slice(i, i + BATCH).map((name) => join(src, name)),
      dest
    );
  }
  for (const { name, tree: child } of tree.dirs) {
    await copyScanned(join(src, name), join(dest, name), child, copy);
  }
}

/** Remove a folder this tool wrote, including read-only folders copied into it. */
export function removeTree(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    // intentional-swallow: make the folders writable and remove again; that call throws.
    const unlock = (dir: string): void => {
      chmodSync(dir, 0o700);
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) unlock(join(dir, entry.name));
      }
    };
    unlock(path);
    rmSync(path, { recursive: true, force: true });
  }
}

/**
 * Copy a file or folder to `dest`, which must not exist. A file that changes or
 * disappears mid-copy makes `cp` fail, so the whole source is scanned and copied
 * again. The last failure is thrown.
 */
export async function cloneTree(src: string, dest: string, copy: Copier): Promise<string[]> {
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
  for (let attempt = 1; ; attempt++) {
    try {
      if (!lstatSync(src).isDirectory()) {
        await copy([src], dest);
        return [];
      }
      const scan = scanTree(src);
      await copyScanned(src, dest, scan.tree, copy);
      return scan.skipped;
    } catch (error) {
      removeTree(dest);
      if (attempt >= COPY_ATTEMPTS) throw error;
    }
  }
}
