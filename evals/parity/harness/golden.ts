/**
 * Recorded answers of the Python code ("golden files"), one file per function.
 *
 * A file is JSON lines under `evals/parity/golden/`: the first line is a header, every later line
 * one case. The header names the Python source the answers came from and its SHA-256, so a test
 * without Python can still tell that the reference changed after the answers were recorded.
 *
 * Test files do not touch the file system themselves; they call the functions here.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { CoverageReport, OracleTarget } from "./oracle";
import { asciiJson, canonical, normalizeWire, type Wire, type WireOutcome } from "./wire";

const EVALS = resolve(import.meta.dir, "..", "..");
const GOLDEN = join(EVALS, "parity", "golden");

export interface GoldenCase {
  args: Wire[];
  kwargs?: Record<string, Wire>;
  outcome: WireOutcome;
  /** The arguments after the call; differs from `args` when the function changes its input. */
  argsAfter: Wire[];
}

export interface GoldenHeader {
  schema: 1;
  target: OracleTarget;
  /**
   * The Python file the answers came from, relative to `evals/`, and its SHA-256 then. Null for a
   * function of Python itself (`round`, `json.dumps`): its reference is the `python` version.
   */
  source: { path: string; sha256: string } | null;
  python: string;
  /** How the inputs were chosen, for a reader: generator name, seed, count, or "hand-written". */
  inputs: string;
  /**
   * Python lines of the functions these cases ran that no case reached. An empty list means
   * every line of every function entered ran at least once.
   */
  uncoveredLines: number[];
  coveredFunctions: string[];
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

/** A case as a line of the file: `argsAfter` is left out when the call left its input alone. */
type StoredCase = Omit<GoldenCase, "argsAfter"> & { argsAfter?: Wire[] };

function sameValues(a: Wire[], b: Wire[]): boolean {
  return canonical(a.map(normalizeWire)) === canonical(b.map(normalizeWire));
}

export function readGolden(name: string): Golden {
  const lines = readFileSync(pathOf(name), "utf8").split("\n").filter(Boolean);
  const first = lines[0];
  if (first === undefined) throw new Error(`golden file ${name} is empty`);
  const header = JSON.parse(first) as GoldenHeader;
  if (header.schema !== 1) throw new Error(`golden file ${name} has an unknown schema`);
  const cases = lines.slice(1).map((line): GoldenCase => {
    const stored = JSON.parse(line) as StoredCase;
    return { ...stored, argsAfter: stored.argsAfter ?? stored.args };
  });
  return { header, cases };
}

export function writeGolden(name: string, golden: Golden): void {
  const path = pathOf(name);
  mkdirSync(dirname(path), { recursive: true });
  const cases = golden.cases.map((entry): StoredCase => {
    if (!sameValues(entry.args, entry.argsAfter)) return entry;
    const { argsAfter: _unchanged, ...stored } = entry;
    return stored;
  });
  const lines = [asciiJson(golden.header), ...cases.map((entry) => asciiJson(entry))];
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
  const now = currentSha256(header.source.path);
  if (now === header.source.sha256) return null;
  if (now === null) {
    return (
      `${header.source.path} no longer exists. Once a module's Python is deleted its golden ` +
      `files are the only reference: record that in the header before removing the source.`
    );
  }
  return (
    `${header.source.path} changed since these answers were recorded ` +
    `(${header.source.sha256.slice(0, 12)} then, ${now.slice(0, 12)} now). ` +
    `Change the TypeScript port to match, then record again with PARITY_RECORD=1.`
  );
}

/** Folds a coverage report into the two header fields. */
export function summarizeCoverage(report: CoverageReport): {
  uncoveredLines: number[];
  coveredFunctions: string[];
} {
  const uncovered = new Set<number>();
  const functions: string[] = [];
  for (const [name, { lines, hit }] of Object.entries(report)) {
    if (hit.length === 0) continue;
    functions.push(name);
    const ran = new Set(hit);
    for (const line of lines) if (!ran.has(line)) uncovered.add(line);
  }
  return {
    uncoveredLines: [...uncovered].sort((a, b) => a - b),
    coveredFunctions: functions.sort(),
  };
}
