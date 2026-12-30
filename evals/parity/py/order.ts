/**
 * The order Python puts two str values or two numbers in.
 *
 * Only these two cases: they are what `json.dumps(sort_keys=True)` needs. Ordering of lists,
 * tuples and sets, and the TypeError for a pair Python cannot order, are not here yet.
 */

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
