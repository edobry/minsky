// The findings about accounting.py that evals/parity/LEDGER.md lists, one test each.
//
// What a test says Python does is read from the answers recorded from Python, not from the
// port: `recordedAnswer` finds the example and fails when it is gone. That the port does the
// same is the business of the checks those examples belong to. None of this is fixed here.
import { describe, expect, test } from "bun:test";
import { recordedAnswer } from "../../harness/golden";
import { pySplitLines } from "../../py/text";
import { PyDict, PyTuple, type PyValue } from "../../py/values";
import { classifyClaude, parseLines } from "../../../agent/accounting";
import {
  CUT_TRACE,
  EMPTY_FOLDER_ASKED,
  NULL_COUNT_RECORDS,
  NULL_COUNT_TURNS,
  NULL_COUNT_USAGE,
  ONE_FILE,
  REPEATED_MESSAGE,
  REPEATED_MESSAGE_WITHOUT_ID,
  STRAY_LINE_RESULT,
  STRAY_LINE_TURNS,
  TREE_WITH_EMPTY_FOLDER,
  TREE_WITHOUT_THE_FOLDER,
  TWO_FILES,
  TWO_FILES_ASKED,
  WHOLE_TRACE,
} from "./findings";

const TRACE_EVENTS = "accounting.trace_events";
const CODEX_USAGE = "accounting.codex_usage";
const MESSAGES_USAGE = "accounting._messages_usage";
const CLASSIFY_CLAUDE = "accounting.classify_claude";
const CLASSIFY_CODEX = "accounting.classify_codex";
const TREE_DIGEST = "accounting.tree_digest";
const ATTRIBUTE_ERROR = { raised: "AttributeError" };

/** The value Python returned; fails the test when it raised instead. */
function returned(name: string, args: PyValue[]): PyValue {
  const answer = recordedAnswer(name, args);
  if (!("returned" in answer)) throw new Error(`${name} raised ${answer.raised}`);
  return answer.returned;
}

function field(value: PyValue, name: string): PyValue {
  if (!(value instanceof PyDict)) throw new Error(`no dict to read ${name} from`);
  return value.get(name);
}

function typesOf(events: PyValue): PyValue[] {
  if (!Array.isArray(events)) throw new Error("no list of events");
  return events.map((event) => field(event, "type"));
}

describe("L-017: a line end inside a str cuts a trace line in two", () => {
  test("the event on that line is gone, and nothing says so", () => {
    expect(typesOf(returned(TRACE_EVENTS, [WHOLE_TRACE]))).toEqual(["result", "user"]);
    expect(typesOf(returned(TRACE_EVENTS, [CUT_TRACE]))).toEqual(["user"]);
  });

  test("a trial whose result line is cut is no longer a completed one", () => {
    expect(classifyClaude(parseLines(pySplitLines(WHOLE_TRACE)), false)).toBe("completed");
    expect(classifyClaude(parseLines(pySplitLines(CUT_TRACE)), false)).toBe("infra_error");
  });
});

describe("L-018: a count that is null", () => {
  test("in a completed Codex turn it stops the whole reading", () => {
    expect(recordedAnswer(CODEX_USAGE, [NULL_COUNT_TURNS])).toEqual({ raised: "TypeError" });
  });

  test("in the session's cumulative count it is handed on as null", () => {
    const usage = field(returned(CODEX_USAGE, [[], NULL_COUNT_RECORDS]), "usage");
    expect(field(usage, "cached_input_tokens")).toBeNull();
    expect(field(usage, "input_tokens")).toBe(10n);
  });

  test("in a Claude message it counts as nothing", () => {
    const usage = returned("accounting._claude_norm", [NULL_COUNT_USAGE]);
    expect(field(usage, "cached_input_tokens")).toBe(0n);
    expect(field(usage, "input_tokens")).toBe(10n);
  });
});

describe("L-019: a trace line that is JSON and no object", () => {
  test("stops the reading of Claude usage", () => {
    expect(recordedAnswer("accounting.claude_usage", [STRAY_LINE_RESULT])).toEqual(ATTRIBUTE_ERROR);
  });

  test("stops the outcome or does not, by where the line stands", () => {
    expect(recordedAnswer(CLASSIFY_CLAUDE, [STRAY_LINE_RESULT, false])).toEqual({
      returned: "completed",
    });
    expect(recordedAnswer(CLASSIFY_CLAUDE, [STRAY_LINE_RESULT.toReversed(), false])).toEqual(
      ATTRIBUTE_ERROR
    );
    expect(recordedAnswer(CLASSIFY_CODEX, [STRAY_LINE_TURNS, false])).toEqual(ATTRIBUTE_ERROR);
    expect(recordedAnswer(CLASSIFY_CODEX, [STRAY_LINE_TURNS.toReversed(), false])).toEqual({
      returned: "completed",
    });
  });
});

describe("L-020: a message without an id is counted each time the stream repeats it", () => {
  function counted(events: PyValue[]): PyValue[] {
    const answer = returned(MESSAGES_USAGE, [events]);
    if (!(answer instanceof PyTuple)) throw new Error("no (usage, count) pair");
    return [field(answer.items[0] ?? null, "input_tokens"), answer.items[1] ?? null];
  }

  test("with its id it is one message", () => {
    expect(counted(REPEATED_MESSAGE)).toEqual([10n, 1n]);
  });

  test("without, the same two events are two messages and twice the usage", () => {
    expect(counted(REPEATED_MESSAGE_WITHOUT_ID)).toEqual([20n, 2n]);
  });
});

describe("L-021: the tree digest takes a name that is not there", () => {
  test("for a folder with nothing in it: no error, the same digest", () => {
    const missing = returned(TREE_DIGEST, [TREE_WITHOUT_THE_FOLDER, "", EMPTY_FOLDER_ASKED]);
    expect(typeof missing).toBe("string");
    expect(returned(TREE_DIGEST, [TREE_WITH_EMPTY_FOLDER, "", EMPTY_FOLDER_ASKED])).toBe(missing);
  });
});

describe("L-022: the tree digest does not say where one file ends", () => {
  test("two files, and one file whose content spells out the second, have one digest", () => {
    const two = returned(TREE_DIGEST, [TWO_FILES, "", TWO_FILES_ASKED]);
    expect(typeof two).toBe("string");
    expect(returned(TREE_DIGEST, [ONE_FILE, "", TWO_FILES_ASKED])).toBe(two);
  });
});
