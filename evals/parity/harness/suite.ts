/**
 * Declares the checks of one ported function against the Python it replaces.
 *
 *   parity({ name, target, source, port, inputs, ... })
 *
 * registers these tests:
 *
 *   always (no Python needed)
 *     - the recorded Python answers replay through the port with no difference
 *     - the Python source is still the file the answers were recorded from
 *     - every Python line of the functions the recorded cases enter was reached, or is named
 *       in `unreached` with the reason
 *     - each port in `mutants`, which is wrong on purpose, disagrees with a recorded case
 *
 *   with PARITY_LIVE=1 (needs uv; without it these are listed as skipped)
 *     - live Python still returns the recorded answers
 *     - the port agrees with live Python on freshly generated inputs
 *     - each port in `mutants` disagrees with live Python on some fresh input
 *
 * With PARITY_RECORD=1 PARITY_LIVE=1 the recorded answers are written first, from live Python.
 * A function whose answer changes with Python's string hashing is refused at that point: its
 * answer is asked for under two hash seeds and both must agree.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type * as fc from "fast-check";
import type { PyValue } from "../py/values";
import {
  assertParity,
  describeMismatches,
  type Port,
  recordGolden,
  replayGolden,
  sampleInputs,
} from "./differential";
import { type Golden, hasGolden, readGolden } from "./golden";
import { liveTest } from "./live";
import {
  closeSharedOracles,
  liveRequested,
  type OracleTarget,
  recordRequested,
  sharedOracle,
} from "./oracle";
import { canonical, compareOutcomes } from "./wire";

const SECOND_HASH_SEED = 4242;

export interface ParitySpec {
  /** Names the test group and the file under `evals/parity/golden/`. */
  name: string;
  target: OracleTarget;
  /** The Python source of the target, relative to `evals/`; null for a function of Python itself. */
  source: string | null;
  port: Port;
  /** Generates the positional arguments of one call. */
  inputs: fc.Arbitrary<PyValue[]>;
  /** Hand-picked argument lists, recorded before the generated ones. */
  examples?: PyValue[][];
  /** Keyword arguments passed on every call, to Python and to the port alike. */
  kwargs?: Record<string, PyValue>;
  /** How many generated cases are recorded. */
  recorded?: number;
  /** How many fresh cases are asked of live Python. */
  live?: number;
  seed?: number;
  /** Also compare exception messages. */
  messages?: boolean;
  /** Ports that are wrong on purpose, by a name that completes "a port that ...". */
  mutants?: Record<string, Port>;
  /** Python lines no recorded case reaches, each with the reason that is accepted. */
  unreached?: Record<number, string>;
}

/** A stable 31-bit number from a name, so that each function gets its own input sequence. */
function seedOf(name: string): number {
  let hash = 7;
  for (const unit of name) hash = (hash * 31 + (unit.codePointAt(0) ?? 0)) % 2_147_483_647;
  return hash;
}

async function record(spec: Required<Pick<ParitySpec, "recorded" | "seed">> & ParitySpec) {
  const { kwargs } = spec;
  const cases = [
    ...(spec.examples ?? []).map((args) => ({ args })),
    ...(await sampleInputs(spec.inputs, spec.recorded, spec.seed)),
  ].map((entry) => ({ ...entry, kwargs }));
  const golden = await recordGolden(await sharedOracle(), {
    name: spec.name,
    target: spec.target,
    source: spec.source,
    inputs:
      `${spec.examples?.length ?? 0} hand-picked, then ${spec.recorded} generated ` +
      `(fast-check, seed ${spec.seed})`,
    cases,
  });
  await assertStillAnswered(golden, SECOND_HASH_SEED, "under a second hash seed");
}

/** Asks an oracle about every recorded case again and throws on the first changed answer. */
async function assertStillAnswered(golden: Golden, hashSeed: number, when: string) {
  const oracle = await sharedOracle(hashSeed);
  for (const [index, entry] of golden.cases.entries()) {
    const reply = await oracle.callWire(golden.header.target, entry.args, entry.kwargs ?? {});
    const difference = compareOutcomes(entry.outcome, reply.outcome, { messages: true });
    if (difference) {
      throw new Error(
        `Python gives another answer ${when} for recorded case ${index} at ${difference.path}\n` +
          `  args:     ${canonical(entry.args)}\n` +
          `  recorded: ${difference.python}\n` +
          `  now:      ${difference.port}`
      );
    }
  }
}

export function parity(input: ParitySpec): void {
  const spec = { recorded: 100, live: 2000, seed: seedOf(input.name), ...input };
  const { messages, kwargs } = spec;

  if (liveRequested() || recordRequested()) afterAll(closeSharedOracles);

  describe(spec.name, () => {
    if (recordRequested()) {
      beforeAll(async () => {
        await record(spec);
      });
    }

    test("recorded Python answers replay through the port", () => {
      if (!hasGolden(spec.name)) {
        throw new Error(
          `no recorded answers for ${spec.name}: run this file with PARITY_RECORD=1 PARITY_LIVE=1`
        );
      }
      const result = replayGolden(spec.name, spec.port, { messages });
      if (result.mismatches.length > 0) {
        const detail = describeMismatches(result.mismatches);
        throw new Error(
          `${result.mismatches.length} of ${result.cases} recorded cases differ\n${detail}`
        );
      }
      expect(result.cases).toBeGreaterThan(0);
      expect(result.drift).toBeNull();
    });

    test("every Python line the recorded cases could reach was reached, or is named", () => {
      const { header } = readGolden(spec.name);
      const named = new Set(Object.keys(spec.unreached ?? {}).map(Number));
      expect(header.uncoveredLines.filter((line) => !named.has(line))).toEqual([]);
      expect([...named].filter((line) => !header.uncoveredLines.includes(line))).toEqual([]);
    });

    for (const [flaw, mutant] of Object.entries(spec.mutants ?? {})) {
      test(`a port that ${flaw} is caught by the recorded cases`, () => {
        expect(replayGolden(spec.name, mutant, { messages }).mismatches.length).toBeGreaterThan(0);
      });
    }

    liveTest("live Python still returns the recorded answers", async () => {
      await assertStillAnswered(readGolden(spec.name), 0, "now");
    });

    liveTest(`the port agrees with live Python on ${spec.live} fresh inputs`, async () => {
      await assertParity(await sharedOracle(), spec.target, spec.inputs, spec.port, {
        runs: spec.live,
        seed: spec.seed + 1,
        messages,
        kwargs,
      });
    });

    for (const [flaw, mutant] of Object.entries(spec.mutants ?? {})) {
      liveTest(`a port that ${flaw} is caught on fresh inputs`, async () => {
        const attempt = assertParity(await sharedOracle(), spec.target, spec.inputs, mutant, {
          runs: spec.live,
          seed: spec.seed + 1,
          messages,
          kwargs,
        });
        await expect(attempt).rejects.toThrow();
      });
    }
  });
}
