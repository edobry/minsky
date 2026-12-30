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
  /** Set when the target is an adapter that calls into `source`: see `Adapter`. */
  adapter?: Adapter;
}

/**
 * A target that is not itself the function compared. It lives in another file under `evals/`,
 * builds what the wire cannot carry (a tree of files, say), and then calls a function of
 * `source`. The recording is still taken from `source`: its lines are measured there.
 */
export interface Adapter {
  /** The file the target is defined in, relative to `evals/`. */
  file: string;
  /** The function of `source` every recording through the adapter has to enter. */
  enters: string;
}

/**
 * Asks the oracle about every input and measures which Python lines the inputs reached. Writes
 * nothing: the caller decides whether the answers are fit to keep. Needs the live oracle.
 *
 * Throws when an answer came from another file than `source` (or than the adapter, when one is
 * named), or when no input entered the compared function in `source`: the recording would then
 * name a reference it was not taken from.
 */
export async function collectGolden(
  oracle: RecordingOracle,
  request: RecordRequest
): Promise<Golden> {
  const { python } = await oracle.hello();
  const { source, target, adapter } = request;
  if (adapter && source === null) {
    throw new OracleFault(`${request.name}: an adapter needs the file it calls into as source`);
  }
  const answeredFrom = adapter?.file ?? source;
  const entered = adapter?.enters ?? target.fn;
  const sha256 = source === null ? null : await oracle.sha256(source);
  const adapterSha256 = adapter ? await oracle.sha256(adapter.file) : null;
  if (source !== null) await oracle.cover(source);
  const cases: GoldenCase[] = [];
  for (const input of request.cases) {
    const args = input.args.map(encodeWire);
    const kwargs: Record<string, Wire> = {};
    for (const [name, value] of Object.entries(input.kwargs ?? {})) {
      kwargs[name] = encodeWire(value);
    }
    const reply = await oracle.callWire(target, args, kwargs);
    if (reply.file !== answeredFrom) {
      throw new OracleFault(
        `${request.name}: ${target.module}.${target.fn} was answered from ` +
          `${reply.file ?? "Python itself"}, and the recording names ${answeredFrom ?? "no file"}`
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
  if (coverage !== null && !coverage.coveredFunctions.includes(entered)) {
    throw new OracleFault(
      `${request.name}: no recorded case entered ${entered} in ${source} ` +
        `(entered: ${coverage.coveredFunctions.join(", ") || "nothing"})`
    );
  }
  return {
    header: {
      schema: 2,
      target,
      source: source === null || sha256 === null ? null : { path: source, sha256 },
      ...(adapter && adapterSha256 !== null
        ? { adapter: { path: adapter.file, sha256: adapterSha256, enters: adapter.enters } }
        : {}),
      python,
      inputs: request.inputs,
      coverage,
    },
    cases,
  };
}

/**
 * Asks an oracle about every recorded case again and throws on the first answer that changed:
 * the result, what the call left in its arguments, and the message of an exception when
 * `options` asks for messages. The caller has to say which: a check that compares exception
 * classes only must not fail because Python worded a message differently.
 */
export async function assertStillAnswered(
  golden: Golden,
  oracle: Pick<Oracle, "callWire">,
  when: string,
  options: CompareOptions
): Promise<void> {
  for (const [index, entry] of golden.cases.entries()) {
    const reply = await oracle.callWire(golden.header.target, entry.args, entry.kwargs ?? {});
    const difference = compareAnswers(entry, reply, options);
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
 *
 * The message of an exception is part of the answer when `options` asks for messages, which a
 * check that compares exception classes only does not. Python words some messages by the order a
 * set happens to be in: sorting `{1, 'a'}` fails with "'<' not supported between instances of
 * 'str' and 'int'" under one seed and "... of 'int' and 'str'" under another. Such a message is
 * recorded as the first process gave it, and nothing compares the port against it.
 */
export async function recordChecked(
  request: RecordRequest,
  first: RecordingOracle,
  second: Pick<Oracle, "callWire">,
  keep: (golden: Golden) => void,
  options: CompareOptions
): Promise<Golden> {
  const golden = await collectGolden(first, request);
  await assertStillAnswered(golden, second, "under a second hash seed", options);
  keep(golden);
  return golden;
}

/** The inputs a check records: its hand-picked examples, then generated cases of a seed. */
export interface DeclaredInputs {
  examples?: PyValue[][];
  inputs: fc.Arbitrary<PyValue[]>;
  kwargs?: Record<string, PyValue>;
  /** How many generated cases follow the examples. */
  recorded: number;
  seed: number;
}

/** The cases a recording of these inputs holds, in order. */
export async function declaredCases(spec: DeclaredInputs): Promise<RecordRequest["cases"]> {
  const { kwargs } = spec;
  return [
    ...(spec.examples ?? []).map((args) => ({ args })),
    ...(await sampleInputs(spec.inputs, spec.recorded, spec.seed)),
  ].map((entry) => ({ ...entry, kwargs }));
}

/** One input as text that is equal exactly when the arguments on the wire are. */
function inputText(args: Wire[], kwargs: Record<string, Wire>): string {
  const named = Object.keys(kwargs)
    .sort()
    .map((name) => `${JSON.stringify(name)}=${canonical(kwargs[name] ?? null)}`);
  return [canonical(args), ...named].join(" ");
}

/**
 * What tells a recording from the inputs its check names now, or null when it holds exactly
 * those, in order. Needs no Python: the examples are declared and the generated cases follow
 * from the seed.
 *
 * A recording is evidence only about the inputs in it. Without this, an example could be
 * replaced by another, or a row taken out, and the recording would still replay: its header
 * holds counts and a seed, not the inputs. The position of a case, which says whether it was
 * hand-picked, would then be about a check that no longer exists.
 */
export async function inputsDrift(spec: DeclaredInputs, golden: Golden): Promise<string | null> {
  const declared = await declaredCases(spec);
  if (golden.cases.length !== declared.length) {
    return `the recording holds ${golden.cases.length} cases and the check names ${declared.length}`;
  }
  const differing: number[] = [];
  for (const [index, entry] of declared.entries()) {
    const recorded = golden.cases[index];
    const kwargs: Record<string, Wire> = {};
    for (const [name, value] of Object.entries(entry.kwargs ?? {}))
      kwargs[name] = encodeWire(value);
    const now = inputText(entry.args.map(encodeWire), kwargs);
    if (recorded === undefined || now !== inputText(recorded.args, recorded.kwargs ?? {})) {
      differing.push(index);
    }
  }
  if (differing.length === 0) return null;
  return (
    `${differing.length} of ${declared.length} recorded cases are not the inputs the check names ` +
    `now, the first at position ${differing[0]}`
  );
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
