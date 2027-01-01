/**
 * The TypeScript half of the wire format described in `evals/parity/wire.py`.
 *
 * A wire value is ordinary JSON in which every Python value that JSON would blur is an object
 * with one key naming its type. Because no bare number appears on the wire, this file needs only
 * the standard `JSON.parse`: it does not depend on the Python-compatible JSON reader that the
 * harness is used to check.
 */
import { PyDict, PyError, PySet, PyTuple, type PyValue } from "../py/values";

export type Wire =
  | null
  | boolean
  | string
  | Wire[]
  | { i: string }
  | { f: string }
  | { b: string }
  | { t: Wire[] }
  | { d: [Wire, Wire][] }
  | { s: Wire[] }
  | { z: Wire[] };

/** What a call produced: a value, or the class of the exception it raised. */
export type WireOutcome =
  | { ok: true; value: Wire }
  | { ok: false; error: { type: string; message: string; mro?: string[] } };

/**
 * The text a wire value sorts by inside a set. Python writes it with `ensure_ascii`, so every
 * character outside printable ASCII is escaped here too and both sides order identical bytes.
 */
export function canonical(wire: Wire): string {
  return asciiJson(wire);
}

/** JSON in which every character outside printable ASCII is a `\uXXXX` escape. */
export function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\u007f-\uffff]/g,
    (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`
  );
}

/** Python's `repr` of the three floats that have no decimal form, else the shortest digits. */
function floatText(value: number): string {
  if (Number.isNaN(value)) return "nan";
  if (value === Infinity) return "inf";
  if (value === -Infinity) return "-inf";
  if (Object.is(value, -0)) return "-0.0";
  return String(value);
}

function floatFromText(text: string): number {
  if (text === "nan") return NaN;
  if (text === "inf") return Infinity;
  if (text === "-inf") return -Infinity;
  const value = Number(text);
  if (Number.isNaN(value)) throw new Error(`not a float on the wire: ${text}`);
  return value;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function bytesFromHex(text: string): Uint8Array {
  const out = new Uint8Array(text.length / 2);
  for (let index = 0; index < out.length; index += 1) {
    out[index] = Number.parseInt(text.slice(index * 2, index * 2 + 2), 16);
  }
  return out;
}

function sortedItems(items: PyValue[]): Wire[] {
  return items
    .map(encodeWire)
    .map((wire) => ({ wire, key: canonical(wire) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((entry) => entry.wire);
}

export function encodeWire(value: PyValue): Wire {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "bigint") return { i: value.toString() };
  if (typeof value === "number") return { f: floatText(value) };
  if (value instanceof Uint8Array) return { b: bytesToHex(value) };
  if (value instanceof PyTuple) return { t: value.items.map(encodeWire) };
  if (value instanceof PyDict) {
    return { d: value.entries().map(([key, item]) => [encodeWire(key), encodeWire(item)]) };
  }
  if (value instanceof PySet) {
    return value.frozen ? { z: sortedItems(value.values()) } : { s: sortedItems(value.values()) };
  }
  return value.map(encodeWire);
}

export function decodeWire(wire: Wire): PyValue {
  if (wire === null || typeof wire === "boolean" || typeof wire === "string") return wire;
  if (Array.isArray(wire)) return wire.map(decodeWire);
  if ("i" in wire) return BigInt(wire.i);
  if ("f" in wire) return floatFromText(wire.f);
  if ("b" in wire) return bytesFromHex(wire.b);
  if ("t" in wire) return new PyTuple(wire.t.map(decodeWire));
  if ("d" in wire) {
    return new PyDict(wire.d.map(([key, item]) => [decodeWire(key), decodeWire(item)]));
  }
  if ("s" in wire) return new PySet(wire.s.map(decodeWire));
  if ("z" in wire) return new PySet(wire.z.map(decodeWire), true);
  throw new Error(`not a wire value: ${JSON.stringify(wire)}`);
}

/**
 * One spelling for each value. Python writes the float 1e-07 where this side writes 1e-7, and
 * each side sorts a set by its own spelling; reading a value and writing it again removes both
 * differences before two wire values are compared as text.
 */
export function normalizeWire(wire: Wire): Wire {
  return encodeWire(decodeWire(wire));
}

/** Runs ported code and reports what it did in the form the oracle reports Python's result. */
export function outcomeOf(run: () => PyValue): WireOutcome {
  try {
    return { ok: true, value: encodeWire(run()) };
  } catch (error) {
    if (error instanceof PyError) {
      return { ok: false, error: { type: error.pyType, message: error.message } };
    }
    // A JavaScript error is a fault in the port, never a match for a Python exception. The
    // prefix keeps a JavaScript TypeError from being mistaken for Python's TypeError.
    const name = error instanceof Error ? error.name : typeof error;
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: { type: `js:${name}`, message } };
  }
}

export interface OutcomeDifference {
  path: string;
  python: string;
  port: string;
}

function describe(wire: Wire | undefined): string {
  return wire === undefined ? "<absent>" : canonical(wire);
}

function firstDifference(python: Wire, port: Wire, path: string): OutcomeDifference | null {
  if (Array.isArray(python) && Array.isArray(port)) {
    const length = Math.max(python.length, port.length);
    for (let index = 0; index < length; index += 1) {
      const a = python[index];
      const b = port[index];
      if (a === undefined || b === undefined) {
        return { path: `${path}[${index}]`, python: describe(a), port: describe(b) };
      }
      const inner = firstDifference(a, b, `${path}[${index}]`);
      if (inner) return inner;
    }
    return null;
  }
  if (canonical(python) === canonical(port)) return null;
  const isTagged = (wire: Wire): wire is Exclude<Wire, null | boolean | string | Wire[]> =>
    typeof wire === "object" && wire !== null && !Array.isArray(wire);
  if (isTagged(python) && isTagged(port)) {
    const tag = Object.keys(python)[0];
    if (tag !== undefined && tag === Object.keys(port)[0] && tag !== "i" && tag !== "f") {
      const a = Object.values(python)[0] as Wire;
      const b = Object.values(port)[0] as Wire;
      if (Array.isArray(a) && Array.isArray(b)) return firstDifference(a, b, `${path}.${tag}`);
    }
  }
  return { path, python: describe(python), port: describe(port) };
}

/**
 * The first place two outcomes differ, or null when they agree. Exceptions are compared by class
 * name. Messages are compared only when `messages` is set, for code whose callers record them.
 */
export function compareOutcomes(
  python: WireOutcome,
  port: WireOutcome,
  options: { messages?: boolean } = {}
): OutcomeDifference | null {
  if (python.ok && port.ok) {
    return firstDifference(normalizeWire(python.value), normalizeWire(port.value), "value");
  }
  if (!python.ok && !port.ok) {
    if (python.error.type !== port.error.type) {
      return { path: "error.type", python: python.error.type, port: port.error.type };
    }
    if (options.messages && python.error.message !== port.error.message) {
      return { path: "error.message", python: python.error.message, port: port.error.message };
    }
    return null;
  }
  const show = (outcome: WireOutcome) =>
    outcome.ok
      ? `returned ${describe(outcome.value)}`
      : `raised ${outcome.error.type}: ${outcome.error.message}`;
  return { path: "outcome", python: show(python), port: show(port) };
}
