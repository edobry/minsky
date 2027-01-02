// Where these inputs are aimed, all on the text of a path and none on the disk:
//   - `Path(a) / b` drops empty parts, `.` parts and a last slash, and keeps `..`
//   - a second part that starts with a slash replaces the first one
//   - exactly two slashes at the start are kept; one, or three and more, are one
//   - an empty path is `.`
//   - `relative_to` goes by the parts of the text: `a/b` is under `a` and not under `a/`+`..`
//   - paths are ordered part by part, so `sub/a` comes before `sub-/a` and before `sub.a`,
//     and each part by code point, so U+FF5A comes before an emoji
import * as fc from "fast-check";
import { args, pyAny, pyStr } from "../harness/arbitraries";
import { parity } from "../harness/suite";
import { pyIter } from "./access";
import {
  comparePosixPaths,
  posixName,
  posixPath,
  posixPathText,
  posixRelativeTo,
} from "./posix-path";
import type { PyValue } from "./values";

const EXPRESSIONS = "parity.expressions";
const SOURCE = "parity/expressions.py";

const PARTS = ["", ".", "..", "a", "b", "a.b", "sub", "sub-", "sub.a", " ", "é", "😀", "\uff5a"];

/** A relative path of a few parts, joined by one slash or by several. */
function relative(): fc.Arbitrary<string> {
  return fc
    .array(fc.tuple(fc.constantFrom(...PARTS), fc.constantFrom("/", "/", "//", "///")), {
      maxLength: 5,
    })
    .map((steps) =>
      steps
        .map(([part, slashes], index) => (index === steps.length - 1 ? part : part + slashes))
        .join("")
    );
}

/** Any path: relative or under one, two or three slashes, with or without a last slash. */
function path(): fc.Arbitrary<string> {
  return fc.oneof(
    {
      weight: 8,
      arbitrary: fc
        .tuple(fc.constantFrom("", "", "/", "//", "///"), relative(), fc.constantFrom("", "", "/"))
        .map(([start, rest, end]) => start + rest + end),
    },
    { weight: 1, arbitrary: pyStr() }
  );
}

parity({
  name: "pathlib.join",
  target: { module: EXPRESSIONS, fn: "joined_path" },
  source: SOURCE,
  port: ([root, rel]) => posixPathText(posixPath(root ?? null, rel ?? null)),
  inputs: fc.oneof(
    { weight: 10, arbitrary: args(path(), path()) },
    { weight: 1, arbitrary: args(path(), pyAny()) },
    { weight: 1, arbitrary: args(pyAny(), path()) }
  ),
  examples: [
    ["/root", "a"],
    ["/root/", "a/"],
    ["/root", ""],
    ["/root", "."],
    ["/root", "a//b/./c"],
    ["/root", "../x"],
    ["/root", "/abs"],
    ["/root", "//abs"],
    ["/root", "///abs"],
    ["", ""],
    ["", "a"],
    [".", "a"],
    ["//", "a"],
    ["a", "\u0000"],
    ["a", "\ud83d"],
    ["/root", null],
    ["/root", 5n],
    ["/root", new Uint8Array([97])],
    [null, "a"],
  ],
  mutants: {
    "joins the two texts with a slash": ([root, rel]) =>
      typeof root === "string" && typeof rel === "string"
        ? `${root}/${rel}`
        : posixPathText(posixPath(root ?? null, rel ?? null)),
    "keeps the first part before an absolute second one": ([root, rel]) =>
      typeof root === "string" && typeof rel === "string" && rel.startsWith("/")
        ? posixPathText(posixPath(root, rel.replace(/^\/+/u, "")))
        : posixPathText(posixPath(root ?? null, rel ?? null)),
  },
});

function relativeText(values: PyValue[]): PyValue {
  const [inner, outer] = values;
  return posixPathText(posixRelativeTo(posixPath(inner ?? null), posixPath(outer ?? null)));
}

parity({
  name: "pathlib.relative_to",
  target: { module: EXPRESSIONS, fn: "relative_path" },
  source: SOURCE,
  port: relativeText,
  inputs: fc.oneof(
    // A path under the folder it is asked about, in some spelling of the two.
    {
      weight: 6,
      arbitrary: fc
        .tuple(path(), relative(), fc.constantFrom("/", "//", "/./"))
        .map(([outer, rest, slashes]): PyValue[] => [outer + slashes + rest, outer]),
    },
    { weight: 4, arbitrary: args(path(), path()) },
    { weight: 1, arbitrary: args(path(), pyAny()) },
    { weight: 1, arbitrary: args(pyAny(), path()) }
  ),
  examples: [
    ["/root/sub/a.txt", "/root"],
    ["/root/sub/a.txt", "/root/"],
    ["/root/sub/a.txt", "/root/sub/a.txt"],
    ["/root/sub", "/root/sub/a.txt"],
    ["/rootx/a", "/root"],
    ["/root/../x", "/root"],
    ["/root/sub/../a", "/root/sub/.."],
    ["/root/a", "/root/sub/.."],
    ["a/b", ""],
    ["a/b", "."],
    ["/a", ""],
    ["a", "/"],
    ["//a", "/"],
    ["//a", "//"],
    ["///a", "/"],
    ["a", "a"],
    ["", ""],
    ["a", null],
    [5n, "a"],
  ],
  mutants: {
    "cuts the folder's text off the front": ([inner, outer]) =>
      typeof inner === "string" && typeof outer === "string" && inner.startsWith(outer)
        ? posixPathText(posixPath(inner.slice(outer.length).replace(/^\/+/u, "")))
        : relativeText([inner ?? null, outer ?? null]),
  },
});

function sortedTexts(values: PyValue[]): PyValue {
  return pyIter(values[0] ?? null)
    .map((name) => posixPath(name))
    .sort(comparePosixPaths)
    .map(posixPathText);
}

parity({
  name: "pathlib.sorted",
  target: { module: EXPRESSIONS, fn: "sorted_paths" },
  source: SOURCE,
  port: sortedTexts,
  inputs: fc.oneof(
    { weight: 10, arbitrary: args(fc.array(path(), { maxLength: 8 })) },
    { weight: 1, arbitrary: args(fc.array(fc.oneof(path(), pyAny()), { maxLength: 4 })) },
    { weight: 1, arbitrary: args(pyAny()) }
  ),
  examples: [
    [["sub/a", "sub-/a", "sub.a", "sub"]],
    [["\uff5a", "😀", "a"]],
    [["b", "a/z", "a", "a/b/c", "a/b"]],
    [["/a", "a", "//a", ""]],
    [["a/", "./a", "a"]],
    [["B", "a", "A", "b"]],
    [["a", 5n]],
    [[]],
    [null],
  ],
  mutants: {
    "orders paths as whole texts": ([names]) =>
      pyIter(names ?? null)
        .map((name) => posixPathText(posixPath(name)))
        .sort((a, b) => (a === b ? 0 : a < b ? -1 : 1)),
  },
});

parity({
  name: "pathlib.name",
  target: { module: "parity.text_expressions", fn: "path_name" },
  source: "parity/text_expressions.py",
  port: ([text]) => posixName(posixPath(text ?? null)),
  inputs: args(path()),
  examples: [
    ["a/b"],
    ["a/b/"],
    ["a/."],
    ["a/.."],
    [".."],
    ["."],
    [""],
    ["/"],
    ["//"],
    ["a//"],
    ["/x.y.z"],
  ],
  mutants: {
    "takes what follows the last slash": ([text]) => String(text).split("/").at(-1) ?? "",
    "has no name for a path that ends in two dots": ([text]) => {
      const name = posixName(posixPath(text ?? null));
      return name === ".." ? "" : name;
    },
  },
});
