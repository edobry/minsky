/**
 * What `pathlib` on POSIX answers about the disk, for the calls the benchmark makes: `is_dir()`,
 * `exists()`, `is_file()`, `rglob('*')`, `read_bytes()`, `read_text()`, `resolve()` and
 * `expanduser()`.
 *
 * Python answers "no" where the system reports that nothing is there (ENOENT, ENOTDIR, EBADF,
 * ELOOP) and where the path cannot be handed to the system at all (a NUL character, half a
 * surrogate pair). Any other failure, such as a folder that may not be read, is raised.
 *
 * Not reproduced, and refused with a plain Error instead of a guess:
 *   - a path holding one of U+DC80..U+DCFF. Python turns those back into the raw bytes
 *     0x80..0xFF, a name that is not UTF-8, and what the system says to such a name differs
 *     between macOS and Linux.
 *   - `resolve()` of a link that leads to itself, and `expanduser()` of `~name`.
 * A failure Python would raise as OSError is thrown as the system error it is, not as a PyError,
 * so it never passes for agreement with Python. `pathReadText` alone gives the classes of the
 * failures the benchmark meets.
 */
import { lstatSync, readdirSync, readFileSync, readlinkSync, type Stats, statSync } from "node:fs";
import { posixChild, type PosixPath, posixPath, posixPathText } from "./posix-path";
import { pyReadText } from "./text";
import { PyError } from "./values";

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

/** The class Python raises for a file that cannot be read. */
const READ_ERRORS: ReadonlyMap<string, string> = new Map([
  ["ENOENT", "FileNotFoundError"],
  ["EISDIR", "IsADirectoryError"],
  ["ENOTDIR", "NotADirectoryError"],
  ["EACCES", "PermissionError"],
]);

/** `path.read_text()` where the locale's encoding is UTF-8. See `pyReadText`. */
export function pathReadText(path: PosixPath): string {
  let data: Uint8Array;
  try {
    data = pathReadBytes(path);
  } catch (error) {
    const kind = READ_ERRORS.get(codeOf(error) ?? "");
    if (kind === undefined) throw error;
    throw new PyError(kind, `${String(codeOf(error))}: '${posixPathText(path)}'`);
  }
  return pyReadText(data);
}

/** `path.expanduser()`: a first part `~` becomes the home folder, which `HOME` names. */
export function pathExpandUser(
  path: PosixPath,
  home: string | undefined = process.env.HOME
): PosixPath {
  const [first = "", ...rest] = path.tail;
  if (path.root !== "" || !first.startsWith("~")) return path;
  if (first !== "~" || home === undefined) {
    throw new Error(`the home folder of ${first} is not reproduced`);
  }
  // Python takes the slashes off the end of HOME, and an empty HOME for the root.
  const folder = posixPath(home.replace(/\/+$/, "") || "/");
  return { root: folder.root, tail: [...folder.tail, ...rest] };
}

const MOST_LINKS = 100;

/** The target of a link, or null for anything that is no link or cannot be looked at. */
function linkTarget(path: string): string | null {
  try {
    return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : null;
  } catch (error) {
    if (codeOf(error) === null) throw error;
    return null;
  }
}

/**
 * `path.resolve()`: the path from the root, with links followed and `..` taken from where they
 * lead. A part that is not there is kept as it is written, and so is everything after it.
 */
export function pathResolve(path: PosixPath, cwd: string = process.cwd()): PosixPath {
  const text = posixPathText(path);
  let resolved = "/";
  // The parts still to go, the next one last.
  const rest = (text.startsWith("/") ? text : `${cwd}/${text}`).split("/").reverse();
  for (let links = 0; rest.length > 0; ) {
    const name = rest.pop() ?? "";
    if (name === "" || name === ".") continue;
    if (name === "..") {
      resolved = resolved.slice(0, resolved.lastIndexOf("/")) || "/";
      continue;
    }
    const next = resolved === "/" ? `/${name}` : `${resolved}/${name}`;
    const target = linkTarget(next);
    if (target === null) {
      resolved = next;
      continue;
    }
    links += 1;
    if (links > MOST_LINKS)
      throw new Error("resolving a link that leads to itself is not reproduced");
    if (target.startsWith("/")) resolved = "/";
    rest.push(...target.split("/").reverse());
  }
  return posixPath(resolved);
}
