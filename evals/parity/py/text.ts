/**
 * `str(value)`, `len(text)`, `text.strip()`, `separator.join(items)`, `text.splitlines()`,
 * `text.encode()` and the text of a file as Python gives them.
 *
 * Not reproduced, and refused with a plain Error instead of a guess:
 *   - `str()` of a set of several items, and joining one, whose order varies (see `repr.ts`);
 *   - `str()` of an int of more than 4300 digits, for which Python raises ValueError;
 *   - the text of anything but bytes.
 */
import { pyIter } from "./access";
import { pyFloatRepr } from "./float";
import { pyRepr } from "./repr";
import { PY_SPACE } from "./unicode";
import { PyError, PySet, pyTypeName, type PyValue } from "./values";

const MAX_INT_DIGITS = 4300;

/** `str(value)`: a str as it is, and any other value as `repr` writes it. */
export function pyStr(value: PyValue): string {
  if (value === null) return "None";
  switch (typeof value) {
    case "boolean":
      return value ? "True" : "False";
    case "bigint": {
      const text = value.toString();
      if (text.length - (value < 0n ? 1 : 0) > MAX_INT_DIGITS) {
        throw new Error("str() of an int of more than 4300 digits is not reproduced");
      }
      return text;
    }
    case "number":
      return pyFloatRepr(value);
    case "string":
      return value;
    default:
      return pyRepr(value);
  }
}

const SPACE = new RegExp(PY_SPACE, "v");

/**
 * `text.strip()`. Python also removes U+001C to U+001F and U+0085, which JavaScript's `trim`
 * keeps, and keeps U+FEFF, which `trim` removes.
 */
export function pyStrip(text: string): string {
  let start = 0;
  let end = text.length;
  // Every space is one UTF-16 unit.
  while (start < end && SPACE.test(text.charAt(start))) start += 1;
  while (end > start && SPACE.test(text.charAt(end - 1))) end -= 1;
  return text.slice(start, end);
}

/** What `for x in items` visits, with the words of `join` for a value it cannot visit. */
function joinable(items: PyValue): readonly PyValue[] {
  const scalar = items === null || ["boolean", "bigint", "number"].includes(typeof items);
  if (scalar) throw new PyError("TypeError", "can only join an iterable");
  if (items instanceof PySet && items.size > 1) {
    throw new Error("joining a set of several items is not reproduced");
  }
  return pyIter(items);
}

/** `separator.join(items)`: only str items can be joined. A str is joined by its characters. */
export function pyJoin(separator: string, items: PyValue): string {
  const texts = joinable(items).map((item, index) => {
    if (typeof item === "string") return item;
    throw new PyError(
      "TypeError",
      `sequence item ${index}: expected str instance, ${pyTypeName(item)} found`
    );
  });
  return texts.join(separator);
}

/** `len(text)`: the number of code points, where `text.length` counts UTF-16 units. */
export function pyLen(text: string): number {
  return [...text].length;
}

/** Where `str.splitlines` ends a line. `\r\n` together is one end. */
const LINE_ENDS = new Set([
  "\n",
  "\r",
  "\u000b",
  "\u000c",
  "\u001c",
  "\u001d",
  "\u001e",
  "\u0085",
  "\u2028",
  "\u2029",
]);

/**
 * `text.splitlines()`: the lines of a str without their ends. Python ends a line at ten
 * characters, not at `\n` alone, and U+2028 and U+2029 are among them: `JSON.stringify` writes
 * both unescaped inside a string, so one JSON line holding either comes back as two pieces.
 * No empty last line follows a final line end.
 */
export function pySplitLines(text: PyValue): string[] {
  if (typeof text !== "string") {
    throw new PyError(
      "TypeError",
      `descriptor 'splitlines' for 'str' objects doesn't apply to a '${pyTypeName(text)}' object`
    );
  }
  const lines: string[] = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charAt(index);
    if (!LINE_ENDS.has(unit)) continue;
    lines.push(text.slice(start, index));
    if (unit === "\r" && text.charAt(index + 1) === "\n") index += 1;
    start = index + 1;
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

/**
 * `text.encode()`: the UTF-8 bytes of a str. Half a surrogate pair has no UTF-8 form and raises
 * UnicodeEncodeError, where JavaScript's own encoder writes U+FFFD in its place and goes on.
 */
export function pyEncodeUtf8(text: PyValue): Uint8Array {
  if (typeof text !== "string") {
    throw new PyError(
      "TypeError",
      `descriptor 'encode' for 'str' objects doesn't apply to a '${pyTypeName(text)}' object`
    );
  }
  if (!text.isWellFormed()) {
    throw new PyError("UnicodeEncodeError", "'utf-8' codec can't encode: surrogates not allowed");
  }
  return new TextEncoder().encode(text);
}

/**
 * `Path(file).read_text(encoding="utf-8")` of a file that holds `data`: the text the bytes
 * decode to, with `\r\n` and a lone `\r` turned into `\n`, as Python's text mode does. A leading
 * U+FEFF stays, where JavaScript's decoder drops it unless told not to. Bytes that are no UTF-8
 * raise UnicodeDecodeError.
 */
export function pyReadText(data: PyValue): string {
  if (!(data instanceof Uint8Array)) {
    throw new Error(`the text of a ${pyTypeName(data)} is not reproduced`);
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "invalid data";
    throw new PyError("UnicodeDecodeError", `'utf-8' codec can't decode bytes: ${reason}`);
  }
  return text.replace(/\r\n?/g, "\n");
}
