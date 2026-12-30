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
 *     - the recording holds exactly the inputs the check names now: its examples, then the
 *       generated cases of its seed, in order
 *     - for a function of the benchmark: the recorded cases enter it, and every Python line of
 *       the functions they enter was reached, or is named in `unreached` with the reason
 *     - each port in `mutants`, which is wrong on purpose, disagrees with a recorded case, and
 *       with a hand-picked one where the check has examples
 *
 *   with PARITY_LIVE=1 (needs uv; without it these are listed as skipped)
 *     - live Python still returns the recorded answers and leaves the same arguments behind
 *       (the message of an exception counts only with `messages`)
 *     - the port agrees with live Python on freshly generated inputs
 *     - each port in `mutants` disagrees with live Python on some fresh input
 *
 * With PARITY_RECORD=1 PARITY_LIVE=1 the recorded answers are taken first, from live Python. They
 * are asked for again under a second hash seed and written only when both agree: a function
 * whose answer changes with Python's string hashing is refused, and its file is left as it was.
 * The message of an exception counts as part of the answer only with `messages`.
 *
 *   parityModule({ source, unentered })
 *
 * registers one more test without Python: every function of that Python file is entered by some
 * recording taken from it, or is named in `unentered` with the reason.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type * as fc from "fast-check";
import type { PyValue } from "../py/values";
import {
  type Adapter,
  assertParity,
  assertStillAnswered,
  type CompareOptions,
  declaredCases,
  describeMismatches,
  inputsDrift,
  ParityMismatch,
  type Port,
  recordChecked,
  replayGolden,
} from "./differential";
import { type Golden, hasGolden, neverEntered, readGolden, writeGolden } from "./golden";
import { liveTest } from "./live";
import {
  closeSharedOracles,
  liveRequested,
  type Oracle,
  type OracleTarget,
  recordRequested,
  sharedOracle,
} from "./oracle";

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
  /**
   * For a target that is an adapter: the file it is defined in and the function of `source` it
   * calls. The checks then ask that the cases enter that function instead of `target.fn`.
   */
  adapter?: Adapter;
}

/** What a check compares: exception messages count only when it says so. */
function compared(spec: Pick<ParitySpec, "messages">): CompareOptions {
  return { messages: spec.messages === true };
}

/**
 * Asks Python for the recorded answers of a check again. A check that compares exception
 * classes only accepts a message Python words differently now; one with `messages` does not.
 */
export async function assertRecordingStands(
  spec: Pick<ParitySpec, "messages">,
  golden: Golden,
  oracle: Pick<Oracle, "callWire">
): Promise<void> {
  await assertStillAnswered(golden, oracle, "now", compared(spec));
}

/** A stable 31-bit number from a name, so that each function gets its own input sequence. */
function seedOf(name: string): number {
  let hash = 7;
  for (const unit of name) hash = (hash * 31 + (unit.codePointAt(0) ?? 0)) % 2_147_483_647;
  return hash;
}

type Sized = Required<Pick<ParitySpec, "recorded" | "seed">> & ParitySpec;

/** How the inputs of a recording were chosen. Written into it, and compared with it on replay. */
function chosenInputs(spec: Sized): string {
  return (
    `${spec.examples?.length ?? 0} hand-picked, then ${spec.recorded} generated ` +
    `(fast-check, seed ${spec.seed})`
  );
}

async function record(spec: Sized) {
  const cases = await declaredCases(spec);
  const request = {
    name: spec.name,
    target: spec.target,
    source: spec.source,
    inputs: chosenInputs(spec),
    cases,
    adapter: spec.adapter,
  };
  // Written only after the second hash seed agreed: a refused recording leaves no file behind.
  await recordChecked(
    request,
    await sharedOracle(),
    await sharedOracle(SECOND_HASH_SEED),
    (golden) => writeGolden(spec.name, golden),
    compared(spec)
  );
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

    test("recorded Python answers replay through the port", async () => {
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
      // A check whose examples, generator, count or seed changed since has to be recorded again.
      expect(await inputsDrift(spec, result.golden)).toBeNull();
      expect(result.golden.header.inputs).toBe(chosenInputs(spec));
      // Lines are measured for a file of the benchmark and never for Python's own code.
      expect(result.golden.header.source?.path ?? null).toBe(spec.source);
      expect(result.golden.header.coverage === null).toBe(spec.source === null);
      expect(result.golden.header.adapter?.path ?? null).toBe(spec.adapter?.file ?? null);
    });

    if (spec.source !== null) {
      test("the recorded cases enter the function, and every line they could reach is reached or named", () => {
        const { coverage } = readGolden(spec.name).header;
        if (coverage === null) throw new Error(`${spec.name} was recorded without coverage`);
        expect(coverage.coveredFunctions).toContain(spec.adapter?.enters ?? spec.target.fn);
        const named = new Set(Object.keys(spec.unreached ?? {}).map(Number));
        expect(coverage.uncoveredLines.filter((line) => !named.has(line))).toEqual([]);
        expect([...named].filter((line) => !coverage.uncoveredLines.includes(line))).toEqual([]);
      });
    }

    // The hand-picked examples come first in a recording.
    const picked = spec.examples?.length ?? 0;
    for (const [flaw, mutant] of Object.entries(spec.mutants ?? {})) {
      test(`a port that ${flaw} is caught by the recorded cases`, async () => {
        const { mismatches, golden } = replayGolden(spec.name, mutant, { messages });
        expect(mismatches.length).toBeGreaterThan(0);
        // A flaw that only generated cases catch is caught by luck. Where a check has examples,
        // one of them has to be aimed at each flaw. The first `picked` cases are those examples
        // only while the recording holds the inputs the check names now.
        expect(await inputsDrift(spec, golden)).toBeNull();
        if (picked > 0) expect(mismatches.filter((it) => it.index < picked)).not.toEqual([]);
      });
    }

    liveTest("live Python still returns the recorded answers", async () => {
      await assertRecordingStands(spec, readGolden(spec.name), await sharedOracle());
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
        // Only a disagreement with Python counts. A harness fault is thrown as itself, so an
        // oracle that cannot be asked fails this test instead of passing it.
        const thrown: unknown = await attempt.then(
          () => null,
          (error: unknown) => error
        );
        if (!(thrown instanceof ParityMismatch)) {
          throw thrown instanceof Error ? thrown : new Error(`the flawed port was not caught`);
        }
        expect(thrown.difference.python).not.toBe(thrown.difference.port);
      });
    }
  });
}

export interface ParityModuleSpec {
  /** The Python file, relative to `evals/`. */
  source: string;
  /** Functions of the file no recording enters, each with the reason that is accepted. */
  unentered?: Record<string, string>;
}

/**
 * Checks the recordings taken from one Python file together: a function none of them enters is
 * a function nothing compares, and has to be named here to stay that way.
 */
export function parityModule(spec: ParityModuleSpec): void {
  const name = `every function of ${spec.source} is entered by a recording, or is named`;
  // This reads the recordings of other test files, which a recording run is still rewriting.
  if (recordRequested()) {
    test.skip(`${name} (not checked while recording: run again without PARITY_RECORD)`, () => {});
    return;
  }
  test(name, () => {
    const { recordings, functions } = neverEntered(spec.source);
    expect(recordings).toBeGreaterThan(0);
    const named = Object.keys(spec.unentered ?? {});
    expect(Object.keys(functions).filter((name) => !named.includes(name))).toEqual([]);
    expect(named.filter((name) => !(name in functions))).toEqual([]);
  });
}
