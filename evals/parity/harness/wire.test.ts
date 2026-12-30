import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { PyDict, PyError, PySet, PyTuple, type PyValue } from "../py/values";
import { args, pyAny, pyStr } from "./arbitraries";
import { parity, parityModule } from "./suite";
import { canonical, compareOutcomes, decodeWire, encodeWire, outcomeOf, type Wire } from "./wire";

// `copy.deepcopy` returns an equal value of the same types, so a value that comes back changed
// was changed by the trip: TypeScript to JSON, JSON to Python, and all the way back.
parity({
  name: "wire.round-trip",
  target: { module: "copy", fn: "deepcopy" },
  source: null,
  port: ([value]) => value ?? null,
  inputs: args(pyAny()),
  examples: [
    [
      new PyDict([
        [1n, "int key"],
        ["1", "str key"],
        [1.5, "float key"],
        [null, "None key"],
      ]),
    ],
    [
      new PyDict([
        ["10", 1n],
        ["9", 2n],
        ["b", 3n],
        ["a", 4n],
      ]),
    ],
    [new PyTuple([new PyTuple([]), [], new PyDict(), new PySet(), new PySet([], true)])],
    [[1n, 1, true, "1"]],
    [[NaN, Infinity, -Infinity, -0, 1e-7, 1e21, 5e-324]],
    [["\ud83d", "\u0000", "\u2028", "😀"]],
    [new Uint8Array([0, 255, 10])],
    [2n ** 70n],
  ],
  mutants: {
    "turns an int into a float": ([value]) =>
      typeof value === "bigint" ? Number(value) : (value ?? null),
    "turns a tuple into a list": ([value]) =>
      value instanceof PyTuple ? [...value.items] : (value ?? null),
  },
});

/** A wire value as the Python value it is before it is written: an object is a dictionary. */
function asPython(wire: Wire): PyValue {
  if (wire === null || typeof wire === "boolean" || typeof wire === "string") return wire;
  if (Array.isArray(wire)) return wire.map(asPython);
  return new PyDict(
    Object.entries(wire).map(([tag, body]): [PyValue, PyValue] => [tag, asPython(body as Wire)])
  );
}

function asWire(value: PyValue): Wire {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(asWire);
  if (!(value instanceof PyDict)) throw new Error("not the Python form of a wire value");
  return Object.fromEntries(
    value.entries().map(([tag, body]) => [String(tag), asWire(body)])
  ) as Wire;
}

// Both sides sort the members of a set by this text. It is the one function of the harness that
// exists twice, once in Python and once here, so it is checked like any other port.
parity({
  name: "wire.canonical",
  target: { module: "parity.wire", fn: "canonical" },
  source: "parity/wire.py",
  port: ([encoded]) => canonical(asWire(encoded ?? null)),
  inputs: pyAny().map((value) => [asPython(encodeWire(value))]),
  examples: [
    [
      asPython(
        encodeWire(
          new PyDict([
            ["é", 1n],
            ["😀", 1.5],
            ["\ud83d", null],
          ])
        )
      ),
    ],
    [asPython(encodeWire(["\u0000\u001f\u007f\u0080\u2028", '"\\/', new Uint8Array([255])]))],
    [asPython(encodeWire(new PySet([new PyTuple([1n, "a"]), "b", 2.5])))],
  ],
  recorded: 60,
  mutants: {
    "leaves text outside ASCII as it is": ([encoded]) => JSON.stringify(asWire(encoded ?? null)),
  },
});

// `encode` and `decode` run on every call the oracle serves, outside the span whose lines are
// measured. `wire.round-trip` above compares what they produce for every kind of value.
parityModule({
  source: "parity/wire.py",
  unentered: {
    encode: "run by the oracle around each call; compared by wire.round-trip",
    decode: "run by the oracle around each call; compared by wire.round-trip",
  },
});

describe("wire format", () => {
  test("a value survives being written and read without Python", async () => {
    await fc.assert(
      fc.property(pyAny(), (value) => {
        const wire = encodeWire(value);
        const copy: Wire = JSON.parse(JSON.stringify(wire));
        expect(canonical(encodeWire(decodeWire(copy)))).toBe(canonical(wire));
      }),
      { numRuns: 500, seed: 1 }
    );
  });

  test("a dictionary keeps the order its keys were added in, also for keys that look like numbers", () => {
    const dict = new PyDict([
      ["10", 1n],
      ["9", 2n],
      ["1", 3n],
    ]);
    expect(canonical(encodeWire(dict))).toBe(
      '{"d":[["10",{"i":"1"}],["9",{"i":"2"}],["1",{"i":"3"}]]}'
    );
  });

  test("an int and the float of the same value are different on the wire", () => {
    expect(canonical(encodeWire(1n))).not.toBe(canonical(encodeWire(1)));
  });

  test("text outside ASCII is written as escapes, so both sides sort the same bytes", () => {
    expect(canonical(encodeWire(pyStrSample()))).toBe('"\\u00e9\\ud83d\\ude00\\u007f"');
  });

  test("a JavaScript error in a port never passes for a Python exception of the same name", () => {
    const port = outcomeOf(() => {
      throw new TypeError("x is not a function");
    });
    const python = { ok: false as const, error: { type: "TypeError", message: "bad operand" } };
    expect(compareOutcomes(python, port)).not.toBeNull();
    const ported = outcomeOf(() => {
      throw new PyError("TypeError", "anything");
    });
    expect(compareOutcomes(python, ported)).toBeNull();
    expect(compareOutcomes(python, ported, { messages: true })).not.toBeNull();
  });

  test("a returned value never passes for a raised exception", () => {
    const python = { ok: false as const, error: { type: "KeyError", message: "'a'" } };
    expect(
      compareOutcomes(
        python,
        outcomeOf(() => null)
      )
    ).not.toBeNull();
  });

  test("the first difference is reported with its place", () => {
    const python = outcomeOf(() => new PyDict([["a", [1n, 2n]]]));
    const port = outcomeOf(() => new PyDict([["a", [1n, 3n]]]));
    expect(compareOutcomes(python, port)?.path).toBe("value.d[0][1][1]");
  });
});

function pyStrSample(): string {
  return "é😀\u007f";
}

// Keeps the generator of plain strings in use by this file's own checks.
describe("generators", () => {
  test("strings include halves of surrogate pairs", async () => {
    const sample = await fc.sample(pyStr(), { numRuns: 400, seed: 3 });
    expect(sample.some((value) => !value.isWellFormed())).toBe(true);
    expect(sample.some((value) => [...value].some((ch) => (ch.codePointAt(0) ?? 0) > 0xffff))).toBe(
      true
    );
  });
});
