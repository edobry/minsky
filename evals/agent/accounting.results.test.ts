// The tests of evals/agent/test_cancellation.py whose subject is accounting.py: its class
// MultipleResults, with the same fixtures and the same assertions, run against the port. The
// other classes of that file test the client and the adapter and are ported with those.
import { describe, expect, test } from "bun:test";
import { pyJsonDumps } from "../parity/py/json-dumps";
import { PyDict, type PyValue } from "../parity/py/values";
import { classifyClaude, claudeUsage, parseLines } from "./accounting";

const OPUS = "claude-opus-5-5";
const INPUT_TOKENS = "input_tokens";
const OUTPUT_TOKENS = "output_tokens";
const CACHED_INPUT_TOKENS = "cached_input_tokens";
const SOURCE = "source";
const USAGE = "usage";

function dict(fields: Record<string, PyValue>): PyDict {
  return new PyDict(Object.entries(fields));
}

/** `value[a][b]...` through dictionaries. */
function at(value: PyValue, ...path: string[]): PyValue {
  let found = value;
  for (const key of path) {
    if (!(found instanceof PyDict) || !found.has(key)) throw new Error(`no ${key} to read`);
    found = found.get(key);
  }
  return found;
}

/** A count of the usage, which these tests add up and compare. */
function count(usage: PyDict, key: string): bigint {
  const found = at(usage, USAGE, key);
  if (typeof found !== "bigint") throw new Error(`${key} is no int`);
  return found;
}

function seg(cr: bigint, out: bigint, inp = 2n, cw = 10n): PyDict {
  return dict({
    input_tokens: inp,
    output_tokens: out,
    cache_read_input_tokens: cr,
    cache_creation_input_tokens: cw,
  });
}

function cumulative(inp: bigint, cr: bigint, cw: bigint, out: bigint): PyDict {
  return new PyDict([
    [
      OPUS,
      dict({
        inputTokens: inp,
        cacheReadInputTokens: cr,
        cacheCreationInputTokens: cw,
        outputTokens: out,
      }),
    ],
  ]);
}

function result(
  usage: PyDict,
  modelUsage: PyDict,
  usd: number,
  subtype = "success",
  turns = 1n
): PyDict {
  return dict({
    type: "result",
    subtype,
    is_error: false,
    num_turns: turns,
    usage,
    modelUsage,
    total_cost_usd: usd,
  });
}

function msg(mid: string, cr = 100n, out = 5n): PyDict {
  return dict({
    type: "assistant",
    message: dict({ id: mid, model: OPUS, usage: seg(cr, out) }),
  });
}

const INIT = dict({
  type: "system",
  subtype: "init",
  model: OPUS,
  apiKeySource: "none",
  session_id: "s",
  tools: [],
  mcp_servers: [],
});

/** A result whose `modelUsage` names a model and carries no counts. */
const NO_COUNTS = new PyDict([["m", new PyDict()]]);

// The token counts of one trial's five results (no trace content). Per-segment `usage`,
// cumulative `modelUsage` and `total_cost_usd`, as Claude Code 2.x reports them.
const SEGMENTS: [bigint, bigint, bigint, bigint, number][] = [
  [68n, 3548333n, 117720n, 16317n, 1.9780386],
  [4n, 265620n, 1674n, 255n, 2.0496706],
  [2n, 133849n, 947n, 46n, 2.0849444],
  [24n, 1642957n, 4155n, 3881n, 2.5244918],
  [6n, 420220n, 2110n, 778n, 2.6409998],
];
const LAST_COST = 2.6409998;
const ALL_CACHED = 6010979n;

function observedTrial(): PyDict[] {
  const events = [INIT];
  let run = [0n, 0n, 0n, 0n];
  for (const [index, [inp, cr, cw, out, usd]] of SEGMENTS.entries()) {
    run = [(run[0] ?? 0n) + inp, (run[1] ?? 0n) + cr, (run[2] ?? 0n) + cw, (run[3] ?? 0n) + out];
    const total = cumulative(run[0] ?? 0n, run[1] ?? 0n, run[2] ?? 0n, run[3] ?? 0n);
    events.push(INIT, msg(`m${index}`), result(seg(cr, out, inp, cw), total, usd));
  }
  return events;
}

describe("MultipleResults", () => {
  test("last cumulative result is the total and is not double counted", () => {
    const usage = claudeUsage(observedTrial());
    expect(usage.get(SOURCE)).toBe("result.modelUsage");
    expect(usage.get("results")).toBe(5n);
    expect(count(usage, INPUT_TOKENS) + count(usage, OUTPUT_TOKENS)).toBe(6158966n);
    expect(count(usage, CACHED_INPUT_TOKENS)).toBe(ALL_CACHED);
    expect(usage.get("usd")).toBe(LAST_COST);
  });

  test("first result alone would undercount", () => {
    // The defect this replaces: the first result covered 3.68M of 6.16M tokens.
    const first = claudeUsage(observedTrial().slice(0, 4));
    expect(count(first, INPUT_TOKENS) + count(first, OUTPUT_TOKENS)).toBeLessThan(3_700_000n);
  });

  test("single result", () => {
    const events = [
      INIT,
      msg("a"),
      result(seg(200n, 10n, 20n, 14n), cumulative(20n, 200n, 14n, 10n), 0.01, "success", 3n),
    ];
    const usage = claudeUsage(events);
    expect(count(usage, INPUT_TOKENS)).toBe(234n);
    expect(count(usage, OUTPUT_TOKENS)).toBe(10n);
    expect(usage.get("results")).toBe(1n);
    expect(classifyClaude(events, false)).toBe("completed");
  });

  test("per-segment usage is summed when model usage has no counts", () => {
    const events = [
      INIT,
      result(seg(100n, 5n), NO_COUNTS, 0.1),
      INIT,
      result(seg(50n, 3n), NO_COUNTS, 0.2),
    ];
    const usage = claudeUsage(events);
    expect(usage.get(SOURCE)).toBe("result");
    expect(count(usage, CACHED_INPUT_TOKENS)).toBe(150n);
    expect(count(usage, OUTPUT_TOKENS)).toBe(8n);
    expect(usage.get("usd")).toBe(0.2);
  });

  test("outcome comes from the last result", () => {
    const events = [
      INIT,
      result(seg(1n, 1n), new PyDict(), 0.1),
      INIT,
      result(seg(1n, 1n), new PyDict(), 0.2, "error_max_turns"),
    ];
    expect(classifyClaude(events, false)).toBe("turn_cap");
    expect(classifyClaude(events, true)).toBe("timeout");
    expect(classifyClaude(events, false, true)).toBe("cancelled");
  });

  test("incomplete stream after the last result adds only new messages", () => {
    const late = msg("late", 1000n, 7n);
    const lines = [
      ...[...observedTrial(), INIT, msg("m4"), late, late].map((event) => pyJsonDumps(event)),
      '{"type": "assistant", "mess', // killed mid-write
    ];
    const usage = claudeUsage(parseLines(lines));
    expect(usage.get(SOURCE)).toBe("result.modelUsage+assistant.tail");
    expect(usage.get("tail_messages")).toBe(1n);
    expect(count(usage, CACHED_INPUT_TOKENS)).toBe(ALL_CACHED + 1000n);
    expect(usage.get("usd")).toBe(LAST_COST);
  });

  test("no result falls back to messages", () => {
    const usage = claudeUsage([INIT, msg("a"), msg("a"), msg("b")]);
    expect(usage.get(SOURCE)).toBe("assistant.messages");
    expect(count(usage, CACHED_INPUT_TOKENS)).toBe(200n);
  });
});
