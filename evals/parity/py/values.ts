/**
 * The values that code ported from Python works on.
 *
 * Python keeps apart things that JavaScript merges, and the benchmark's output depends on the
 * difference: `json.dumps` writes `1` for an integer and `1.0` for a float, integers have no
 * upper limit, a dictionary keeps `"10"` after `"9"` when that is the order they were added in,
 * and a tuple is not a list. So each Python type has exactly one representation here:
 *
 *   None        null
 *   bool        boolean
 *   int         bigint      never a number, so an integer cannot turn into a float unnoticed
 *   float       number
 *   str         string      a Python string counts code points, a JavaScript one UTF-16 units
 *   bytes       Uint8Array
 *   list        Array
 *   tuple       PyTuple
 *   dict        PyDict      insertion order for every key, keys compared the way Python does
 *   set         PySet       iterates in insertion order; Python's order is not defined
 *
 * The type checker then refuses `bigint + number`, which is the mistake that would otherwise
 * print `3.0` where Python prints `3`.
 */

export type PyValue =
  | null
  | boolean
  | bigint
  | number
  | string
  | Uint8Array
  | PyValue[]
  | PyTuple
  | PyDict
  | PySet;

/** An exception as Python would raise it. `pyType` is the class name, `mro` its base classes. */
export class PyError extends Error {
  readonly pyType: string;

  constructor(pyType: string, message = "") {
    super(message);
    this.name = pyType;
    this.pyType = pyType;
  }
}

const BASES: Record<string, string> = {
  AttributeError: "Exception",
  AssertionError: "Exception",
  ArithmeticError: "Exception",
  IndexError: "LookupError",
  JSONDecodeError: "ValueError",
  KeyError: "LookupError",
  LookupError: "Exception",
  OverflowError: "ArithmeticError",
  RecursionError: "RuntimeError",
  RuntimeError: "Exception",
  StopIteration: "Exception",
  TypeError: "Exception",
  UnicodeDecodeError: "UnicodeError",
  UnicodeEncodeError: "UnicodeError",
  UnicodeError: "ValueError",
  ValueError: "Exception",
  ZeroDivisionError: "ArithmeticError",
  Exception: "BaseException",
  SystemExit: "BaseException",
};

/** Whether `except <base>:` would catch this error. An unknown class is caught only by name. */
export function pyIsInstance(error: PyError, base: string): boolean {
  let current: string | undefined = error.pyType;
  while (current !== undefined) {
    if (current === base) return true;
    current = BASES[current];
  }
  return false;
}

export class PyTuple {
  readonly items: readonly PyValue[];

  constructor(items: readonly PyValue[] = []) {
    this.items = items;
  }
}

export function pyTypeName(value: PyValue): string {
  if (value === null) return "NoneType";
  switch (typeof value) {
    case "boolean":
      return "bool";
    case "bigint":
      return "int";
    case "number":
      return "float";
    case "string":
      return "str";
    default:
      break;
  }
  if (value instanceof Uint8Array) return "bytes";
  if (value instanceof PyTuple) return "tuple";
  if (value instanceof PyDict) return "dict";
  if (value instanceof PySet) return value.frozen ? "frozenset" : "set";
  return "list";
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The identity of a value as a dictionary key or set member. Two values share an identity
 * exactly when Python treats them as the same key: `1`, `1.0` and `True` are one key.
 * A list, dictionary or set raises the TypeError Python raises.
 *
 * NaN is refused with a plain Error. Python tells one NaN object from another by identity, so
 * `{nan: 1}[nan]` finds the entry only through the very same object; a JavaScript number has no
 * identity to compare.
 */
export function keyId(value: PyValue): string {
  if (value === null) return "N";
  switch (typeof value) {
    case "boolean":
      return value ? "n:1" : "n:0";
    case "bigint":
      return `n:${value}`;
    case "number":
      if (Number.isNaN(value)) {
        throw new Error("NaN as a dictionary key or set member is not reproduced");
      }
      if (Number.isInteger(value)) return `n:${BigInt(value)}`;
      return `f:${value}`;
    case "string":
      return `s:${value}`;
    default:
      break;
  }
  if (value instanceof Uint8Array) return `b:${hex(value)}`;
  if (value instanceof PyTuple) return `t:${JSON.stringify(value.items.map(keyId))}`;
  if (value instanceof PySet && value.frozen) {
    return `z:${JSON.stringify(value.values().map(keyId).sort())}`;
  }
  throw new PyError("TypeError", `unhashable type: '${pyTypeName(value)}'`);
}

export class PyDict {
  private readonly slots = new Map<string, [PyValue, PyValue]>();

  constructor(entries: Iterable<readonly [PyValue, PyValue]> = []) {
    for (const [key, value] of entries) this.set(key, value);
  }

  get size(): number {
    return this.slots.size;
  }

  has(key: PyValue): boolean {
    return this.slots.has(keyId(key));
  }

  /** `d.get(key, fallback)`. For `d[key]`, which raises on a missing key, use `pyIndex`. */
  get(key: PyValue, fallback: PyValue = null): PyValue {
    const slot = this.slots.get(keyId(key));
    return slot === undefined ? fallback : slot[1];
  }

  /** Python keeps the first key object when an equal key is assigned again: `{1: a}[True] = b`. */
  set(key: PyValue, value: PyValue): this {
    const id = keyId(key);
    const slot = this.slots.get(id);
    if (slot === undefined) this.slots.set(id, [key, value]);
    else slot[1] = value;
    return this;
  }

  delete(key: PyValue): boolean {
    return this.slots.delete(keyId(key));
  }

  keys(): PyValue[] {
    return Array.from(this.slots.values(), (slot) => slot[0]);
  }

  values(): PyValue[] {
    return Array.from(this.slots.values(), (slot) => slot[1]);
  }

  entries(): [PyValue, PyValue][] {
    return Array.from(this.slots.values(), (slot) => [slot[0], slot[1]]);
  }
}

export class PySet {
  readonly frozen: boolean;
  private readonly slots = new Map<string, PyValue>();

  constructor(items: Iterable<PyValue> = [], frozen = false) {
    this.frozen = frozen;
    for (const item of items) {
      const id = keyId(item);
      if (!this.slots.has(id)) this.slots.set(id, item);
    }
  }

  get size(): number {
    return this.slots.size;
  }

  has(item: PyValue): boolean {
    return this.slots.has(keyId(item));
  }

  add(item: PyValue): this {
    const id = keyId(item);
    if (!this.slots.has(id)) this.slots.set(id, item);
    return this;
  }

  delete(item: PyValue): boolean {
    return this.slots.delete(keyId(item));
  }

  values(): PyValue[] {
    return Array.from(this.slots.values());
  }
}

/** `bool(value)`. */
export function pyTruthy(value: PyValue): boolean {
  if (value === null) return false;
  switch (typeof value) {
    case "boolean":
      return value;
    case "bigint":
      return value !== 0n;
    case "number":
      return value !== 0;
    case "string":
      return value.length > 0;
    default:
      break;
  }
  if (value instanceof Uint8Array) return value.length > 0;
  if (value instanceof PyTuple) return value.items.length > 0;
  if (value instanceof PyDict || value instanceof PySet) return value.size > 0;
  return value.length > 0;
}

type PyNumber = boolean | bigint | number;

export function isPyNumber(value: PyValue): value is PyNumber {
  return typeof value === "boolean" || typeof value === "bigint" || typeof value === "number";
}

/** `isinstance(value, int)`, which is also true for a bool. */
export function isPyInt(value: PyValue): value is boolean | bigint {
  return typeof value === "boolean" || typeof value === "bigint";
}

/** The integer a bool or int stands for. */
export function pyIntValue(value: boolean | bigint): bigint {
  if (typeof value === "boolean") return value ? 1n : 0n;
  return value;
}

function numbersEqual(a: PyNumber, b: PyNumber): boolean {
  const left = typeof a === "boolean" ? pyIntValue(a) : a;
  const right = typeof b === "boolean" ? pyIntValue(b) : b;
  // Loose equality between a bigint and a number compares their mathematical values exactly.
  return left == right;
}

function sequencesEqual(a: readonly PyValue[], b: readonly PyValue[]): boolean {
  return a.length === b.length && a.every((item, index) => pyEq(item, b[index] ?? null));
}

/**
 * `a == b`. Numbers compare by value across bool, int and float; a tuple never equals a list;
 * dictionaries and sets compare without regard to order. NaN equals nothing, itself included:
 * Python's shortcut that makes `[x] == [x]` true for one NaN object is not reproduced.
 */
export function pyEq(a: PyValue, b: PyValue): boolean {
  if (a === null || b === null) return a === b;
  if (isPyNumber(a) || isPyNumber(b)) return isPyNumber(a) && isPyNumber(b) && numbersEqual(a, b);
  if (typeof a === "string" || typeof b === "string") return a === b;
  if (a instanceof Uint8Array || b instanceof Uint8Array) {
    return a instanceof Uint8Array && b instanceof Uint8Array && hex(a) === hex(b);
  }
  if (a instanceof PyTuple || b instanceof PyTuple) {
    return a instanceof PyTuple && b instanceof PyTuple && sequencesEqual(a.items, b.items);
  }
  if (a instanceof PyDict || b instanceof PyDict) {
    if (!(a instanceof PyDict && b instanceof PyDict) || a.size !== b.size) return false;
    return a.entries().every(([key, value]) => b.has(key) && pyEq(value, b.get(key)));
  }
  if (a instanceof PySet || b instanceof PySet) {
    if (!(a instanceof PySet && b instanceof PySet) || a.size !== b.size) return false;
    return a.values().every((item) => b.has(item));
  }
  return sequencesEqual(a, b);
}
