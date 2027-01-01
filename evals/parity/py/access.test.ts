// Where these inputs are aimed:
//   - only a dict has `get`, `items`, `keys` and `values`: on anything else the attribute itself
//     is missing (AttributeError), whatever the arguments would have been
//   - `x[key]` raises KeyError for a dict, IndexError for a position past the end, and TypeError
//     for a str or list asked for a str key, or for a value that holds nothing
//   - a str is indexed, searched and walked by character, where JavaScript counts UTF-16 units:
//     the second character of '😀a' is 'a'
//   - `item in container` is a lookup in a dict or set, an `==` search in a list or tuple, a
//     run of characters in a str (and TypeError for anything that is no str there), and a byte
//     or a run of bytes in bytes
//   - `reversed` takes a dict (its keys) and refuses a set
import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { args, pyAny, pyBytes, pyHashable, pyInt, pyStr } from "../harness/arbitraries";
import { recordedAnswer } from "../harness/golden";
import { parity } from "../harness/suite";
import { canonical, encodeWire } from "../harness/wire";
import {
  type DictMethod,
  pyContains,
  pyDictMethod,
  pyGet,
  pyGetItem,
  pyIter,
  pyReversed,
} from "./access";
import { PyDict, PyError, PySet, PyTuple, type PyValue } from "./values";

const BUILTINS = "builtins";
const OPERATOR = "operator";
const DICT_METHODS: DictMethod[] = ["get", "items", "keys", "values"];

function holdsNaN(value: PyValue): boolean {
  if (typeof value === "number") return Number.isNaN(value);
  if (value instanceof PyTuple) return value.items.some(holdsNaN);
  return false;
}

/** A key the value model can look up: NaN is refused there (see `keyId`). */
function lookedUp(): fc.Arbitrary<PyValue> {
  return pyAny().filter((value) => !holdsNaN(value));
}

function dict(): fc.Arbitrary<PyDict> {
  return fc
    .array(fc.tuple(pyHashable(), pyAny()), { maxLength: 4 })
    .map((entries) => new PyDict(entries));
}

/** A dict together with a key that is often one of its own. */
function dictAndKey(): fc.Arbitrary<PyValue[]> {
  return fc.tuple(dict(), lookedUp(), fc.nat()).map(([entries, other, pick]) => {
    const keys = entries.keys();
    const own = keys[pick % (keys.length + 1)];
    return [entries, own === undefined ? other : own];
  });
}

parity({
  name: "builtins.hasattr.dict-methods",
  target: { module: BUILTINS, fn: "hasattr" },
  source: null,
  port: ([value, name]) => {
    const method = DICT_METHODS.find((known) => known === name);
    if (method === undefined) throw new Error("only the dict methods are asked for");
    try {
      pyDictMethod(value ?? null, method);
      return true;
    } catch (error) {
      // intentional-swallow: `hasattr` is false exactly where the attribute access raises.
      if (error instanceof PyError && error.pyType === "AttributeError") return false;
      throw error;
    }
  },
  inputs: args(pyAny(), fc.constantFrom<PyValue>(...DICT_METHODS)),
  examples: [
    [new PyDict(), "get"],
    [[], "get"],
    ["", "get"],
    [null, "get"],
    [5n, "values"],
    [new PySet(), "keys"],
    [new PyTuple(), "items"],
    [new Uint8Array(), "get"],
  ],
  mutants: {
    "finds the methods on every value": () => true,
  },
});

parity({
  name: "dict.get",
  target: { module: BUILTINS, fn: "dict.get" },
  source: null,
  port: (values) => {
    const [entries, key, fallback] = values;
    return values.length > 2
      ? pyGet(entries ?? null, key ?? null, fallback ?? null)
      : pyGet(entries ?? null, key ?? null);
  },
  inputs: fc.oneof(
    dictAndKey(),
    fc.tuple(dictAndKey(), pyAny()).map(([pair, fallback]) => [...pair, fallback])
  ),
  examples: [
    [new PyDict([["a", 1n]]), "a"],
    [new PyDict([["a", null]]), "a", 0n],
    [new PyDict([["a", 1n]]), "b"],
    [new PyDict([["a", 1n]]), "b", 0n],
    [new PyDict([[1n, "one"]]), 1],
    [new PyDict([[1n, "one"]]), true],
    [new PyDict(), [1n]],
    [new PyDict(), new PyDict()],
  ],
  mutants: {
    "returns the fallback for a key that holds None": ([entries, key, fallback]) => {
      const found = pyGet(entries ?? null, key ?? null);
      return found === null ? (fallback ?? null) : found;
    },
  },
});

/** A position into a sequence of a few items: inside it, just outside, or far away. */
function position(): fc.Arbitrary<PyValue> {
  return fc.oneof<fc.Arbitrary<PyValue>[]>(
    fc.bigInt({ min: -6n, max: 6n }),
    fc.boolean(),
    pyInt(),
    lookedUp()
  );
}

function sequence(): fc.Arbitrary<PyValue> {
  const items = fc.array(pyAny(), { maxLength: 4 });
  return fc.oneof<fc.Arbitrary<PyValue>[]>(
    items,
    items.map((list): PyValue => new PyTuple(list)),
    pyStr(),
    pyBytes()
  );
}

parity({
  name: "operator.getitem",
  target: { module: OPERATOR, fn: "getitem" },
  source: null,
  port: ([container, key]) => pyGetItem(container ?? null, key ?? null),
  inputs: fc.oneof(
    { weight: 3, arbitrary: dictAndKey() },
    { weight: 4, arbitrary: args(sequence(), position()) },
    { weight: 2, arbitrary: args(pyAny(), lookedUp()) }
  ),
  examples: [
    [new PyDict([["a", 1n]]), "a"],
    [new PyDict([["a", 1n]]), "b"],
    [new PyDict(), [1n]],
    [[1n, 2n], 1n],
    [[1n, 2n], -1n],
    [[1n, 2n], 2n],
    [[1n, 2n], -3n],
    [[1n, 2n], true],
    [[1n, 2n], 1],
    [[1n, 2n], "0"],
    [[1n], 10n ** 30n],
    ["😀a", 1n],
    ["😀a", -1n],
    ["a\ud83d", 1n],
    ["abc", "a"],
    [new Uint8Array([7, 8]), 1n],
    [new PyTuple([1n]), 0n],
    [5n, 0n],
    [null, "a"],
    [new PySet([1n]), 0n],
  ],
  mutants: {
    "indexes a str by UTF-16 unit": ([container, key]) => {
      if (typeof container !== "string" || typeof key !== "bigint") {
        return pyGetItem(container ?? null, key ?? null);
      }
      const unit = container.at(Number(key));
      if (unit === undefined) throw new PyError("IndexError");
      return unit;
    },
    "returns None for a missing key": ([container, key]) =>
      container instanceof PyDict
        ? container.get(key ?? null)
        : pyGetItem(container ?? null, key ?? null),
  },
});

/** A container together with an item that is often inside it. */
function containerAndItem(): fc.Arbitrary<PyValue[]> {
  return fc.tuple(pyAny(), lookedUp(), fc.nat()).map(([container, other, pick]) => {
    const inside =
      Array.isArray(container) ||
      container instanceof PyTuple ||
      container instanceof PyDict ||
      container instanceof PySet ||
      typeof container === "string" ||
      container instanceof Uint8Array
        ? pyIter(container)
        : [];
    const own = inside[pick % (inside.length + 1)];
    return [container, own === undefined || holdsNaN(own) ? other : own];
  });
}

parity({
  name: "operator.contains.any",
  target: { module: OPERATOR, fn: "contains" },
  source: null,
  port: ([container, item]) => pyContains(container ?? null, item ?? null),
  inputs: fc.oneof(
    { weight: 5, arbitrary: containerAndItem() },
    { weight: 2, arbitrary: args(pyStr(), pyStr()) },
    // A str and one UTF-16 unit of it, which is half a character wherever the str holds one
    // past U+FFFF.
    {
      weight: 2,
      arbitrary: fc
        .tuple(pyStr(), fc.nat())
        .map(([text, pick]): PyValue[] => [text, text.charAt(pick % (text.length + 1))]),
    },
    { weight: 1, arbitrary: args(pyBytes(), fc.oneof(pyBytes(), pyInt())) },
    { weight: 1, arbitrary: args(sequence(), lookedUp()) }
  ),
  examples: [
    ["no rate_limits here", "rate_limits"],
    [["rate_limits"], "rate_limits"],
    [new PyDict([["rate_limits", null]]), "rate_limits"],
    ["abc", ""],
    ["", ""],
    ["😀", "\ud83d"],
    ["a😀b", "😀b"],
    ["abc", 1n],
    ["abc", null],
    [[1n, 2n], 1],
    [[1n, 2n], true],
    [[NaN], NaN],
    [new PyTuple(["a"]), "a"],
    [new PyDict(), [1n]],
    [new PySet([1n]), [1n]],
    [new Uint8Array([1, 2, 3]), 2n],
    [new Uint8Array([1, 2, 3]), true],
    [new Uint8Array([1, 2, 3]), new Uint8Array([2, 3])],
    [new Uint8Array([1, 2, 3]), 256n],
    [new Uint8Array([1, 2, 3]), 2n ** 200n + 1n],
    [new Uint8Array([1, 2, 3]), "a"],
    [new Uint8Array([1, 2, 3]), 1.5],
    [5n, 5n],
    [null, null],
  ],
  mutants: {
    "searches a str by UTF-16 unit": ([container, item]) =>
      typeof container === "string" && typeof item === "string"
        ? container.includes(item)
        : pyContains(container ?? null, item ?? null),
    "finds nothing in a value that holds nothing": ([container, item]) => {
      const holds = container !== null && typeof container === "object";
      return holds || typeof container === "string"
        ? pyContains(container ?? null, item ?? null)
        : false;
    },
  },
});

/** Not a set of several members: the order Python visits them in is not reproduced. */
function ordered(): fc.Arbitrary<PyValue> {
  return pyAny().filter((value) => !(value instanceof PySet && value.size > 1));
}

parity({
  name: "builtins.list",
  target: { module: BUILTINS, fn: "list" },
  source: null,
  port: ([value]) => [...pyIter(value ?? null)],
  inputs: fc.oneof(args(ordered()), args(pyStr()), args(pyBytes())),
  examples: [
    ["a😀b"],
    ["a\ud83db"],
    [""],
    [new Uint8Array([0, 255])],
    [
      new PyDict([
        ["b", 1n],
        ["a", 2n],
      ]),
    ],
    [new PyTuple([1n, "a"])],
    [new PySet(["a"])],
    [[[]]],
    [null],
    [5n],
    [1.5],
    [true],
  ],
  mutants: {
    "walks a str by UTF-16 unit": ([value]) =>
      typeof value === "string" ? value.split("") : [...pyIter(value ?? null)],
    "walks the values of a dict": ([value]) =>
      value instanceof PyDict ? value.values() : [...pyIter(value ?? null)],
  },
});

// How to read a recording. It is ASCII: a character outside printable ASCII is written as
// `\u` and exactly four hex digits, and a hex digit that follows is the next character. One
// recorded row of `reversed` holds U+0F6A directly before `d`, which reads like one longer
// escape and is not one: five code points go in and five items come out.
test("a `\\u` escape in a recording takes four hex digits, so the row with U+0F6A before `d` has five items", () => {
  const items = ["\u0f2c", "\u{104c4}", "\u0f6a", "d", "\u0327"];
  const input = items.join("");
  // The row as the file spells it.
  expect(canonical(encodeWire(input))).toBe('"\\u0f2c\\ud801\\udcc4\\u0f6ad\\u0327"');
  expect([...input].length).toBe(5);
  expect(recordedAnswer("reversed", [input])).toEqual({ returned: [...items].reverse() });
});

parity({
  name: "reversed",
  target: { module: "parity.expressions", fn: "reversed_list" },
  source: "parity/expressions.py",
  port: ([value]) => pyReversed(value ?? null),
  inputs: fc.oneof(args(pyAny()), args(pyStr()), args(pyBytes())),
  examples: [
    [[1n, 2n, 3n]],
    [new PyTuple([1n, 2n])],
    [
      new PyDict([
        ["a", 1n],
        ["b", 2n],
      ]),
    ],
    ["a😀b"],
    [new Uint8Array([1, 2])],
    [new PySet([1n])],
    [new PySet([], true)],
    [null],
    [5n],
  ],
  mutants: {
    "reverses a set": ([value]) =>
      value instanceof PySet ? value.values().reverse() : pyReversed(value ?? null),
    "reverses a str by UTF-16 unit": ([value]) =>
      typeof value === "string" ? value.split("").reverse() : pyReversed(value ?? null),
  },
});
