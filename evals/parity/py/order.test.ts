// Where these inputs are aimed:
//   - `<` orders numbers across bool, int and float, str by code point and bytes by byte; two
//     lists or two tuples by their first unequal pair and then by length; two sets by inclusion
//   - every other pair raises TypeError: None with anything, a number with a str, a list with a
//     tuple, two dicts. JavaScript's `<` answers all of them
//   - `sorted` keeps equal items in the order they came in (`1`, `True` and `1.0` are equal),
//     never compares a single item, and raises TypeError for a mix it cannot order
//   - in reverse, equal items still keep the order they came in
//   - JavaScript's own `sort` compares text: 10 before 9, and an emoji before U+FF5A
import * as fc from "fast-check";
import { args, pyAny, pyBytes, pyFloat, pyHashable, pyInt, pyStr } from "../harness/arbitraries";
import { parity } from "../harness/suite";
import { pyGetItem, pyIter } from "./access";
import { pyMul } from "./arith";
import { pyLessThan, pySorted, type SortOptions } from "./order";
import { pyLen, pyStr as text } from "./text";
import { PyDict, PySet, PyTuple, type PyValue } from "./values";

function notNaN(value: PyValue): boolean {
  return !(typeof value === "number" && Number.isNaN(value));
}

function number(): fc.Arbitrary<PyValue> {
  return fc.oneof<fc.Arbitrary<PyValue>[]>(pyInt(), pyFloat(), fc.boolean());
}

/** A scalar from a small pool, so that two generated lists often start alike. */
function few(): fc.Arbitrary<PyValue> {
  return fc.constantFrom<PyValue>(0n, 1n, 1, true, 2n, 2.5, "a", "b", "", null);
}

function row(item: fc.Arbitrary<PyValue>): fc.Arbitrary<PyValue[]> {
  return fc.array(item, { maxLength: 4 });
}

function tuple(item: fc.Arbitrary<PyValue>): fc.Arbitrary<PyValue> {
  return row(item).map((items): PyValue => new PyTuple(items));
}

function set(): fc.Arbitrary<PyValue> {
  return fc
    .tuple(fc.subarray<PyValue>([1n, 2n, "a", null, 2.5]), fc.boolean())
    .map(([items, frozen]) => new PySet(items, frozen));
}

/** Two values of one kind, which `<` can often order. */
function alike(): fc.Arbitrary<PyValue[]> {
  return fc.oneof(
    args(number(), number()),
    args(pyStr(), pyStr()),
    args(pyBytes(), pyBytes()),
    args(row(few()), row(few())),
    args(tuple(few()), tuple(few())),
    args(row(row(few())), row(row(few()))),
    args(set(), set())
  );
}

parity({
  name: "operator.lt.any",
  target: { module: "operator", fn: "lt" },
  source: null,
  port: ([a, b]) => pyLessThan(a ?? null, b ?? null),
  inputs: fc.oneof(
    { weight: 6, arbitrary: alike() },
    { weight: 2, arbitrary: args(pyAny(), pyAny()) },
    { weight: 1, arbitrary: pyAny().map((value) => [value, value]) }
  ),
  examples: [
    [
      [1n, 2n],
      [1n, 3n],
    ],
    [
      [1n, 2n],
      [1n, 2n, 0n],
    ],
    [
      [1n, 2n, 0n],
      [1n, 2n],
    ],
    // The first items decide, whatever the lengths.
    [[1n, 2n], [3n]],
    [[3n], [1n, 2n]],
    [[], [null]],
    [[null], [null]],
    [[null], [null, 1n]],
    [
      [null, 1n],
      [null, "a"],
    ],
    [[1n], ["a"]],
    [[1n], new PyTuple([2n])],
    [new PyTuple([1n, "a"]), new PyTuple([1, "b"])],
    [[NaN], [NaN]],
    [
      [NaN, 1n],
      [NaN, 2n],
    ],
    [NaN, 1n],
    [new Uint8Array([1, 2]), new Uint8Array([1, 3])],
    [new Uint8Array([1]), new Uint8Array([1, 0])],
    [new PySet([1n]), new PySet([1n, 2n])],
    [new PySet([1n, 2n]), new PySet([1n, 2n], true)],
    [new PySet([3n]), new PySet([1n, 2n])],
    [new PyDict(), new PyDict([["a", 1n]])],
    [null, null],
    [null, 1n],
    ["a", 1n],
    ["a", new Uint8Array([97])],
    [true, 2n],
  ],
  mutants: {
    "orders two lists by length first": ([a, b]) =>
      Array.isArray(a) && Array.isArray(b) && a.length !== b.length
        ? a.length < b.length
        : pyLessThan(a ?? null, b ?? null),
    "puts None before everything": ([a, b]) =>
      a === null ? b !== null : pyLessThan(a ?? null, b ?? null),
  },
});

/** A list `sorted` can be asked about: no NaN and no sets among the items (see `pySorted`). */
function sortable(): fc.Arbitrary<PyValue> {
  const scalar = fc.oneof<fc.Arbitrary<PyValue>[]>(pyInt(), pyFloat().filter(notNaN), fc.boolean());
  const some = (item: fc.Arbitrary<PyValue>) => fc.array(item, { maxLength: 10 });
  return fc.oneof<fc.Arbitrary<PyValue>[]>(
    some(scalar),
    some(pyStr()),
    some(pyBytes()),
    some(few()),
    some(row(few())),
    some(tuple(few())),
    some(pyHashable().filter(notNaN)),
    some(scalar).map((items): PyValue => new PyTuple(items)),
    fc.array(fc.tuple(pyStr(), few()), { maxLength: 6 }).map((e): PyValue => new PyDict(e)),
    fc.subarray<PyValue>([3n, 1n, 2n, 10n, 9n]).map((items): PyValue => new PySet(items)),
    pyStr(),
    fc.constantFrom<PyValue>(null, 5n, 1.5)
  );
}

function jsOrder(a: PyValue, b: PyValue): number {
  const left = String(a);
  const right = String(b);
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

parity({
  name: "builtins.sorted",
  target: { module: "builtins", fn: "sorted" },
  source: null,
  port: ([items]) => pySorted(pyIter(items ?? null)),
  inputs: args(sortable()),
  recorded: 150,
  examples: [
    [[10n, 9n, 100n]],
    [["10", "9", "100"]],
    [["\uff5a", "😀", "a", "\ud83d"]],
    [[1, true, 1n, 0n, false, 0]],
    [[2.5, 2n, true, -1n, 2n ** 60n, 1e30]],
    [[[1n, 2n], [1n], [], [0n, 9n]]],
    [[new PyTuple([1n, "b"]), new PyTuple([1n, "a"])]],
    [[null]],
    [[null, null]],
    [[1n, "a"]],
    [[1n, "a", 2n]],
    [[[1n], [], ["a"]]],
    [[[], [1n], ["a"]]],
    [[new PyDict()]],
    [[new PyDict(), new PyDict()]],
    [
      new PyDict([
        ["b", 1n],
        ["a", 2n],
      ]),
    ],
    ["b😀a"],
    [new PySet([3n, 1n, 2n])],
    [[]],
    [5n],
  ],
  mutants: {
    "sorts the JavaScript way": ([items]) => [...pyIter(items ?? null)].sort(jsOrder),
    "puts equal items in reverse": ([items]) => pySorted([...pyIter(items ?? null)].reverse()),
  },
});

/** The key functions of `parity/text_expressions.py`, by their names there. */
const KEYS: Record<string, (item: PyValue) => PyValue> = {
  len: (item) => BigInt(typeof item === "string" ? pyLen(item) : pyIter(item).length),
  neg: (item) => pyMul(item, -1n),
  str: text,
  first: (item) => pyGetItem(item, 0n),
};

function sortedBy([items, key, reverse]: PyValue[], change: SortOptions<PyValue> = {}): PyValue {
  const named = KEYS[String(key)];
  const options = { reverse: reverse === true, ...(named ? { key: named } : {}), ...change };
  return pySorted(pyIter(items ?? null), options);
}

const small = fc.bigInt({ min: -3n, max: 3n });

parity({
  name: "sorted.by",
  target: { module: "parity.text_expressions", fn: "sorted_by" },
  source: "parity/text_expressions.py",
  port: (values) => sortedBy(values),
  inputs: fc.oneof(
    args(
      fc.array(fc.oneof(fc.string({ maxLength: 3 }), pyStr()), { maxLength: 9 }),
      fc.constantFrom<PyValue>("len", "str", null),
      fc.boolean()
    ),
    args(
      fc.array(fc.oneof<fc.Arbitrary<PyValue>[]>(small, fc.boolean(), fc.constantFrom(1, 2.5)), {
        maxLength: 9,
      }),
      fc.constantFrom<PyValue>("neg", null),
      fc.boolean()
    ),
    args(
      fc.array(
        fc.tuple(small, pyStr()).map((pair): PyValue => new PyTuple(pair)),
        { maxLength: 9 }
      ),
      fc.constantFrom<PyValue>("first", "len"),
      fc.boolean()
    )
  ),
  examples: [
    [["b", "aa", "a", "cc"], "len", false],
    [["b", "aa", "a", "cc"], "len", true],
    [["a", "b", "a"], null, true],
    [["😀", "ab"], "len", true],
    [[1n, true, 1], null, true],
    [[1n, true, 0n, 1], "neg", false],
    [[new PyTuple([1n, "b"]), new PyTuple([1n, "a"]), new PyTuple([0n, "c"])], "first", true],
    [[10n, 9n], "str", false],
    [["a", 1n], "len", false],
    [["a", 1n], null, true],
    [[], "len", true],
  ],
  mutants: {
    "reads the ascending list backwards": (values) => {
      const ascending = sortedBy(values, { reverse: false });
      return values[2] === true && Array.isArray(ascending) ? ascending.reverse() : ascending;
    },
    "orders items of one key by themselves": ([items, key, reverse]) => {
      const first = sortedBy([items ?? null, null, reverse ?? null]);
      return sortedBy([first, key ?? null, reverse ?? null]);
    },
    "takes the length in UTF-16 units": (values) =>
      values[1] === "len"
        ? sortedBy(values, {
            key: (item) =>
              typeof item === "string" ? BigInt(item.length) : BigInt(pyIter(item).length),
          })
        : sortedBy(values),
  },
});
