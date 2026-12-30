// Where these inputs are aimed:
//   - single quotes, unless the text holds one and no double quote
//   - a character Python cannot print is escaped: `\x`, `\u` or `\U` by its size, half a
//     surrogate pair and characters Unicode added after 15.1 among them; a space other than
//     U+0020 is one of these
//   - `(1,)` and `()`; `1.0`, `inf` and `nan`; bytes with their own rules
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { args, pyBytes, pyHashable, pyNested, pyScalar, pyStr } from "../harness/arbitraries";
import { parity } from "../harness/suite";
import { pyRepr } from "./repr";
import { PyDict, PySet, PyTuple, type PyValue } from "./values";

const NOTABLE = [
  "'",
  '"',
  "\\",
  "\n",
  "\x7f",
  "\u00a0",
  "\u00ad",
  "\u200b",
  "\ue000",
  "\u088f",
  "é",
  "😀",
];

function value(): fc.Arbitrary<PyValue> {
  const quoted = fc
    .array(fc.constantFrom(...NOTABLE, "a"), { maxLength: 5 })
    .map((it) => it.join(""));
  const one = pyHashable().map((item): PyValue => new PySet([item]));
  return pyNested({
    leaf: fc.oneof<fc.Arbitrary<PyValue>[]>(pyScalar(), quoted, pyBytes(), one),
    key: pyHashable(),
    tuples: true,
  });
}

parity({
  name: "builtins.repr",
  target: { module: "builtins", fn: "repr" },
  source: null,
  port: ([it]) => pyRepr(it ?? null),
  inputs: fc.oneof(args(value()), args(pyStr())),
  recorded: 150,
  examples: [
    ["it's"],
    ['say "it\'s"'],
    ['"'],
    ["a\\b\t\n\r\x00\x1f\x7f"],
    ["\u0085\u00a0\u00ad\u200b\u2028\ufeff\ue000\uffff"],
    ["é日本😀\u{e0001}\u{10ffff}"],
    ["\ud83d"],
    // Added to Unicode in 16.0 and 17.0: letters to JavaScript, unknown to Python 3.13.
    ["\u088f\u1c89\u{105c0}"],
    [new Uint8Array([0, 9, 10, 13, 32, 39, 92, 126, 127, 255])],
    [new Uint8Array([39, 34])],
    [[]],
    [["lib", "it's", null, true, 1n, 1, -0, NaN, Infinity, 1e16]],
    [new PyTuple()],
    [new PyTuple([1n])],
    [new PyTuple([1n, [new PyTuple([])]])],
    [new PyDict()],
    [
      new PyDict([
        ["a", [1n]],
        [new PyTuple([1n]), new PyDict([[null, "b"]])],
      ]),
    ],
    [new PySet()],
    [new PySet([], true)],
    [new PySet(["a"])],
    [new PySet([1n], true)],
  ],
  mutants: {
    "always writes single quotes": ([it]) =>
      typeof it === "string" && it.includes("'") && !it.includes('"')
        ? `'${pyRepr(it).slice(1, -1).replaceAll("'", "\\'")}'`
        : pyRepr(it ?? null),
    "escapes only what JSON escapes": ([it]) =>
      typeof it === "string" ? `'${JSON.stringify(it).slice(1, -1)}'` : pyRepr(it ?? null),
    "writes every character JavaScript can print": ([it]) =>
      typeof it === "string" && /^[^\p{C}\p{Z}'\\]+$/u.test(it) ? `'${it}'` : pyRepr(it ?? null),
    "writes a tuple of one item without a comma": ([it]) =>
      it instanceof PyTuple && it.items.length === 1
        ? pyRepr(it).replace(/,\)$/, ")")
        : pyRepr(it ?? null),
  },
});

describe("what pyRepr refuses", () => {
  test("a value inside more than 500 containers, whatever the value is", () => {
    const nested = (levels: number, held: PyValue[]) => {
      let value: PyValue = held;
      for (let level = 1; level < levels; level += 1) value = [value];
      return value;
    };
    for (const held of [[], [1n], ["s"], [new Uint8Array([1])]] as PyValue[][]) {
      expect(pyRepr(nested(500, held))).toContain("]");
      expect(() => pyRepr(nested(501, held))).toThrow(/not reproduced/);
    }
  });

  test("a set of several items, whose order varies", () => {
    expect(() => pyRepr([new PySet([1n, 2n])])).toThrow(/not reproduced/);
  });
});
