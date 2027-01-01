/**
 * The path arithmetic of Python's `pathlib` on POSIX, for the operations the benchmark uses:
 * `Path(a) / b`, `str(path)`, `path.name`, `path.relative_to(other)` and the order `sorted` puts
 * paths in.
 *
 * All of it works on the text of a path and never looks at the disk. What differs from joining
 * strings: `a//b`, `a/./b` and `a/b/` are all `a/b`; a second part that starts with `/` replaces
 * the first; `..` is kept as it is; exactly two leading slashes are kept, three or more become
 * one; and paths are ordered part by part, so `a/b` comes before `a.b`.
 */
import { compareStr } from "./order";
import { PyError, pyTypeName, type PyValue } from "./values";

const SEP = "/";

/** A parsed path: `root` is "", "/" or "//", and `tail` holds the parts after it. */
export interface PosixPath {
  readonly root: string;
  readonly tail: readonly string[];
}

/** `posixpath.join`: a part that starts with a slash drops everything before it. */
function joinText(first: string, rest: readonly string[]): string {
  let path = first;
  for (const part of rest) {
    if (part.startsWith(SEP) || path === "") path = part;
    else if (path.endsWith(SEP)) path += part;
    else path += SEP + part;
  }
  return path;
}

function parse(text: string): PosixPath {
  let root = "";
  let rest = text;
  if (text.startsWith(SEP)) {
    // POSIX leaves exactly two leading slashes to the system; any other number is one.
    const two = text.startsWith("//") && !text.startsWith("///");
    root = two ? "//" : SEP;
    rest = text.slice(root.length);
  }
  return { root, tail: rest.split(SEP).filter((part) => part !== "" && part !== ".") };
}

/**
 * `Path(*segments)`. A segment that is no str raises TypeError, as Python does for anything that
 * is neither a str nor a path object.
 */
export function posixPath(...segments: PyValue[]): PosixPath {
  const texts: string[] = [];
  for (const segment of segments) {
    if (typeof segment !== "string") {
      throw new PyError(
        "TypeError",
        `argument should be a str or an os.PathLike object, not '${pyTypeName(segment)}'`
      );
    }
    texts.push(segment);
  }
  const [first, ...rest] = texts;
  return parse(first === undefined ? "" : joinText(first, rest));
}

/** `str(path)`. A path without parts is `.`. */
export function posixPathText(path: PosixPath): string {
  const text = path.root + path.tail.join(SEP);
  return text === "" ? "." : text;
}

/** `path.name`: the last part, which can be `..`, or an empty str for a path without parts. */
export function posixName(path: PosixPath): string {
  return path.tail.at(-1) ?? "";
}

/** The path of an entry directly inside a folder. */
export function posixChild(folder: PosixPath, name: string): PosixPath {
  return { root: folder.root, tail: [...folder.tail, name] };
}

/**
 * `path.relative_to(other)`: the parts of `path` after those of `other`. When `other` is neither
 * `path` itself nor a folder above it, by their text alone, it raises ValueError.
 */
export function posixRelativeTo(path: PosixPath, other: PosixPath): PosixPath {
  const above =
    path.root === other.root &&
    other.tail.length <= path.tail.length &&
    other.tail.every((part, index) => path.tail[index] === part);
  if (!above) {
    throw new PyError(
      "ValueError",
      `'${posixPathText(path)}' is not in the subpath of '${posixPathText(other)}'`
    );
  }
  return { root: "", tail: path.tail.slice(other.tail.length) };
}

/**
 * Negative, zero or positive as `a < b`, `a == b` or `a > b`. Python compares the text of the two
 * paths split at the slashes, part by part and each part by code point.
 */
export function comparePosixPaths(a: PosixPath, b: PosixPath): number {
  const left = posixPathText(a).split(SEP);
  const right = posixPathText(b).split(SEP);
  const shared = Math.min(left.length, right.length);
  for (let index = 0; index < shared; index += 1) {
    const order = compareStr(left[index] ?? "", right[index] ?? "");
    if (order !== 0) return order;
  }
  return left.length - right.length;
}
