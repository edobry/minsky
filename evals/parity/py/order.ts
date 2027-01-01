/**
 * The order Python puts two values in, and `sorted`.
 *
 * `compareStr` and `compareNumbers` order two values of one kind. `pyLessThan` is `a < b` for any
 * two values, with the TypeError Python raises for a pair it cannot order. `pySorted` is
 * `sorted(items)`, also with a `key` and in reverse.
 *
 * Not reproduced, and refused with a plain Error instead of a guess:
 *   - `sorted` over NaN or over sets. `<` is not a total order there, so the result depends on
 *     the order the sorting algorithm happens to compare in.
 */
import { isPyNumber, PyError, pyEq, PySet, PyTuple, pyTypeName, type PyValue } from "./values";

/**
 * Negative, zero or positive as `a < b`, `a == b` or `a > b` for two str values.
 *
 * Python compares code points. JavaScript's `<` compares UTF-16 units, which puts every
 * character past U+FFFF (stored as two units starting at 0xD800) before U+E000..U+FFFF.
 */
export function compareStr(a: string, b: string): number {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const left = a.codePointAt(i) ?? 0;
    const right = b.codePointAt(j) ?? 0;
    if (left !== right) return left < right ? -1 : 1;
    i += left > 0xffff ? 2 : 1;
    j += right > 0xffff ? 2 : 1;
  }
  return a.length - i - (b.length - j);
}

/**
 * Negative, zero or positive as `a < b`, `a == b` or `a > b` for two numbers, where a bool counts
 * as 0 or 1 and an int is compared with a float exactly, not after rounding it to a float.
 *
 * NaN is not ordered against anything, and this function has no answer for it: it throws.
 */
export function compareNumbers(a: boolean | bigint | number, b: boolean | bigint | number): number {
  const left = typeof a === "boolean" ? (a ? 1n : 0n) : a;
  const right = typeof b === "boolean" ? (b ? 1n : 0n) : b;
  if (Number.isNaN(left) || Number.isNaN(right)) {
    throw new Error("the order of NaN against another number is not reproduced");
  }
  // JavaScript compares a bigint with a number by their exact mathematical values.
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

function isNaNValue(value: PyValue): boolean {
  return typeof value === "number" && Number.isNaN(value);
}

function bytesLess(a: Uint8Array, b: Uint8Array): boolean {
  const shared = Math.min(a.length, b.length);
  for (let index = 0; index < shared; index += 1) {
    const left = a[index] ?? 0;
    const right = b[index] ?? 0;
    if (left !== right) return left < right;
  }
  return a.length < b.length;
}

type Less = (a: PyValue, b: PyValue) => boolean;

/** Python orders two lists or tuples by their first unequal pair of items, then by length. */
function sequenceLess(a: readonly PyValue[], b: readonly PyValue[], less: Less): boolean {
  const shared = Math.min(a.length, b.length);
  for (let index = 0; index < shared; index += 1) {
    const left = a[index] ?? null;
    const right = b[index] ?? null;
    if (!pyEq(left, right)) return less(left, right);
  }
  return a.length < b.length;
}

function lessThan(a: PyValue, b: PyValue, refuse: (what: string) => void): boolean {
  if (isPyNumber(a) && isPyNumber(b)) {
    if (isNaNValue(a) || isNaNValue(b)) {
      refuse("NaN");
      return false;
    }
    return compareNumbers(a, b) < 0;
  }
  if (typeof a === "string" && typeof b === "string") return compareStr(a, b) < 0;
  if (a instanceof Uint8Array && b instanceof Uint8Array) return bytesLess(a, b);
  const nested: Less = (x, y) => lessThan(x, y, refuse);
  if (Array.isArray(a) && Array.isArray(b)) return sequenceLess(a, b, nested);
  if (a instanceof PyTuple && b instanceof PyTuple) return sequenceLess(a.items, b.items, nested);
  if (a instanceof PySet && b instanceof PySet) {
    refuse("sets");
    // `<` between two sets asks whether the left one is a proper subset of the right one.
    return a.size < b.size && a.values().every((item) => b.has(item));
  }
  throw new PyError(
    "TypeError",
    `'<' not supported between instances of '${pyTypeName(a)}' and '${pyTypeName(b)}'`
  );
}

/**
 * `a < b` for any two values. Numbers are ordered across bool, int and float, and NaN is less
 * than nothing. Two str values are ordered by code point, two bytes values by byte, two lists or
 * two tuples by their first unequal pair of items. Two sets are ordered by inclusion. Every
 * other pair, None with anything and two dicts included, raises TypeError.
 */
export function pyLessThan(a: PyValue, b: PyValue): boolean {
  return lessThan(a, b, () => {});
}

export interface SortOptions<Item> {
  /** What to order an item by. Python asks for it once per item, in the order they come. */
  readonly key?: (item: Item) => PyValue;
  readonly reverse?: boolean;
}

/**
 * `sorted(items)`: a new list in ascending order, where equal items keep the order they came
 * in. An item that cannot be ordered against another raises TypeError; a single item is never
 * compared, so `sorted([None])` is `[None]`.
 *
 * With `reverse` the order is descending, and equal items still keep the order they came in: the
 * result is not the ascending list read backwards.
 */
export function pySorted<Item extends PyValue>(
  items: Iterable<Item>,
  options: SortOptions<Item> = {}
): Item[] {
  const { key = (item: Item): PyValue => item, reverse = false } = options;
  const less: Less = (a, b) =>
    lessThan(a, b, (what) => {
      throw new Error(`sorted() over ${what} is not reproduced: the result depends on the order`);
    });
  type Keyed = { readonly key: PyValue; readonly item: Item };
  const merge = (list: Keyed[]): Keyed[] => {
    if (list.length < 2) return list;
    const middle = Math.floor(list.length / 2);
    const left = merge(list.slice(0, middle));
    const right = merge(list.slice(middle));
    const out: Keyed[] = [];
    let i = 0;
    let j = 0;
    for (;;) {
      const fromLeft = left[i];
      const fromRight = right[j];
      if (fromLeft === undefined || fromRight === undefined) break;
      // The right item goes first only when it belongs strictly before the left one, which keeps
      // equal items in order.
      const before = reverse
        ? less(fromLeft.key, fromRight.key)
        : less(fromRight.key, fromLeft.key);
      if (before) {
        out.push(fromRight);
        j += 1;
      } else {
        out.push(fromLeft);
        i += 1;
      }
    }
    return [...out, ...left.slice(i), ...right.slice(j)];
  };
  // The items are taken first and their keys asked for afterwards, as Python does.
  const taken = [...items];
  return merge(taken.map((item) => ({ key: key(item), item }))).map(({ item }) => item);
}
