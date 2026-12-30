/**
 * Compares a TypeScript port with the Python code it replaces, three ways:
 *
 *   replayGolden    runs the port over recorded cases; needs no Python, so it runs in CI
 *   assertParity    asks the live oracle about freshly generated inputs and shrinks a failure
 *   collectGolden   asks the live oracle about a fixed list of inputs and returns its answers
 *
 * A port is compared on what it returns or raises and on what it leaves in its arguments,
 * positional and keyword alike.
 */
import * as fc from "fast-check";
import type { PyValue } from "../py/values";
import { type Golden, type GoldenCase, readGolden, sourceDrift, summarizeCoverage } from "./golden";
import { type Oracle, OracleFault, type OracleTarget } from "./oracle";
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

/** The port and Python disagree on an input. Any other error is a fault of the harness. */
export class ParityMismatch extends Error {
  constructor(
    message: string,
    readonly difference: OutcomeDifference
  ) {
    super(message);
    this.name = "ParityMismatch";
  }
}

/** What one call did: its result, and its arguments as it left them. */
export interface Answer {
  outcome: WireOutcome;
  argsAfter: Wire[];
  kwargsAfter: Record<string, Wire>;
}

function afterText(wire: Wire | undefined): string {
  return wire === undefined ? "<absent>" : canonical(normalizeWire(wire));
}

/**
 * The first place two answers to the same call differ, or null: the result first, then every
 * positional argument after the call, then every keyword argument after the call.
 */
export function compareAnswers(
  python: Answer,
  other: Answer,
  options: CompareOptions = {}
): OutcomeDifference | null {
  const difference = compareOutcomes(python.outcome, other.outcome, options);
  if (difference) return difference;
  const count = Math.max(python.argsAfter.length, other.argsAfter.length);
  for (let index = 0; index < count; index += 1) {
    const left = afterText(python.argsAfter[index]);
    const right = afterText(other.argsAfter[index]);
    if (left !== right) return { path: `argsAfter[${index}]`, python: left, port: right };
  }
  const names = new Set([...Object.keys(python.kwargsAfter), ...Object.keys(other.kwargsAfter)]);
  for (const name of [...names].sort()) {
    const left = afterText(python.kwargsAfter[name]);
    const right = afterText(other.kwargsAfter[name]);
    if (left !== right) return { path: `kwargsAfter.${name}`, python: left, port: right };
  }
  return null;
}

/** Runs the port on one input and returns the first way it differs from Python, or null. */
export function compareCase(
  expected: Answer,
  port: Port,
  args: Wire[],
  kwargs: Record<string, Wire>,
  options: CompareOptions = {}
): OutcomeDifference | null {
  const liveArgs = args.map(decodeWire);
  const liveKwargs: Record<string, PyValue> = {};
  for (const [name, value] of Object.entries(kwargs)) liveKwargs[name] = decodeWire(value);
  const outcome = outcomeOf(() => port(liveArgs, liveKwargs));
  const kwargsAfter: Record<string, Wire> = {};
  for (const [name, value] of Object.entries(liveKwargs)) kwargsAfter[name] = encodeWire(value);
  const answer = { outcome, argsAfter: liveArgs.map(encodeWire), kwargsAfter };
  return compareAnswers(expected, answer, options);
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
 * Generates inputs, asks Python and the port about each, and throws a `ParityMismatch` on the
 * first disagreement after shrinking it to a small input. The message carries the input and both
 * answers. Anything else it throws (the oracle is gone, a value has no place on the wire) is a
 * fault of the harness and says nothing about the port.
 */
export async function assertParity(
  oracle: Pick<Oracle, "callWire">,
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
  let last: { text: string; difference: OutcomeDifference } | null = null;
  // A fault while asking Python is kept and thrown as itself. Left to fast-check it would be
  // reported as a failing input, and a harness that cannot ask would read as a port that differs.
  let fault: unknown = null;
  const property = fc.asyncProperty(inputs, async (generated) => {
    // Once Python cannot be asked, no further input is tried: shrinking would only repeat it.
    if (fault !== null) return true;
    const args = generated.map(encodeWire);
    let expected: Answer;
    try {
      expected = await oracle.callWire(target, args, kwargs);
    } catch (error) {
      fault ??= error;
      throw error;
    }
    const difference = compareCase(expected, port, args, kwargs, options);
    if (!difference) return true;
    const text =
      `${target.module}.${target.fn} differs at ${difference.path}\n` +
      `  args:   ${canonical(args)}\n` +
      `  python: ${difference.python}\n` +
      `  port:   ${difference.port}`;
    last = { text, difference };
    return false;
  });
  try {
    await fc.assert(property, { numRuns: options.runs, seed: options.seed });
  } catch (error) {
    if (fault !== null) throw fault;
    const found = last as { text: string; difference: OutcomeDifference } | null;
    if (found === null) throw error;
    const summary = error instanceof Error ? (error.message.split("\n")[0] ?? "") : "";
    throw new ParityMismatch(
      `${found.text}\n  (${summary}; seed ${options.seed})`,
      found.difference
    );
  }
}

/** The part of the oracle a recording needs. */
export type RecordingOracle = Pick<Oracle, "hello" | "sha256" | "cover" | "covered" | "callWire">;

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
 * Asks the oracle about every input and measures which Python lines the inputs reached. Writes
 * nothing: the caller decides whether the answers are fit to keep. Needs the live oracle.
 *
 * Throws when an answer came from another file than `source`, or when no input entered the
 * target function in that file: the recording would then name a reference it was not taken from.
 */
export async function collectGolden(
  oracle: RecordingOracle,
  request: RecordRequest
): Promise<Golden> {
  const { python } = await oracle.hello();
  const { source, target } = request;
  const sha256 = source === null ? null : await oracle.sha256(source);
  if (source !== null) await oracle.cover(source);
  const cases: GoldenCase[] = [];
  for (const input of request.cases) {
    const args = input.args.map(encodeWire);
    const kwargs: Record<string, Wire> = {};
    for (const [name, value] of Object.entries(input.kwargs ?? {})) {
      kwargs[name] = encodeWire(value);
    }
    const reply = await oracle.callWire(target, args, kwargs);
    if (reply.file !== source) {
      throw new OracleFault(
        `${request.name}: ${target.module}.${target.fn} was answered from ` +
          `${reply.file ?? "Python itself"}, and the recording names ${source ?? "no file"}`
      );
    }
    cases.push({
      args,
      ...(Object.keys(kwargs).length > 0 ? { kwargs } : {}),
      outcome: reply.outcome,
      argsAfter: reply.argsAfter,
      kwargsAfter: reply.kwargsAfter,
    });
  }
  const coverage = source === null ? null : summarizeCoverage(await oracle.covered());
  if (coverage !== null && !coverage.coveredFunctions.includes(target.fn)) {
    throw new OracleFault(
      `${request.name}: no recorded case entered ${target.fn} in ${source} ` +
        `(entered: ${coverage.coveredFunctions.join(", ") || "nothing"})`
    );
  }
  return {
    header: {
      schema: 2,
      target,
      source: source === null || sha256 === null ? null : { path: source, sha256 },
      python,
      inputs: request.inputs,
      coverage,
    },
    cases,
  };
}

/**
 * Asks an oracle about every recorded case again and throws on the first answer that changed:
 * the result, its message, or what the call left in its arguments.
 */
export async function assertStillAnswered(
  golden: Golden,
  oracle: Pick<Oracle, "callWire">,
  when: string
): Promise<void> {
  for (const [index, entry] of golden.cases.entries()) {
    const reply = await oracle.callWire(golden.header.target, entry.args, entry.kwargs ?? {});
    const difference = compareAnswers(entry, reply, { messages: true });
    if (difference) {
      throw new ParityMismatch(
        `Python gives another answer ${when} for recorded case ${index} at ${difference.path}\n` +
          `  args:     ${canonical(entry.args)}\n` +
          `  recorded: ${difference.python}\n` +
          `  now:      ${difference.port}`,
        difference
      );
    }
  }
}

/**
 * Takes a recording from `first` and hands it to `keep` only when `second`, a Python process
 * with another hash seed, gives the same answers. A function whose answer depends on Python's
 * string hashing fails here, before anything is kept.
 */
export async function recordChecked(
  request: RecordRequest,
  first: RecordingOracle,
  second: Pick<Oracle, "callWire">,
  keep: (golden: Golden) => void
): Promise<Golden> {
  const golden = await collectGolden(first, request);
  await assertStillAnswered(golden, second, "under a second hash seed");
  keep(golden);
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
