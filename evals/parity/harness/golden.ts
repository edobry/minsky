/**
 * Recorded answers of the Python code ("golden files"), one file per function.
 *
 * A file is JSON lines under `evals/parity/golden/`: the first line is a header, every later line
 * one case. A line may end in a note (`goldenLine`). The header names the Python source the answers came from and its SHA-256, so a test
 * without Python can still tell that the reference changed after the answers were recorded.
 *
 * Test files do not touch the file system themselves; they call the functions here.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { PyValue } from "../py/values";
import type { CoverageReport, OracleTarget } from "./oracle";
import {
  asciiJson,
  canonical,
  decodeWire,
  encodeWire,
  normalizeWire,
  type Wire,
  type WireOutcome,
} from "./wire";

const EVALS = resolve(import.meta.dir, "..", "..");
const GOLDEN = join(EVALS, "parity", "golden");

export interface GoldenCase {
  args: Wire[];
  kwargs?: Record<string, Wire>;
  outcome: WireOutcome;
  /** The arguments after the call; differs from `args` when the function changes its input. */
  argsAfter: Wire[];
  /** The keyword arguments after the call, likewise. */
  kwargsAfter: Record<string, Wire>;
}

/** Which Python lines of the source file the recorded cases ran. */
export interface GoldenCoverage {
  /** The functions some case entered, by qualified name. */
  coveredFunctions: string[];
  /** Lines of those functions that no case reached. */
  uncoveredLines: number[];
  /** Every other function of the file, with its first and last line: no case entered it. */
  unenteredFunctions: Record<string, [number, number]>;
}

export interface GoldenHeader {
  schema: 2;
  target: OracleTarget;
  /**
   * The Python file the answers came from, relative to `evals/`, and its SHA-256 then. Null for a
   * function of Python itself (`round`, `json.dumps`): its reference is the `python` version.
   */
  source: { path: string; sha256: string } | null;
  /**
   * Set when the target is an adapter: a function in another file under `evals/` that builds
   * what the wire cannot carry (a tree of files, say) and then calls into `source`. That file,
   * its SHA-256 then, and the function of `source` the cases had to enter.
   */
  adapter?: { path: string; sha256: string; enters: string };
  python: string;
  /** How the inputs were chosen, for a reader: generator name, seed, count, or "hand-written". */
  inputs: string;
  /** Null when `source` is null: the lines of Python's own code are not measured. */
  coverage: GoldenCoverage | null;
}

export interface Golden {
  header: GoldenHeader;
  cases: GoldenCase[];
}

function pathOf(name: string): string {
  return join(GOLDEN, `${name}.jsonl`);
}

export function hasGolden(name: string): boolean {
  return existsSync(pathOf(name));
}

/** A case as a line of the file: the after-values are left out when the call left them alone. */
type StoredCase = Omit<GoldenCase, "argsAfter" | "kwargsAfter"> & {
  argsAfter?: Wire[];
  kwargsAfter?: Record<string, Wire>;
};

function sameValues(a: Wire[], b: Wire[]): boolean {
  return canonical(a.map(normalizeWire)) === canonical(b.map(normalizeWire));
}

function sameNamedValues(a: Record<string, Wire>, b: Record<string, Wire>): boolean {
  const names = Object.keys(a).sort();
  if (canonical(names) !== canonical(Object.keys(b).sort())) return false;
  return sameValues(
    names.map((name) => a[name] ?? null),
    names.map((name) => b[name] ?? null)
  );
}

/**
 * The commands `docs/architecture/hooks/node-shim-precommit-check.md` keeps out of new source
 * lines, unless the line says why it holds one. A recorded answer is Python's and stays as it is,
 * so its line ends in that note. The note follows the JSON and is no part of the case.
 */
const NOTED_COMMAND = /\bnpx |npm run /; // node-shim-allow: the commands a recorded answer may hold
const NOTE = " // node-shim-allow: an answer recorded from Python, kept as it is";

/** One line of a recording. */
export function goldenLine(entry: unknown): string {
  const json = asciiJson(entry);
  return NOTED_COMMAND.test(json) ? json + NOTE : json;
}

/** What a line of a recording holds. */
export function parseGoldenLine(line: string): unknown {
  return JSON.parse(line.endsWith(NOTE) ? line.slice(0, -NOTE.length) : line);
}

export function readGolden(name: string): Golden {
  const lines = readFileSync(pathOf(name), "utf8").split("\n").filter(Boolean);
  const first = lines[0];
  if (first === undefined) throw new Error(`golden file ${name} is empty`);
  const header = parseGoldenLine(first) as GoldenHeader;
  if (header.schema !== 2) {
    throw new Error(`golden file ${name} has another schema: record it again (PARITY_RECORD=1)`);
  }
  const cases = lines.slice(1).map((line): GoldenCase => {
    const stored = parseGoldenLine(line) as StoredCase;
    return {
      ...stored,
      argsAfter: stored.argsAfter ?? stored.args,
      kwargsAfter: stored.kwargsAfter ?? stored.kwargs ?? {},
    };
  });
  return { header, cases };
}

/** The names of all golden files, without the extension. */
export function goldenNames(): string[] {
  if (!existsSync(GOLDEN)) return [];
  return readdirSync(GOLDEN)
    .filter((file) => file.endsWith(".jsonl"))
    .map((file) => file.slice(0, -".jsonl".length))
    .sort();
}

/**
 * The functions of one Python file that no golden file recorded from it enters, with the first
 * and last line of each. Also how many golden files were recorded from that file.
 */
export function neverEntered(source: string): {
  recordings: number;
  functions: Record<string, [number, number]>;
} {
  const entered = new Set<string>();
  const functions: Record<string, [number, number]> = {};
  let recordings = 0;
  for (const name of goldenNames()) {
    const { header } = readGolden(name);
    if (header.source?.path !== source || header.coverage === null) continue;
    recordings += 1;
    for (const fn of header.coverage.coveredFunctions) entered.add(fn);
    Object.assign(functions, header.coverage.unenteredFunctions);
  }
  for (const fn of entered) delete functions[fn];
  return { recordings, functions };
}

export function writeGolden(name: string, golden: Golden): void {
  const path = pathOf(name);
  mkdirSync(dirname(path), { recursive: true });
  const cases = golden.cases.map((entry): StoredCase => {
    const { argsAfter, kwargsAfter, ...stored } = entry;
    return {
      ...stored,
      ...(sameValues(entry.args, argsAfter) ? {} : { argsAfter }),
      ...(sameNamedValues(entry.kwargs ?? {}, kwargsAfter) ? {} : { kwargsAfter }),
    };
  });
  const lines = [goldenLine(golden.header), ...cases.map(goldenLine)];
  writeFileSync(path, `${lines.join("\n")}\n`);
}

/** SHA-256 of a file under `evals/` as it is now, or null when it no longer exists. */
export function currentSha256(path: string): string | null {
  const absolute = join(EVALS, path);
  if (!existsSync(absolute)) return null;
  return createHash("sha256").update(readFileSync(absolute)).digest("hex");
}

/**
 * Null when the Python source still is what the answers were recorded from. Otherwise a sentence
 * saying what changed: the recorded answers may no longer be what Python returns.
 */
export function sourceDrift(header: GoldenHeader): string | null {
  if (header.source === null) return null;
  return fileDrift(header.source) ?? (header.adapter ? fileDrift(header.adapter) : null);
}

function fileDrift(recorded: { path: string; sha256: string }): string | null {
  const now = currentSha256(recorded.path);
  if (now === recorded.sha256) return null;
  if (now === null) {
    return (
      `${recorded.path} no longer exists. Once a module's Python is deleted its golden ` +
      `files are the only reference: record that in the header before removing the source.`
    );
  }
  return (
    `${recorded.path} changed since these answers were recorded ` +
    `(${recorded.sha256.slice(0, 12)} then, ${now.slice(0, 12)} now). ` +
    `Change the TypeScript port to match, then record again with PARITY_RECORD=1.`
  );
}

/**
 * Folds the oracle's coverage report into the header's form.
 *
 * A function inside another one (a lambda, a generator expression, an inner `def`) goes with the
 * function around it: inside an entered function its lines count as lines no case reached, and
 * inside a function nobody entered it is not listed again.
 */
export function summarizeCoverage(report: CoverageReport): GoldenCoverage {
  const names = Object.keys(report).sort();
  const entered = (name: string) => (report[name]?.hit.length ?? 0) > 0;
  const outerOf = (name: string) => names.filter((outer) => name.startsWith(`${outer}.<locals>.`));
  const uncovered = new Set<number>();
  const covered: string[] = [];
  const unentered: Record<string, [number, number]> = {};
  for (const name of names) {
    const { lines, hit } = report[name] ?? { lines: [], hit: [] };
    if (entered(name)) {
      covered.push(name);
      const ran = new Set(hit);
      for (const line of lines) if (!ran.has(line)) uncovered.add(line);
      continue;
    }
    const around = outerOf(name);
    if (around.some(entered)) for (const line of lines) uncovered.add(line);
    else if (around.length === 0) unentered[name] = [Math.min(...lines), Math.max(...lines)];
  }
  return {
    coveredFunctions: covered,
    uncoveredLines: [...uncovered].sort((a, b) => a - b),
    unenteredFunctions: unentered,
  };
}

/** What Python did in one recorded call: the value it returned, or the class it raised. */
export type RecordedAnswer = { returned: PyValue } | { raised: string };

/**
 * Python's recorded answer to a call with exactly these arguments and no keywords. Throws when
 * the recording of that name holds no such case, so a test that reads an answer fails when the
 * example it rests on is taken away.
 */
export function recordedAnswer(name: string, args: PyValue[]): RecordedAnswer {
  const wanted = canonical(args.map(encodeWire));
  const found = readGolden(name).cases.find(
    (entry) => entry.kwargs === undefined && canonical(entry.args) === wanted
  );
  if (found === undefined) throw new Error(`${name} has no recorded case with these arguments`);
  return found.outcome.ok
    ? { returned: decodeWire(found.outcome.value) }
    : { raised: found.outcome.error.type };
}
