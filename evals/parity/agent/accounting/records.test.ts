// Replays real trial records through the port and through live Python, and compares what each
// makes of them: the lines, the parsed events, the usage, the observed models and the outcome.
//
// A record is a real session, so nothing of one is written, printed or kept: each side hashes
// its own results and only hashes and counts are compared. A difference is reported by the
// record's position in the sorted list and by the name of what differs.
//
// Every record found is compared, or the test fails: a record that keeps changing while the
// two sides read it is reported, not left out (harness/records.ts).
//
// Runs only with PARITY_LIVE=1 and PARITY_RECORDS, the folders that hold job folders, separated
// like PATH. Without them the test is listed as skipped.
import { afterAll, describe, expect } from "bun:test";
import { recordsTest } from "../../harness/live";
import { closeSharedOracles, type OracleTarget, sharedOracle } from "../../harness/oracle";
import { replayRecords } from "../../harness/records";
import { readRecord, recordFiles } from "../../harness/tree";
import { decodeWire } from "../../harness/wire";
import { pyJsonDumps } from "../../py/json-dumps";
import { pyReadText, pySplitLines } from "../../py/text";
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

/** The text of a record as `read_text` gives it, or null for bytes that are no UTF-8. */
function decoded(bytes: Uint8Array): string | null {
  try {
    return pyReadText(bytes);
  } catch (error) {
    // Not UTF-8, which is reported as `text: false`, as the adapter reports it.
    if (error instanceof PyError && error.pyType === "UnicodeDecodeError") return null;
    throw error;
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
    const counts = { text: 0, cut: 0 };
    const replay = await replayRecords(files, {
      read: readRecord,
      python: async (file) => {
        const reply = await oracle.call(REPLAY, [file]);
        // The class only: a message could quote the record.
        if (!reply.outcome.ok) throw new Error(`the adapter raised ${reply.outcome.error.type}`);
        return decodeWire(reply.outcome.value);
      },
      port: (bytes) => {
        const text = decoded(bytes);
        if (text !== null) counts.text += 1;
        if (text !== null && losesEvents(text)) counts.cut += 1;
        return replayed(text, bytes);
      },
    });
    process.stderr.write(
      `trial records found: ${files.length}; replayed: ${replay.compared} (${counts.text} of ` +
        `them text), ${replay.differing.length} with a difference, ${replay.unsettled.length} ` +
        `that kept changing while they were read, ${counts.cut} with a line cut in two by a ` +
        `line end inside a str\n`
    );
    expect(replay.differing).toEqual([]);
    // A record still being written was not compared. Run again when its trial has ended.
    expect(replay.unsettled).toEqual([]);
    expect(replay.compared).toBe(files.length);
  });
});
