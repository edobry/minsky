// Where these inputs are aimed:
//   - truthiness: an empty list, dict, str or tuple is false in Python and true in JavaScript;
//     `0.0`, `-0.0` and `0` are false, NaN is true
//   - equality: `1 == 1.0 == True`; an int past 2^53 is compared with a float exactly; a tuple
//     never equals a list; dictionaries and sets compare without regard to order; a set equals a
//     frozenset with the same members; NaN equals nothing
//   - order of str: by code point, where U+FFFF comes before an emoji and UTF-16 says otherwise
//   - order of numbers: bool counts as 0 or 1, and 2^53 + 1 is greater than the float 2^53
//   - lookup in a set: `{1} in {frozenset({1})}` is true and `s.discard({1})` removes that
//     member, though a set is unhashable everywhere else; a dictionary makes no such exception
//   - exception classes: which `except` clause catches which class
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { args, pyAny, pyFloat, pyHashable, pyInt, pyStr } from "../harness/arbitraries";
import { parity, parityModule } from "../harness/suite";
import { compareNumbers, compareStr } from "./order";
import {
  declarePyError,
  PyDict,
  pyEq,
  PyError,
  pyErrorBases,
  pyIsInstance,
  pyKnownErrors,
  PySet,
  pyTruthy,
  PyTuple,
  type PyValue,
} from "./values";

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

const member = fc.oneof(
  { weight: 4, arbitrary: pyHashable() },
  {
    weight: 2,
    arbitrary: fc
      .array(pyHashable(), { maxLength: 2 })
      .map((items): PyValue => new PySet(items, true)),
  }
);

/** A frozenset as the set with the same members, which Python looks up as that frozenset. */
function unfrozen(value: PyValue): PyValue {
  return value instanceof PySet ? new PySet(value.values()) : value;
}

/** Some members, and an item to look up among them: one of them, a near miss, or unhashable. */
function membersAndItem(): fc.Arbitrary<[PyValue[], PyValue]> {
  return fc.array(member, { maxLength: 4 }).chain((members) => {
    const present =
      members.length === 0 ? fc.constant<PyValue>(null) : fc.constantFrom<PyValue>(...members);
    const item = fc.oneof(
      { weight: 3, arbitrary: present.map(unfrozen) },
      { weight: 2, arbitrary: present },
      { weight: 2, arbitrary: member },
      { weight: 1, arbitrary: fc.constant<PyValue>([1n]) },
      { weight: 1, arbitrary: fc.constant<PyValue>(new PyDict()) },
      { weight: 1, arbitrary: member.map((value): PyValue => new PyTuple([unfrozen(value)])) }
    );
    return item.map((value): [PyValue[], PyValue] => [members, value]);
  });
}

const setAndItem = membersAndItem().map(([members, item]): PyValue[] => [new PySet(members), item]);

const LOOKUP_EXAMPLES: PyValue[][] = [
  [new PySet([new PySet([1n], true)]), new PySet([1n])],
  [new PySet([new PySet([1n], true)]), new PySet([1n], true)],
  [new PySet([new PySet([], true)]), new PySet()],
  [new PySet(), new PySet()],
  [new PySet([1n, "a"]), 1],
  [new PySet([1n]), true],
  [new PySet([1n]), "1"],
  [new PySet([1n]), [1n]],
  [new PySet([1n]), new PyDict()],
  [new PySet([new PyTuple([1n])]), new PyTuple([1n])],
  [new PySet([new PyTuple([new PySet([1n], true)])]), new PyTuple([new PySet([1n])])],
];

function asSet(value: PyValue | undefined): PySet {
  if (value instanceof PySet) return value;
  throw new Error("these inputs hand over a set first");
}

function asDict(value: PyValue | undefined): PyDict {
  if (value instanceof PyDict) return value;
  throw new Error("these inputs hand over a dictionary first");
}

parity({
  name: "operator.contains.set",
  target: { module: OPERATOR, fn: "contains" },
  source: null,
  port: ([container, item]) => asSet(container).has(item ?? null),
  inputs: setAndItem,
  examples: LOOKUP_EXAMPLES,
  mutants: {
    "refuses a set as the item to look up": ([container, item]) => {
      if (item instanceof PySet && !item.frozen) {
        throw new PyError("TypeError", "unhashable type: 'set'");
      }
      return asSet(container).has(item ?? null);
    },
  },
});

parity({
  name: "set.discard",
  target: { module: "builtins", fn: "set.discard" },
  source: null,
  port: ([container, item]) => {
    asSet(container).delete(item ?? null);
    return null;
  },
  inputs: setAndItem,
  examples: LOOKUP_EXAMPLES,
  mutants: {
    // Both return None: only what is left in the first argument tells them apart.
    "leaves the set as it was": () => null,
  },
});

parity({
  name: "operator.contains.dict",
  target: { module: OPERATOR, fn: "contains" },
  source: null,
  port: ([container, item]) => asDict(container).has(item ?? null),
  inputs: membersAndItem().map(([members, item]): PyValue[] => [
    new PyDict(members.map((key) => [key, null])),
    item,
  ]),
  examples: LOOKUP_EXAMPLES.map(([container, item]) => [
    new PyDict(
      asSet(container)
        .values()
        .map((key) => [key, null])
    ),
    item ?? null,
  ]),
  mutants: {
    "looks a set up as a frozenset, as a set does": ([container, item]) =>
      asDict(container).has(
        item instanceof PySet ? new PySet(item.values(), true) : (item ?? null)
      ),
  },
});

parity({
  name: "exception.bases",
  target: { module: "parity.selfcheck", fn: "bases" },
  source: "parity/selfcheck.py",
  port: ([name]) => pyErrorBases(String(name)),
  inputs: fc.constantFrom(...pyKnownErrors()).map((name): PyValue[] => [name]),
  examples: pyKnownErrors().map((name) => [name]),
  recorded: 1,
  live: 300,
  mutants: {
    "takes every class for a direct child of Exception": ([name]) =>
      name === "BaseException" || name === "Exception"
        ? pyErrorBases(String(name))
        : [String(name), "Exception", "BaseException"],
  },
});

// The other functions of that file are not references. The tests of the oracle call them.
const ORACLE_CHECK = "a check of the oracle, called by harness/oracle.test.ts";
parityModule({
  source: "parity/selfcheck.py",
  unentered: {
    stdin_is_empty: ORACLE_CHECK,
    one_line: ORACLE_CHECK,
    never_called: "a check of the oracle: it exists to be reported as never entered",
    keep: ORACLE_CHECK,
  },
});

describe("exception classes", () => {
  test("a class is caught by each class it derives from", () => {
    const missing = new PyError("FileNotFoundError", "no such file");
    expect(pyIsInstance(missing, "OSError")).toBe(true);
    expect(pyIsInstance(missing, "Exception")).toBe(true);
    expect(pyIsInstance(missing, "ValueError")).toBe(false);
    expect(pyIsInstance(new PyError("SystemExit"), "Exception")).toBe(false);
  });

  test("a class the table does not hold is an error, never a quiet no", () => {
    expect(() => pyIsInstance(new PyError("Revoked"), "Exception")).toThrow(/not known/);
  });

  test("a class the benchmark defines is caught once a port declares it", () => {
    declarePyError("ParityDeclared", "LookupError");
    expect(pyIsInstance(new PyError("ParityDeclared"), "LookupError")).toBe(true);
    expect(pyIsInstance(new PyError("ParityDeclared"), "OSError")).toBe(false);
    expect(() => declarePyError("ParityDeclared", "OSError")).toThrow(/another base class/);
    expect(() => declarePyError("KeyError", "Exception")).toThrow(/another base class/);
    expect(pyKnownErrors()).not.toContain("ParityDeclared");
  });
});
