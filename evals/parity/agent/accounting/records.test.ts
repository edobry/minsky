// Replays real trial records through the port and through live Python, and compares what each
// makes of them: the lines, the parsed events, the usage, the observed models and the outcome.
//
// A record is a real session, so nothing of one is written, printed or kept: each side hashes
// its own results and only hashes and counts are compared. A difference is reported by the
// record's position in the sorted list and by the name of what differs.
//
// Runs only with PARITY_LIVE=1 and PARITY_RECORDS, the folders that hold job folders, separated
// like PATH. Without them the test is listed as skipped.
import { afterAll, describe, expect } from "bun:test";
import { recordsTest } from "../../harness/live";
import { closeSharedOracles, type OracleTarget, sharedOracle } from "../../harness/oracle";
import { readRecord, recordFiles } from "../../harness/tree";
import { decodeWire } from "../../harness/wire";
import { pyJsonDumps } from "../../py/json-dumps";
import { pySplitLines } from "../../py/text";
import { PyDict, PyError, type PyValue } from "../../py/values";
import {
  classifyClaude,
  classifyCodex,
  claudeObserved,
  claudeUsage,
  codexUsage,
  digest,
  parseLines,
} from "../../../agent/accounting";

const REPLAY: OracleTarget = {
  module: "parity.accounting_adapter",
  fn: "replay_record",
  sysPath: ["agent"],
};
const RETURNED = "returned";
const RAISED = "raised";

/** What a call did, as `_hashed` in the adapter reports it: a hash, or the exception class. */
function hashed(run: () => PyValue): PyValue[] {
  try {
    return [RETURNED, digest(pyJsonDumps(run()))];
  } catch (error) {
    if (error instanceof PyError) return [RAISED, error.pyType];
    // Not a Python exception: the port refused the input or failed. Never equal to Python's.
    return [RAISED, `js:${error instanceof Error ? error.name : typeof error}`];
  }
}

function decoded(bytes: Uint8Array): string | null {
  try {
    // `ignoreBOM` keeps a leading U+FEFF, as Python's utf-8 codec does.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    // intentional-swallow: not UTF-8, which the caller reports as `text: false`.
    return null;
  }
}

const FLAGS = [false, true];

/** What the port makes of one record, under the names `replay_record` uses. */
function replayed(text: string | null, bytes: Uint8Array): PyDict {
  const seen = new PyDict([["bytes", digest(bytes)]]);
  seen.set("text", text !== null);
  if (text === null) return seen;
  const lines = pySplitLines(text);
  seen.set("lines", BigInt(lines.length));
  seen.set(
    "split",
    hashed(() => lines)
  );
  let events: PyValue[];
  try {
    events = parseLines(lines);
  } catch (error) {
    seen.set("_parse_lines", [RAISED, error instanceof PyError ? error.pyType : "js:Error"]);
    return seen;
  }
  seen.set("events", BigInt(events.length));
  seen.set(
    "_parse_lines",
    hashed(() => events)
  );
  seen.set(
    "claude_usage",
    hashed(() => claudeUsage(events))
  );
  seen.set(
    "claude_observed",
    hashed(() => claudeObserved(events))
  );
  seen.set(
    "classify_claude",
    hashed(() =>
      FLAGS.flatMap((timedOut) =>
        FLAGS.map((cancelled) => classifyClaude(events, timedOut, cancelled))
      )
    )
  );
  seen.set(
    "codex_usage",
    hashed(() => codexUsage(events))
  );
  seen.set(
    "classify_codex",
    hashed(() => FLAGS.map((timedOut) => classifyCodex(events, timedOut)))
  );
  return seen;
}

/** The names under which the two sides disagree. Never a value. */
function disagreements(python: PyValue, port: PyDict): string[] {
  if (!(python instanceof PyDict)) return ["the adapter's answer"];
  const names = new Set([...python.keys(), ...port.keys()].map(String));
  return [...names].filter((name) => pyJsonDumps(python.get(name)) !== pyJsonDumps(port.get(name)));
}

/**
 * True for a record that holds a JSON line which the reader cuts in two: a line end inside a
 * str, which only `str.splitlines()` takes for one. Both halves are then left out as no JSON.
 */
function losesEvents(text: string): boolean {
  try {
    return parseLines(text.split("\n")).length > parseLines(pySplitLines(text)).length;
  } catch {
    // intentional-swallow: a record the port refuses to read is reported by the comparison.
    return false;
  }
}

describe("real trial records", () => {
  afterAll(closeSharedOracles);

  recordsTest("the port makes of every record what Python makes of it", async (folders) => {
    const files = recordFiles(folders, "agent", "session.jsonl");
    expect(files.length).toBeGreaterThan(0);
    const oracle = await sharedOracle();
    const differing: string[] = [];
    const counts = { text: 0, changing: 0, cut: 0 };
    for (const [index, file] of files.entries()) {
      const before = readRecord(file);
      const reply = await oracle.call(REPLAY, [file]);
      if (!reply.outcome.ok) {
        throw new Error(`record ${index}: the adapter raised ${reply.outcome.error.type}`);
      }
      // A trial that is still running appends to its record. Such a record was not the same
      // file for both sides, so it is counted and left out.
      if (digest(readRecord(file)) !== digest(before)) {
        counts.changing += 1;
        continue;
      }
      const text = decoded(before);
      if (text !== null) counts.text += 1;
      if (text !== null && losesEvents(text)) counts.cut += 1;
      const names = disagreements(decodeWire(reply.outcome.value), replayed(text, before));
      if (names.length > 0) differing.push(`record ${index}: ${names.join(", ")}`);
    }
    process.stderr.write(
      `trial records replayed: ${files.length - counts.changing} (${counts.text} of them text), ` +
        `${differing.length} with a difference, ${counts.changing} left out as still being ` +
        `written, ${counts.cut} with a line cut in two by a line end inside a str\n`
    );
    expect(differing).toEqual([]);
    expect(counts.changing).toBeLessThan(files.length);
  });
});
