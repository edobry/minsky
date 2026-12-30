// Where these inputs are aimed:
//   - truthiness: an empty list, dict, str or tuple is false in Python and true in JavaScript;
//     `0.0`, `-0.0` and `0` are false, NaN is true
//   - equality: `1 == 1.0 == True`; an int past 2^53 is compared with a float exactly; a tuple
//     never equals a list; dictionaries and sets compare without regard to order; a set equals a
//     frozenset with the same members; NaN equals nothing
//   - order of str: by code point, where U+FFFF comes before an emoji and UTF-16 says otherwise
//   - order of numbers: bool counts as 0 or 1, and 2^53 + 1 is greater than the float 2^53
import * as fc from "fast-check";
import { args, pyAny, pyFloat, pyInt, pyStr } from "../harness/arbitraries";
import { parity } from "../harness/suite";
import { compareNumbers, compareStr } from "./order";
import { PyDict, pyEq, PySet, pyTruthy, PyTuple, type PyValue } from "./values";

const OPERATOR = "operator";

/** A value that equals `value` in Python while being of another type or order, where one exists. */
function twin(value: PyValue): PyValue {
  if (typeof value === "boolean") return value ? 1n : 0;
  if (typeof value === "bigint")
    return value >= -(2n ** 53n) && value <= 2n ** 53n ? Number(value) : value;
  if (typeof value === "number") return Number.isInteger(value) ? BigInt(value) : value;
  if (value instanceof PyDict) return new PyDict(value.entries().reverse());
  if (value instanceof PySet) return new PySet(value.values().reverse(), !value.frozen);
  if (value instanceof PyTuple) return new PyTuple(value.items.map(twin));
  if (Array.isArray(value)) return value.map(twin);
  return value;
}

/** A value that looks like `value` and is not equal to it. */
function lookalike(value: PyValue): PyValue {
  if (value instanceof PyTuple) return [...value.items];
  if (Array.isArray(value)) return new PyTuple(value);
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string") return `${value} `;
  return [value];
}

function pairs(): fc.Arbitrary<PyValue[]> {
  return fc.oneof(
    { weight: 3, arbitrary: args(pyAny(), pyAny()) },
    { weight: 3, arbitrary: pyAny().map((value) => [value, twin(value)]) },
    { weight: 2, arbitrary: pyAny().map((value) => [value, value]) },
    { weight: 2, arbitrary: pyAny().map((value) => [value, lookalike(value)]) },
    // An int beside the float nearest to it: equal only when the float holds it exactly.
    { weight: 2, arbitrary: pyInt().map((value): PyValue[] => [value, Number(value)]) }
  );
}

parity({
  name: "operator.truth",
  target: { module: OPERATOR, fn: "truth" },
  source: null,
  port: ([value]) => pyTruthy(value ?? null),
  inputs: args(pyAny()),
  examples: [
    [null],
    [0n],
    [0],
    [-0],
    [NaN],
    [""],
    ["0"],
    [[]],
    [[[]]],
    [new PyTuple([])],
    [new PyDict()],
    [new PyDict([["a", null]])],
    [new PySet()],
    [new PySet([], true)],
    [new Uint8Array([])],
    [new Uint8Array([0])],
  ],
  mutants: {
    "asks JavaScript": ([value]) => Boolean(value),
  },
});

parity({
  name: "operator.eq",
  target: { module: OPERATOR, fn: "eq" },
  source: null,
  port: ([a, b]) => pyEq(a ?? null, b ?? null),
  inputs: pairs(),
  examples: [
    [1n, 1],
    [1n, true],
    [0, false],
    [2n ** 53n + 1n, 9007199254740992],
    [2n ** 53n, 9007199254740992],
    [10n ** 22n, 1e22],
    [NaN, NaN],
    [[NaN], [NaN]],
    [[1n, 2n], new PyTuple([1n, 2n])],
    [new PyTuple([1n, 2]), new PyTuple([1, 2n])],
    [
      new PyDict([
        ["a", 1n],
        ["b", 2n],
      ]),
      new PyDict([
        ["b", 2],
        ["a", true],
      ]),
    ],
    [new PyDict([[1n, "x"]]), new PyDict([[1, "x"]])],
    [new PySet([1n, 2n]), new PySet([2, 1], true)],
    [new PySet([1n]), [1n]],
    ["1", 1n],
    ["é", "e\u0301"],
    [new Uint8Array([97]), "a"],
    [new Uint8Array([1, 2]), new Uint8Array([1, 2])],
    [null, false],
    [null, null],
    [[], new PyDict()],
  ],
  mutants: {
    "compares an int with a float after rounding it": ([a, b]) => {
      if (typeof a === "bigint" && typeof b === "number") return Number(a) === b;
      if (typeof a === "number" && typeof b === "bigint") return a === Number(b);
      return pyEq(a ?? null, b ?? null);
    },
    "takes a tuple for a list": ([a, b]) => {
      const plain = (value: PyValue) => (value instanceof PyTuple ? [...value.items] : value);
      return pyEq(plain(a ?? null), plain(b ?? null));
    },
  },
});

/** A str next to `value` in code-point order: longer, or with one character changed. */
function strNear(value: string): fc.Arbitrary<string> {
  return fc.oneof(
    fc.constant(value),
    pyStr().map((tail) => value + tail),
    pyStr().map((head) => head + value),
    fc.constantFrom("\uffff", "😀", "\ud83d", "\ue000", "a").map((tail) => value + tail)
  );
}

parity({
  name: "operator.lt.str",
  target: { module: OPERATOR, fn: "lt" },
  source: null,
  port: ([a, b]) => compareStr(String(a), String(b)) < 0,
  inputs: fc.oneof(
    args(pyStr(), pyStr()),
    pyStr().chain((value) => fc.tuple(fc.constant(value), strNear(value))),
    pyStr().chain((value) => fc.tuple(strNear(value), fc.constant(value)))
  ),
  examples: [
    ["", ""],
    ["", "a"],
    ["a", "b"],
    ["a", "a"],
    ["a", "ab"],
    ["ab", "a"],
    ["\uffff", "😀"],
    ["😀", "\uffff"],
    ["\ue000", "😀"],
    ["\ud83d", "\ue000"],
    ["\ud83d", "😀"],
    ["a\uffff", "a😀"],
    ["10", "9"],
    ["Z", "a"],
  ],
  mutants: {
    "compares UTF-16 units": ([a, b]) => String(a) < String(b),
  },
});

const number = fc.oneof<fc.Arbitrary<PyValue>[]>(
  pyInt(),
  pyFloat().filter((value) => !Number.isNaN(value)),
  fc.boolean()
);

parity({
  name: "operator.lt.number",
  target: { module: OPERATOR, fn: "lt" },
  source: null,
  port: ([a, b]) =>
    compareNumbers(a as boolean | bigint | number, b as boolean | bigint | number) < 0,
  inputs: fc.oneof(
    args(number, number),
    pyInt().map((value): PyValue[] => [value, Number(value)]),
    pyInt().map((value): PyValue[] => [Number(value), value])
  ),
  examples: [
    [1n, 2n],
    [true, 2n],
    [false, true],
    [1n, 1],
    [2n ** 53n, 9007199254740992],
    [2n ** 53n + 1n, 9007199254740992],
    [9007199254740992, 2n ** 53n + 1n],
    [10n ** 400n, Infinity],
    [-(10n ** 400n), -Infinity],
    [-0, 0n],
    [0.1, 1n],
    [-1n, -0.5],
  ],
  mutants: {
    "turns both numbers into floats first": ([a, b]) => Number(a) < Number(b),
  },
});
