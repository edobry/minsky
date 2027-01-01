/**
 * The inputs that show the findings about `accounting.py` in `evals/parity/LEDGER.md`.
 *
 * Each is an example of the check named beside it, so the answer recorded for it is Python's
 * own. `findings.test.ts` reads those answers and says what each finding is.
 */
import { PyDict, type PyValue } from "../../py/values";

function dict(fields: Record<string, PyValue>): PyDict {
  return new PyDict(Object.entries(fields));
}

const RESULT = "result";
const SUCCESS = "success";
const ASSISTANT = "assistant";
const TURN_COMPLETED = "turn.completed";

// ---------------------------------------------------------------- L-017

/**
 * A trace of two lines, as a client that is not written in Python prints it: the text of the
 * first holds U+2028, which JSON allows inside a str. Example of `accounting.trace_events`.
 */
export const CUT_TRACE =
  '{"type": "result", "subtype": "success", "result": "one\u2028two"}\n{"type": "user"}\n';

/** The same trace with a space where the U+2028 was. */
export const WHOLE_TRACE = CUT_TRACE.replace("\u2028", " ");

// ---------------------------------------------------------------- L-018

const NULL_COUNT = { input_tokens: 10n, cached_input_tokens: null, output_tokens: 2n };

/** One completed Codex turn whose cached count is JSON `null`. Example of `codex_usage`. */
export const NULL_COUNT_TURNS: PyValue[] = [
  dict({ type: TURN_COMPLETED, usage: dict(NULL_COUNT) }),
];

/** The same counts as the cumulative count of a session file. Example of `codex_usage`. */
export const NULL_COUNT_RECORDS: PyValue[] = [
  dict({
    type: "event_msg",
    payload: dict({ type: "token_count", info: dict({ total_token_usage: dict(NULL_COUNT) }) }),
  }),
];

/** The usage of a Claude message whose cache count is JSON `null`. Example of `_claude_norm`. */
export const NULL_COUNT_USAGE = dict({
  input_tokens: 10n,
  cache_read_input_tokens: null,
  output_tokens: 2n,
});

// ---------------------------------------------------------------- L-019

/** A line that is JSON and no object: here a str, as a line `"note"` gives it. */
const STRAY = "note";

/** A Claude trace with such a line before its result. Example of `claude_usage` and, with its
 * reverse, of `classify_claude`. */
export const STRAY_LINE_RESULT: PyValue[] = [
  STRAY,
  dict({ type: RESULT, subtype: SUCCESS, is_error: false }),
];

/** A Codex trace with such a line before its completed turn. Example of `classify_codex`, as
 * it is and reversed. */
export const STRAY_LINE_TURNS: PyValue[] = [
  STRAY,
  dict({ type: TURN_COMPLETED, usage: dict({ input_tokens: 1n }) }),
];

// ---------------------------------------------------------------- L-020

function message(id: PyValue | undefined): PyDict {
  const usage = dict({ input_tokens: 10n, output_tokens: 2n });
  return dict({
    type: ASSISTANT,
    message: id === undefined ? dict({ usage }) : dict({ id, usage }),
  });
}

/** One message as the stream repeats it, once per block. Example of `_messages_usage`. */
export const REPEATED_MESSAGE: PyValue[] = [message("m1"), message("m1")];

/** The same two events without the id. Example of `_messages_usage`. */
export const REPEATED_MESSAGE_WITHOUT_ID: PyValue[] = [message(undefined), message(undefined)];

// ---------------------------------------------------------------- L-021

/** A tree with a folder that holds nothing. Example of `accounting.tree_digest`. */
export const TREE_WITH_EMPTY_FOLDER = new PyDict([
  ["a.txt", "x"],
  ["empty", null],
]);

/** The same tree without that folder. */
export const TREE_WITHOUT_THE_FOLDER = new PyDict([["a.txt", "x"]]);

/** The name asked of both. */
export const EMPTY_FOLDER_ASKED: PyValue[] = ["empty"];

// ---------------------------------------------------------------- L-022

/** A folder of two files. Example of `accounting.tree_digest`. */
export const TWO_FILES = new PyDict([
  ["d/a", "1"],
  ["d/b", "2"],
]);

/**
 * A folder of one file, whose content ends in what the digest writes between two files: the
 * marker, the second file's name and its content.
 */
export const ONE_FILE = new PyDict([["d/a", "1\0file\0d/b2"]]);

/** The name asked of both. */
export const TWO_FILES_ASKED: PyValue[] = ["d"];
