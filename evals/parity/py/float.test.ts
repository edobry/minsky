import * as fc from "fast-check";
import { args, pyFloat, pyInt } from "../harness/arbitraries";
import { parity } from "../harness/suite";
import { pyFloatRepr, pyRound } from "./float";
import { PyError, type PyValue } from "./values";

const BUILTINS = "builtins";

/** How many digits `round` is asked for: mostly few, sometimes past what a float can hold. */
function digits(): fc.Arbitrary<PyValue> {
  return fc.oneof(
    { weight: 6, arbitrary: fc.bigInt({ min: -4n, max: 12n }) },
    { weight: 2, arbitrary: fc.bigInt({ min: -330n, max: 330n }) },
    { weight: 1, arbitrary: fc.constant(null) }
  );
}

/** `toFixed` rounds an exact tie away from zero; Python rounds it to the even digit. */
function roundWithToFixed(value: PyValue, ndigits: PyValue): PyValue {
  if (typeof value !== "number" || typeof ndigits !== "bigint") return pyRound(value, ndigits);
  if (ndigits < 0n || ndigits > 100n || !Number.isFinite(value)) return pyRound(value, ndigits);
  return Number(value.toFixed(Number(ndigits)));
}

parity({
  name: "builtins.round.float",
  target: { module: BUILTINS, fn: "round" },
  source: null,
  port: ([value, ndigits]) => pyRound(value ?? null, ndigits ?? null),
  inputs: args(pyFloat(), digits()),
  examples: [
    [0.0009765625, 9n],
    [2.5, 0n],
    [0.5, 0n],
    [-0.5, 0n],
    [1.005, 2n],
    [2.675, 2n],
    [5e-324, 323n],
    [5e-324, 324n],
    [1.7976931348623157e308, -308n],
    [1.5e308, -308n],
    [123456.789, -2n],
    [0.1, null],
  ],
  mutants: { "rounds a tie away from zero": ([v, n]) => roundWithToFixed(v ?? null, n ?? null) },
});

parity({
  name: "builtins.round.float.to-int",
  target: { module: BUILTINS, fn: "round" },
  source: null,
  port: ([value]) => pyRound(value ?? null),
  inputs: args(pyFloat()),
  examples: [[0.5], [1.5], [2.5], [-2.5], [1e22], [NaN], [Infinity], [-0]],
  mutants: {
    "uses Math.round": ([value]) => {
      if (typeof value !== "number") return pyRound(value ?? null);
      if (!Number.isFinite(value)) throw new PyError("ValueError");
      return BigInt(Math.round(value));
    },
  },
});

parity({
  name: "builtins.round.int",
  target: { module: BUILTINS, fn: "round" },
  source: null,
  port: ([value, ndigits]) => pyRound(value ?? null, ndigits ?? null),
  inputs: args(fc.oneof(pyInt(), fc.boolean()), digits()),
  examples: [
    [25n, -1n],
    [35n, -1n],
    [-25n, -1n],
    [15n, -1n],
    [true, 0n],
    [true, null],
    [12345n, -10n],
    [5n, -1n],
  ],
  mutants: {
    "leaves an int as it is for negative digits": ([value]) => value ?? null,
  },
});

parity({
  name: "builtins.repr.float",
  target: { module: BUILTINS, fn: "repr" },
  source: null,
  port: ([value]) => pyFloatRepr(typeof value === "number" ? value : NaN),
  inputs: args(pyFloat()),
  examples: [[1], [1e16], [9999999999999998], [1e-5], [0.0001], [1e22], [-0], [NaN], [-Infinity]],
  mutants: {
    "prints a float the JavaScript way": ([value]) => String(value),
  },
});
