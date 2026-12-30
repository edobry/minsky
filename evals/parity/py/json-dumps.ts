/**
 * `json.dumps` as CPython 3.13 writes it, for the options the benchmark uses.
 *
 * The benchmark hashes this text (the harness fingerprint, the digest of a generated
 * configuration) and compares stored hashes with fresh ones, so the text must match byte for
 * byte: `1.0` for a float and `1` for an int, `, ` and `: ` unless told otherwise, keys sorted
 * before they are turned into text, and `\uXXXX` for everything outside printable ASCII.
 *
 * Not reproduced, and refused with a plain Error instead of a guess:
 *   - an int of more than 4300 digits, which Python refuses to print;
 *   - `skipkeys`, `default`, `cls` and `check_circular`: no value that reaches this function can
 *     contain itself, and the benchmark passes none of the others.
 */
import { pyFloatRepr } from "./float";
import { compareNumbers, compareStr } from "./order";
import { isPyNumber, PyDict, PyError, PyTuple, pyTypeName, type PyValue } from "./values";

export interface DumpsOptions {
  /** `sort_keys`. */
  sortKeys?: boolean;
  /** `ensure_ascii`; true when absent, as in Python. */
  ensureAscii?: boolean;
  /** `indent`: a number of spaces, or the text of one level. Null or absent writes one line. */
  indent?: bigint | string | null;
  /** `separators`: between items, and between a key and its value. */
  separators?: readonly [string, string] | null;
  /** `allow_nan`; true when absent, as in Python. */
  allowNan?: boolean;
}

interface Dialect {
  sortKeys: boolean;
  ensureAscii: boolean;
  /** The text of one level of indentation, or null for one line. */
  indent: string | null;
  itemSeparator: string;
  keySeparator: string;
  allowNan: boolean;
}

const MAX_INT_DIGITS = 4300;
const MAX_DEPTH = 500;

const SHORT_ESCAPES: Record<string, string> = {
  '"': '\\"',
  "\\": "\\\\",
  "\b": "\\b",
  "\f": "\\f",
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
};

/** A str as a JSON string. A character past U+FFFF is written as its two UTF-16 escapes. */
function quote(text: string, ensureAscii: boolean): string {
  let out = '"';
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    const char = text.charAt(index);
    const short = SHORT_ESCAPES[char];
    if (short !== undefined) out += short;
    else if (unit < 0x20 || (ensureAscii && unit > 0x7e)) {
      out += `\\u${unit.toString(16).padStart(4, "0")}`;
    } else out += char;
  }
  return `${out}"`;
}

function intText(value: bigint): string {
  const text = value.toString();
  if (text.length - (value < 0n ? 1 : 0) > MAX_INT_DIGITS) {
    throw new Error(
      "an int of more than 4300 digits is not reproduced: Python refuses to print it"
    );
  }
  return text;
}

function floatText(value: number, dialect: Dialect): string {
  if (Number.isFinite(value)) return pyFloatRepr(value);
  if (!dialect.allowNan) {
    throw new PyError(
      "ValueError",
      `Out of range float values are not JSON compliant: ${pyFloatRepr(value)}`
    );
  }
  if (Number.isNaN(value)) return "NaN";
  return value > 0 ? "Infinity" : "-Infinity";
}

function keyText(key: PyValue, dialect: Dialect): string {
  if (typeof key === "string") return key;
  if (typeof key === "number") return floatText(key, dialect);
  if (key === null) return "null";
  if (typeof key === "boolean") return key ? "true" : "false";
  if (typeof key === "bigint") return intText(key);
  throw new PyError(
    "TypeError",
    `keys must be str, int, float, bool or None, not ${pyTypeName(key)}`
  );
}

/**
 * The entries in the order `sorted(d.items())` gives. Python sorts the keys as they are, before
 * any becomes text: `{10: .., 9: ..}` is written 9 first, `{"10": .., "9": ..}` "10" first.
 *
 * Two or more keys that are not all str or all numbers always end in a TypeError: either Python
 * cannot order two of them (a str against an int, None against anything), or it can (bytes,
 * tuples, frozensets) and then refuses the first key it has to write. Which message it gives
 * depends on the pair its sort compares first; only the class is reproduced.
 */
function sortedEntries(entries: [PyValue, PyValue][]): [PyValue, PyValue][] {
  if (entries.length < 2) return entries;
  const keys = entries.map(([key]) => key);
  if (keys.every((key) => typeof key === "string")) {
    return [...entries].sort(([a], [b]) => compareStr(a as string, b as string));
  }
  if (keys.every((key) => isPyNumber(key))) {
    return [...entries].sort(([a], [b]) =>
      compareNumbers(a as boolean | bigint | number, b as boolean | bigint | number)
    );
  }
  throw new PyError("TypeError", "these keys cannot be sorted and written as JSON object keys");
}

function write(value: PyValue, dialect: Dialect, level: number, out: string[]): void {
  const holds = value !== null && typeof value === "object" && !(value instanceof Uint8Array);
  if (holds && level >= MAX_DEPTH) {
    throw new Error(
      "a value nested deeper than 500 levels is not reproduced: Python raises RecursionError"
    );
  }
  if (value === null) out.push("null");
  else if (typeof value === "boolean") out.push(value ? "true" : "false");
  else if (typeof value === "bigint") out.push(intText(value));
  else if (typeof value === "number") out.push(floatText(value, dialect));
  else if (typeof value === "string") out.push(quote(value, dialect.ensureAscii));
  else if (value instanceof PyDict) writeDict(value, dialect, level, out);
  else if (value instanceof PyTuple) writeList(value.items, dialect, level, out);
  else if (Array.isArray(value)) writeList(value, dialect, level, out);
  else {
    throw new PyError("TypeError", `Object of type ${pyTypeName(value)} is not JSON serializable`);
  }
}

/** What goes after an opening bracket and between items at one depth, and before the close. */
function layout(dialect: Dialect, level: number): { open: string; between: string; close: string } {
  if (dialect.indent === null) return { open: "", between: dialect.itemSeparator, close: "" };
  const inner = `\n${dialect.indent.repeat(level + 1)}`;
  return {
    open: inner,
    between: `${dialect.itemSeparator}${inner}`,
    close: `\n${dialect.indent.repeat(level)}`,
  };
}

function writeList(
  items: readonly PyValue[],
  dialect: Dialect,
  level: number,
  out: string[]
): void {
  if (items.length === 0) {
    out.push("[]");
    return;
  }
  const { open, between, close } = layout(dialect, level);
  out.push("[", open);
  for (const [index, item] of items.entries()) {
    if (index > 0) out.push(between);
    write(item, dialect, level + 1, out);
  }
  out.push(close, "]");
}

function writeDict(dict: PyDict, dialect: Dialect, level: number, out: string[]): void {
  if (dict.size === 0) {
    out.push("{}");
    return;
  }
  const entries = dialect.sortKeys ? sortedEntries(dict.entries()) : dict.entries();
  const { open, between, close } = layout(dialect, level);
  out.push("{", open);
  for (const [index, [key, item]] of entries.entries()) {
    if (index > 0) out.push(between);
    out.push(quote(keyText(key, dialect), dialect.ensureAscii), dialect.keySeparator);
    write(item, dialect, level + 1, out);
  }
  out.push(close, "}");
}

function indentText(indent: bigint | string | null | undefined): string | null {
  if (indent === null || indent === undefined) return null;
  if (typeof indent === "string") return indent;
  // Python builds `' ' * indent`, which is empty for zero and for a negative count.
  return indent > 0n ? " ".repeat(Number(indent)) : "";
}

/** `json.dumps(value, **options)`. */
export function pyJsonDumps(value: PyValue, options: DumpsOptions = {}): string {
  const indent = indentText(options.indent);
  // With an indent Python drops the space after the comma, unless separators were given.
  const [itemSeparator, keySeparator] = options.separators ?? [indent === null ? ", " : ",", ": "];
  const out: string[] = [];
  write(
    value,
    {
      sortKeys: options.sortKeys ?? false,
      ensureAscii: options.ensureAscii ?? true,
      indent,
      itemSeparator,
      keySeparator,
      allowNan: options.allowNan ?? true,
    },
    0,
    out
  );
  return out.join("");
}
