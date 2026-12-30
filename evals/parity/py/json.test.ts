// Where these inputs are aimed, for `json.dumps`:
//   - `1` and `1.0` are different texts, and a float prints as Python's repr (`1e-07`, `1e+16`)
//   - keys are sorted as values, before any becomes text: 9 before 10, "10" before "9"
//   - str keys are sorted by code point, which puts U+FFFF before an emoji; UTF-16 does not
//   - keys that are no str are written as text: `true`, `null`, `1`, `1.5`
//   - a dictionary whose keys cannot be ordered, bytes and sets raise TypeError
//   - everything outside printable ASCII is `\uXXXX`, two escapes for a character past U+FFFF
//   - `indent` drops the space after the comma; an empty list or dictionary stays `[]` or `{}`
//   - NaN and the infinities are written as `NaN`, `Infinity`, `-Infinity`, or refused
// and for `json.loads`:
//   - an int stays an int of any size, a fraction or exponent makes a float, `-0` is the int 0
//   - `NaN`, `Infinity` and `-Infinity` are accepted
//   - a repeated key keeps its first place and takes the last value
//   - `\ud83d\ude00` is one character, half a pair stays half a pair
//   - malformed text fails with the message and position Python gives
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { args, pyBytes, pyFloat, pyInt, pyNested, pyScalar, pyStr } from "../harness/arbitraries";
import type { Port } from "../harness/differential";
import { parity } from "../harness/suite";
import { type DumpsOptions, pyJsonDumps } from "./json-dumps";
import { pyJsonLoads } from "./json-loads";
import { PyDict, PyError, PySet, PyTuple, type PyValue } from "./values";

const JSON_MODULE = "json";

/** The options a set of Python keyword arguments stands for, so a suite names them once. */
function optionsOf(kwargs: Record<string, PyValue>): DumpsOptions {
  const { sort_keys, ensure_ascii, indent, separators, allow_nan } = kwargs;
  const pair = separators instanceof PyTuple ? separators.items : null;
  return {
    sortKeys: sort_keys === true,
    ensureAscii: ensure_ascii !== false,
    indent: typeof indent === "bigint" || typeof indent === "string" ? indent : null,
    separators: pair ? [String(pair[0]), String(pair[1])] : null,
    allowNan: allow_nan !== false,
  };
}

const dumps: Port = ([value], kwargs) => pyJsonDumps(value ?? null, optionsOf(kwargs));

function notNan(value: PyValue): boolean {
  return !(typeof value === "number" && Number.isNaN(value));
}

/** Rebuilds a value with every dictionary, list and tuple passed through `change`. */
function rebuild(value: PyValue, change: (node: PyValue) => PyValue): PyValue {
  if (value instanceof PyDict) {
    return change(new PyDict(value.entries().map(([key, item]) => [key, rebuild(item, change)])));
  }
  if (value instanceof PyTuple) {
    return change(new PyTuple(value.items.map((item) => rebuild(item, change))));
  }
  if (Array.isArray(value)) return change(value.map((item) => rebuild(item, change)));
  return change(value);
}

/**
 * What code hands to `json.dumps`: mostly what `json.loads` returned, sometimes a dictionary
 * with numbers for keys, rarely one whose keys cannot be ordered or a value JSON has no form for.
 */
function dumpable(): fc.Arbitrary<PyValue> {
  const numberKey = fc.oneof<fc.Arbitrary<PyValue>[]>(
    pyInt(),
    pyFloat().filter(notNan),
    fc.boolean()
  );
  const oddKey = fc.oneof<fc.Arbitrary<PyValue>[]>(
    fc.constant(null),
    pyBytes(),
    fc.array(pyInt(), { maxLength: 2 }).map((items): PyValue => new PyTuple(items))
  );
  const leaf = fc.oneof(
    { weight: 12, arbitrary: pyScalar() },
    { weight: 1, arbitrary: pyBytes() },
    { weight: 1, arbitrary: fc.constant<PyValue>(new PySet([1n])) }
  );
  return fc.letrec<{ value: PyValue }>((tie) => {
    const items = fc.array(tie("value"), { maxLength: 4 });
    const dictOf = (key: fc.Arbitrary<PyValue>) =>
      fc.array(fc.tuple(key, tie("value")), { maxLength: 4 }).map((e): PyValue => new PyDict(e));
    return {
      value: fc.oneof(
        { maxDepth: 3 },
        { weight: 5, arbitrary: leaf },
        { weight: 2, arbitrary: items },
        { weight: 1, arbitrary: items.map((list): PyValue => new PyTuple(list)) },
        { weight: 5, arbitrary: dictOf(pyStr()) },
        { weight: 2, arbitrary: dictOf(numberKey) },
        { weight: 1, arbitrary: dictOf(fc.oneof(pyStr(), numberKey, oddKey)) }
      ),
    };
  }).value;
}

const DUMP_EXAMPLES: PyValue[][] = [
  [
    new PyDict([
      ["b", 1n],
      ["a", 1],
      ["c", [true, null, "é"]],
    ]),
  ],
  [
    new PyDict([
      [10n, "ten"],
      [9n, "nine"],
      [9.5, "between"],
      [true, "one"],
    ]),
  ],
  [
    new PyDict([
      ["10", "ten"],
      ["9", "nine"],
    ]),
  ],
  [
    new PyDict([
      ["\uffff", 1n],
      ["😀", 2n],
      ["\ud83d", 3n],
      ["z", 4n],
    ]),
  ],
  [
    new PyDict([
      ["a", 1n],
      [1n, "a"],
    ]),
  ],
  [new PyDict([[null, 1n]])],
  [
    new PyDict([
      [null, 1n],
      ["a", 2n],
    ]),
  ],
  [new PyDict([[new PyTuple([1n]), 1n]])],
  [
    new PyDict([
      [1.5, 1n],
      [-0, 2n],
      [1e22, 3n],
      [Infinity, 4n],
    ]),
  ],
  [[1n, 1, 1e-7, 1e16, 1e22, 0.1, -0, 5e-324, 2n ** 70n]],
  [[NaN, Infinity, -Infinity]],
  [["\u0000\u001f\u007f\u0080\u2028", '"\\/\b\f\n\r\t', "😀", "\ud83d", "\ude00"]],
  [new PyTuple([new PyTuple([]), [], new PyDict(), [[]], [new PyDict()]])],
  [new PyDict([["a", new PyDict([["b", [1n, new PyDict([["c", []]])]]])]])],
  [new Uint8Array([1])],
  [new PySet([1n])],
  [[1n, new Uint8Array([1])]],
  ["plain"],
  [null],
];

/** A dictionary's keys turned into text before sorting, which is not what Python does. */
function keysAsText(value: PyValue): PyValue {
  return rebuild(value, (node) => {
    if (!(node instanceof PyDict)) return node;
    return new PyDict(
      node.entries().map(([key, item]) => [typeof key === "bigint" ? key.toString() : key, item])
    );
  });
}

/** Every float that is a whole number turned into an int, as `JSON.stringify` would print it. */
function wholeFloatsAsInts(value: PyValue): PyValue {
  return rebuild(value, (node) =>
    typeof node === "number" && Number.isInteger(node) && Math.abs(node) < 1e15
      ? BigInt(node)
      : node
  );
}

// Without `sort_keys` the message of every error is Python's own and is compared. With it, the
// message for keys that cannot be ordered depends on the pair Python's sort compares first.
interface DumpsDialect {
  name: string;
  kwargs: Record<string, PyValue>;
  messages?: boolean;
  mutants: Record<string, Port>;
}

const DIALECTS: DumpsDialect[] = [
  {
    name: "default",
    kwargs: {},
    messages: true,
    mutants: {
      "writes a whole float without its .0": ([value], kwargs) =>
        pyJsonDumps(wholeFloatsAsInts(value ?? null), optionsOf(kwargs)),
      "leaves text outside ASCII as it is": ([value], kwargs) =>
        pyJsonDumps(value ?? null, { ...optionsOf(kwargs), ensureAscii: false }),
    },
  },
  {
    name: "sorted",
    kwargs: { sort_keys: true },
    mutants: {
      "sorts keys after turning them into text": ([value], kwargs) =>
        pyJsonDumps(keysAsText(value ?? null), optionsOf(kwargs)),
      "keeps the order the keys were added in": ([value], kwargs) =>
        pyJsonDumps(value ?? null, { ...optionsOf(kwargs), sortKeys: false }),
    },
  },
  {
    name: "compact-sorted",
    kwargs: { sort_keys: true, separators: new PyTuple([",", ":"]) },
    mutants: {
      "keeps the spaces after comma and colon": ([value], kwargs) =>
        pyJsonDumps(value ?? null, { ...optionsOf(kwargs), separators: null }),
    },
  },
  {
    name: "sorted-unicode",
    kwargs: { sort_keys: true, ensure_ascii: false },
    mutants: {
      "escapes everything outside ASCII": ([value], kwargs) =>
        pyJsonDumps(value ?? null, { ...optionsOf(kwargs), ensureAscii: true }),
    },
  },
  {
    name: "indent",
    kwargs: { indent: 2n },
    messages: true,
    mutants: {
      "keeps the space after the comma": ([value], kwargs) =>
        pyJsonDumps(value ?? null, { ...optionsOf(kwargs), separators: [", ", ": "] }),
    },
  },
  {
    name: "strict-numbers",
    kwargs: { allow_nan: false, indent: "\t", sort_keys: true },
    mutants: {
      "writes NaN and the infinities": ([value], kwargs) =>
        pyJsonDumps(value ?? null, { ...optionsOf(kwargs), allowNan: true }),
    },
  },
];

for (const dialect of DIALECTS) {
  parity({
    name: `json.dumps.${dialect.name}`,
    target: { module: JSON_MODULE, fn: "dumps" },
    source: null,
    port: dumps,
    kwargs: dialect.kwargs,
    inputs: args(dumpable()),
    examples: DUMP_EXAMPLES,
    recorded: 120,
    messages: dialect.messages,
    mutants: dialect.mutants,
  });
}

const LOAD_EXAMPLES: string[] = [
  "",
  " ",
  "null",
  " true\n",
  "false",
  "nul",
  "NaN",
  "[NaN, Infinity, -Infinity]",
  "-Infinit",
  "Infinity1",
  "0",
  "-0",
  "-0.0",
  "1.0",
  "1e5",
  "1E+5",
  "1e-7",
  "1e400",
  "-",
  "-a",
  "01",
  "1.",
  "1.e5",
  ".5",
  "1e",
  "1e+",
  "+1",
  "9007199254740993",
  "123456789012345678901234567890",
  "0.1e1",
  "[1,2",
  "[1,]",
  "[,1]",
  "[1 2]",
  "[",
  "]",
  "{",
  "}",
  "{}",
  "{ }",
  "[ ]",
  '{"a":1,}',
  '{"a"}',
  '{"a":}',
  '{"a" 1}',
  "{a:1}",
  "{'a':1}",
  '{"a":1 "b":2}',
  '{"a":1,"b":2,"a":3}',
  '{"10":1,"9":2,"1":3}',
  '{"a":{"b":[1,{"c":null}]}}',
  '"',
  '"a',
  '"a\\',
  '"\\x"',
  '"\\u12"',
  '"\\u12g4"',
  '"\\u0041"',
  '"\\ud83d\\ude00"',
  '"\\ud83d"',
  '"\\ude00\\ud83d"',
  '"\\ud83d\\u0041"',
  '"\\ud83d\\uzzzz"',
  '"\\ud83d\\ude0"',
  '"a\nb"',
  '"a\tb"',
  '"\u007f\u2028é😀"',
  '"\\"\\\\\\/\\b\\f\\n\\r\\t"',
  "\ufeff1",
  "1 2",
  "1\u00a0",
  "[1]\n\n x",
  '"é😀"\n  x',
  "\n\n  [1,\n 2,,]",
  "tru",
  "truex",
  "[1,\n2,\n3",
];

const NOISE = '{}[],:"\\ \n\t0123456789.-+eEaNIntfu'.split("");

/** JSON text: well-formed in several layouts, and the same text with one character damaged. */
function jsonText(): fc.Arbitrary<string> {
  const layouts: DumpsOptions[] = [
    {},
    { separators: [",", ":"] },
    { indent: 1n },
    { ensureAscii: false },
  ];
  // Only values JSON has a text for: scalars, lists, and dictionaries with str keys.
  const wellFormed = fc
    .tuple(pyNested(), fc.constantFrom(...layouts))
    .map(([value, layout]) => pyJsonDumps(value, layout));
  const damaged = fc
    .tuple(
      wellFormed,
      fc.nat(),
      fc.constantFrom("drop", "insert", "replace"),
      fc.constantFrom(...NOISE)
    )
    .map(([text, seed, how, noise]) => {
      const at = text.length === 0 ? 0 : seed % (text.length + 1);
      // Cutting between the halves of a character past U+FFFF is wanted here: it leaves half a
      // pair in the text, which Python accepts inside a string.
      // eslint-disable-next-line custom/no-unsafe-string-truncation
      const head = text.slice(0, at);
      if (how === "drop") return head + text.slice(at + 1);
      if (how === "insert") return head + noise + text.slice(at);
      return head + noise + text.slice(at + 1);
    });
  return fc.oneof(
    { weight: 4, arbitrary: wellFormed },
    { weight: 5, arbitrary: damaged },
    { weight: 2, arbitrary: fc.constantFrom(...LOAD_EXAMPLES) },
    { weight: 1, arbitrary: pyStr() }
  );
}

/** What `JSON.parse` gives, in the value model: every number a float. */
function fromStandardParse(value: unknown): PyValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") return value;
  if (Array.isArray(value)) return value.map(fromStandardParse);
  return new PyDict(
    Object.entries(value as Record<string, unknown>).map(([key, item]) => [
      key,
      fromStandardParse(item),
    ])
  );
}

parity({
  name: "json.loads",
  target: { module: JSON_MODULE, fn: "loads" },
  source: null,
  port: ([text]) => pyJsonLoads(text ?? null),
  inputs: fc.oneof(
    { weight: 30, arbitrary: args(jsonText()) },
    { weight: 1, arbitrary: args(fc.constantFrom<PyValue>(null, 5n, 1.5, true, [])) }
  ),
  examples: LOAD_EXAMPLES.map((text) => [text]),
  recorded: 150,
  messages: true,
  mutants: {
    "uses the standard parser": ([text]) => {
      if (typeof text !== "string") return pyJsonLoads(text ?? null);
      try {
        return fromStandardParse(JSON.parse(text));
      } catch {
        throw new PyError("JSONDecodeError");
      }
    },
    "reads a whole number with a fraction as an int": ([text]) => {
      const value = pyJsonLoads(text ?? null);
      return typeof value === "number" && Number.isInteger(value) ? BigInt(value) : value;
    },
  },
});

function nested(levels: number): PyValue {
  let value: PyValue = [];
  for (let level = 0; level < levels; level += 1) value = [value];
  return value;
}

describe("what the JSON helpers refuse", () => {
  test("the writer reproduces 400 levels and refuses 600, where Python raises RecursionError", () => {
    expect(pyJsonDumps(nested(400))).toBe(`${"[".repeat(401)}${"]".repeat(401)}`);
    let thrown: unknown = null;
    try {
      pyJsonDumps(nested(600));
    } catch (error) {
      thrown = error;
    }
    expect(String(thrown)).toContain("not reproduced");
    // An ordinary error: ported code that handles Python exceptions must not catch it.
    expect(thrown).not.toBeInstanceOf(PyError);
  });

  test("the reader refuses the same depth", () => {
    let thrown: unknown = null;
    try {
      pyJsonLoads(`${"[".repeat(601)}${"]".repeat(601)}`);
    } catch (error) {
      thrown = error;
    }
    expect(String(thrown)).toContain("not reproduced");
    expect(thrown).not.toBeInstanceOf(PyError);
  });
});

describe("the depth the JSON helpers go to", () => {
  test("500 lists or dicts inside each other are read and written, whatever the last one holds", () => {
    for (const held of ["", "1", '"s"', "null"]) {
      const lists = (levels: number) => `${"[".repeat(levels)}${held}${"]".repeat(levels)}`;
      expect(pyJsonDumps(pyJsonLoads(lists(500)))).toBe(lists(500));
      expect(() => pyJsonLoads(lists(501))).toThrow(/not reproduced/);
      expect(() => pyJsonDumps([pyJsonLoads(lists(500))])).toThrow(/not reproduced/);
    }
    const dicts = (levels: number) => `${'{"a": '.repeat(levels)}1${"}".repeat(levels)}`;
    expect(pyJsonDumps(pyJsonLoads(dicts(500)))).toBe(dicts(500));
    expect(() => pyJsonLoads(dicts(501))).toThrow(/not reproduced/);
  });
});
