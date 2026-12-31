/**
 * Generators of Python values for the differential tests.
 *
 * Each one leans towards the inputs where Python and JavaScript part ways: exact binary ties for
 * rounding, integers past 2^53, the floats that print with an exponent, strings with characters
 * outside the first Unicode plane or with half a surrogate pair, and keys that look like numbers.
 */
import * as fc from "fast-check";
import { PyDict, PySet, PyTuple, type PyValue } from "../py/values";

const NOTABLE_FLOATS = [
  0,
  -0,
  NaN,
  Infinity,
  -Infinity,
  5e-324,
  2.2250738585072014e-308,
  1.7976931348623157e308,
  0.5,
  1.5,
  2.5,
  -2.5,
  0.1,
  0.30000000000000004,
  1e-5,
  0.0001,
  1e16,
  9999999999999998,
  1e21,
  1e22,
  0.0009765625,
  123456789.12345679,
];

/** Any float: the notable ones, exact binary ties, short decimals, and the whole double range. */
export function pyFloat(): fc.Arbitrary<number> {
  return fc.oneof(
    { weight: 2, arbitrary: fc.constantFrom(...NOTABLE_FLOATS) },
    // n / 2^k is exact in binary, so rounding it to few digits often lands on a tie.
    {
      weight: 3,
      arbitrary: fc
        .tuple(fc.integer({ min: -1_000_000, max: 1_000_000 }), fc.integer({ min: 0, max: 12 }))
        .map(([n, k]) => n / 2 ** k),
    },
    // A short decimal: what a price, a rate or a duration looks like.
    {
      weight: 3,
      arbitrary: fc
        .tuple(fc.integer({ min: -10_000_000, max: 10_000_000 }), fc.integer({ min: 0, max: 9 }))
        .map(([n, k]) => Number(`${n}e-${k}`)),
    },
    { weight: 3, arbitrary: fc.double() }
  );
}

/** A float that is a number: no NaN and no infinity. */
export function pyFiniteFloat(): fc.Arbitrary<number> {
  return pyFloat().filter((value) => Number.isFinite(value));
}

/** Any int: mostly small, sometimes around 2^53 and 2^63, sometimes far past both. */
export function pyInt(): fc.Arbitrary<bigint> {
  const near = (center: bigint) =>
    fc.bigInt({ min: -3n, max: 3n }).map((offset) => center + offset);
  return fc.oneof(
    { weight: 5, arbitrary: fc.bigInt({ min: -1000n, max: 1000n }) },
    { weight: 2, arbitrary: fc.bigInt({ min: -(2n ** 40n), max: 2n ** 40n }) },
    { weight: 1, arbitrary: near(2n ** 53n) },
    { weight: 1, arbitrary: near(-(2n ** 53n)) },
    { weight: 1, arbitrary: near(2n ** 63n) },
    { weight: 1, arbitrary: fc.bigInt({ min: -(10n ** 40n), max: 10n ** 40n }) }
  );
}

/** A non-negative int of a size a token count or a byte count has. */
export function pyCount(): fc.Arbitrary<bigint> {
  return fc.oneof(
    { weight: 4, arbitrary: fc.bigInt({ min: 0n, max: 50_000n }) },
    { weight: 1, arbitrary: fc.bigInt({ min: 0n, max: 10n ** 12n }) }
  );
}

const NOTABLE_STRINGS = [
  "",
  " ",
  "0",
  "10",
  "9",
  "-1",
  "1.0",
  "a",
  "A",
  "None",
  "true",
  "é",
  "e\u0301",
  "ß",
  "İ",
  "\u007f",
  "\u0085",
  "\u2028",
  "\u00a0",
  "\t\n\r",
  "\u0000",
  "'",
  '"',
  "\\",
  "日本語",
  "😀",
  "👨‍👩‍👧",
  "\ud83d",
  "\ude00",
  "\ud83d\ud83d",
  "\ufeff",
  "\uffff",
];

/** Any str, lone surrogates included: Python holds them, and so does a JSON `\ud83d` escape. */
export function pyStr(): fc.Arbitrary<string> {
  return fc.oneof(
    { weight: 2, arbitrary: fc.constantFrom(...NOTABLE_STRINGS) },
    { weight: 4, arbitrary: fc.string({ maxLength: 8 }) },
    { weight: 3, arbitrary: fc.string({ unit: "binary", maxLength: 6 }) },
    { weight: 2, arbitrary: fc.string({ unit: "grapheme", maxLength: 4 }) },
    {
      weight: 1,
      arbitrary: fc
        .array(fc.constantFrom(...NOTABLE_STRINGS), { maxLength: 3 })
        .map((parts) => parts.join("")),
    }
  );
}

/** A str without half surrogate pairs: one that can be encoded as UTF-8. */
export function pyText(): fc.Arbitrary<string> {
  return pyStr().filter((value) => value.isWellFormed());
}

export function pyBytes(): fc.Arbitrary<Uint8Array> {
  return fc.uint8Array({ maxLength: 12 });
}

/** None, a bool, an int, a float or a str. */
export function pyScalar(): fc.Arbitrary<PyValue> {
  return fc.oneof<fc.Arbitrary<PyValue>[]>(
    fc.constant(null),
    fc.boolean(),
    pyInt(),
    pyFloat(),
    pyStr()
  );
}

/**
 * A value that can be a dictionary key or a set member: a scalar, bytes, or a short tuple of
 * scalars. Never NaN, which the value model refuses as a key (see `keyId`).
 */
export function pyHashable(): fc.Arbitrary<PyValue> {
  const scalar = pyScalar().filter((value) => !(typeof value === "number" && Number.isNaN(value)));
  return fc.oneof(
    { weight: 6, arbitrary: scalar },
    { weight: 1, arbitrary: pyBytes() },
    {
      weight: 1,
      arbitrary: fc.array(scalar, { maxLength: 2 }).map((items): PyValue => new PyTuple(items)),
    }
  );
}

export interface NestedOptions {
  /** What sits at the leaves. Defaults to `pyScalar()`. */
  leaf?: fc.Arbitrary<PyValue>;
  /** What a dictionary key is. Defaults to `pyStr()`, as in parsed JSON. */
  key?: fc.Arbitrary<PyValue>;
  /** Also build tuples. Parsed JSON has none. */
  tuples?: boolean;
  maxDepth?: number;
  maxLength?: number;
}

/**
 * A value as `json.loads` returns it: scalars, lists, and dictionaries with str keys in the
 * order they were written. With options, also what only Python code can build.
 */
export function pyNested(options: NestedOptions = {}): fc.Arbitrary<PyValue> {
  const leaf = options.leaf ?? pyScalar();
  const key = options.key ?? pyStr();
  const maxLength = options.maxLength ?? 4;
  return fc.letrec<{ value: PyValue }>((tie) => {
    const items = fc.array(tie("value"), { maxLength });
    const branches: fc.Arbitrary<PyValue>[] = [
      leaf,
      items,
      fc
        .array(fc.tuple(key, tie("value")), { maxLength })
        .map((entries): PyValue => new PyDict(entries)),
    ];
    if (options.tuples) branches.push(items.map((list): PyValue => new PyTuple(list)));
    return { value: fc.oneof({ maxDepth: options.maxDepth ?? 3 }, ...branches) };
  }).value;
}

/** Every kind of value the wire carries, nested: tuples, bytes, sets and keys that are no str. */
export function pyAny(): fc.Arbitrary<PyValue> {
  const members = fc.array(pyHashable(), { maxLength: 3 });
  return pyNested({
    leaf: fc.oneof(
      { weight: 6, arbitrary: pyScalar() },
      { weight: 1, arbitrary: pyBytes() },
      { weight: 1, arbitrary: members.map((items): PyValue => new PySet(items)) },
      { weight: 1, arbitrary: members.map((items): PyValue => new PySet(items, true)) }
    ),
    key: pyHashable(),
    tuples: true,
  });
}

/** A dictionary with the given keys present some of the time, each with its own kind of value. */
export function pyRecord(
  fields: Record<string, fc.Arbitrary<PyValue>>,
  extra: fc.Arbitrary<[PyValue, PyValue][]> = fc.constant([])
): fc.Arbitrary<PyDict> {
  const names = Object.keys(fields);
  const present = fc.tuple(
    ...names.map((name) => fc.option(fields[name] ?? fc.constant(null), { nil: undefined }))
  );
  return fc.tuple(present, extra, fc.boolean()).map(([values, more, extraFirst]) => {
    const own: [PyValue, PyValue][] = [];
    for (const [index, value] of values.entries()) {
      const name = names[index];
      if (value !== undefined && name !== undefined) own.push([name, value]);
    }
    return new PyDict(extraFirst ? [...more, ...own] : [...own, ...more]);
  });
}

/** One argument list from one generator per argument. */
export function args(...each: fc.Arbitrary<PyValue>[]): fc.Arbitrary<PyValue[]> {
  return fc.tuple(...each);
}
