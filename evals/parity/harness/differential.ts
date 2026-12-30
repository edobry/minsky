/**
 * Compares a TypeScript port with the Python code it replaces, three ways:
 *
 *   replayGolden   runs the port over recorded cases; needs no Python, so it runs in CI
 *   assertParity   asks the live oracle about freshly generated inputs and shrinks a failure
 *   recordGolden   asks the live oracle about a fixed list of inputs and writes the answers down
 *
 * A port is compared on what it returns or raises and on what it leaves in its arguments.
 */
import * as fc from "fast-check";
import type { PyValue } from "../py/values";
import {
  type Golden,
  type GoldenCase,
  readGolden,
  sourceDrift,
  summarizeCoverage,
  writeGolden,
} from "./golden";
import type { Oracle, OracleTarget } from "./oracle";
import {
  canonical,
  compareOutcomes,
  decodeWire,
  encodeWire,
  normalizeWire,
  outcomeOf,
  type OutcomeDifference,
  type Wire,
  type WireOutcome,
} from "./wire";

/** A ported function, called with positional and keyword arguments as Python would be. */
export type Port = (args: PyValue[], kwargs: Record<string, PyValue>) => PyValue;

export interface CompareOptions {
  /** Also compare exception messages. Off by default: only the exception class is compared. */
  messages?: boolean;
}

export interface Mismatch {
  /** Position of the case in the golden file, from 0. */
  index: number;
  args: string;
  difference: OutcomeDifference;
}

interface Expected {
  outcome: WireOutcome;
  argsAfter: Wire[];
}

/** Runs the port on one input and returns the first way it differs from Python, or null. */
export function compareCase(
  expected: Expected,
  port: Port,
  args: Wire[],
  kwargs: Record<string, Wire>,
  options: CompareOptions = {}
): OutcomeDifference | null {
  const liveArgs = args.map(decodeWire);
  const liveKwargs: Record<string, PyValue> = {};
  for (const [name, value] of Object.entries(kwargs)) liveKwargs[name] = decodeWire(value);
  const outcome = outcomeOf(() => port(liveArgs, liveKwargs));
  const difference = compareOutcomes(expected.outcome, outcome, options);
  if (difference) return difference;
  for (const [index, after] of liveArgs.map(encodeWire).entries()) {
    const python = expected.argsAfter[index];
    if (python === undefined) continue;
    const left = canonical(normalizeWire(python));
    const right = canonical(after);
    if (left !== right) return { path: `argsAfter[${index}]`, python: left, port: right };
  }
  return null;
}

export interface ReplayResult {
  cases: number;
  mismatches: Mismatch[];
  /** Null when the Python source is unchanged since the recording, else what changed. */
  drift: string | null;
  golden: Golden;
}

/** Runs a port over every recorded case of a golden file. */
export function replayGolden(name: string, port: Port, options: CompareOptions = {}): ReplayResult {
  const golden = readGolden(name);
  const mismatches: Mismatch[] = [];
  for (const [index, entry] of golden.cases.entries()) {
    const difference = compareCase(entry, port, entry.args, entry.kwargs ?? {}, options);
    if (difference) mismatches.push({ index, args: canonical(entry.args), difference });
  }
  return { cases: golden.cases.length, mismatches, drift: sourceDrift(golden.header), golden };
}

/** One line per mismatch, for a test's failure message. */
export function describeMismatches(mismatches: Mismatch[], limit = 5): string {
  const shown = mismatches
    .slice(0, limit)
    .map(
      (entry) =>
        `case ${entry.index} at ${entry.difference.path}\n` +
        `  args:   ${entry.args}\n` +
        `  python: ${entry.difference.python}\n` +
        `  port:   ${entry.difference.port}`
    );
  const rest = mismatches.length - shown.length;
  return shown.join("\n") + (rest > 0 ? `\n... and ${rest} more` : "");
}

export interface ParityOptions extends CompareOptions {
  /** Number of generated inputs. */
  runs: number;
  seed: number;
  kwargs?: Record<string, PyValue>;
}

/**
 * Generates inputs, asks Python and the port about each, and throws on the first disagreement
 * after shrinking it to a small input. The message carries the input and both answers.
 */
export async function assertParity(
  oracle: Oracle,
  target: OracleTarget,
  inputs: fc.Arbitrary<PyValue[]>,
  port: Port,
  options: ParityOptions
): Promise<void> {
  const kwargs: Record<string, Wire> = {};
  for (const [name, value] of Object.entries(options.kwargs ?? {})) {
    kwargs[name] = encodeWire(value);
  }
  // The last input that failed is the one shrinking ended on. fast-check's own message names
  // the input only, so both answers are kept here and added to it.
  let last = "";
  const property = fc.asyncProperty(inputs, async (generated) => {
    const args = generated.map(encodeWire);
    const expected = await oracle.callWire(target, args, kwargs);
    const difference = compareCase(expected, port, args, kwargs, options);
    if (!difference) return true;
    last =
      `${target.module}.${target.fn} differs at ${difference.path}\n` +
      `  args:   ${canonical(args)}\n` +
      `  python: ${difference.python}\n` +
      `  port:   ${difference.port}`;
    return false;
  });
  try {
    await fc.assert(property, { numRuns: options.runs, seed: options.seed });
  } catch (error) {
    if (!last) throw error;
    const summary = error instanceof Error ? (error.message.split("\n")[0] ?? "") : "";
    throw new Error(`${last}\n  (${summary}; seed ${options.seed})`);
  }
}

export interface RecordRequest {
  name: string;
  target: OracleTarget;
  /** The Python source of the target, relative to `evals/`; null for a function of Python itself. */
  source: string | null;
  /** How the inputs were chosen, for the header. */
  inputs: string;
  cases: { args: PyValue[]; kwargs?: Record<string, PyValue> }[];
}

/**
 * Asks the oracle about every input, measures which Python lines the inputs reached, and writes
 * the golden file. Needs the live oracle.
 */
export async function recordGolden(oracle: Oracle, request: RecordRequest): Promise<Golden> {
  const { python } = await oracle.hello();
  const source = request.source;
  const sha256 = source === null ? null : await oracle.sha256(source);
  if (source !== null) await oracle.cover(source);
  const cases: GoldenCase[] = [];
  for (const input of request.cases) {
    const args = input.args.map(encodeWire);
    const kwargs: Record<string, Wire> = {};
    for (const [name, value] of Object.entries(input.kwargs ?? {})) {
      kwargs[name] = encodeWire(value);
    }
    const reply = await oracle.callWire(request.target, args, kwargs);
    cases.push({
      args,
      ...(Object.keys(kwargs).length > 0 ? { kwargs } : {}),
      outcome: reply.outcome,
      argsAfter: reply.argsAfter,
    });
  }
  const coverage =
    source === null
      ? { uncoveredLines: [], coveredFunctions: [] }
      : summarizeCoverage(await oracle.covered());
  const golden: Golden = {
    header: {
      schema: 1,
      target: request.target,
      source: source === null || sha256 === null ? null : { path: source, sha256 },
      python,
      inputs: request.inputs,
      ...coverage,
    },
    cases,
  };
  writeGolden(request.name, golden);
  return golden;
}

/** A fixed list of generated inputs: the same seed and count always give the same list. */
export async function sampleInputs(
  inputs: fc.Arbitrary<PyValue[]>,
  count: number,
  seed: number
): Promise<{ args: PyValue[] }[]> {
  const sampled = await fc.sample(inputs, { numRuns: count, seed });
  return sampled.map((args) => ({ args }));
}
