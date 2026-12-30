/**
 * `repr(value)`: the text of a value as Python writes it in a list, in `{value!r}` and in many
 * error messages.
 *
 * Refused with a plain Error instead of a guess: a set of more than one item, because the order
 * Python writes the items in depends on its hash seed; an int of more than 4300 digits, for which
 * Python raises ValueError; and values nested deeper than 500 levels, because the depth at which
 * Python raises RecursionError depends on its stack.
 */
import { pyStr } from "./text";
import { PY_PRINTABLE } from "./unicode";
import { PyDict, PySet, PyTuple, type PyValue } from "./values";

const PRINTABLE = new RegExp(`^${PY_PRINTABLE}$`, "v");
const NAMED: Readonly<Record<string, string>> = {
  "\\": "\\\\",
  "\t": "\\t",
  "\n": "\\n",
  "\r": "\\r",
};

/** Python writes single quotes, unless the text holds one and no double quote. */
function quoteFor(text: string): string {
  return text.includes("'") && !text.includes('"') ? '"' : "'";
}

function hex(code: number): string {
  if (code <= 0xff) return `\\x${code.toString(16).padStart(2, "0")}`;
  if (code <= 0xffff) return `\\u${code.toString(16).padStart(4, "0")}`;
  return `\\U${code.toString(16).padStart(8, "0")}`;
}

function strRepr(text: string): string {
  const quote = quoteFor(text);
  let out = "";
  for (const char of text) {
    if (char === quote) out += `\\${char}`;
    else if (PRINTABLE.test(char) && char !== "\\") out += char;
    else out += NAMED[char] ?? hex(char.codePointAt(0) ?? 0);
  }
  return quote + out + quote;
}

function bytesRepr(data: Uint8Array): string {
  const text = Array.from(data, (byte) => String.fromCharCode(byte)).join("");
  const quote = quoteFor(text);
  let out = "";
  for (const char of text) {
    if (char === quote) out += `\\${char}`;
    else if (char >= " " && char <= "~" && char !== "\\") out += char;
    else out += NAMED[char] ?? hex(char.charCodeAt(0));
  }
  return `b${quote}${out}${quote}`;
}

const MAX_DEPTH = 500;

/** `repr(value)` for every value the value model holds, nested. */
export function pyRepr(value: PyValue): string {
  return written(value, 0);
}

type Container = PyValue[] | PyTuple | PyDict | PySet;

function isContainer(value: PyValue): value is Container {
  return (
    Array.isArray(value) ||
    value instanceof PyTuple ||
    value instanceof PyDict ||
    value instanceof PySet
  );
}

/** The text of a value that `depth` containers are around. */
function written(value: PyValue, depth: number): string {
  if (typeof value === "string") return strRepr(value);
  if (value instanceof Uint8Array) return bytesRepr(value);
  if (!isContainer(value)) return pyStr(value);
  if (depth >= MAX_DEPTH) {
    throw new Error(`repr() of values nested more than ${MAX_DEPTH} deep is not reproduced`);
  }
  const inner = (item: PyValue) => written(item, depth + 1);
  if (Array.isArray(value)) return `[${value.map(inner).join(", ")}]`;
  if (value instanceof PyTuple) {
    const items = value.items.map(inner);
    return items.length === 1 ? `(${items[0]},)` : `(${items.join(", ")})`;
  }
  if (value instanceof PyDict) {
    const entries = [...value.entries()].map(([key, item]) => `${inner(key)}: ${inner(item)}`);
    return `{${entries.join(", ")}}`;
  }
  return setRepr(value, depth);
}

function setRepr(value: PySet, depth: number): string {
  const items = [...value.values()];
  if (items.length > 1) {
    throw new Error("repr() of a set of several items is not reproduced: their order varies");
  }
  const body =
    items.length === 0 ? "" : `{${items.map((item) => written(item, depth + 1)).join("")}}`;
  if (value.frozen) return `frozenset(${body})`;
  return items.length === 0 ? "set()" : body;
}
