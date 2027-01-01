// Where these inputs are aimed:
//   - an int stays exact past 2^53, and two ints never become a float under `+`, `-` or `*`
//   - a bool counts as 0 or 1; `True + True` is the int 2
//   - a number and a str, None or a list do not add: TypeError, where JavaScript makes a string
//   - an int too large for a float raises OverflowError the moment a float joins in
//   - `/` on two ints gives the float nearest the exact quotient, not the quotient of two
//     rounded floats, and any division by zero raises
//   - a sequence repeats under `*` with an int, on either side, and with nothing else
//   - `sum` adds floats with a correction term: ten times 0.1 is 1.0, not 0.9999999999999999
import * as fc from "fast-check";
import { args, pyAny, pyBytes, pyFloat, pyHashable, pyInt, pyStr } from "../harness/arbitraries";
import { parity } from "../harness/suite";
import { pyIter } from "./access";
import { pyAdd, pyMul, pySub, pySum, pyTrueDiv } from "./arith";
import { isPyNumber, PySet, PyTuple, type PyValue } from "./values";

const OPERATOR = "operator";
const PAST_FLOAT_RANGE = 10n ** 400n;

function number(): fc.Arbitrary<PyValue> {
  return fc.oneof<fc.Arbitrary<PyValue>[]>(pyInt(), pyInt(), pyFloat(), fc.boolean());
}

function list(): fc.Arbitrary<PyValue[]> {
  return fc.array(pyAny(), { maxLength: 3 });
}

/** Two values of one sequence type, which `+` joins. */
function sequencePair(): fc.Arbitrary<PyValue[]> {
  return fc.oneof(
    args(pyStr(), pyStr()),
    args(pyBytes(), pyBytes()),
    args(list(), list()),
    args(
      list().map((items): PyValue => new PyTuple(items)),
      list().map((items): PyValue => new PyTuple(items))
    )
  );
}

function pairs(): fc.Arbitrary<PyValue[]> {
  return fc.oneof(
    { weight: 6, arbitrary: args(number(), number()) },
    { weight: 2, arbitrary: sequencePair() },
    // A number beside a str: JavaScript makes one string of the two.
    { weight: 1, arbitrary: fc.oneof(args(pyStr(), number()), args(number(), pyStr())) },
    { weight: 2, arbitrary: args(pyAny(), pyAny()) }
  );
}

function asFloats(operate: (a: number, b: number) => number) {
  return ([a, b]: PyValue[]): PyValue => {
    if (typeof a !== "bigint" || typeof b !== "bigint") return null;
    return operate(Number(a), Number(b));
  };
}

parity({
  name: "operator.add",
  target: { module: OPERATOR, fn: "add" },
  source: null,
  port: ([a, b]) => pyAdd(a ?? null, b ?? null),
  inputs: pairs(),
  examples: [
    [2n ** 53n, 1n],
    [true, true],
    [1n, 0.5],
    [0.1, 0.2],
    ["a", 1n],
    [1n, "a"],
    [null, 1n],
    [[1n], [2n]],
    [[1n], new PyTuple([2n])],
    ["a", "😀"],
    [PAST_FLOAT_RANGE, 1.5],
    [1.5, PAST_FLOAT_RANGE],
    [PAST_FLOAT_RANGE, PAST_FLOAT_RANGE],
    [Infinity, -Infinity],
  ],
  mutants: {
    "adds two ints as floats": ([a, b]) =>
      asFloats((x, y) => x + y)([a ?? null, b ?? null]) ?? pyAdd(a ?? null, b ?? null),
    "joins a number to a str": ([a, b]) =>
      typeof a === "string" && isPyNumber(b ?? null) ? `${a}${b}` : pyAdd(a ?? null, b ?? null),
  },
});

function members(): fc.Arbitrary<PyValue[]> {
  return fc.oneof(
    fc.subarray<PyValue>([1n, 1, true, 2n, "a", "b", null, 2.5]),
    fc.array(pyHashable(), { maxLength: 3 })
  );
}

function set(): fc.Arbitrary<PyValue> {
  return fc.tuple(members(), fc.boolean()).map(([items, frozen]) => new PySet(items, frozen));
}

parity({
  name: "operator.sub",
  target: { module: OPERATOR, fn: "sub" },
  source: null,
  port: ([a, b]) => pySub(a ?? null, b ?? null),
  inputs: fc.oneof(
    { weight: 6, arbitrary: args(number(), number()) },
    { weight: 2, arbitrary: args(set(), set()) },
    { weight: 1, arbitrary: sequencePair() },
    { weight: 2, arbitrary: args(pyAny(), pyAny()) }
  ),
  examples: [
    [2n ** 53n + 1n, 1n],
    [false, true],
    [0.3, 0.1],
    ["ab", "b"],
    [[1n], [1n]],
    [new PySet([1n, 2n]), new PySet([1])],
    [new PySet([1n, 2n], true), new PySet([2n])],
    [new PySet([1n]), 1n],
    [null, null],
    [1.5, PAST_FLOAT_RANGE],
  ],
  mutants: {
    "subtracts two ints as floats": ([a, b]) =>
      asFloats((x, y) => x - y)([a ?? null, b ?? null]) ?? pySub(a ?? null, b ?? null),
  },
});

/** A count a sequence is repeated by: small, or past what Python takes as a length. */
function repeats(): fc.Arbitrary<PyValue> {
  return fc.oneof<fc.Arbitrary<PyValue>[]>(
    fc.bigInt({ min: -3n, max: 40n }),
    fc.boolean(),
    fc.bigInt({ min: 2n ** 63n, max: 2n ** 70n }),
    fc.bigInt({ min: -(2n ** 70n), max: -(2n ** 63n) - 1n })
  );
}

function sequence(): fc.Arbitrary<PyValue> {
  return fc.oneof<fc.Arbitrary<PyValue>[]>(
    pyStr(),
    pyBytes(),
    list(),
    list().map((items): PyValue => new PyTuple(items))
  );
}

parity({
  name: "operator.mul",
  target: { module: OPERATOR, fn: "mul" },
  source: null,
  port: ([a, b]) => pyMul(a ?? null, b ?? null),
  inputs: fc.oneof(
    { weight: 6, arbitrary: args(number(), number()) },
    { weight: 2, arbitrary: args(sequence(), repeats()) },
    { weight: 1, arbitrary: args(repeats(), sequence()) },
    { weight: 1, arbitrary: args(sequence(), fc.oneof(pyFloat(), sequence())) },
    { weight: 1, arbitrary: args(fc.constantFrom<PyValue>("", []), pyInt()) }
  ),
  examples: [
    [2n ** 40n, 2n ** 40n],
    [3n, 0.1],
    [0.1, 3n],
    [true, 5n],
    ["ab", 3n],
    [3n, "ab"],
    ["ab", -1n],
    ["ab", true],
    ["ab", 1.5],
    ["ab", "ab"],
    [[1n, "a"], 2n],
    [new PyTuple([1n]), 2n],
    [new Uint8Array([1, 2]), 2n],
    ["ab", 2n ** 64n],
    ["", 2n ** 64n],
    ["", 2n ** 40n],
    [null, 2n],
    [PAST_FLOAT_RANGE, 0.5],
    [1e308, 10n],
  ],
  mutants: {
    "multiplies two ints as floats": ([a, b]) =>
      asFloats((x, y) => x * y)([a ?? null, b ?? null]) ?? pyMul(a ?? null, b ?? null),
    "repeats a str for a float": ([a, b]) =>
      typeof a === "string" && typeof b === "number" && Number.isFinite(b)
        ? a.repeat(Math.max(0, Math.trunc(b)))
        : pyMul(a ?? null, b ?? null),
  },
});

parity({
  name: "operator.truediv",
  target: { module: OPERATOR, fn: "truediv" },
  source: null,
  port: ([a, b]) => pyTrueDiv(a ?? null, b ?? null),
  inputs: fc.oneof(
    { weight: 8, arbitrary: args(number(), number()) },
    { weight: 1, arbitrary: args(number(), fc.constantFrom<PyValue>(0n, 0, -0, false)) },
    { weight: 1, arbitrary: args(pyAny(), pyAny()) }
  ),
  examples: [
    [1n, 3n],
    [9007199254740993n, 3n],
    [PAST_FLOAT_RANGE, 10n ** 399n],
    [PAST_FLOAT_RANGE, 1n],
    [PAST_FLOAT_RANGE, 1.5],
    [1n, 2n ** 1074n],
    [1n, 2n ** 1075n],
    [3n, 2n ** 1075n],
    [-1n, 2n ** 1080n],
    [2n ** 1024n - 1n, 1n],
    [2n ** 1024n, 1n],
    [1n, 0n],
    [1.5, 0n],
    [1n, 0],
    [0, 0],
    [Infinity, Infinity],
    [7n, true],
    ["a", 1n],
    [1n, null],
    [976.5625, 1e6],
  ],
  mutants: {
    "divides two ints as floats": ([a, b]) =>
      typeof a === "bigint" && typeof b === "bigint" && b !== 0n
        ? Number(a) / Number(b)
        : pyTrueDiv(a ?? null, b ?? null),
    "returns Infinity for a division by zero": ([a, b]) =>
      isPyNumber(a ?? null) && (b === 0 || b === 0n) ? Infinity : pyTrueDiv(a ?? null, b ?? null),
  },
});

function summed(values: PyValue[]): PyValue {
  const [items, start] = values;
  return pySum(pyIter(items ?? null), values.length > 1 ? (start ?? null) : 0n);
}

/** A list to sum: one kind of number, a mix, and now and then something that is no number. */
function terms(): fc.Arbitrary<PyValue> {
  const some = <T extends PyValue>(item: fc.Arbitrary<T>) => fc.array(item, { maxLength: 12 });
  return fc.oneof<fc.Arbitrary<PyValue>[]>(
    some(pyFloat()),
    some(fc.integer({ min: -30, max: 30 }).map((tenths) => tenths / 10)),
    some(pyInt()),
    some(number()),
    some(fc.oneof({ weight: 9, arbitrary: number() }, { weight: 1, arbitrary: pyAny() })),
    some(number()).map((items): PyValue => new PyTuple(items)),
    // Not a set of several members: the order Python visits them in is not reproduced, and the
    // last digits of a float total depend on it.
    pyAny().filter((value) => !(value instanceof PySet && value.size > 1))
  );
}

parity({
  name: "builtins.sum",
  target: { module: "builtins", fn: "sum" },
  source: null,
  port: summed,
  inputs: fc.oneof(
    { weight: 6, arbitrary: args(terms()) },
    { weight: 2, arbitrary: args(terms(), number()) },
    { weight: 1, arbitrary: args(terms(), pyAny()) }
  ),
  examples: [
    [[]],
    [[0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1]],
    [[1e100, 1, -1e100]],
    [[1n, 2n, 3n]],
    [[2n ** 62n, 2n ** 62n, 1n]],
    [[2n ** 62n, 2n ** 62n, 0.5, 0.1, 0.2]],
    [[1n, 0.1, 0.2, 2n ** 70n, 0.3]],
    [[0.1, 0.2, true, 0.3]],
    [[0.1, 0.2, null]],
    [[1n, null]],
    [[1n, "a"]],
    [[Infinity, -Infinity, 1]],
    [[1e308, 1e308, -1e308]],
    [[0.1, 0.2, 0.3], 1n],
    [[0.1, 0.2, 0.3], 0.5],
    [[0.1, 0.2, 0.3], true],
    [[], null],
    [[1n], null],
    [["a"], ""],
    [[[1n], [2n]], []],
    [[], "a"],
    [new PySet([1n]), 2n],
    [5n],
    [null],
  ],
  mutants: {
    "adds floats one at a time": (values) => {
      const [items, start] = values;
      let total: PyValue = values.length > 1 ? (start ?? null) : 0n;
      for (const item of pyIter(items ?? null)) total = pyAdd(total, item);
      return total;
    },
  },
});
