/** `int(value)`: the whole number a bool, an int, a float, a str or bytes stands for. */
import { pyRepr } from "./repr";
import { PY_DIGIT, PY_SPACE } from "./unicode";
import { isPyInt, PyError, pyIntValue, pyTypeName, type PyValue } from "./values";

const MAX_INT_DIGITS = 4300;
/** Whitespace outside ASCII, which Python turns into a space before it reads the digits. */
const WIDE_SPACE = new RegExp(`[${PY_SPACE}--[\\0-\\x7f]]`, "gv");
const DIGIT = new RegExp(PY_DIGIT, "gv");
/** Around the digits Python skips what C's `isspace` accepts: not U+001C to U+001F. */
const NUMBER = /^[\t-\r ]*([+-]?)([0-9]+(?:_[0-9]+)*)/;
const REST = /^[\t-\r ]*$/;
/** Python cuts the value an error message shows after this many characters. */
const SHOWN = 200;

/**
 * The value of a decimal digit of any script. Unicode keeps the ten digits of a script together
 * and in order, and puts every such block at a multiple of ten from the start of its run.
 */
function digitValue(digit: string): string {
  const code = digit.codePointAt(0) ?? 0;
  let first = code;
  const isDigit = new RegExp(`^${PY_DIGIT}$`, "v");
  while (isDigit.test(String.fromCodePoint(first - 1))) first -= 1;
  return String((code - first) % 10);
}

function parsed(text: string, shown: PyValue): bigint {
  const invalid = () => {
    const value = [...pyRepr(shown)].slice(0, SHOWN).join("");
    return new PyError("ValueError", `invalid literal for int() with base 10: ${value}`);
  };
  const found = NUMBER.exec(text);
  if (found === null) throw invalid();
  // Python reads up to a NUL character, counts the digits, and then finds the NUL.
  const [rest = "", ...afterNul] = text.slice(found[0].length).split("\0");
  if (!REST.test(rest)) throw invalid();
  const digits = (found[2] ?? "").replaceAll("_", "");
  if (digits.length > MAX_INT_DIGITS) {
    throw new PyError(
      "ValueError",
      `Exceeds the limit (${MAX_INT_DIGITS} digits) for integer string conversion: value has ` +
        `${digits.length} digits; use sys.set_int_max_str_digits() to increase the limit`
    );
  }
  if (afterNul.length > 0) throw invalid();
  const size = BigInt(digits);
  return found[1] === "-" ? -size : size;
}

/**
 * `int(value)`. A float loses its fraction. A str may have a sign, single underscores between
 * digits, whitespace around it, and digits of any script: `int('٣')` is 3. The whitespace is not
 * that of `strip()`: U+0085 is skipped and U+001C is refused.
 */
export function pyInt(value: PyValue): bigint {
  if (isPyInt(value)) return pyIntValue(value);
  if (typeof value === "number") {
    if (Number.isNaN(value)) {
      throw new PyError("ValueError", "cannot convert float NaN to integer");
    }
    if (!Number.isFinite(value)) {
      throw new PyError("OverflowError", "cannot convert float infinity to integer");
    }
    return BigInt(Math.trunc(value));
  }
  if (typeof value === "string") {
    return parsed(value.replace(WIDE_SPACE, " ").replace(DIGIT, digitValue), value);
  }
  if (value instanceof Uint8Array) {
    return parsed(Array.from(value, (byte) => String.fromCharCode(byte)).join(""), value);
  }
  throw new PyError(
    "TypeError",
    `int() argument must be a string, a bytes-like object or a real number, not ` +
      `'${pyTypeName(value)}'`
  );
}
