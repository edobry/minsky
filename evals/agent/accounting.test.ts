// The tests of evals/agent/test_accounting.py whose subject is accounting.py, with the same
// fixtures and the same assertions, run against the port. `assertTrue` and `assertFalse` are
// Python's truth test, so they are `pyTruthy` here. The tests of that file whose subject is
// client.py (the credit gate, limits, the frozen harness, metrics, the matrix) are ported with
// the client; docs/architecture/evals/accounting.md lists them.
import { describe, expect, test } from "bun:test";
import { PyDict, PyTuple, pyTruthy, type PyValue } from "../parity/py/values";
import {
  classifyClaude,
  classifyCodex,
  claudeObserved,
  claudeOverageOk,
  claudeUsage,
  codexApiEquivalent,
  codexObserved,
  codexPaidCredits,
  codexUsage,
  modelFallback,
  UNAVAILABLE,
  UNVERIFIED,
} from "./accounting";

const HAIKU = "claude-haiku-5-5";
const SONNET = "claude-sonnet-5-5";
const LUNA = "gpt-6-luna";
const INPUT_TOKENS = "input_tokens";
const OUTPUT_TOKENS = "output_tokens";
const CACHED_INPUT_TOKENS = "cached_input_tokens";
const TOKEN_COUNT = "token_count";
const EVENT_MSG = "event_msg";
const HAS_CREDITS = "has_credits";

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

interface Counts {
  inp?: bigint;
  out?: bigint;
  cr?: bigint;
  cw?: bigint;
}

function claudeMsg(mid: string, model: string, counts: Counts = {}): PyDict {
  const { inp = 10n, out = 5n, cr = 100n, cw = 7n } = counts;
  return dict({
    type: "assistant",
    message: dict({
      id: mid,
      model,
      usage: dict({
        input_tokens: inp,
        output_tokens: out,
        cache_read_input_tokens: cr,
        cache_creation_input_tokens: cw,
      }),
    }),
  });
}

const INIT = dict({
  type: "system",
  subtype: "init",
  model: HAIKU,
  apiKeySource: "none",
  claude_code_version: "2.1.347",
  per_turn_effort_active: true,
  session_id: "s1",
  tools: [],
  mcp_servers: [],
});

function result(subtype = "success"): PyDict {
  return dict({
    type: "result",
    subtype,
    is_error: subtype !== "success",
    num_turns: 3n,
    usage: dict({
      input_tokens: 20n,
      output_tokens: 10n,
      cache_read_input_tokens: 200n,
      cache_creation_input_tokens: 14n,
    }),
    total_cost_usd: 0.0123,
    modelUsage: new PyDict([[HAIKU, new PyDict()]]),
  });
}

describe("ClaudeTraces", () => {
  test("model fallback is detected from messages", () => {
    const events = [INIT, claudeMsg("a", HAIKU), claudeMsg("b", SONNET), result()];
    const models = claudeObserved(events).get("message_models");
    expect(models).toEqual([HAIKU, SONNET]);
    expect(pyTruthy(modelFallback("haiku", models))).toBe(true);
    expect(pyTruthy(modelFallback("haiku", [HAIKU]))).toBe(false);
    expect(modelFallback("haiku", [])).toBeNull();
  });

  test("effort is unverified when the client does not report it", () => {
    expect(claudeObserved([INIT]).get("effort")).toBe(UNVERIFIED);
    const reported = new PyDict([...INIT.entries(), ["effort", "high"]]);
    expect(claudeObserved([reported]).get("effort")).toBe("high");
  });

  test("turn cap is a scored outcome with usage", () => {
    const events = [INIT, claudeMsg("a", HAIKU), result("error_max_turns")];
    expect(classifyClaude(events, false)).toBe("turn_cap");
    const usage = claudeUsage(events);
    expect(usage.get("source")).toBe("result");
    expect(at(usage, "usage", INPUT_TOKENS)).toBe(20n + 200n + 14n);
  });

  test("timeout keeps deduplicated message usage", () => {
    // The stream repeats a message's usage per content block; count each id once.
    const events = [
      INIT,
      claudeMsg("a", HAIKU),
      claudeMsg("a", HAIKU),
      claudeMsg("b", HAIKU, { out: 7n }),
    ];
    expect(classifyClaude(events, true)).toBe("timeout");
    const usage = claudeUsage(events);
    expect(usage.get("source")).toBe("assistant.messages");
    expect(at(usage, "usage", OUTPUT_TOKENS)).toBe(12n);
    expect(at(usage, "usage", INPUT_TOKENS)).toBe(2n * (10n + 100n + 7n));
    expect(usage.get("usd")).toBeNull();
  });

  test("failed trial without result is infra_error", () => {
    expect(classifyClaude([INIT], false)).toBe("infra_error");
    expect(claudeUsage([INIT]).get("source")).toBe(UNAVAILABLE);
  });

  test("overage must be affirmatively off", () => {
    expect(pyTruthy(claudeOverageOk([]))).toBe(false);
    const enabled = dict({ isUsingOverage: false, overageEnabled: true });
    expect(pyTruthy(claudeOverageOk([enabled]))).toBe(false);
    const off = dict({ isUsingOverage: false, overageEnabled: false });
    expect(pyTruthy(claudeOverageOk([off]))).toBe(true);
  });
});

function turn(inp: bigint, cached: bigint, out: bigint, reasoning = 0n): PyDict {
  return dict({
    type: "turn.completed",
    usage: dict({
      input_tokens: inp,
      cached_input_tokens: cached,
      output_tokens: out,
      reasoning_output_tokens: reasoning,
    }),
  });
}

function ctx(model: string, effort: string): PyDict {
  return dict({ type: "turn_context", payload: dict({ model, effort }) });
}

function credits(fields: Record<string, PyValue>): PyDict {
  return dict({ credits: dict(fields) });
}

function meter(hasCredits = false): PyDict {
  return dict({
    type: EVENT_MSG,
    payload: dict({
      type: TOKEN_COUNT,
      rate_limits: credits({ [HAS_CREDITS]: hasCredits }),
      info: dict({
        total_token_usage: dict({
          input_tokens: 900n,
          cached_input_tokens: 300n,
          output_tokens: 40n,
        }),
      }),
    }),
  });
}

function tokenCount(rateLimits: PyValue): PyDict {
  return dict({ type: EVENT_MSG, payload: dict({ type: TOKEN_COUNT, rate_limits: rateLimits }) });
}

describe("CodexTraces", () => {
  test("multiple turns are summed", () => {
    const usage = codexUsage([turn(100n, 40n, 10n), turn(300n, 200n, 30n, 5n)]);
    expect(usage.get("turns")).toBe(2n);
    expect(at(usage, "usage", INPUT_TOKENS)).toBe(400n);
    expect(at(usage, "usage", CACHED_INPUT_TOKENS)).toBe(240n);
    expect(at(usage, "usage", "reasoning_output_tokens")).toBe(5n);
  });

  test("failed trial keeps session usage", () => {
    expect(classifyCodex([dict({ type: "thread.started" })], false)).toBe("infra_error");
    const usage = codexUsage([], [meter()]);
    expect(usage.get("source")).toBe("session.token_count");
    expect(at(usage, "usage", INPUT_TOKENS)).toBe(900n);
    expect(codexUsage([], []).get("source")).toBe(UNAVAILABLE);
  });

  test("timeout outcome", () => {
    expect(classifyCodex([turn(1n, 0n, 1n)], true)).toBe("timeout");
  });

  test("observed model and effort", () => {
    expect(codexObserved([ctx(LUNA, "high")]).get("effort")).toBe("high");
    expect(codexObserved([]).get("effort")).toBe(UNVERIFIED);
    const mixed = codexObserved([ctx(LUNA, "high"), ctx("gpt-6-mini", "low")]);
    expect(String(mixed.get("effort")).startsWith("mixed:")).toBe(true);
    expect(pyTruthy(modelFallback(LUNA, mixed.get("models")))).toBe(true);
  });

  test("paid credits refused or unknown", () => {
    expect(codexPaidCredits([])).toBeNull();
    expect(pyTruthy(codexPaidCredits([at(meter(true), "payload", "rate_limits")]))).toBe(true);
    expect(pyTruthy(codexPaidCredits([at(meter(), "payload", "rate_limits")]))).toBe(false);
  });

  test("paid credits: only explicit false clears", () => {
    const no = credits({ [HAS_CREDITS]: false });
    const yes = credits({ [HAS_CREDITS]: true });
    const unknown: PyValue[][] = [
      [new PyDict()],
      [dict({ credits: null })],
      [dict({ credits: new PyDict() })],
      [credits({ [HAS_CREDITS]: null })],
      [credits({ balance: "0" })],
      [credits({ [HAS_CREDITS]: "false" })],
      [credits({ [HAS_CREDITS]: 0n })],
      ["not-a-dict"],
      [no, new PyDict()],
      [no, credits({ [HAS_CREDITS]: null })],
      [no, credits({ [HAS_CREDITS]: "no" })],
    ];
    for (const meters of unknown) expect(codexPaidCredits(meters)).toBeNull();
    expect(pyTruthy(codexPaidCredits([yes]))).toBe(true);
    expect(pyTruthy(codexPaidCredits([no, yes]))).toBe(true);
    expect(pyTruthy(codexPaidCredits([new PyDict(), yes]))).toBe(true);
    expect(codexPaidCredits([no, no])).toBe(false);
  });

  test("incomplete meter records are kept, not discarded", () => {
    const good = credits({ [HAS_CREDITS]: false });
    for (const bad of [new PyDict(), null]) {
      const meters = codexObserved([tokenCount(bad), tokenCount(good)]).get("meters");
      expect(meters).toHaveLength(2);
      expect(codexPaidCredits(meters)).toBeNull();
    }
  });

  test("API equivalent is labelled", () => {
    const usage = codexUsage([turn(1_000_000n, 0n, 0n)]).get("usage");
    const [usd, provenance] = codexApiEquivalent(LUNA, usage).items;
    // assertAlmostEqual: equal to seven decimal places.
    expect(usd).toBeCloseTo(0.1, 7);
    expect(provenance).toBe("list-price-cited");
    const unknown = codexApiEquivalent("unknown-model", dict({ input_tokens: 1n }));
    expect(unknown).toBeInstanceOf(PyTuple);
    expect(unknown.items[1]).toBe(UNAVAILABLE);
  });
});
