/**
 * Replays trial records through Python and through a port, and says where the two differ.
 *
 * A record is a real session, so nothing of one is compared directly: each side hashes what it
 * makes of a record, and only hashes, counts and names are looked at here.
 *
 * A trial that is still running appends to its record, so the two sides can read different
 * bytes. Each side reads a record in one read and hashes what it read, and the pair is read
 * again until both hashes agree. A record that never settles is reported and is never left
 * out: a replay is of every record, or it says which ones it could not compare.
 */
import { createHash } from "node:crypto";
import { pyJsonDumps } from "../py/json-dumps";
import { PyDict, type PyValue } from "../py/values";

/**
 * How often a record is read by both sides before it counts as not settling. In the run this
 * was written against, none of 122 records changed between the two reads of a pair, so a second
 * pair is already rare.
 */
export const READS = 3;

/** The name under which Python reports the hash of the bytes it read. */
const BYTES = "bytes";

export interface RecordSides {
  /** The bytes of a record, in one read. */
  read: (file: string) => Uint8Array;
  /**
   * What Python makes of a record: hashes and counts by name, and under `bytes` the hash of
   * the bytes it read.
   */
  python: (file: string) => Promise<PyValue>;
  /** What the port makes of these bytes, under the same names. */
  port: (bytes: Uint8Array) => PyDict;
}

export interface RecordReplay {
  /** How many records both sides read as the same bytes and were compared on. */
  compared: number;
  /** `record <position>: <the names that differ>`, for every record with a difference. */
  differing: string[];
  /** `record <position>`, for every record that changed between the two reads each time. */
  unsettled: string[];
}

/** SHA-256 of bytes as hex: what `acct.digest` gives for them. */
export function hashOfBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The names under which the two sides disagree. Never a value. */
function disagreements(python: PyDict, port: PyDict): string[] {
  const names = new Set([...python.keys(), ...port.keys()].map(String));
  return [...names].filter((name) => pyJsonDumps(python.get(name)) !== pyJsonDumps(port.get(name)));
}

interface Pair {
  bytes: Uint8Array;
  python: PyValue;
}

/** One record as both sides read it while it stayed the same, or null when it never did. */
async function settledPair(file: string, sides: RecordSides, reads: number): Promise<Pair | null> {
  for (let read = 0; read < reads; read += 1) {
    const bytes = sides.read(file);
    const python = await sides.python(file);
    // An answer without the hash cannot be told from a changed record: it is compared, and differs.
    if (!(python instanceof PyDict) || typeof python.get(BYTES) !== "string") {
      return { bytes, python };
    }
    if (python.get(BYTES) === hashOfBytes(bytes)) return { bytes, python };
  }
  return null;
}

/**
 * Compares what the two sides make of every record. A record is named by its position in
 * `files` and a difference by the name of what differs.
 */
export async function replayRecords(
  files: string[],
  sides: RecordSides,
  reads: number = READS
): Promise<RecordReplay> {
  const replay: RecordReplay = { compared: 0, differing: [], unsettled: [] };
  for (const [index, file] of files.entries()) {
    const pair = await settledPair(file, sides, reads);
    if (pair === null) {
      replay.unsettled.push(`record ${index}`);
      continue;
    }
    replay.compared += 1;
    const names =
      pair.python instanceof PyDict
        ? disagreements(pair.python, sides.port(pair.bytes))
        : ["the adapter's answer"];
    if (names.length > 0) replay.differing.push(`record ${index}: ${names.join(", ")}`);
  }
  return replay;
}
