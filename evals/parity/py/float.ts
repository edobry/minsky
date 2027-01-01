/**
 * Python's `repr` of a float and Python's `round`.
 *
 * Both differ from the nearest JavaScript operation in ways that reach the benchmark's files:
 * `repr(1e-07)` is `1e-07` where `String(1e-7)` is `1e-7`, a whole float prints as `3.0`, and
 * `round` settles an exact tie towards the even digit (`round(0.0009765625, 9)` is
 * `0.000976562`) where `toFixed` and `Math.round` go up.
 */
import { isPyInt, PyError, pyIntValue, pyTypeName, type PyValue } from "./values";

/** `repr(x)` for a float: the shortest digits that read back as the same float. */
export function pyFloatRepr(x: number): string {
  if (Number.isNaN(x)) return "nan";
  if (x === Infinity) return "inf";
  if (x === -Infinity) return "-inf";
  if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
  const sign = x < 0 ? "-" : "";
  const [mantissa = "", exponentText = "0"] = Math.abs(x).toExponential().split("e");
  const digits = mantissa.replace(".", "");
  const exponent = Number(exponentText);
  if (exponent < -4 || exponent >= 16) {
    const fraction = digits.length > 1 ? `.${digits.slice(1)}` : "";
    const magnitude = String(Math.abs(exponent)).padStart(2, "0");
    return `${sign}${digits.slice(0, 1)}${fraction}e${exponent < 0 ? "-" : "+"}${magnitude}`;
  }
  if (exponent < 0) return `${sign}0.${"0".repeat(-exponent - 1)}${digits}`;
  if (digits.length <= exponent + 1) {
    return `${sign}${digits}${"0".repeat(exponent + 1 - digits.length)}.0`;
  }
  return `${sign}${digits.slice(0, exponent + 1)}.${digits.slice(exponent + 1)}`;
}

/** A finite float as an exact fraction: `negative ? -1 : 1` times `numerator / 2 ** shift`. */
function exactFraction(x: number): { negative: boolean; numerator: bigint; shift: bigint } {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, x);
  const bits = view.getBigUint64(0);
  const negative = bits >> 63n === 1n;
  const biased = (bits >> 52n) & 0x7ffn;
  const fraction = bits & 0xfffffffffffffn;
  // A subnormal float has no implicit leading one and the exponent of the smallest normal one.
  const mantissa = biased === 0n ? fraction : fraction | (1n << 52n);
  const power = (biased === 0n ? 1n : biased) - 1075n;
  if (power >= 0n) return { negative, numerator: mantissa << power, shift: 0n };
  return { negative, numerator: mantissa, shift: -power };
}

/** `numerator / denominator` rounded to the nearest integer, an exact tie going to the even one. */
function divideHalfEven(numerator: bigint, denominator: bigint): bigint {
  const quotient = numerator / denominator;
  const twice = (numerator % denominator) * 2n;
  if (twice > denominator) return quotient + 1n;
  if (twice < denominator) return quotient;
  return quotient % 2n === 0n ? quotient : quotient + 1n;
}

/** CPython answers without rounding outside this range of digits (floatobject.c). */
const MAX_DIGITS = 323n;
const MIN_DIGITS = -308n;

function roundFloat(x: number, digits: bigint | null): PyValue {
  if (digits === null) {
    if (Number.isNaN(x)) throw new PyError("ValueError", "cannot convert float NaN to integer");
    if (!Number.isFinite(x)) {
      throw new PyError("OverflowError", "cannot convert float infinity to integer");
    }
    const { negative, numerator, shift } = exactFraction(x);
    const rounded = divideHalfEven(numerator, 1n << shift);
    return negative ? -rounded : rounded;
  }
  if (!Number.isFinite(x) || x === 0) return x;
  if (digits > MAX_DIGITS) return x;
  if (digits < MIN_DIGITS) return x < 0 ? -0 : 0;
  const { negative, numerator, shift } = exactFraction(x);
  const scale = 10n ** (digits < 0n ? -digits : digits);
  const rounded =
    digits >= 0n
      ? divideHalfEven(numerator * scale, 1n << shift)
      : divideHalfEven(numerator, (1n << shift) * scale);
  // Reading decimal digits back is correctly rounded, which a division of two floats is not.
  const magnitude = Number(digits >= 0n ? `${rounded}e-${digits}` : `${rounded * scale}`);
  if (!Number.isFinite(magnitude)) {
    throw new PyError("OverflowError", "rounded value too large to represent");
  }
  return negative ? -magnitude : magnitude;
}

function roundInt(x: bigint, digits: bigint | null): bigint {
  if (digits === null || digits >= 0n) return x;
  const scale = 10n ** -digits;
  const negative = x < 0n;
  const rounded = divideHalfEven(negative ? -x : x, scale) * scale;
  return negative ? -rounded : rounded;
}

/**
 * `round(value)` and `round(value, ndigits)`. A float rounded without `ndigits` gives an int, as
 * in Python; with `ndigits` it gives a float. An int stays an int.
 */
export function pyRound(value: PyValue, ndigits: PyValue = null): PyValue {
  let digits: bigint | null = null;
  if (ndigits !== null) {
    if (!isPyInt(ndigits)) {
      throw new PyError(
        "TypeError",
        `'${pyTypeName(ndigits)}' object cannot be interpreted as an integer`
      );
    }
    digits = pyIntValue(ndigits);
  }
  if (typeof value === "number") return roundFloat(value, digits);
  if (isPyInt(value)) return roundInt(pyIntValue(value), digits);
  throw new PyError("TypeError", `type ${pyTypeName(value)} doesn't define __round__ method`);
}
