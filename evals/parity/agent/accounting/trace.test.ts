// How a trace becomes events, against the port: `_parse_lines`, and the way the clients call
// it, `_parse_lines(text.splitlines())`. Where these inputs are aimed:
//   - a line that is no JSON is left out; a line that is no str raises
//   - Python's JSON reader takes `NaN` and `Infinity`, the last of two equal keys, and a JSON
//     value that is no object
//   - `splitlines()` ends a line at more than a line feed: also at U+2028, U+2029 and U+0085,
//     which JSON allows inside a str. A line that holds one is cut in two, and both halves are
//     left out as no JSON
import * as fc from "fast-check";
import { args, pyAny, pyStr } from "../../harness/arbitraries";
import type { OracleTarget } from "../../harness/oracle";
import { parity } from "../../harness/suite";
import { pyIter } from "../../py/access";
import { pyJsonLoads } from "../../py/json-loads";
import { pySplitLines } from "../../py/text";
import { PyDict, PySet, PyTuple, type PyValue } from "../../py/values";
import { parseLines } from "../../../agent/accounting";
import { CUT_TRACE, WHOLE_TRACE } from "./findings";

const SOURCE = "agent/accounting.py";
const ADAPTER = "parity/accounting_adapter.py";
const PARSE_LINES = "_parse_lines";

function target(fn: string): OracleTarget {
  return { module: "accounting", fn, sysPath: ["agent"] };
}

/** Lines of a trace: JSON documents, and what is not one. */
function traceLine(): fc.Arbitrary<string> {
  const json = fc.oneof(
    fc.json(),
    fc.constantFrom(
      '{"type": "turn.completed", "usage": {"input_tokens": 12}}',
      '{"a": 1, "a": 2}',
      "[1, 1.0, 1e3, -0, NaN, Infinity]",
      '"\\ud83d\\ude00 \\ud83d"',
      "12345678901234567890123",
      " \t\r\n{} \n",
      "null"
    )
  );
  const broken = fc.oneof(
    fc.constantFrom("", " ", "{", '{"a": 1} trailing', "'a'", "{'a': 1}", "\ufeff{}", "nan", "1."),
    pyStr(),
    // The text without its last character, which is never half of a pair: JSON ends in ASCII.
    json.map((text) => Array.from(text).slice(0, -1).join(""))
  );
  return fc.oneof({ weight: 6, arbitrary: json }, { weight: 3, arbitrary: broken });
}

/**
 * True for what the port takes as lines. Left out: a line that is bytes, which Python decodes
 * and the port refuses, and a set of several lines, whose order Python does not promise.
 */
function readable(lines: PyValue): boolean {
  if (lines instanceof PySet) return lines.size < 2;
  const items =
    lines instanceof PyTuple ? lines.items : lines instanceof PyDict ? lines.keys() : lines;
  return !Array.isArray(items) || !items.some((line) => line instanceof Uint8Array);
}

parity({
  name: "accounting._parse_lines",
  target: target(PARSE_LINES),
  source: SOURCE,
  port: ([lines]) => parseLines(lines ?? null),
  inputs: fc.oneof(
    { weight: 10, arbitrary: args(fc.array(traceLine(), { maxLength: 6 })) },
    // A line that is no str, among lines that are.
    {
      weight: 1,
      arbitrary: args(
        fc.array(fc.oneof<fc.Arbitrary<PyValue>[]>(traceLine(), pyAny()), { maxLength: 4 })
      ).filter(([lines]) => readable(lines ?? null)),
    },
    { weight: 1, arbitrary: args(pyAny().filter(readable)) }
  ),
  examples: [
    [[]],
    [['{"a": 1}', "not json", "[1, 2]", ""]],
    [["[NaN, Infinity]", "1"]],
    [['{"text": "one\u2028two"}']],
    [["\ufeff{}"]],
    [["{}", 5n]],
    [["{}", null]],
    [[["{}"]]],
    [new PyTuple(["1", "x"])],
    ["12"],
    ["1x"],
    [new PyDict([["1", "x"]])],
    [null],
    [5n],
  ],
  mutants: {
    "stops at the first line that is no JSON": ([lines]) => {
      const out: PyValue[] = [];
      for (const line of pyIter(lines ?? null)) {
        try {
          out.push(pyJsonLoads(line));
        } catch {
          // intentional-swallow: this port is wrong on purpose, and stops reading here.
          break;
        }
      }
      return out;
    },
    "reads lines with the standard parser": ([lines]) =>
      pyIter(lines ?? null).flatMap((line): PyValue[] => {
        if (typeof line !== "string") return parseLines([line]);
        try {
          JSON.parse(line);
        } catch {
          // intentional-swallow: a line the standard parser refuses is left out.
          return [];
        }
        return parseLines([line]);
      }),
  },
});

/** What ends a line for `splitlines()`: the first three also for everyone else. */
const LINE_ENDS = ["\n", "\r\n", "\r", "\u2028", "\u2029", "\u0085", "\u000b", "\u000c", "\u001c"];

/** The text of a message: now and then with a line end in it, or half a pair. */
function prose(): fc.Arbitrary<string> {
  return fc
    .array(fc.constantFrom("a", " ", "é", "😀", "\\n", '\\"', "\ud83d", ...LINE_ENDS.slice(3)), {
      maxLength: 5,
    })
    .map((parts) => parts.join(""));
}

/** One event as a client prints it: on one line, whatever its text holds. */
function printed(): fc.Arbitrary<string> {
  return fc.oneof(
    // As JavaScript prints it: U+2028, U+2029 and U+0085 stay as they are.
    { weight: 6, arbitrary: prose().map((text) => JSON.stringify({ type: "assistant", text })) },
    // With every character as it is, also the ones JSON wants escaped.
    { weight: 2, arbitrary: prose().map((text) => `{"type": "user", "text": "${text}"}`) },
    { weight: 2, arbitrary: traceLine().filter((line) => !/[\r\n]/.test(line)) }
  );
}

/** The text of a trace: events, each followed by a line end, the last one sometimes not. */
function traceText(): fc.Arbitrary<PyValue[]> {
  const end = fc.oneof(
    { weight: 12, arbitrary: fc.constant("\n") },
    { weight: 1, arbitrary: fc.constantFrom(...LINE_ENDS) }
  );
  return fc
    .tuple(fc.array(fc.tuple(printed(), end), { maxLength: 6 }), fc.boolean())
    .map(([lines, open]): PyValue[] => {
      const text = lines.map(([line, after]) => line + after).join("");
      return [open ? text.replace(/\n$/, "") : text];
    });
}

parity({
  name: "accounting.trace_events",
  target: { module: "parity.accounting_adapter", fn: "trace_events", sysPath: ["agent"] },
  source: SOURCE,
  adapter: { file: ADAPTER, enters: PARSE_LINES },
  port: ([text]) => parseLines(pySplitLines(text ?? null)),
  inputs: traceText(),
  examples: [
    [""],
    ["\n"],
    ['{"a": 1}'],
    ['{"a": 1}\n{"b": 2}\n'],
    ['{"a": 1}\r\n{"b": 2}\r\n'],
    ['{"a": 1}\r{"b": 2}'],
    ['{"a": 1}\n\nnot json\n{"b": 2}'],
    [CUT_TRACE],
    [WHOLE_TRACE],
    ['{"text": "one\u2029two"}\n'],
    ['{"text": "one\u0085two"}\n'],
    ['{"text": "one\\u2028two"}\n'],
    ['{"a": 1}\u2028{"b": 2}'],
    ['{"a": 1}\u000b{"b": 2}\u001c{"c": 3}\u001d{"d": 4}\u001e{"e": 5}\u000c'],
  ],
  mutants: {
    "ends a line at a line feed only": ([text]) =>
      typeof text === "string"
        ? parseLines(text.split("\n"))
        : parseLines(pySplitLines(text ?? null)),
    "ends a line where JavaScript does": ([text]) =>
      typeof text === "string"
        ? parseLines(text.split(/\r\n|[\n\r\u2028\u2029]/))
        : parseLines(pySplitLines(text ?? null)),
  },
});
