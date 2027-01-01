// Where these inputs are aimed:
//   - `str(None)` is 'None' and `str(True)` is 'True'; a float prints as its repr ('1e+16',
//     '1.0', 'nan'), an int in full at any size
//   - `splitlines` ends a line at ten characters, U+2028 and U+2029 among them, takes `\r\n` as
//     one end, and adds no empty last line
//   - `encode` refuses half a surrogate pair, where JavaScript's encoder writes U+FFFD
//   - the text of a file: `\r\n` and a lone `\r` come back as `\n`, a leading U+FEFF stays, and
//     bytes that are no UTF-8 (cut short, overlong, half a surrogate pair) raise
//     UnicodeDecodeError
//   - `strip` removes U+001C to U+001F and U+0085 and keeps U+FEFF; `len` counts code points
//   - `join` takes a str by its characters and a dict by its keys, and refuses any item that is
//     no str, None included, where JavaScript writes "" for null
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import {
  args,
  pyAny,
  pyBytes,
  pyHashable,
  pyNested,
  pyScalar,
  pyStr,
} from "../harness/arbitraries";
import { parity } from "../harness/suite";
import {
  pyEncodeUtf8,
  pyJoin,
  pyLen,
  pyReadText,
  pySplitLines,
  pyStr as pyStrOf,
  pyStrip,
} from "./text";
import { PyDict, PyError, PySet, PyTuple, type PyValue } from "./values";

const BUILTINS = "builtins";

parity({
  name: "builtins.str.any",
  target: { module: BUILTINS, fn: "str" },
  source: null,
  port: ([value]) => pyStrOf(value ?? null),
  inputs: fc.oneof(
    { weight: 2, arbitrary: args(pyScalar()) },
    { weight: 1, arbitrary: args(pyNested({ key: pyHashable(), tuples: true })) }
  ),
  examples: [
    [null],
    [true],
    [false],
    [0n],
    [-12n],
    [["it's", null]],
    [new PyTuple([1n])],
    [new Uint8Array([97])],
    [2n ** 70n],
    [1],
    [1.5],
    [1e16],
    [1e22],
    [1e-7],
    [-0],
    [NaN],
    [-Infinity],
    ["text"],
    ["\ud83d"],
  ],
  mutants: {
    "prints the JavaScript way": ([value]) => String(value),
  },
});

parity({
  name: "str.join",
  target: { module: BUILTINS, fn: "str.join" },
  source: null,
  messages: true,
  port: ([separator, items]) => pyJoin(String(separator), items ?? null),
  inputs: args(
    fc.oneof(fc.constantFrom("; ", ", ", ""), pyStr()),
    fc.oneof(
      { weight: 4, arbitrary: fc.array(pyStr(), { maxLength: 5 }) },
      { weight: 1, arbitrary: pyStr() },
      { weight: 1, arbitrary: fc.array(pyScalar(), { maxLength: 4 }) },
      // The order of a set of several items varies, so joining one is refused.
      { weight: 1, arbitrary: pyAny().filter((it) => !(it instanceof PySet && it.size > 1)) }
    )
  ),
  examples: [
    ["; ", ["a", "b"]],
    ["; ", new PySet(["a"])],
    ["; ", new PySet()],
    ["; ", []],
    ["", ["a", "b"]],
    [", ", "a😀b"],
    [", ", "\ud83d"],
    ["; ", new PyTuple(["x"])],
    ["; ", new PyDict([["k", 1n]])],
    ["; ", ["a", null]],
    ["; ", [1n]],
    ["; ", [["a"]]],
    ["; ", 5n],
    ["; ", 1.5],
    ["; ", true],
    ["; ", null],
    ["; ", new Uint8Array([97])],
  ],
  mutants: {
    "joins the JavaScript way": ([separator, items]) =>
      Array.isArray(items)
        ? items.join(String(separator))
        : pyJoin(String(separator), items ?? null),
    "takes a str apart by UTF-16 units": ([separator, items]) =>
      typeof items === "string"
        ? items.split("").join(String(separator))
        : pyJoin(String(separator), items ?? null),
  },
});

const LINE_ENDS = ["\n", "\r", "\r\n", "\u000b", "\u000c", "\u001c", "\u001d", "\u001e"];
const WIDE_LINE_ENDS = ["\u0085", "\u2028", "\u2029"];
const NO_LINE_ENDS = ["\t", " ", "\u001f", "\u00a0", "\u2027", "\u202a", "\u0084", "\\n"];

/** Text with line ends of every kind between short pieces, and at either end. */
function lined(): fc.Arbitrary<PyValue> {
  const piece = fc.oneof(
    { weight: 4, arbitrary: fc.constantFrom(...LINE_ENDS, ...WIDE_LINE_ENDS) },
    { weight: 1, arbitrary: fc.constantFrom(...NO_LINE_ENDS) },
    { weight: 4, arbitrary: pyStr() },
    { weight: 2, arbitrary: fc.constantFrom('{"a": 1}', "x", "") }
  );
  return fc.array(piece, { maxLength: 8 }).map((pieces) => pieces.join(""));
}

parity({
  name: "str.splitlines",
  target: { module: BUILTINS, fn: "str.splitlines" },
  source: null,
  port: ([text]) => pySplitLines(text ?? null),
  inputs: fc.oneof(
    { weight: 12, arbitrary: args(lined()) },
    { weight: 1, arbitrary: args(pyAny()) }
  ),
  examples: [
    [""],
    ["a"],
    ["a\n"],
    ["\n"],
    ["a\n\nb"],
    ["a\r\nb"],
    ["a\n\rb"],
    ["a\rb\r"],
    ['{"text": "one\u2028two"}\n{"text": "three"}\n'],
    ["a\u2029b\u0085c"],
    ["a\u000bb\u000cc\u001cd\u001de\u001ef"],
    ["a\u001fb\u00a0c\u2027d"],
    [null],
    [5n],
  ],
  mutants: {
    "ends a line at \\n only": ([text]) =>
      typeof text === "string" ? text.split("\n") : pySplitLines(text ?? null),
    "keeps U+2028 inside a line": ([text]) =>
      typeof text === "string" && text.includes("\u2028") ? [text] : pySplitLines(text ?? null),
  },
});

parity({
  name: "str.encode",
  target: { module: BUILTINS, fn: "str.encode" },
  source: null,
  port: ([text]) => pyEncodeUtf8(text ?? null),
  inputs: fc.oneof(
    { weight: 12, arbitrary: args(pyStr()) },
    { weight: 1, arbitrary: args(pyAny()) }
  ),
  examples: [
    [""],
    ["a"],
    ["é"],
    ["日本語"],
    ["😀"],
    ["\u0000"],
    ["\ud83d"],
    ["\ude00"],
    ["a\ud83db"],
    ["\ufeff"],
    [null],
    [5n],
    [new Uint8Array([1])],
  ],
  mutants: {
    "writes U+FFFD for half a surrogate pair": ([text]) =>
      typeof text === "string" ? new TextEncoder().encode(text) : pyEncodeUtf8(text ?? null),
  },
});

const OUTER = [
  " ",
  "\t",
  "\n",
  "\x1c",
  "\x1f",
  "\u0085",
  "\u00a0",
  "\u2028",
  "\u3000",
  "\ufeff",
  "\u200b",
];

parity({
  name: "str.strip",
  target: { module: BUILTINS, fn: "str.strip" },
  source: null,
  port: ([text]) => pyStrip(String(text)),
  inputs: fc.oneof(
    args(pyStr()),
    fc
      .array(fc.constantFrom(...OUTER, "a", "b c"), { maxLength: 6 })
      .map((parts): PyValue[] => [parts.join("")])
  ),
  examples: [
    [""],
    [" \t\n"],
    [" a b "],
    ["\x1ca\x1f"],
    ["\u0085a\u00a0"],
    ["\ufeffa\ufeff"],
    ["\u200ba "],
    ["a\n\nb"],
  ],
  mutants: {
    "trims the JavaScript way": ([text]) => String(text).trim(),
    "strips the start only": ([text]) => pyStrip(`${String(text)}|`).replace(/[|]$/, ""),
  },
});

parity({
  name: "builtins.len.str",
  target: { module: BUILTINS, fn: "len" },
  source: null,
  port: ([text]) => BigInt(pyLen(String(text))),
  inputs: args(pyStr()),
  examples: [[""], ["abc"], ["😀"], ["👨\u200d👩"], ["\ud83d"], ["e\u0301"]],
  mutants: {
    "counts UTF-16 units": ([text]) => BigInt(String(text).length),
  },
});

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

const BOM = [0xef, 0xbb, 0xbf];

/** What a small file holds: lines with ends of every kind as UTF-8, or bytes that are no text. */
function fileBytes(): fc.Arbitrary<PyValue> {
  const text = lined().map((value) => utf8(typeof value === "string" ? value : ""));
  return fc.oneof<{ weight: number; arbitrary: fc.Arbitrary<PyValue> }[]>(
    { weight: 6, arbitrary: text },
    // A file that starts with U+FEFF, as some editors write one.
    { weight: 1, arbitrary: text.map((rest): PyValue => Uint8Array.from([...BOM, ...rest])) },
    { weight: 2, arbitrary: pyBytes() },
    {
      weight: 1,
      arbitrary: fc
        .tuple(text, pyBytes())
        .map(([start, rest]): PyValue => Uint8Array.from([...start, ...rest])),
    }
  );
}

// The same check twice: `read_text` reads a real file, and `text_of` decodes the same bytes
// without one, which is how a trial record is read (parity/accounting_adapter.py). Both have to
// agree with one port, so they agree with each other on these inputs.
for (const [name, fn] of [
  ["pathlib.read_text", "read_text"],
  ["io.text_of", "text_of"],
] as const) {
  parity({
    name,
    target: { module: "parity.expressions", fn },
    source: "parity/expressions.py",
    port: ([data]) => pyReadText(data ?? null),
    inputs: args(fileBytes()),
    examples: [
      [new Uint8Array()],
      [utf8("a\r\nb\rc\n")],
      [utf8("\r\r\n\n\r")],
      [utf8("a\r")],
      [utf8("\ufeffa")],
      [utf8("a\u0085b\u2028c\u2029d\u000be")],
      [utf8("a\u0000b")],
      [utf8("é日本😀")],
      [new Uint8Array([0xff])],
      [new Uint8Array([0x61, 0xc3])],
      [new Uint8Array([0xc0, 0x80])],
      [new Uint8Array([0xed, 0xa0, 0x80])],
      [new Uint8Array([0xf4, 0x90, 0x80, 0x80])],
      [new Uint8Array([0x80, 0x0d, 0x0a])],
    ],
    mutants: {
      "leaves \\r\\n and \\r as they are": ([data]) => {
        const text = pyReadText(data ?? null);
        if (!(data instanceof Uint8Array)) return text;
        return new TextDecoder("utf-8", { ignoreBOM: true }).decode(data);
      },
      "drops a leading U+FEFF": ([data]) => pyReadText(data ?? null).replace(/^\ufeff/, ""),
    },
  });
}

describe("what the text helpers refuse", () => {
  test("joining a set of several items, with an ordinary error", () => {
    let thrown: unknown = null;
    try {
      pyJoin("; ", new PySet(["a", "b"]));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).not.toBeInstanceOf(PyError);
  });

  test("str() of a set of several items, with an ordinary error", () => {
    let thrown: unknown = null;
    try {
      pyStrOf([new PySet([1n, 2n])]);
    } catch (error) {
      thrown = error;
    }
    expect(String(thrown)).toContain("not reproduced");
    // Ported code that handles Python exceptions must not catch it.
    expect(thrown).not.toBeInstanceOf(PyError);
  });
});
