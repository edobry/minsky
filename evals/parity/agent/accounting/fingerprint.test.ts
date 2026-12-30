// The hashing half of accounting.py and its constants, against the port. Where these inputs are
// aimed:
//   - a str is hashed as UTF-8, and half a surrogate pair cannot be: UnicodeEncodeError
//   - the fingerprint is the hash of `json.dumps(parts, sort_keys=True)`: keys in code point
//     order (U+FF5A before an emoji, where UTF-16 has it after), every character outside ASCII
//     escaped, `1` and `1.0` different
//   - the tree digest takes names in sorted order, then for each one the files it names: itself,
//     or every file below it, hidden ones too, in the order of path parts (`sub/a` before
//     `sub-/y` before `sub.x`); a link to a file counts as the file, a link to a folder is not
//     entered, a name that is not there adds its text only
// The tree checks build real files in a temporary folder, the same tree on each side.
import * as fc from "fast-check";
import { args, pyAny, pyBytes, pyNested, pyStr, pyText } from "../../harness/arbitraries";
import type { Port } from "../../harness/differential";
import type { OracleTarget } from "../../harness/oracle";
import { parity, parityModule } from "../../harness/suite";
import { withAskedTree } from "../../harness/tree";
import { pyJsonDumps } from "../../py/json-dumps";
import { PyDict, PySet, PyTuple, type PyValue } from "../../py/values";
import {
  CODEX_RATE_CARDS,
  digest,
  harnessFingerprint,
  OUTCOMES,
  SCORED_OUTCOMES,
  treeDigest,
  UNAVAILABLE,
  UNVERIFIED,
  USAGE_KEYS,
} from "../../../agent/accounting";
import {
  EMPTY_FOLDER_ASKED,
  ONE_FILE,
  TREE_WITH_EMPTY_FOLDER,
  TREE_WITHOUT_THE_FOLDER,
  TWO_FILES,
  TWO_FILES_ASKED,
} from "./findings";

const SOURCE = "agent/accounting.py";
const ADAPTER = "parity/accounting_adapter.py";
const ADAPTER_MODULE = "parity.accounting_adapter";

function target(fn: string): OracleTarget {
  return { module: "accounting", fn, sysPath: ["agent"] };
}

function constants(scored: PyValue): PyDict {
  return new PyDict([
    ["UNVERIFIED", UNVERIFIED],
    ["UNAVAILABLE", UNAVAILABLE],
    ["OUTCOMES", OUTCOMES],
    ["SCORED_OUTCOMES", scored],
    ["USAGE_KEYS", USAGE_KEYS],
    ["CODEX_RATE_CARDS", CODEX_RATE_CARDS],
  ]);
}

parity({
  name: "accounting.constants",
  target: { module: ADAPTER_MODULE, fn: "constants", sysPath: ["agent"] },
  source: ADAPTER,
  port: () => constants(SCORED_OUTCOMES),
  inputs: fc.constant([]),
  recorded: 1,
  live: 1,
  mutants: {
    "scores every outcome": () => constants(OUTCOMES),
  },
});

parity({
  name: "accounting.digest",
  target: target("digest"),
  source: SOURCE,
  port: ([data]) => digest(data ?? null),
  inputs: fc.oneof(
    { weight: 5, arbitrary: args(pyStr()) },
    { weight: 3, arbitrary: args(pyBytes()) },
    { weight: 1, arbitrary: args(pyAny()) }
  ),
  examples: [
    [""],
    ["abc"],
    ["é"],
    ["😀"],
    ["\ud83d"],
    ["a\ude00b"],
    [new Uint8Array()],
    [new Uint8Array([0, 255])],
    [null],
    [5n],
    [true],
    [[1n]],
  ],
  mutants: {
    "hashes half a surrogate pair as U+FFFD": ([data]) =>
      typeof data === "string" ? digest(new TextEncoder().encode(data)) : digest(data ?? null),
  },
});

const PART_NAMES = ["runner", "prompt", "image", "\uff5a", "😀", "é", "10", "9", "a", "B", ""];

/** The components of a fingerprint: values by name, as `freeze()` collects them. */
function parts(): fc.Arbitrary<PyValue> {
  const name = fc.oneof(
    { weight: 6, arbitrary: fc.constantFrom(...PART_NAMES) },
    { weight: 1, arbitrary: pyStr() }
  );
  const value = pyNested({ key: name, maxDepth: 2 });
  return fc.oneof<{ weight: number; arbitrary: fc.Arbitrary<PyValue> }[]>(
    {
      weight: 8,
      arbitrary: fc
        .array(fc.tuple(name, value), { maxLength: 5 })
        .map((entries): PyValue => new PyDict(entries)),
    },
    { weight: 1, arbitrary: pyAny() }
  );
}

function fingerprintOf(text: string, components: PyValue): PyDict {
  return new PyDict([
    ["sha256", digest(text)],
    ["parts", components],
  ]);
}

function onlyStrKeys(value: PyValue): boolean {
  if (Array.isArray(value)) return value.every(onlyStrKeys);
  if (value instanceof PyTuple) return value.items.every(onlyStrKeys);
  if (!(value instanceof PyDict)) return true;
  return value.entries().every(([key, item]) => typeof key === "string" && onlyStrKeys(item));
}

/** Every dictionary rebuilt with its keys in the order JavaScript's `sort` gives them. */
function keysInUtf16Order(value: PyValue): PyValue {
  if (Array.isArray(value)) return value.map(keysInUtf16Order);
  if (value instanceof PyTuple) return new PyTuple(value.items.map(keysInUtf16Order));
  if (!(value instanceof PyDict)) return value;
  const entries = value
    .entries()
    .map(([key, item]): [PyValue, PyValue] => [key, keysInUtf16Order(item)]);
  return new PyDict(entries.sort(([a], [b]) => (String(a) < String(b) ? -1 : 1)));
}

parity({
  name: "accounting.harness_fingerprint",
  target: target("harness_fingerprint"),
  source: SOURCE,
  port: ([components]) => harnessFingerprint(components ?? null),
  inputs: args(parts()),
  examples: [
    [new PyDict()],
    [
      new PyDict([
        ["runner", "abc"],
        [
          "prompt",
          new PyDict([
            ["b", 1n],
            ["a", [1, true, null]],
          ]),
        ],
      ]),
    ],
    [
      new PyDict([
        ["\uff5a", 1n],
        ["😀", 2n],
        ["é", 3n],
        ["a", 4n],
      ]),
    ],
    [
      new PyDict([
        ["10", 1n],
        ["9", 2n],
      ]),
    ],
    [
      new PyDict([
        ["a", 1n],
        ["a ", 1],
        ["A", 1e16],
        ["b", 1e-7],
      ]),
    ],
    [
      new PyDict([
        ["a", "\ud83d"],
        ["\ud83d", NaN],
      ]),
    ],
    [new PyDict([["a", new PySet([1n])]])],
    [new PyDict([["a", new Uint8Array([1])]])],
    [
      new PyDict([
        ["a", 1n],
        [1n, "a"],
      ]),
    ],
    [
      new PyDict([
        [1n, "a"],
        [2n, "b"],
      ]),
    ],
    [["runner", "prompt"]],
    ["text"],
    [null],
  ],
  mutants: {
    "keeps the order the parts were given in": ([components]) =>
      fingerprintOf(pyJsonDumps(components ?? null), components ?? null),
    "sorts keys by UTF-16 unit": ([components]) =>
      onlyStrKeys(components ?? null)
        ? fingerprintOf(pyJsonDumps(keysInUtf16Order(components ?? null)), components ?? null)
        : harnessFingerprint(components ?? null),
  },
});

// ---------------------------------------------------------------- tree_digest

const TREE_DIGEST = "tree_digest";
const ADAPTED: OracleTarget = { module: ADAPTER_MODULE, fn: TREE_DIGEST, sysPath: ["agent"] };

/** Builds the described tree, and hashes what is asked for under `root` inside it. */
const digestOfTree: Port = ([described, root, relpaths]) =>
  withAskedTree(described ?? null, root ?? null, relpaths ?? null, (path) =>
    treeDigest(path, relpaths ?? null)
  );

/** A root that is not there: nothing is built, so nothing exists under it. */
const MISSING = "/missing";
const NO_TREE = new PyDict();

/**
 * Names under a root that is not there. Never a name that starts with a slash: Python then
 * drops the root, and the digest would walk whatever the name points at. The harness refuses
 * such a name, and one that climbs out of the folder (harness/tree.ts).
 */
const NAMES: PyValue[] = ["", "a", "b", "a/b", "B", "é", "😀", "\uff5a", "10", "9", "a\0b", "."];

function names(): fc.Arbitrary<PyValue> {
  const some = fc.array(fc.constantFrom(...NAMES), { maxLength: 6 });
  return fc.oneof<{ weight: number; arbitrary: fc.Arbitrary<PyValue> }[]>(
    { weight: 8, arbitrary: some },
    { weight: 1, arbitrary: some.map((list): PyValue => new PyTuple(list)) },
    {
      weight: 2,
      arbitrary: fc.constantFrom<PyValue>(
        null,
        5n,
        "ab",
        [5n],
        ["a", null],
        [["a"]],
        [new Uint8Array([97])],
        [1n, "a"],
        ["\ud83d"],
        new PyDict([
          ["b", 1n],
          ["a", 2n],
        ]),
        new PySet(["a", "b"]),
        new PyTuple(["b", "a"])
      ),
    }
  );
}

parity({
  name: "accounting.tree_digest.names",
  target: ADAPTED,
  source: SOURCE,
  adapter: { file: ADAPTER, enters: TREE_DIGEST },
  port: digestOfTree,
  inputs: args(
    fc.constant<PyValue>(NO_TREE),
    fc.constantFrom<PyValue>(MISSING, MISSING, MISSING, `${MISSING}/deeper`),
    names()
  ),
  examples: [
    [NO_TREE, MISSING, []],
    [NO_TREE, MISSING, ["b", "a", "B"]],
    [NO_TREE, MISSING, ["\uff5a", "😀", "é"]],
    [NO_TREE, MISSING, ["10", "9"]],
    [NO_TREE, MISSING, null],
  ],
  // No file exists under the root these cases name. The lines that hash a file are reached by
  // the cases of accounting.tree_digest below, which build files.
  unreached: {
    290: "the generator over the files below a folder: reached by accounting.tree_digest",
    293: "nothing under a root that is not there: reached by accounting.tree_digest",
    294: "nothing under a root that is not there: reached by accounting.tree_digest",
  },
  mutants: {
    "hashes the names in the order given": (values) => {
      const [, , relpaths] = values;
      // Nothing exists under the root, so the digest is of the names alone.
      return Array.isArray(relpaths) && relpaths.every((name) => typeof name === "string")
        ? digest(relpaths.map((name) => `\0path\0${String(name)}`).join(""))
        : digestOfTree(values, {});
    },
  },
});

const AFTER_THE_ROOT =
  "a root that is no str raises before this line: reached by accounting.tree_digest";

/** Roots that are no str. Python refuses each before it looks at a file, so no path is read. */
const NO_ROOTS: PyValue[] = [null, 5n, new Uint8Array([47]), true, 1.5, ["a"], new PyDict()];

parity({
  name: "accounting.tree_digest.roots",
  target: target(TREE_DIGEST),
  source: SOURCE,
  port: ([root, relpaths]) => treeDigest(root ?? null, relpaths ?? null),
  inputs: args(fc.constantFrom<PyValue>(...NO_ROOTS), names()),
  examples: [
    [null, []],
    [null, ["a"]],
    [5n, ["a", "b"]],
    [new Uint8Array([47]), ["a"]],
    [null, null],
  ],
  // A root that is no str raises where the path is made (line 289), before any of these lines.
  unreached: {
    290: AFTER_THE_ROOT,
    291: AFTER_THE_ROOT,
    292: AFTER_THE_ROOT,
    293: AFTER_THE_ROOT,
    294: AFTER_THE_ROOT,
  },
  mutants: {
    "hashes nothing for a root that is no str, whatever is asked": () => treeDigest(null, []),
  },
});

const FILES = [
  "a.txt",
  "b.py",
  "sub/a.txt",
  "sub/deep/c.bin",
  "sub/.hidden",
  ".dot",
  "é.txt",
  "日本/ファイル.txt",
  "😀.md",
  "\uff5a.txt",
  "sub-/y",
  "sub.x",
];
const FOLDERS = ["empty", "sub/hollow"];
/** Links by name and target. Every target stays inside the tree: the harness refuses others. */
const LINKS: [string, string][] = [
  ["link-to-file", "a.txt"],
  ["link-to-dir", "sub"],
  ["broken", "nowhere"],
  ["loop", "loop"],
  ["sub/up", ".."],
];

/** What is added to the temporary folder's path to name the root. */
const ROOTS = ["", "", "", "/", "/sub", "//sub", "/sub/..", "/missing", "/a.txt", "/link-to-dir"];

/**
 * Names asked of a tree. All are relative and none leads out of the temporary folder, also when
 * the root is `/sub`: the harness refuses one that would (harness/tree.ts).
 */
const ASKED = [
  "",
  ".",
  "a.txt",
  "b.py",
  "sub",
  "sub/",
  "sub/a.txt",
  "sub/deep",
  "./sub/deep/c.bin",
  "sub//deep",
  "deep",
  ".dot",
  "é.txt",
  "日本",
  "😀.md",
  "\uff5a.txt",
  "sub-",
  "sub.x",
  "empty",
  "link-to-file",
  "link-to-dir",
  "broken",
  "loop",
  "missing",
  "a.txt/x",
  "a\0b",
  "\ud83d",
];

function content(): fc.Arbitrary<PyValue> {
  return fc.oneof<fc.Arbitrary<PyValue>[]>(
    pyBytes(),
    pyText(),
    fc.constantFrom<PyValue>("", "x\n", new Uint8Array())
  );
}

function tree(): fc.Arbitrary<PyValue> {
  const files = fc
    .tuple(fc.subarray(FILES), fc.array(content(), { minLength: FILES.length }))
    .map(([chosen, contents]) =>
      chosen.map((name, index): [PyValue, PyValue] => [name, contents[index] ?? ""])
    );
  const folders = fc
    .subarray(FOLDERS)
    .map((chosen) => chosen.map((name): [PyValue, PyValue] => [name, null]));
  const links = fc
    .subarray(LINKS)
    .map((chosen) => chosen.map(([name, to]): [PyValue, PyValue] => [name, [to]]));
  return fc
    .tuple(files, folders, links)
    .map(([a, b, c]): PyValue => new PyDict([...a, ...b, ...c]));
}

function asked(): fc.Arbitrary<PyValue> {
  return fc.oneof<{ weight: number; arbitrary: fc.Arbitrary<PyValue> }[]>(
    { weight: 6, arbitrary: fc.shuffledSubarray<PyValue>(ASKED, { maxLength: 6 }) },
    {
      weight: 3,
      arbitrary: fc.constantFrom<PyValue>([""], ["."], ["sub", ""], ["sub", "sub/deep"]),
    },
    {
      weight: 1,
      arbitrary: fc
        .array(fc.constantFrom<PyValue>(...ASKED), { maxLength: 4 })
        .map((list): PyValue => new PyTuple(list)),
    }
  );
}

const WHOLE = new PyDict([
  ...FILES.map((name, index): [PyValue, PyValue] => [name, `content ${index}\n`]),
  ...FOLDERS.map((name): [PyValue, PyValue] => [name, null]),
  ...LINKS.map(([name, to]): [PyValue, PyValue] => [name, [to]]),
]);

function without(described: PyValue, drop: (name: string, held: PyValue) => boolean): PyValue {
  if (!(described instanceof PyDict)) return described;
  return new PyDict(described.entries().filter(([name, held]) => !drop(String(name), held)));
}

function isEmptyFile(held: PyValue): boolean {
  return held === "" || (held instanceof Uint8Array && held.length === 0);
}

parity({
  name: "accounting.tree_digest",
  target: ADAPTED,
  source: SOURCE,
  adapter: { file: ADAPTER, enters: TREE_DIGEST },
  port: digestOfTree,
  inputs: args(tree(), fc.constantFrom<PyValue>(...ROOTS), asked()),
  examples: [
    [TREE_WITH_EMPTY_FOLDER, "", EMPTY_FOLDER_ASKED],
    [TREE_WITHOUT_THE_FOLDER, "", EMPTY_FOLDER_ASKED],
    [TWO_FILES, "", TWO_FILES_ASKED],
    [ONE_FILE, "", TWO_FILES_ASKED],
    [WHOLE, "", [""]],
    [WHOLE, "", ["."]],
    [WHOLE, "/", ["sub", "a.txt", "missing"]],
    [WHOLE, "", ASKED],
    [WHOLE, "/sub", ["", "a.txt", "deep", "up"]],
    [WHOLE, "/sub/..", ["", "sub"]],
    [WHOLE, "/a.txt", ["", "x"]],
    [WHOLE, "/link-to-dir", ["", "a.txt"]],
    [WHOLE, "/missing", ["", "a.txt"]],
    [WHOLE, "", ["link-to-file", "link-to-dir", "broken", "loop", "sub/up"]],
    [WHOLE, "", []],
    [new PyDict(), "", ["", "a.txt"]],
    [new PyDict([["a.txt", ""]]), "", [""]],
    [new PyDict([["only/.hidden", "x"]]), "", ["only"]],
    [new PyDict([["a.txt", new Uint8Array([0, 255, 10])]]), "", ["a.txt", "a.txt"]],
  ],
  mutants: {
    "leaves hidden files out": ([described, ...rest]) =>
      digestOfTree(
        [
          without(described ?? null, (name) => (name.split("/").at(-1) ?? "").startsWith(".")),
          ...rest,
        ],
        {}
      ),
    "skips an empty file": ([described, ...rest]) =>
      digestOfTree([without(described ?? null, (_name, held) => isEmptyFile(held)), ...rest], {}),
  },
});

parityModule({ source: SOURCE });
