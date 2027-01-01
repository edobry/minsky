// Where these inputs are aimed:
//   - `1.0` is a float and `1` an int; an int has no upper limit
//   - a table keeps its keys in the order of the text, keys that are numbers included
//   - TOML 1.1 is not read: `\e`, `\x41`, a newline or a last comma in an inline table
//   - a line that ends in a backslash inside `"""` joins the next one, also when that starts
//     with `#`; text after a value or after a quoted key; an array without a comma or an end
//   - a table defined twice, a key inside a value, dotted keys and headers in every order, arrays
//     of tables, and the four kinds of str with quotes at their ends
//   - the place an error message names, counted in characters
// A document with a date or a time is refused by the port and left out here. Nothing else is:
// any other error of the port fails the comparison.
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { compareCase } from "../harness/differential";
import { sharedOracle } from "../harness/oracle";
import { suiteTest, taskFiles } from "../harness/pinned-suite";
import { parity } from "../harness/suite";
import { encodeWire } from "../harness/wire";
import { pyTomlLoads } from "./toml";
import { PyDict, PyError, type PyValue } from "./values";

const TARGET = { module: "tomllib", fn: "loads" };

const KEYS = [
  "a",
  "b",
  "c",
  "a.b",
  "b . c",
  '"q k"',
  "'l'",
  "2",
  "a-b",
  "é",
  '""',
  "a.b.c",
  "__proto__",
];
const NUMBERS = [
  ...["1", "+1", "-0", "0", "01", "1_0", "1__0", "_1", "0x1F", "0xG", "0o7", "0b1", "0b2"],
  ...["9007199254740993", "99999999999999999999999", "1.0", "1.", "1.5e3", "1e5_0", "1e", "-0.0"],
  ...["inf", "-nan", "+inf", "true", "false", "True", "nope", "", "1 2"],
];
const STRINGS = [
  ...['"s"', "'l'", '""', "''", String.raw`"\n\t\u00e9\\"`, String.raw`"\e"`, String.raw`"\x41"`],
  ...[String.raw`"\ud800"`, String.raw`"\U0010FFFF"`, String.raw`"\U00110000"`, String.raw`"\q"`],
  ...['"""a\nb"""', "'''\nx\ny'''", '"""a \\\n   b"""', '""""q""""', '"""""q"""""', "''''q''''"],
  ...[
    '"""\\\n#c\nd"""',
    '"""a \\\n  # c\nd"""',
    '"\t"',
    '"\u0001"',
    '"unfinished',
    String.raw`'\e'`,
    '"#"',
    '"]}"',
    String.raw`"""\e"""`,
  ],
];

function value(): fc.Arbitrary<string> {
  const list = (
    item: fc.Arbitrary<string>,
    open: string,
    close: string,
    seps: string[],
    ends: string[]
  ) =>
    fc
      .tuple(
        fc.array(item, { maxLength: 3 }),
        fc.constantFrom(...seps),
        fc.constantFrom(...ends),
        fc.constantFrom("", " ", "\n")
      )
      .map(([items, sep, end, start]) => `${open}${start}${items.join(sep)}${end}${close}`);
  return fc.letrec<{ value: string }>((tie) => ({
    value: fc.oneof(
      { maxDepth: 2 },
      fc.constantFrom(...NUMBERS, ...STRINGS),
      list(tie("value"), "[", "]", [",", ", ", ",\n", ",#c\n"], ["", ",", ",\n", "\n"]),
      list(
        fc.tuple(fc.constantFrom(...KEYS), tie("value")).map(([key, item]) => `${key}=${item}`),
        "{",
        "}",
        [",", ", ", ", ", ",\n"],
        ["", "", "", ",", "\n", " #c\n"]
      )
    ),
  })).value;
}

function line(): fc.Arbitrary<string> {
  const key = fc.constantFrom(...KEYS);
  const after = fc.constantFrom("", "", "", " # c", " ", " x", "\t");
  return fc.oneof(
    {
      weight: 6,
      arbitrary: fc
        .tuple(key, fc.constantFrom("=", " = ", "= ", " = ", "\n=", " "), value(), after)
        .map((parts) => parts.join("")),
    },
    {
      weight: 3,
      arbitrary: fc
        .tuple(
          fc.constantFrom("[", "[[", "[", "[[", "[ "),
          key,
          fc.constantFrom("]", "]]", " ]", "] ]"),
          after
        )
        .map((parts) => parts.join("")),
    },
    { weight: 1, arbitrary: fc.constantFrom("", "# c", "#\u0001", "  ", "\t", "# [[a]", "\ufeff") }
  );
}

function port([text]: PyValue[]): PyValue {
  return pyTomlLoads(String(text));
}

function refused(text: PyValue): boolean {
  try {
    pyTomlLoads(String(text));
    return false;
  } catch (error) {
    if (error instanceof PyError) return false;
    if (String(error).includes("not reproduced")) return true;
    throw error;
  }
}

function document(): fc.Arbitrary<PyValue> {
  return fc
    .array(fc.tuple(line(), fc.constantFrom("\n", "\n", "\n", "\n", "\r\n", "\r", "")), {
      minLength: 1,
      maxLength: 4,
    })
    .map((lines): PyValue => lines.map((parts) => parts.join("")).join(""))
    .filter((text) => !refused(text));
}

const GOOD_KEYS = ["a", "b", "zz", "10", "9", "é-1", "__proto__", "constructor", "a b"];
const GOOD_VALUES = [
  ...["1", "0", "-7", "9007199254740993", "99999999999999999999999", "0xff", "1.0", "-0.0"],
  ...["1e3", "inf", "true", "[]", "{}", "[1, 2.0]", "{10 = 1, a = 2, 9 = 9007199254740993}"],
  ...['"x # y"', "'\\e'", '"\\t\\u00e9"', '"""\na\n"""', '"""a \\\n  # b\n c"""', "'''it''s'''"],
];

/** A document Python reads: tables with a few keys each, no name used twice. */
function valid(): fc.Arbitrary<PyValue> {
  const keyed = (max: number) =>
    fc
      .uniqueArray(fc.constantFrom(...GOOD_KEYS), { maxLength: max })
      .chain((keys) =>
        fc.tuple(
          ...keys.map((key) => fc.constantFrom(...GOOD_VALUES).map((it) => `"${key}" = ${it}`))
        )
      )
      .map((lines) => lines.join("\n"));
  return fc
    .tuple(keyed(3), keyed(3), keyed(3), fc.constantFrom("\n", "\r\n"))
    .map(([top, first, second, end]) =>
      `${top}\n[t.one]\n${first}\n[[t.two]]\n${second}\n[[t.two]]\n`.replaceAll("\n", end)
    );
}

/** Headers and dotted keys over three names, in every order. */
function headers(): fc.Arbitrary<PyValue> {
  const names = fc.array(fc.constantFrom("a", "b", "c"), { minLength: 1, maxLength: 3 });
  const key = names.map((parts) => parts.join("."));
  return fc
    .array(
      fc.oneof(
        key.map((name) => `[${name}]`),
        key.map((name) => `[[${name}]]`),
        fc
          .tuple(key, fc.constantFrom("1", "{}", "[]", "{a.b = 1}", "[{a = 1}]"))
          .map(([name, held]) => `${name} = ${held}`)
      ),
      { maxLength: 6 }
    )
    .map((lines) => lines.join("\n"));
}

const TASK = `schema_version = "1.4"
artifacts = []

[task]
name = "suite/instance_a__b-0123456789"
tags = [ "debugging", "x",]

[verifier]
timeout_sec = 3000.0

[verifier.env]

[environment]
docker_image = "registry/image:instance_a__b-0123456789"
cpus = 1
memory_mb = 4096
`;

/** `held` inside that many arrays. */
function nestedArrays(levels: number, held: string): string {
  return `a = ${"[".repeat(levels)}${held}${"]".repeat(levels)}`;
}

/** An int inside that many inline tables. */
function nestedTables(levels: number): string {
  return `a = ${"{b = ".repeat(levels)}1${"}".repeat(levels)}`;
}

/** The table with the keys that are numbers first, as a JavaScript object has them. */
function numbersFirst(value: PyValue): PyValue {
  if (Array.isArray(value)) return value.map(numbersFirst);
  if (!(value instanceof PyDict)) return value;
  const rank = (key: PyValue) => (/^[0-9]+$/.test(String(key)) ? 0 : 1);
  const entries = value
    .entries()
    .map(([key, item]): [PyValue, PyValue] => [key, numbersFirst(item)]);
  return new PyDict(entries.sort(([a], [b]) => rank(a) - rank(b)));
}

parity({
  name: "tomllib.loads",
  target: TARGET,
  source: null,
  port,
  inputs: fc.oneof(document(), headers(), valid()).map((text) => [text]),
  recorded: 250,
  live: 4000,
  messages: true,
  examples: [
    [""],
    [TASK],
    [TASK.replaceAll("\n", "\r\n")],
    ["a = 1.0\nb = 9007199254740993\nc = 1\nd = 99999999999999999999999\ne = -0.0\nf = 1e5\n"],
    ["a = [1, 2.0, [], {b = 1, c.d = 2}]"],
    ["[[a]]\nb = 1\n[[a]]\nb = 2\n[a.c]\nd = 3\n"],
    ["b = 1\na = 2\n[c]\nz = 1\ny = 2\n[b2]\n"],
    ["b = 1\n10 = 2\n9 = {z = 1, 0 = 2}\n"],
    ["[a.b.c]\n[a]\nb.d = 1\n"],
    ['a = """\nx\r\ny"""\n'],
    ['a = """\\\n#!/bin/bash\necho"""\n'],
    ['a = """x \\\n\n  # y\n  z"""\n'],
    ["a = '''\\e'''\nb = '\\x'\n"],
    ['a = "# no comment ]] }"  # \\e\n'],
    ["a = [\n  1, # one\n  2,\n]\n"],
    ["a = {b = [\n1,\n]}\n"],
    ["__proto__ = 1\nconstructor = 2\n"],
    ['a = 0x1F\nb = 0o17\nc = 0b1_1\nd = +1_000\n"é" = inf\nf = -nan'],
    // Later TOML, and text that is no TOML.
    [String.raw`a = "\e"`],
    [String.raw`a = "\x41"`],
    [String.raw`a = "\ud800"`],
    [String.raw`a = "\U0000DFFF"`],
    [String.raw`a = "\u12"`],
    ["a = {b = 1,}"],
    ["a = {\nb = 1}"],
    ["a = {b = 1 # c\n}"],
    ["[[a]\n"],
    ["a = 1\r"],
    ["a = 1 # c\r"],
    ["x = 1\na = 1 # \u0001"],
    ["a = 1,"],
    ["a = 1\u00a0"],
    ["a = [1 # c\n 2]"],
    ["a = [1 # c"],
    ["a = {b = 1 # c"],
    ['"a=b" junk = 1'],
    ['["a]b" junk]'],
    ["a = 1\na = 2\n"],
    ["a = {b = 1, b = 2}"],
    ["a = {b = {c = 1}, b.d = 2}"],
    ["[a]\n[a]\n"],
    ["a = 1\n[a.b]\n"],
    ["a = []\n[[a]]\n"],
    ["[[b.a.c]]\n[b]\na.b = 1\n[b.a]\n"],
    ["[a]\nb = 1\n[c]\na.b = 1\n[a.d]\n"],
    ["a = 01"],
    // The deepest the port reads. Python reads both.
    [nestedArrays(300, "1")],
    [nestedTables(300)],
    ["a = "],
    ["a"],
    ["= 1"],
    ["日本 = 1"],
    ['a = "x\ny"'],
    ['"😀" = 1 x'],
    ["a = 1979-02-30"],
    ["a = 0000-01-01"],
    [`a = ${"9".repeat(4301)}`],
    [`${"a.".repeat(1000)}a = 1`],
  ],
  mutants: {
    "reads the escapes of the later TOML": ([text]) =>
      port([String(text).replaceAll("\\e", "\\u001b")]),
    "takes a line that starts with # for a comment inside a str": ([text]) =>
      port([String(text).replaceAll(/\\\n\s*#[^\n]*\n/g, "\\\n")]),
    "puts keys that are numbers first": (values) => numbersFirst(port(values)),
    "lets a comma follow a value": ([text]) => port([String(text).replaceAll(/,(\n|$)/g, "$1")]),
    "gives an int for a float without a fraction": ([text]) => {
      const whole = (it: PyValue): PyValue => {
        if (typeof it === "number" && Number.isInteger(it)) return BigInt(it);
        if (Array.isArray(it)) return it.map(whole);
        return it instanceof PyDict ? new PyDict(it.entries().map(([k, v]) => [k, whole(v)])) : it;
      };
      return whole(pyTomlLoads(String(text)));
    },
    "loses the last digits of a large int": ([text]) => {
      const table = pyTomlLoads(String(text));
      return new PyDict(
        table.entries().map(([k, v]) => [k, typeof v === "bigint" ? BigInt(Number(v)) : v])
      );
    },
  },
});

describe("what pyTomlLoads refuses", () => {
  test("a date or a time", () => {
    for (const text of ["a = 1979-05-27", "a = [07:32:00]", "a = 1979-05-27T07:32:00Z"]) {
      expect(() => pyTomlLoads(text)).toThrow(/not reproduced/);
    }
  });

  test("a value inside more than 300 arrays and inline tables, whatever the value is", () => {
    for (const held of ["", "1", "'s'"]) {
      expect(pyTomlLoads(nestedArrays(300, held)).size).toBe(1);
      expect(() => pyTomlLoads(nestedArrays(301, held))).toThrow(/not reproduced/);
    }
    expect(pyTomlLoads(nestedTables(300)).size).toBe(1);
    expect(() => pyTomlLoads(nestedTables(301))).toThrow(/not reproduced/);
  });
});

suiteTest("every task.toml of the pinned suite reads the same in Python and here", async () => {
  const oracle = await sharedOracle();
  const files = taskFiles("task.toml");
  const differing: string[] = [];
  for (const { task, text } of files) {
    const args = [encodeWire(text)];
    const python = await oracle.callWire(TARGET, args);
    const difference = compareCase(python, port, args, {});
    if (difference !== null || !python.outcome.ok) differing.push(task);
  }
  process.stderr.write(`task files read: ${files.length}, ${differing.length} differing\n`);
  expect(files.length).toBeGreaterThan(0);
  expect(differing).toEqual([]);
});
