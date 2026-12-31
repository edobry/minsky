// Where these inputs are aimed:
//   - a float loses its fraction toward zero; NaN raises ValueError and an infinity OverflowError
//   - a str may have a sign, single underscores between digits, whitespace around it and digits
//     of any script; `''`, `'1.0'`, `'0x1'`, `'1__0'` and `'+ 1'` raise ValueError
//   - U+0085 and U+00A0 around the digits are skipped, U+001C to U+001F are refused, although
//     `strip()` removes all of them
//   - more than 4300 digits raise ValueError; None, a list and a dict raise TypeError
import * as fc from "fast-check";
import { args, pyAny, pyBytes, pyFloat, pyInt as anyInt, pyStr } from "../harness/arbitraries";
import { parity } from "../harness/suite";
import { pyInt } from "./int";
import type { PyValue } from "./values";

const PIECES = ["0", "1", "9", "42", "_", "__", "+", "-", " ", "\t", "\x1c", "\u0085", "\u00a0"];
const DIGITS = [
  "٣",
  "९",
  "\u{1d7d8}",
  "\u{1d7e3}",
  "\u{1d7ff}",
  "²",
  "½",
  "\u{10d42}",
  ".",
  "e",
  "é",
];

function numeral(): fc.Arbitrary<PyValue> {
  return fc.oneof(
    { weight: 3, arbitrary: anyInt().map(String) },
    {
      weight: 5,
      arbitrary: fc.array(fc.constantFrom(...PIECES), { maxLength: 5 }).map((it) => it.join("")),
    },
    {
      weight: 5,
      arbitrary: fc
        .array(fc.constantFrom(...PIECES, ...DIGITS), { maxLength: 5 })
        .map((it) => it.join("")),
    }
  );
}

parity({
  name: "builtins.int",
  target: { module: "builtins", fn: "int" },
  source: null,
  port: ([value]) => pyInt(value ?? null),
  messages: true,
  inputs: fc.oneof(
    { weight: 6, arbitrary: args(numeral()) },
    { weight: 2, arbitrary: args(pyFloat()) },
    { weight: 1, arbitrary: args(pyStr()) },
    { weight: 1, arbitrary: args(pyBytes()) },
    { weight: 1, arbitrary: args(pyAny()) }
  ),
  recorded: 200,
  examples: [
    ["42"],
    [" -4_2\n"],
    ["٣"],
    ["-१२"],
    ["\u{1d7e3}"],
    ["\x1c3"],
    ["\x1c٣"],
    ["\u00a03"],
    ["²"],
    ["\u{10d42}"],
    ["1__0"],
    ["_1"],
    ["1_"],
    ["+ 1"],
    [""],
    ["1.0"],
    ["0x1"],
    ["007"],
    ["1\u00002"],
    ["9".repeat(4300)],
    ["9".repeat(4301)],
    [`${"9".repeat(4301)}x`],
    [`${"9".repeat(4301)}_`],
    [`${"9".repeat(4301)}\0`],
    ["9\0"],
    ["x".repeat(199)],
    ["\u200b".repeat(50)],
    [new Uint8Array(50).fill(233)],
    [new Uint8Array([32, 55, 10])],
    [new Uint8Array([255])],
    [2.9],
    [-2.9],
    [1e22],
    [NaN],
    [-Infinity],
    [true],
    [-5n],
    [null],
    [["1"]],
  ],
  mutants: {
    "reads a str the way JavaScript's BigInt does": ([value]) => {
      if (typeof value !== "string") return pyInt(value ?? null);
      try {
        return BigInt(value);
      } catch {
        return pyInt(value);
      }
    },
    "rounds a float down": ([value]) =>
      typeof value === "number" && Number.isFinite(value)
        ? BigInt(Math.floor(value))
        : pyInt(value ?? null),
    "skips U+001C in every str": ([value]) =>
      pyInt(typeof value === "string" ? value.replace(/^\p{Cc}+/u, "") : (value ?? null)),
  },
});
