// Where these inputs are aimed:
//   - `str(None)` is 'None' and `str(True)` is 'True'; a float prints as its repr ('1e+16',
//     '1.0', 'nan'), an int in full at any size
//   - `splitlines` ends a line at ten characters, U+2028 and U+2029 among them, takes `\r\n` as
//     one end, and adds no empty last line
//   - `encode` refuses half a surrogate pair, where JavaScript's encoder writes U+FFFD
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { args, pyAny, pyScalar, pyStr } from "../harness/arbitraries";
import { parity } from "../harness/suite";
import { pyEncodeUtf8, pySplitLines, pyStr as pyStrOf } from "./text";
import { PyError, type PyValue } from "./values";

const BUILTINS = "builtins";

parity({
  name: "builtins.str.scalar",
  target: { module: BUILTINS, fn: "str" },
  source: null,
  port: ([value]) => pyStrOf(value ?? null),
  inputs: args(pyScalar()),
  examples: [
    [null],
    [true],
    [false],
    [0n],
    [-12n],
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

describe("what the text helpers refuse", () => {
  test("str() of a value Python writes with its repr rules", () => {
    for (const value of [[], new Uint8Array([1])] as PyValue[]) {
      let thrown: unknown = null;
      try {
        pyStrOf(value);
      } catch (error) {
        thrown = error;
      }
      expect(String(thrown)).toContain("not reproduced");
      // An ordinary error: ported code that handles Python exceptions must not catch it.
      expect(thrown).not.toBeInstanceOf(PyError);
    }
  });
});
