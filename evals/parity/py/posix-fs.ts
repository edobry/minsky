/**
 * What `pathlib` on POSIX answers about the disk, for the calls the benchmark makes: `is_dir()`,
 * `exists()`, `is_file()`, `rglob('*')` and `read_bytes()`.
 *
 * Python answers "no" where the system reports that nothing is there (ENOENT, ENOTDIR, EBADF,
 * ELOOP) and where the path cannot be handed to the system at all (a NUL character, half a
 * surrogate pair). Any other failure, such as a folder that may not be read, is raised.
 *
 * Not reproduced, and refused with a plain Error instead of a guess:
 *   - a path holding one of U+DC80..U+DCFF. Python turns those back into the raw bytes
 *     0x80..0xFF, a name that is not UTF-8, and what the system says to such a name differs
 *     between macOS and Linux.
 * A failure Python would raise as OSError is thrown as the system error it is, not as a PyError,
 * so it never passes for agreement with Python.
 */
import { readdirSync, readFileSync, type Stats, statSync } from "node:fs";
import { posixChild, type PosixPath, posixPathText } from "./posix-path";

const NOTHING_THERE = new Set(["ENOENT", "ENOTDIR", "EBADF", "ELOOP"]);

function codeOf(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("code" in error)) return null;
  return typeof error.code === "string" ? error.code : null;
}

// With the `u` flag a class of surrogates matches only a half that stands alone.
const HALF_WITHOUT_BYTE_FORM = /[\ud800-\udc7f\udd00-\udfff]/u;

/** True for a path the system can be asked about; false where Python gets ValueError instead. */
function askable(text: string): boolean {
  if (text.includes("\0")) return false;
  if (text.isWellFormed()) return true;
  if (HALF_WITHOUT_BYTE_FORM.test(text)) return false;
  throw new Error("a path that is not UTF-8 (U+DC80..U+DCFF) is not reproduced");
}

/** `os.stat(path)` following links, or null where Python's `is_*` and `exists` answer "no". */
function stat(path: PosixPath): Stats | null {
  const text = posixPathText(path);
  if (!askable(text)) return null;
  try {
    return statSync(text);
  } catch (error) {
    if (NOTHING_THERE.has(codeOf(error) ?? "")) return null;
    throw error;
  }
}

/** `path.is_dir()`: true for a folder and for a link to one. */
export function pathIsDir(path: PosixPath): boolean {
  return stat(path)?.isDirectory() ?? false;
}

/** `path.is_file()`: true for a regular file and for a link to one. */
export function pathIsFile(path: PosixPath): boolean {
  return stat(path)?.isFile() ?? false;
}

/** `path.exists()`: false for a link whose target is missing. */
export function pathExists(path: PosixPath): boolean {
  return stat(path) !== null;
}

/**
 * `path.rglob('*')`: every entry below a folder, files and folders alike, hidden ones included,
 * in no promised order. A link to a folder is listed and not entered.
 */
export function pathEntriesBelow(folder: PosixPath): PosixPath[] {
  const found: PosixPath[] = [];
  const pending = [folder];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    for (const entry of readdirSync(posixPathText(next), { withFileTypes: true })) {
      const path = posixChild(next, entry.name);
      found.push(path);
      if (entry.isDirectory()) pending.push(path);
    }
  }
  return found;
}

/** `path.read_bytes()`. */
export function pathReadBytes(path: PosixPath): Uint8Array {
  return readFileSync(posixPathText(path));
}
