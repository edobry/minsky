/**
 * `json.loads` as CPython 3.13 reads a str.
 *
 * What a standard `JSON.parse` gets wrong for the benchmark: it turns `1` and `1.0` into the
 * same number (Python keeps an int and a float, and writes them back differently), it loses
 * integers past 2^53, it rejects `NaN` and `Infinity` (Python accepts them, and the trial
 * records contain them), and it reorders keys that look like integers.
 *
 * The reader follows the scanner in CPython's `_json.c` step by step, so that a malformed text
 * fails at the same place with the same message.
 *
 * Not reproduced, and refused with a plain Error instead of a guess:
 *   - bytes input, which Python decodes after guessing its encoding;
 *   - an int of more than 4300 digits, for which Python raises ValueError;
 *   - nesting deeper than 500 levels, where Python raises RecursionError at a depth that depends
 *     on the interpreter's stack;
 *   - the `object_hook`, `parse_float`, `parse_int`, `parse_constant`, `object_pairs_hook`, `cls`
 *     and `strict` arguments.
 */
import { PyDict, PyError, pyTypeName, type PyValue } from "./values";

const MAX_INT_DIGITS = 4300;
const MAX_DEPTH = 500;

const QUOTE = 0x22;
const BACKSLASH = 0x5c;

const SIMPLE_ESCAPES: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

/** Raised inside the reader where CPython raises StopIteration: "no value starts here". */
class NoValue extends Error {
  constructor(readonly at: number) {
    super("no value");
  }
}

/** The message of `json.JSONDecodeError(reason, text, at)`. Python counts code points. */
function decodeError(reason: string, text: string, at: number): PyError {
  // The reader stops only at an ASCII character or at the start of one it could not read, never
  // between the two halves of a character past U+FFFF, so this cut cannot split one.
  // eslint-disable-next-line custom/no-unsafe-string-truncation
  const before = text.slice(0, at);
  const lastNewline = before.lastIndexOf("\n");
  const line = before.split("\n").length;
  const column = [...before.slice(lastNewline + 1)].length + 1;
  const char = [...before].length;
  return new PyError("JSONDecodeError", `${reason}: line ${line} column ${column} (char ${char})`);
}

function isSpace(text: string, at: number): boolean {
  const char = text.charAt(at);
  return char === " " || char === "\t" || char === "\n" || char === "\r";
}

function skipSpace(text: string, at: number): number {
  let index = at;
  while (index < text.length && isSpace(text, index)) index += 1;
  return index;
}

function isDigit(text: string, at: number): boolean {
  const unit = text.charCodeAt(at);
  return unit >= 0x30 && unit <= 0x39;
}

/** Four hex digits at `at`, or -1 when one of them is no hex digit. */
function hex4(text: string, at: number): number {
  const digits = text.slice(at, at + 4);
  return /^[0-9a-fA-F]{4}$/.test(digits) ? Number.parseInt(digits, 16) : -1;
}

/** Reads a string whose opening quote is just before `start`. Returns it and the index after it. */
function readString(text: string, start: number): [string, number] {
  const begin = start - 1;
  let out = "";
  let end = start;
  for (;;) {
    let next = end;
    for (; next < text.length; next += 1) {
      const unit = text.charCodeAt(next);
      if (unit === QUOTE || unit === BACKSLASH) break;
      if (unit <= 0x1f) throw decodeError("Invalid control character at", text, next);
    }
    if (next >= text.length) throw decodeError("Unterminated string starting at", text, begin);
    out += text.slice(end, next);
    const stop = text.charCodeAt(next);
    next += 1;
    if (stop === QUOTE) return [out, next];
    if (next === text.length) throw decodeError("Unterminated string starting at", text, begin);
    const escape = text.charAt(next);
    if (escape !== "u") {
      end = next + 1;
      const plain = SIMPLE_ESCAPES[escape];
      if (plain === undefined) throw decodeError("Invalid \\escape", text, end - 2);
      out += plain;
      continue;
    }
    next += 1;
    end = next + 4;
    // CPython requires a character after the four digits, which a closed string always has.
    if (end >= text.length) throw decodeError("Invalid \\uXXXX escape", text, next - 1);
    let code = hex4(text, next);
    if (code < 0) throw decodeError("Invalid \\uXXXX escape", text, end - 5);
    const high = code >= 0xd800 && code <= 0xdbff;
    if (
      high &&
      end + 6 < text.length &&
      text.charAt(end) === "\\" &&
      text.charAt(end + 1) === "u"
    ) {
      const low = hex4(text, end + 2);
      if (low < 0) throw decodeError("Invalid \\uXXXX escape", text, end + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
        end += 6;
      }
    }
    out += String.fromCodePoint(code);
  }
}

/** Reads a number at `start`. An int stays an int of any size; a fraction or exponent makes a float. */
function readNumber(text: string, start: number): [PyValue, number] {
  let index = start;
  if (text.charAt(index) === "-") {
    index += 1;
    if (index >= text.length) throw new NoValue(start);
  }
  const first = text.charCodeAt(index);
  if (first >= 0x31 && first <= 0x39) {
    index += 1;
    while (index < text.length && isDigit(text, index)) index += 1;
  } else if (first === 0x30) {
    index += 1;
  } else {
    throw new NoValue(start);
  }
  let isFloat = false;
  if (index < text.length - 1 && text.charAt(index) === "." && isDigit(text, index + 1)) {
    isFloat = true;
    index += 2;
    while (index < text.length && isDigit(text, index)) index += 1;
  }
  if (index < text.length - 1 && (text.charAt(index) === "e" || text.charAt(index) === "E")) {
    const exponentStart = index;
    index += 1;
    if (index < text.length - 1 && (text.charAt(index) === "-" || text.charAt(index) === "+")) {
      index += 1;
    }
    while (index < text.length && isDigit(text, index)) index += 1;
    // An `e` with no digit after it is not part of the number: the caller sees it as extra text.
    if (isDigit(text, index - 1)) isFloat = true;
    else index = exponentStart;
  }
  const digits = text.slice(start, index);
  if (isFloat) return [Number(digits), index];
  if (digits.length - (digits.startsWith("-") ? 1 : 0) > MAX_INT_DIGITS) {
    throw new Error("an int of more than 4300 digits is not reproduced: Python raises ValueError");
  }
  return [BigInt(digits), index];
}

function readObject(text: string, start: number, depth: number): [PyValue, number] {
  const dict = new PyDict();
  let index = skipSpace(text, start);
  if (text.charAt(index) === "}") return [dict, index + 1];
  for (;;) {
    if (text.charAt(index) !== '"') {
      throw decodeError("Expecting property name enclosed in double quotes", text, index);
    }
    const [key, afterKey] = readString(text, index + 1);
    index = skipSpace(text, afterKey);
    if (text.charAt(index) !== ":") throw decodeError("Expecting ':' delimiter", text, index);
    index = skipSpace(text, index + 1);
    const [value, afterValue] = readValue(text, index, depth);
    // A repeated key keeps its first place and takes the last value, as a Python dict does.
    dict.set(key, value);
    index = skipSpace(text, afterValue);
    if (text.charAt(index) === "}") return [dict, index + 1];
    if (text.charAt(index) !== ",") throw decodeError("Expecting ',' delimiter", text, index);
    const comma = index;
    index = skipSpace(text, index + 1);
    if (text.charAt(index) === "}") {
      throw decodeError("Illegal trailing comma before end of object", text, comma);
    }
  }
}

function readArray(text: string, start: number, depth: number): [PyValue, number] {
  const items: PyValue[] = [];
  let index = skipSpace(text, start);
  if (text.charAt(index) === "]") return [items, index + 1];
  for (;;) {
    const [value, afterValue] = readValue(text, index, depth);
    items.push(value);
    index = skipSpace(text, afterValue);
    if (text.charAt(index) === "]") return [items, index + 1];
    if (text.charAt(index) !== ",") throw decodeError("Expecting ',' delimiter", text, index);
    const comma = index;
    index = skipSpace(text, index + 1);
    if (text.charAt(index) === "]") {
      throw decodeError("Illegal trailing comma before end of array", text, comma);
    }
  }
}

const WORDS: [string, PyValue][] = [
  ["null", null],
  ["true", true],
  ["false", false],
  ["NaN", NaN],
  ["Infinity", Infinity],
  ["-Infinity", -Infinity],
];

function readValue(text: string, start: number, depth: number): [PyValue, number] {
  if (start >= text.length) throw new NoValue(start);
  const char = text.charAt(start);
  if ((char === "{" || char === "[") && depth >= MAX_DEPTH) {
    throw new Error(
      "JSON nested deeper than 500 levels is not reproduced: Python raises RecursionError"
    );
  }
  if (char === '"') return readString(text, start + 1);
  if (char === "{") return readObject(text, start + 1, depth + 1);
  if (char === "[") return readArray(text, start + 1, depth + 1);
  for (const [word, value] of WORDS) {
    if (text.startsWith(word, start)) return [value, start + word.length];
  }
  return readNumber(text, start);
}

/** `json.loads(text)`. */
export function pyJsonLoads(text: PyValue): PyValue {
  if (text instanceof Uint8Array) {
    throw new Error("json.loads of bytes is not ported: decode the bytes first");
  }
  if (typeof text !== "string") {
    throw new PyError(
      "TypeError",
      `the JSON object must be str, bytes or bytearray, not ${pyTypeName(text)}`
    );
  }
  if (text.startsWith("\ufeff")) {
    throw decodeError("Unexpected UTF-8 BOM (decode using utf-8-sig)", text, 0);
  }
  let value: PyValue;
  let end: number;
  try {
    [value, end] = readValue(text, skipSpace(text, 0), 0);
  } catch (error) {
    if (error instanceof NoValue) throw decodeError("Expecting value", text, error.at);
    throw error;
  }
  end = skipSpace(text, end);
  if (end !== text.length) throw decodeError("Extra data", text, end);
  return value;
}
