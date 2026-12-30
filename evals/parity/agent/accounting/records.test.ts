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
import { liveTest, recordsTest } from "../../harness/live";
import { closeSharedOracles, type OracleTarget, sharedOracle } from "../../harness/oracle";
import { replayRecords } from "../../harness/records";
import { readRecord, recordFiles, withTreeKept } from "../../harness/tree";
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

/** The name of one answer, as `flag_name` in the adapter writes it. */
function flagName(fn: string, flags: Record<string, boolean>): string {
  return [fn, ...Object.entries(flags).map(([name, on]) => `${name}=${on ? "yes" : "no"}`)].join(
    " "
  );
}

/** The two classifiers, so that a test can hand in one that is wrong on purpose. */
interface Classifiers {
  claude: (events: PyValue[], timedOut: boolean, cancelled: boolean) => PyValue;
  codex: (events: PyValue[], timedOut: boolean) => PyValue;
}
const PORTED: Classifiers = { claude: classifyClaude, codex: classifyCodex };

/** What the port makes of one record, under the names `replay_record` uses. */
function replayed(text: string | null, bytes: Uint8Array, classify: Classifiers = PORTED): PyDict {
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
    "codex_usage",
    hashed(() => codexUsage(events))
  );
  // One answer for each combination of flags, as the adapter gives them: in one batch, a call
  // that raises would hide the calls after it.
  for (const timedOut of FLAGS) {
    for (const cancelled of FLAGS) {
      seen.set(
        flagName("classify_claude", { timed_out: timedOut, cancelled }),
        hashed(() => classify.claude(events, timedOut, cancelled))
      );
    }
    seen.set(
      flagName("classify_codex", { timed_out: timedOut }),
      hashed(() => classify.codex(events, timedOut))
    );
  }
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

/** Asks the adapter about one record. Only the class of an error is passed on. */
async function pythonReplay(file: string): Promise<PyValue> {
  const reply = await (await sharedOracle()).call(REPLAY, [file]);
  // The class only: a message could quote the record.
  if (!reply.outcome.ok) throw new Error(`the adapter raised ${reply.outcome.error.type}`);
  return decodeWire(reply.outcome.value);
}

// Records made up here, with nothing of a real session in them. No real record holds a line
// that is JSON and no object (the replay counts them), so these are what shows that an answer
// which raises hides no other answer.
const RESULT = '{"type":"result","subtype":"success","is_error":false}';
const TURN = '{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}';
const MADE_UP: Record<string, string> = {
  "a stray line after the result": `${RESULT}\n"note"\n`,
  "a stray line before the result": `"note"\n${RESULT}\n`,
  "a stray line before a completed turn": `[1, 2]\n${TURN}\n`,
  "a stray line after a completed turn": `${TURN}\n[1, 2]\n`,
  "no stray line": `${RESULT}\n${TURN}\n`,
};
const UNTIMED = flagName("classify_claude", { timed_out: false, cancelled: false });
const TIMED_OUT = flagName("classify_claude", { timed_out: true, cancelled: false });
const CODEX_TIMED_OUT = flagName("classify_codex", { timed_out: true });

/** The made-up records as files in a temporary folder, by their name here. */
function madeUpTree(): PyDict {
  return new PyDict(
    Object.keys(MADE_UP).map((name, index): [PyValue, PyValue] => [
      `trial-${index}/agent/session.jsonl`,
      MADE_UP[name] ?? "",
    ])
  );
}

/** Both sides' answers for the made-up records, with `classify` as the port's classifiers. */
async function replayMadeUp(classify: Classifiers): Promise<{
  replay: Awaited<ReturnType<typeof replayRecords>>;
  python: PyValue[];
}> {
  // The folder stays until the replay is over: the adapter reads the same files.
  return withTreeKept(madeUpTree(), async (folder) => {
    const python: PyValue[] = [];
    const replay = await replayRecords(recordFiles([folder], "agent", "session.jsonl"), {
      read: readRecord,
      python: async (file) => {
        const answer = await pythonReplay(file);
        python.push(answer);
        return answer;
      },
      port: (bytes) => replayed(decoded(bytes), bytes, classify),
    });
    return { replay, python };
  });
}

describe("made-up records", () => {
  afterAll(closeSharedOracles);

  liveTest("an answer that raises hides no other answer of the same record", async () => {
    const { replay, python } = await replayMadeUp(PORTED);
    expect(replay.differing).toEqual([]);
    expect(replay.unsettled).toEqual([]);
    expect(replay.compared).toBe(Object.keys(MADE_UP).length);
    // On the first record the untimed classification raises and the timed-out one answers.
    const first = python[0];
    if (!(first instanceof PyDict)) throw new Error("the adapter's answer is no dict");
    expect(first.get(UNTIMED, null)).toEqual([RAISED, "AttributeError"]);
    expect((first.get(TIMED_OUT, null) as PyValue[])[0]).toBe(RETURNED);
    expect((first.get(CODEX_TIMED_OUT, null) as PyValue[])[0]).toBe(RETURNED);
  });

  liveTest(
    "a port that classifies a timed-out trial wrongly is caught on a record whose untimed classification raises",
    async () => {
      const wrong: Classifiers = {
        claude: (events, timedOut, cancelled) =>
          timedOut && !cancelled ? "completed" : classifyClaude(events, timedOut, cancelled),
        codex: (events, timedOut) => (timedOut ? "completed" : classifyCodex(events, timedOut)),
      };
      const { replay } = await replayMadeUp(wrong);
      expect(replay.differing.length).toBe(Object.keys(MADE_UP).length);
      for (const line of replay.differing) {
        expect(line).toContain(TIMED_OUT);
        expect(line).toContain(CODEX_TIMED_OUT);
        expect(line).not.toContain(UNTIMED);
      }
    }
  );
});

describe("real trial records", () => {
  afterAll(closeSharedOracles);

  recordsTest("the port makes of every record what Python makes of it", async (folders) => {
    const files = recordFiles(folders, "agent", "session.jsonl");
    expect(files.length).toBeGreaterThan(0);
    const counts = { text: 0, cut: 0 };
    const replay = await replayRecords(files, {
      read: readRecord,
      python: pythonReplay,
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
