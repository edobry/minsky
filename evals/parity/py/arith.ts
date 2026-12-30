/**
 * `a + b`, `a - b`, `a * b`, `a / b` and `sum(...)` as Python computes them.
 *
 * What plain JavaScript gets wrong for the benchmark: it adds a number to a string instead of
 * raising, it has no int that stays exact past 2^53, it returns Infinity where Python raises
 * OverflowError or ZeroDivisionError, and its `reduce` adds floats one by one where Python's
 * `sum` carries a correction term.
 *
 * Only the exception class is Python's. The message is written for a reader and is not
 * compared.
 *
 * Not reproduced, and refused with a plain Error instead of a guess:
 *   - a repetition (`'ab' * n`) of more than 1,000,000 items, which Python builds or answers
 *     with MemoryError depending on the machine.
 */
import {
  isPyInt,
  isPyNumber,
  PyError,
  pyIntValue,
  PySet,
  PyTuple,
  pyTypeName,
  type PyValue,
} from "./values";

type PyNumber = boolean | bigint | number;

const MAX_REPEATED_ITEMS = 1_000_000n;
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;
/** 2^-1022, the smallest float with full precision. */
const SMALLEST_NORMAL_EXPONENT = -1022;
const FLOAT_DIVISION_BY_ZERO = "float division by zero";

/** A bool counts as the int 0 or 1 in arithmetic. */
function numeric(value: PyNumber): bigint | number {
  return typeof value === "boolean" ? pyIntValue(value) : value;
}

/** `float(n)` for an int: the nearest float, ties to even. Past the largest float it raises. */
export function pyIntToFloat(value: bigint): number {
  const result = Number(value);
  if (!Number.isFinite(result)) {
    throw new PyError("OverflowError", "int too large to convert to float");
  }
  return result;
}

function asFloat(value: bigint | number): number {
  return typeof value === "bigint" ? pyIntToFloat(value) : value;
}

function unsupported(operator: string, a: PyValue, b: PyValue): PyError {
  return new PyError(
    "TypeError",
    `unsupported operand type(s) for ${operator}: '${pyTypeName(a)}' and '${pyTypeName(b)}'`
  );
}

/** Two ints stay an int. Anything with a float in it is float arithmetic, left operand first. */
function numbers(
  a: PyNumber,
  b: PyNumber,
  ints: (x: bigint, y: bigint) => bigint,
  floats: (x: number, y: number) => number
): PyValue {
  const x = numeric(a);
  const y = numeric(b);
  if (typeof x === "bigint" && typeof y === "bigint") return ints(x, y);
  const left = asFloat(x);
  return floats(left, asFloat(y));
}

function joinBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/** `a + b`: numbers, or two values of the same sequence type. */
export function pyAdd(a: PyValue, b: PyValue): PyValue {
  if (isPyNumber(a) && isPyNumber(b)) {
    return numbers(
      a,
      b,
      (x, y) => x + y,
      (x, y) => x + y
    );
  }
  if (typeof a === "string" && typeof b === "string") return a + b;
  if (a instanceof Uint8Array && b instanceof Uint8Array) return joinBytes(a, b);
  if (a instanceof PyTuple && b instanceof PyTuple) return new PyTuple([...a.items, ...b.items]);
  if (Array.isArray(a) && Array.isArray(b)) return [...a, ...b];
  throw unsupported("+", a, b);
}

/** `a - b`: numbers, or two sets, where the result has the type of the left one. */
export function pySub(a: PyValue, b: PyValue): PyValue {
  if (isPyNumber(a) && isPyNumber(b)) {
    return numbers(
      a,
      b,
      (x, y) => x - y,
      (x, y) => x - y
    );
  }
  if (a instanceof PySet && b instanceof PySet) {
    return new PySet(
      a.values().filter((item) => !b.has(item)),
      a.frozen
    );
  }
  throw unsupported("-", a, b);
}

type Sequence = string | PyValue[] | PyTuple | Uint8Array;

function isSequence(value: PyValue): value is Sequence {
  return (
    typeof value === "string" ||
    Array.isArray(value) ||
    value instanceof PyTuple ||
    value instanceof Uint8Array
  );
}

function sequenceLength(value: Sequence): number {
  return value instanceof PyTuple ? value.items.length : value.length;
}

function emptyOf(value: Sequence): PyValue {
  if (typeof value === "string") return "";
  if (value instanceof Uint8Array) return new Uint8Array(0);
  return value instanceof PyTuple ? new PyTuple([]) : [];
}

function repeat(value: Sequence, count: bigint): PyValue {
  if (count < INT64_MIN || count > INT64_MAX) {
    throw new PyError("OverflowError", "cannot fit 'int' into an index-sized integer");
  }
  const length = BigInt(sequenceLength(value));
  if (count <= 0n || length === 0n) return emptyOf(value);
  if (length * count > MAX_REPEATED_ITEMS) {
    throw new Error("a repetition of more than 1,000,000 items is not reproduced");
  }
  const times = Number(count);
  if (typeof value === "string") return value.repeat(times);
  if (value instanceof Uint8Array) {
    const out = new Uint8Array(value.length * times);
    for (let index = 0; index < times; index += 1) out.set(value, index * value.length);
    return out;
  }
  const items = value instanceof PyTuple ? value.items : value;
  const out: PyValue[] = [];
  for (let index = 0; index < times; index += 1) out.push(...items);
  return value instanceof PyTuple ? new PyTuple(out) : out;
}

/** `a * b`: numbers, or a sequence repeated by an int on either side. */
export function pyMul(a: PyValue, b: PyValue): PyValue {
  if (isPyNumber(a) && isPyNumber(b)) {
    return numbers(
      a,
      b,
      (x, y) => x * y,
      (x, y) => x * y
    );
  }
  if (isSequence(a) && isPyInt(b)) return repeat(a, pyIntValue(b));
  if (isPyInt(a) && isSequence(b)) return repeat(b, pyIntValue(a));
  throw unsupported("*", a, b);
}

function bitLength(value: bigint): number {
  return value.toString(2).length;
}

/** 2 to an integer power, built by doubling or halving so that no rounding can enter. */
function powerOfTwo(exponent: number): number {
  let result = 1;
  for (let step = 0; step < Math.abs(exponent); step += 1) {
    result = exponent > 0 ? result * 2 : result / 2;
  }
  return result;
}

/** `numerator * 2^shift / denominator`, rounded to the nearest int, ties to even. */
function scaledQuotient(numerator: bigint, denominator: bigint, shift: number): bigint {
  const top = shift >= 0 ? numerator << BigInt(shift) : numerator;
  const bottom = shift >= 0 ? denominator : denominator << BigInt(-shift);
  const quotient = top / bottom;
  const twice = (top % bottom) * 2n;
  if (twice > bottom || (twice === bottom && quotient % 2n === 1n)) return quotient + 1n;
  return quotient;
}

/**
 * `a / b` for two ints: the float nearest to the exact quotient. Python does not convert the
 * ints to floats first, so the result is right even when neither fits a float.
 */
function divideInts(a: bigint, b: bigint): number {
  if (b === 0n) throw new PyError("ZeroDivisionError", "division by zero");
  const sign = a < 0n !== b < 0n ? -1 : 1;
  const numerator = a < 0n ? -a : a;
  const denominator = b < 0n ? -b : b;
  if (numerator === 0n) return sign * 0;
  // The quotient lies in [2^exponent, 2^(exponent + 1)).
  const estimate = bitLength(numerator) - bitLength(denominator);
  const atLeast =
    estimate >= 0
      ? numerator >= denominator << BigInt(estimate)
      : numerator << BigInt(-estimate) >= denominator;
  const exponent = atLeast ? estimate : estimate - 1;
  // A float keeps 53 bits, and below 2^-1022 it keeps whatever is left above 2^-1074.
  const unit = Math.max(exponent, SMALLEST_NORMAL_EXPONENT) - 52;
  const mantissa = Number(scaledQuotient(numerator, denominator, -unit));
  // Two steps, so that the power of two alone never leaves the range of a float.
  const half = Math.trunc(unit / 2);
  const result = mantissa * powerOfTwo(half) * powerOfTwo(unit - half);
  if (!Number.isFinite(result)) {
    throw new PyError("OverflowError", "integer division result too large for a float");
  }
  return sign * result;
}

/** `a / b` for two numbers. Division by zero raises, also for floats. */
export function pyTrueDiv(a: PyValue, b: PyValue): PyValue {
  if (!isPyNumber(a) || !isPyNumber(b)) throw unsupported("/", a, b);
  const x = numeric(a);
  const y = numeric(b);
  if (typeof x === "bigint" && typeof y === "bigint") return divideInts(x, y);
  const left = asFloat(x);
  const right = asFloat(y);
  if (right === 0) throw new PyError("ZeroDivisionError", FLOAT_DIVISION_BY_ZERO);
  return left / right;
}

function fitsInt64(value: bigint): boolean {
  return value >= INT64_MIN && value <= INT64_MAX;
}

/**
 * `sum(items)` and `sum(items, start)`.
 *
 * Python's `sum` is not a plain loop of `+`, and the difference shows in the last digits of a
 * float total. It adds ints exactly while the running total fits 64 bits. Once the total is a
 * float it adds further floats with a correction term (Neumaier's summation) and adds small
 * ints directly. The first item that fits neither case ends that: the rest is added with `+`.
 * The items are taken one at a time, so an item that cannot be produced raises only after the
 * ones before it were added.
 */
export function pySum(items: Iterable<PyValue>, start: PyValue = 0n): PyValue {
  if (typeof start === "string") {
    throw new PyError("TypeError", "sum() can't sum strings [use ''.join(seq) instead]");
  }
  if (start instanceof Uint8Array) {
    throw new PyError("TypeError", "sum() can't sum bytes [use b''.join(seq) instead]");
  }
  const iterator = items[Symbol.iterator]();
  let result: PyValue = start;

  if (typeof result === "bigint" && fitsInt64(result)) {
    let total = result;
    for (;;) {
      const next = iterator.next();
      if (next.done) return total;
      const item = next.value;
      if (isPyInt(item)) {
        const value = pyIntValue(item);
        if (fitsInt64(value) && fitsInt64(total + value)) {
          total += value;
          continue;
        }
      }
      result = pyAdd(total, item);
      break;
    }
  }

  if (typeof result === "number") {
    let total = result;
    let correction = 0;
    const settled = () =>
      correction !== 0 && Number.isFinite(correction) ? total + correction : total;
    for (;;) {
      const next = iterator.next();
      if (next.done) return settled();
      const item = next.value;
      if (typeof item === "number") {
        const sum = total + item;
        correction += Math.abs(total) >= Math.abs(item) ? total - sum + item : item - sum + total;
        total = sum;
        continue;
      }
      if (isPyInt(item) && fitsInt64(pyIntValue(item))) {
        total += Number(pyIntValue(item));
        continue;
      }
      result = pyAdd(settled(), item);
      break;
    }
  }

  for (;;) {
    const next = iterator.next();
    if (next.done) return result;
    result = pyAdd(result, next.value);
  }
}
