/**
 * Reaching into a value the way Python does: `value.get(...)`, `value[key]`, `item in value`
 * and `for x in value`.
 *
 * The benchmark reads parsed JSON it did not write, and what it does with a value of the wrong
 * type is part of its behaviour: `5.get('type')` raises AttributeError, `'abc'['usage']` raises
 * TypeError, `'rate_limits' in 'no rate_limits here'` is true. A port that tests `instanceof`
 * and moves on answers such inputs differently, so every access goes through a function here.
 *
 * The exception class is Python's, and so are the messages of `value[key]` and of a method that
 * is not there: checks of code that reads files compare them. The other messages are written for
 * a reader.
 */
import { pyRepr } from "./repr";
import {
  isPyInt,
  PyDict,
  pyEq,
  PyError,
  pyIntValue,
  PySet,
  PyTuple,
  pyTypeName,
  type PyValue,
} from "./values";

/** The methods only a dict has, among the types parsed JSON and the wire hold. */
export type DictMethod = "get" | "items" | "keys" | "values";

/**
 * The dict behind `value.get`, `value.values`, `value.items` or `value.keys`. Any other type has
 * no such attribute and raises AttributeError.
 */
export function pyDictMethod(value: PyValue, method: DictMethod): PyDict {
  if (value instanceof PyDict) return value;
  throw new PyError("AttributeError", `'${pyTypeName(value)}' object has no attribute '${method}'`);
}

/** `value.get(key)` and `value.get(key, fallback)`. */
export function pyGet(value: PyValue, key: PyValue, fallback: PyValue = null): PyValue {
  return pyDictMethod(value, "get").get(key, fallback);
}

/** The characters of a str as Python counts them: code points, half a surrogate pair included. */
export function codePoints(text: string): string[] {
  return Array.from(text);
}

/**
 * What `for x in value` visits: the items of a list or tuple, the keys of a dict, the members of
 * a set, the characters of a str, the bytes of a bytes value as ints. Anything else raises
 * TypeError.
 */
export function pyIter(value: PyValue): readonly PyValue[] {
  if (Array.isArray(value)) return value;
  if (value instanceof PyTuple) return value.items;
  if (value instanceof PyDict) return value.keys();
  if (value instanceof PySet) return value.values();
  if (typeof value === "string") return codePoints(value);
  if (value instanceof Uint8Array) return Array.from(value, (byte) => BigInt(byte));
  throw new PyError("TypeError", `'${pyTypeName(value)}' object is not iterable`);
}

/**
 * What `reversed(value)` visits: a list, tuple, str, bytes value or the keys of a dict, last
 * first. A set has no order to reverse and raises TypeError, as does anything `for` cannot visit.
 */
export function pyReversed(value: PyValue): PyValue[] {
  const ordered =
    Array.isArray(value) ||
    value instanceof PyTuple ||
    value instanceof PyDict ||
    typeof value === "string" ||
    value instanceof Uint8Array;
  if (!ordered) throw new PyError("TypeError", `'${pyTypeName(value)}' object is not reversible`);
  return [...pyIter(value)].reverse();
}

function sequenceItem<T>(items: readonly T[], key: PyValue, kind: string): T {
  if (!isPyInt(key)) {
    // Python words this one another way for a str.
    const wanted =
      kind === "string"
        ? `integers, not '${pyTypeName(key)}'`
        : `integers or slices, not ${pyTypeName(key)}`;
    throw new PyError("TypeError", `${kind} indices must be ${wanted}`);
  }
  const index = pyIntValue(key);
  if (BigInt.asIntN(64, index) !== index) {
    throw new PyError("IndexError", "cannot fit 'int' into an index-sized integer");
  }
  const length = BigInt(items.length);
  const position = index < 0n ? index + length : index;
  const item = position >= 0n && position < length ? items[Number(position)] : undefined;
  if (item === undefined)
    throw new PyError("IndexError", `${kind === "byte" ? "" : `${kind} `}index out of range`);
  return item;
}

/** The key, as KeyError shows it. A set of several items has no text that is always the same. */
function keyMessage(key: PyValue): string {
  try {
    return pyRepr(key);
  } catch {
    // intentional-swallow: the class of the error is what callers go by
    return "a key that holds a set";
  }
}

/**
 * `container[key]`: the value under a dict key (KeyError when absent), or the item at an int
 * position of a list, tuple, str or bytes (IndexError past the end, TypeError for a key that is
 * no int). A slice is not a value the wire carries and is not handled. Any other container
 * raises TypeError.
 */
export function pyGetItem(container: PyValue, key: PyValue): PyValue {
  if (container instanceof PyDict) {
    if (!container.has(key)) throw new PyError("KeyError", keyMessage(key));
    return container.get(key);
  }
  if (Array.isArray(container)) return sequenceItem<PyValue>(container, key, "list");
  if (container instanceof PyTuple) return sequenceItem(container.items, key, "tuple");
  if (typeof container === "string") return sequenceItem(codePoints(container), key, "string");
  if (container instanceof Uint8Array) {
    return BigInt(sequenceItem(Array.from(container), key, "byte"));
  }
  throw new PyError("TypeError", `'${pyTypeName(container)}' object is not subscriptable`);
}

function holdsRun<T>(items: readonly T[], run: readonly T[]): boolean {
  for (let start = 0; start + run.length <= items.length; start += 1) {
    if (run.every((unit, offset) => items[start + offset] === unit)) return true;
  }
  return false;
}

/**
 * `item in container`. A dict is asked for the key and a set for the member, so an item that
 * cannot be hashed raises TypeError there. A list or tuple is searched with `==`. A str holds
 * another str as a run of characters and raises TypeError for anything else. A bytes value holds
 * an int from 0 to 255 or a run of bytes. A value that holds nothing raises TypeError.
 */
export function pyContains(container: PyValue, item: PyValue): boolean {
  if (container instanceof PyDict || container instanceof PySet) return container.has(item);
  if (Array.isArray(container)) return container.some((member) => pyEq(member, item));
  if (container instanceof PyTuple) return container.items.some((member) => pyEq(member, item));
  if (typeof container === "string") {
    if (typeof item !== "string") {
      throw new PyError(
        "TypeError",
        `'in <string>' requires string as left operand, not ${pyTypeName(item)}`
      );
    }
    // By code point: half a surrogate pair is not inside the whole character.
    return holdsRun(codePoints(container), codePoints(item));
  }
  if (container instanceof Uint8Array) {
    if (isPyInt(item)) {
      const byte = pyIntValue(item);
      if (byte < 0n || byte > 255n) {
        throw new PyError("ValueError", "byte must be in range(0, 256)");
      }
      return container.includes(Number(byte));
    }
    if (item instanceof Uint8Array) return holdsRun(Array.from(container), Array.from(item));
    throw new PyError("TypeError", `a bytes-like object is required, not '${pyTypeName(item)}'`);
  }
  throw new PyError("TypeError", `argument of type '${pyTypeName(container)}' is not iterable`);
}
