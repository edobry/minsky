// The limits on the trees a check describes, and where trial records are looked for.
//
// The limits exist twice: `ask_refusal` in parity/trees.py and `askRefusal` in tree.ts. Each
// side refuses a description before it builds or reads anything, so the two are compared like a
// port with its original. Where these inputs are aimed:
//   - a name that is absolute, has an empty part or a `.` or `..` part, or lies below a file or
//     a link: something would be written outside the folder, or through a link
//   - a link target that is absolute or climbs above the folder, or has a `..` after a plain
//     part, where it could climb through another link
//   - a root or a name asked for that climbs above the folder, or has a `..` after a part that
//     is a link; a name asked for that is absolute, also as one character of a str
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { PyDict, PySet, PyTuple, type PyValue } from "../py/values";
import { args } from "./arbitraries";
import type { Port } from "./differential";
import { parity, parityModule } from "./suite";
import {
  askRefusal,
  recordFiles,
  refusal,
  RootRefused,
  TreeRefused,
  withAskedTree,
  withTree,
  withTreeKept,
} from "./tree";

const SOURCE = "parity/trees.py";
const UP = "..";
const UP_LINK = "sub/up";
const SESSION = "session.jsonl";
const AGENT = "agent";

const GOOD_NAMES = ["a.txt", "sub/a.txt", "sub/deep/c", "sub", "link", UP_LINK, "x/y/z", "é.txt"];
const BAD_NAMES = ["", "/abs", "../out", "a/../b", "a//b", "sub/", "./a", "a\0b", "\ud83d", "."];

const GOOD_HELD: PyValue[] = ["text", "", new Uint8Array([0, 255]), null, ["a.txt"], ["sub/a.txt"]];
const CLIMBING: PyValue[] = [[UP], ["../.."], ["../a.txt"], ["../../../x"]];
const BAD_HELD: PyValue[] = [
  ["/etc"],
  [""],
  ["a/../b"],
  ["a/./b"],
  ["a\0"],
  ["\ud83d"],
  ["x", "y"],
  [],
  [5n],
  5n,
  true,
  1.5,
  "\ud83d",
  new PyTuple(["a.txt"]),
  new PyDict(),
];

function trees(): fc.Arbitrary<PyValue> {
  const name = fc.oneof<{ weight: number; arbitrary: fc.Arbitrary<PyValue> }[]>(
    { weight: 12, arbitrary: fc.constantFrom<PyValue>(...GOOD_NAMES) },
    { weight: 1, arbitrary: fc.constantFrom<PyValue>(...BAD_NAMES, 5n, null) }
  );
  const held = fc.oneof<{ weight: number; arbitrary: fc.Arbitrary<PyValue> }[]>(
    { weight: 10, arbitrary: fc.constantFrom<PyValue>(...GOOD_HELD) },
    { weight: 3, arbitrary: fc.constantFrom<PyValue>(...CLIMBING) },
    { weight: 1, arbitrary: fc.constantFrom<PyValue>(...BAD_HELD) }
  );
  return fc.oneof<{ weight: number; arbitrary: fc.Arbitrary<PyValue> }[]>(
    {
      weight: 12,
      arbitrary: fc
        .array(fc.tuple(name, held), { maxLength: 5 })
        .map((entries): PyValue => new PyDict(entries)),
    },
    { weight: 1, arbitrary: fc.constantFrom<PyValue>(null, "text", [["a", "b"]], 5n) }
  );
}

const ROOTS: PyValue[] = [
  "",
  "",
  "/",
  "/sub",
  "//sub",
  "/sub/..",
  "/missing/..",
  "/sub/up",
  "/sub/up/..",
  "/link/..",
  "/..",
  "/sub/../..",
  "sub",
  "x",
  null,
  5n,
];

const ASKED: PyValue[] = [
  "",
  ".",
  "a.txt",
  "sub",
  "sub/",
  "sub//deep",
  "./sub",
  UP,
  "sub/..",
  "sub/../..",
  "sub/up/..",
  "link/..",
  "/abs",
  "/",
  "a\0b",
  "\ud83d",
];

function asked(): fc.Arbitrary<PyValue> {
  const some = fc.array(fc.constantFrom(...ASKED, 5n, null), { maxLength: 4 });
  const texts = fc.array(fc.constantFrom(...ASKED), { maxLength: 3 });
  return fc.oneof<{ weight: number; arbitrary: fc.Arbitrary<PyValue> }[]>(
    { weight: 8, arbitrary: some },
    { weight: 1, arbitrary: some.map((list): PyValue => new PyTuple(list)) },
    { weight: 1, arbitrary: texts.map((list): PyValue => new PySet(list)) },
    {
      weight: 1,
      arbitrary: texts.map((list): PyValue => new PyDict(list.map((key) => [key, 1n]))),
    },
    { weight: 1, arbitrary: fc.constantFrom<PyValue>("ab", "a/b", UP, "", null, 5n, 1.5) }
  );
}

const WITH_LINKS = new PyDict([
  ["sub/a.txt", "x"],
  [UP_LINK, [UP]],
  ["link", ["sub"]],
]);

function isLink(held: PyValue): boolean {
  return Array.isArray(held);
}

/** A tree with every entry that describes a link changed by `change`. */
function linksChanged(tree: PyValue, change: (held: PyValue) => PyValue | undefined): PyValue {
  if (!(tree instanceof PyDict)) return tree;
  const entries: [PyValue, PyValue][] = [];
  for (const [name, held] of tree.entries()) {
    const changed = isLink(held) ? change(held) : held;
    if (changed !== undefined) entries.push([name, changed]);
  }
  return new PyDict(entries);
}

const limits: Port = ([tree, root, names]) => askRefusal(tree ?? null, root ?? null, names ?? null);

parity({
  name: "trees.ask_refusal",
  target: { module: "parity.trees", fn: "ask_refusal" },
  source: SOURCE,
  port: limits,
  inputs: args(trees(), fc.constantFrom(...ROOTS), asked()),
  recorded: 200,
  examples: [
    [new PyDict(), "", []],
    [WITH_LINKS, "", ["", "sub", "link", UP_LINK]],
    [WITH_LINKS, "/sub/..", ["sub"]],
    [WITH_LINKS, "/sub/up/..", []],
    [WITH_LINKS, "/sub/up/sub/up/..", []],
    [WITH_LINKS, "/link/..", []],
    [WITH_LINKS, "/..", []],
    [WITH_LINKS, "", ["sub/up/.."]],
    [WITH_LINKS, "", ["sub/../.."]],
    [WITH_LINKS, "/sub", ["../.."]],
    [WITH_LINKS, "", ["/abs"]],
    [WITH_LINKS, "", "a/b"],
    [WITH_LINKS, "", new PyDict([["/abs", 1n]])],
    [WITH_LINKS, "", [5n, null]],
    [WITH_LINKS, "sub", []],
    [WITH_LINKS, null, []],
    [new PyDict([["missing-below/x", "1"]]), "/nowhere/..", ["nowhere/.."]],
    [new PyDict([["../out", "x"]]), "", []],
    [new PyDict([["/abs", "x"]]), "", []],
    [new PyDict([["a//b", "x"]]), "", []],
    [new PyDict([["a", "x"]]), "", []],
    [new PyDict([["a", [UP]]]), "", []],
    [new PyDict([["d/a", [UP]]]), "", []],
    [new PyDict([["d/a", ["../.."]]]), "", []],
    [new PyDict([["d/a", ["x/../.."]]]), "", []],
    [new PyDict([["a", ["/etc"]]]), "", []],
    [
      new PyDict([
        ["l", ["x"]],
        ["l/y", "1"],
      ]),
      "",
      [],
    ],
    [
      new PyDict([
        ["f", "1"],
        ["f/y", "1"],
      ]),
      "",
      [],
    ],
    [
      new PyDict([
        ["d", null],
        ["d/y", "1"],
      ]),
      "",
      [],
    ],
    [new PyDict([["a", "\ud83d"]]), "", []],
    [new PyDict([["a", 5n]]), "", []],
    [new PyDict([[5n, "x"]]), "", []],
    [null, "", []],
  ],
  mutants: {
    "does not look at where a link points": (values) => {
      const word = limits(values, {});
      if (word !== "target") return word;
      const [tree, ...rest] = values;
      return limits([linksChanged(tree ?? null, () => ["x"]), ...rest], {});
    },
    "lets a path climb back out after it went through a link": (values) => {
      const word = limits(values, {});
      if (word !== "root" && word !== "asked") return word;
      const [tree, ...rest] = values;
      return limits([linksChanged(tree ?? null, () => null), ...rest], {});
    },
    "lets something lie below a link": (values) => {
      const word = limits(values, {});
      if (word !== "below") return word;
      const [tree, ...rest] = values;
      return limits([linksChanged(tree ?? null, () => undefined), ...rest], {});
    },
    "takes a name that starts with a slash for a relative one": ([tree, root, names]) =>
      limits(
        [
          tree ?? null,
          root ?? null,
          Array.isArray(names)
            ? names.map((name) => (typeof name === "string" ? name.replace(/^\/+/, "") : name))
            : (names ?? null),
        ],
        {}
      ),
  },
});

parityModule({
  source: SOURCE,
  unentered: {
    refusal: "the same answer through `ask_refusal`, which every recorded case enters",
    build_tree: "writes files: run by each check that builds a tree, after the limits passed",
  },
});

function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return null;
}

/** Which root a search refused and why, as `<position>: <word>`, or null when it ran. */
function refusedRoot(search: () => unknown): string | null {
  const thrown = thrownBy(search);
  if (thrown === null) return null;
  if (!(thrown instanceof RootRefused)) throw thrown;
  return `${thrown.position}: ${thrown.word}`;
}

/** Paths as they lie below a folder. */
function below(folder: string, paths: string[]): string[] {
  const prefix = `${folder}/`;
  return paths.map((path) => (path.startsWith(prefix) ? path.replace(prefix, "") : path));
}

describe("building a described tree", () => {
  test("a tree that may not be built is refused, and nothing is built or run", () => {
    let ran = 0;
    const count = (): void => {
      ran += 1;
    };
    for (const tree of [
      new PyDict([["../out", "x"]]),
      new PyDict([["/abs", "x"]]),
      new PyDict([["a", [UP]]]),
      new PyDict([
        ["l", ["x"]],
        ["l/y", "1"],
      ]),
      null,
    ]) {
      expect(refusal(tree)).not.toBeNull();
      expect(thrownBy(() => withTree(tree, count))).toBeInstanceOf(TreeRefused);
    }
    expect(ran).toBe(0);
  });

  test("a root or a name that could lead out of the folder is refused before anything runs", () => {
    let ran = 0;
    const count = (): void => {
      ran += 1;
    };
    const refused: [PyValue, PyValue][] = [
      ["/..", []],
      ["/sub/up/..", []],
      ["", ["/etc"]],
      ["", ["sub/up/.."]],
      ["", "a/b"],
      ["sub", []],
      [null, []],
    ];
    for (const [root, names] of refused) {
      const thrown = thrownBy(() => withAskedTree(WITH_LINKS, root, names, count));
      expect(thrown).toBeInstanceOf(TreeRefused);
    }
    expect(ran).toBe(0);
  });

  test("a folder kept for a run that is not done when it returns is there until the run is", async () => {
    let seen = "";
    const found = await withTreeKept(RECORDS, async (folder) => {
      seen = folder;
      // The files are still there after the run has given up its turn.
      await Promise.resolve();
      return below(folder, recordFiles([folder], AGENT, SESSION));
    });
    expect(found).toEqual(FOUND);
    expect(refusedRoot(() => recordFiles([seen], AGENT, SESSION))).toBe("0: missing");
    const refused = await withTreeKept(null, () => Promise.resolve("ran")).catch(
      (error: unknown) => error
    );
    expect(refused).toBeInstanceOf(TreeRefused);
  });

  test("a tree with links inside it is built, and the root is the folder with the text added", () => {
    const seen = withAskedTree(WITH_LINKS, "/sub/..", ["sub"], (root) =>
      withTree(new PyDict(), (other) => [root.endsWith("/sub/.."), root !== other])
    );
    expect(seen).toEqual([true, true]);
  });
});

const RECORDS = new PyDict([
  [`jobs/t1/${AGENT}/${SESSION}`, "one"],
  [`jobs/t1/${AGENT}/other.jsonl`, "another name"],
  [`jobs/t1/logs/${SESSION}`, "another folder"],
  [`jobs/t2/${AGENT}/${SESSION}`, "two"],
  [`jobs/t2/${AGENT}/${SESSION}.bak`, "another name"],
  // A folder called like a record, and a link called like one.
  [`jobs/t3/${AGENT}/${SESSION}`, null],
  [`jobs/t4/${AGENT}/${SESSION}`, [`../../t1/${AGENT}/${SESSION}`]],
  // A link to the folder that holds the jobs.
  ["linked", ["jobs"]],
  [`${AGENT}/${SESSION}`, "three"],
  // A link to a folder two levels down: `..` behind it leads to `jobs`, not to the top.
  ["into", ["jobs/t1"]],
]);

const FOUND = [`${AGENT}/${SESSION}`, `jobs/t1/${AGENT}/${SESSION}`, `jobs/t2/${AGENT}/${SESSION}`];

describe("looking for trial records", () => {
  test("a record is a regular file of that name directly in a folder of that name", () => {
    const found = withTree(RECORDS, (folder) =>
      below(folder, recordFiles([folder], AGENT, SESSION))
    );
    expect(found).toEqual(FOUND);
  });

  test("a root given with a trailing slash, or twice, finds the same records once", () => {
    const found = withTree(RECORDS, (folder) =>
      below(folder, recordFiles([`${folder}/`, folder, `${folder}/jobs/`], AGENT, SESSION))
    );
    expect(found).toEqual(FOUND);
  });

  test("a root that is itself the folder of that name is searched, however it is spelled", () => {
    const one = [`jobs/t1/${AGENT}/${SESSION}`];
    withTree(RECORDS, (folder) => {
      const trial = `${folder}/jobs/t1`;
      expect(below(folder, recordFiles([`${trial}/${AGENT}`], AGENT, SESSION))).toEqual(one);
      expect(below(folder, recordFiles([`${trial}/${AGENT}/`], AGENT, SESSION))).toEqual(one);
      expect(below(folder, recordFiles([AGENT], AGENT, SESSION, trial))).toEqual(one);
      expect(below(folder, recordFiles([`./${AGENT}/`], AGENT, SESSION, trial))).toEqual(one);
      expect(below(folder, recordFiles(["."], AGENT, SESSION, `${trial}/${AGENT}`))).toEqual(one);
    });
  });

  test("a root that is itself a link is refused, however it is spelled, and nothing behind it is read", () => {
    withTree(RECORDS, (folder) => {
      // `linked` points at `jobs`, which holds records: followed, the search would find them.
      for (const root of [`${folder}/linked`, `${folder}/linked/`, "linked", "./linked/"]) {
        expect(refusedRoot(() => recordFiles([root], AGENT, SESSION, folder))).toBe("0: link");
      }
    });
  });

  test("a root is looked up as it is spelled: a missing part before `..` makes it missing", () => {
    withTree(RECORDS, (folder) => {
      // Taken as text, each of these collapses to a folder that is there and holds records.
      for (const root of ["nowhere/../jobs", `${folder}/nowhere/../jobs`, "jobs/nowhere/../t1/"]) {
        expect(refusedRoot(() => recordFiles([root], AGENT, SESSION, folder))).toBe("0: missing");
      }
      // No name at all is no folder, and is not the working folder.
      expect(refusedRoot(() => recordFiles([""], AGENT, SESSION, folder))).toBe("0: missing");
      // A file where a folder has to be is no way through either.
      const throughFile = `jobs/t1/${AGENT}/${SESSION}/../../t2`;
      expect(refusedRoot(() => recordFiles([throughFile], AGENT, SESSION, folder))).toBe(
        "0: missing"
      );
    });
  });

  test("`..` in a root is the operating system's: behind a link it leads up from where the link points", () => {
    withTree(RECORDS, (folder) => {
      // `into` points at jobs/t1, so `into/../t2` is jobs/t2. As text it would be `t2` at the
      // top, which is not there.
      const found = recordFiles(["into/../t2"], AGENT, SESSION, folder);
      expect(below(folder, found)).toEqual([`jobs/t2/${AGENT}/${SESSION}`]);
      // A part that is there may be stepped back out of, and the record is the same record.
      const twice = recordFiles(
        ["jobs/t1/../t2", "jobs/t2", "into/../t2/"],
        AGENT,
        SESSION,
        folder
      );
      expect(twice).toEqual(found);
    });
  });

  test("a root spelled with `/.` at the end names the same folder: a link is still refused", () => {
    withTree(RECORDS, (folder) => {
      for (const root of ["linked/.", "linked/./", "./linked/././"]) {
        expect(refusedRoot(() => recordFiles([root], AGENT, SESSION, folder))).toBe("0: link");
      }
      const inAgent = recordFiles([`jobs/t1/${AGENT}/.`], AGENT, SESSION, folder);
      expect(below(folder, inAgent)).toEqual([`jobs/t1/${AGENT}/${SESSION}`]);
      expect(below(folder, recordFiles(["."], AGENT, SESSION, folder))).toEqual(FOUND);
    });
  });

  test("every root is checked before any is read: one refused root refuses the search", () => {
    withTree(RECORDS, (folder) => {
      const roots = [`${folder}/jobs`, `${folder}/linked`];
      expect(refusedRoot(() => recordFiles(roots, AGENT, SESSION))).toBe("1: link");
    });
  });

  test("a root that is missing, a file, or a link to a file is refused and not passed over", () => {
    withTree(RECORDS, (folder) => {
      const record = `jobs/t1/${AGENT}/${SESSION}`;
      const linkToRecord = `jobs/t4/${AGENT}/${SESSION}`;
      expect(refusedRoot(() => recordFiles(["nowhere"], AGENT, SESSION, folder))).toBe(
        "0: missing"
      );
      expect(refusedRoot(() => recordFiles([record], AGENT, SESSION, folder))).toBe("0: no folder");
      expect(refusedRoot(() => recordFiles([linkToRecord], AGENT, SESSION, folder))).toBe(
        "0: link"
      );
      // A folder that only happens to be called like a record is a folder, and holds none.
      expect(recordFiles([`jobs/t3/${AGENT}/${SESSION}`], AGENT, SESSION, folder)).toEqual([]);
    });
  });

  test("a link is not followed and is no record: not to a folder, and not to a file", () => {
    withTree(RECORDS, (folder) => {
      expect(recordFiles([`${folder}/jobs/t4`], AGENT, SESSION)).toEqual([]);
      expect(recordFiles([`${folder}/jobs/t3`], AGENT, SESSION)).toEqual([]);
      expect(below(folder, recordFiles([folder], AGENT, SESSION))).not.toContain(
        `linked/t1/${AGENT}/${SESSION}`
      );
    });
  });
});
