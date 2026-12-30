// The Claude half of accounting.py against its port. Where these inputs are aimed:
//   - one process emits several `result` events; the last one's `modelUsage` is the total, and
//     a `modelUsage` without token counts sends the sum to the `usage` of every result
//   - the stream repeats an assistant message per content block: each id counts once, and a
//     message that came before the last result is not counted again after it
//   - a missing, null or zero count adds 0; a count that is a str raises TypeError where the
//     sum reaches it, and an event that is no dict raises AttributeError where it is read
//   - ids, models and efforts that count as false, that repeat, or that cannot be hashed
//   - `timed_out` and `cancelled` are read for their truth, whatever their type
import * as fc from "fast-check";
import { args } from "../../harness/arbitraries";
import type { Port } from "../../harness/differential";
import type { OracleTarget } from "../../harness/oracle";
import { parity } from "../../harness/suite";
import { pyIter } from "../../py/access";
import { PyDict, PySet, pyTruthy, PyTuple, type PyValue } from "../../py/values";
import {
  classifyClaude,
  claudeNorm,
  claudeObserved,
  claudeOverageOk,
  claudeUsage,
  messageIds,
  messagesUsage,
  modelFallback,
  modelUsageTotal,
  sumUsage,
  UNVERIFIED,
} from "../../../agent/accounting";
import {
  NULL_COUNT_USAGE,
  REPEATED_MESSAGE,
  REPEATED_MESSAGE_WITHOUT_ID,
  STRAY_LINE_RESULT,
} from "./findings";
import {
  ADDRESS_LIKE,
  claudeEvents,
  claudeUsageFields,
  codexUsageFields,
  excluded,
  flag,
  junk,
  label,
  modelUsage,
  rateEvents,
} from "./inputs";

const SOURCE = "agent/accounting.py";
const HAIKU = "claude-haiku-5-5";
const SONNET = "claude-sonnet-5-5";
const INPUT_TOKENS = "input_tokens";
const CACHE_WRITES = "cache_creation_input_tokens";

function target(fn: string): OracleTarget {
  return { module: "accounting", fn, sysPath: ["agent"] };
}

function dict(fields: Record<string, PyValue>): PyDict {
  return new PyDict(Object.entries(fields));
}

function counts(input: PyValue, output: PyValue, read: PyValue, written: PyValue): PyDict {
  return dict({
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: read,
    [CACHE_WRITES]: written,
  });
}

function message(id: PyValue, model: PyValue, usage: PyValue = counts(10n, 5n, 100n, 7n)): PyDict {
  return dict({ type: "assistant", message: dict({ id, model, usage }) });
}

function result(subtype: PyValue, usage: PyValue, perModel: PyValue): PyDict {
  return dict({
    type: "result",
    subtype,
    is_error: subtype !== "success",
    usage,
    total_cost_usd: 0.0123,
    modelUsage: perModel,
  });
}

function perModel(model: string, input: bigint, output: bigint): PyDict {
  return new PyDict([
    [model, dict({ inputTokens: input, outputTokens: output, cacheReadInputTokens: 40n })],
  ]);
}

const INIT = dict({ type: "system", subtype: "init", model: HAIKU, apiKeySource: "none" });
const NO_COUNTS = new PyDict([[HAIKU, new PyDict()]]);
const SEGMENT = counts(20n, 10n, 200n, 14n);

/** Traces a session writes, and the ones that decide which record of usage is taken. */
const TRACES: PyValue[] = [
  [],
  [INIT],
  [INIT, message("a", HAIKU), result("success", SEGMENT, NO_COUNTS)],
  // Two results: the second one's modelUsage is cumulative and is the total.
  [
    INIT,
    message("a", HAIKU),
    result("success", SEGMENT, perModel(HAIKU, 100n, 10n)),
    message("b", SONNET),
    result("error_max_turns", SEGMENT, perModel(SONNET, 300n, 30n)),
  ],
  // Two results without token counts: their segments are summed.
  [result("success", SEGMENT, NO_COUNTS), result("success", counts(1n, 2n, 3n, 4n), null)],
  // Messages after the last result: `a` was counted before it, `c` is new and comes twice.
  [
    message("a", HAIKU),
    result("success", SEGMENT, NO_COUNTS),
    message("a", HAIKU),
    message("c", SONNET),
    message("c", SONNET),
  ],
  // No usable result: the messages are the only record.
  [message("a", HAIKU), message("a", HAIKU), message("b", HAIKU, counts(1n, 7n, 0n, 0n))],
  [result("error", null, null), message("a", HAIKU)],
  [result("success", new PyDict(), new PyDict())],
  // Messages without an id are each their own; an id that counts as false is no id.
  [message(null, HAIKU), message(null, HAIKU), message("", HAIKU), message(0n, HAIKU)],
  [message(["a"], HAIKU)],
  [message("a", HAIKU, counts("10", 5n, 1n, 1n))],
  [message("a", HAIKU, counts(null, 1.5, true, 0n))],
  [message("a", HAIKU, "usage")],
  [dict({ type: "assistant", message: "text" })],
  [dict({ type: "assistant" }), dict({ type: "assistant", message: null })],
  [result("success", SEGMENT, [HAIKU])],
  [result("success", SEGMENT, dict({ a: 1n, b: dict({ outputTokens: "many" }) }))],
  [result("success", SEGMENT, new PyDict([[1n, new PyDict()]])), result("x", null, NO_COUNTS)],
  [
    dict({ subtype: "init", effort: "high", model: null }),
    dict({ subtype: "init", effort: "low" }),
  ],
  [dict({ type: "system", subtype: "init", effort: 0n })],
  ["text"],
  [5n],
  [null],
  new PyTuple([INIT, result("success", SEGMENT, NO_COUNTS)]),
  new PyDict(),
  new PyDict([["type", "result"]]),
  "",
  "ab",
  null,
  5n,
];

const TRACE_EXAMPLES = TRACES.map((events) => [events]);

/** Every event of a trace changed by `change`; a trace that is no list is left as it is. */
function eachEvent(events: PyValue, change: (event: PyDict, index: number) => PyValue): PyValue {
  if (!Array.isArray(events)) return events;
  return events.map((event, index) => (event instanceof PyDict ? change(event, index) : event));
}

function withField(record: PyDict, field: string, value: PyValue): PyDict {
  return new PyDict(record.entries().map(([key, old]) => [key, key === field ? value : old]));
}

/** Gives every message with an id an id of its own, so that none repeats. */
function distinctIds(events: PyValue): PyValue {
  return eachEvent(events, (event, index) => {
    const inner = event.get("message");
    if (!(inner instanceof PyDict) || !inner.has("id")) return event;
    return withField(event, "message", withField(inner, "id", `message ${index}`));
  });
}

function isResult(event: PyValue): boolean {
  return event instanceof PyDict && event.get("type") === "result";
}

const norm: Port = ([usage]) => claudeNorm(usage ?? null);

parity({
  name: "accounting._claude_norm",
  target: target("_claude_norm"),
  source: SOURCE,
  port: norm,
  inputs: fc.oneof(
    { weight: 8, arbitrary: args(claudeUsageFields(1)) },
    { weight: 1, arbitrary: args(junk()) }
  ),
  examples: [
    [counts(10n, 5n, 100n, 7n)],
    [NULL_COUNT_USAGE],
    [new PyDict()],
    [counts(null, null, null, null)],
    [counts(0, false, "", [])],
    [counts(1.5, 2n, true, 2n ** 70n)],
    [counts("10", 5n, 1n, 1n)],
    [counts(10n, "5", 1n, 1n)],
    [counts(1n, 1n, [1n], [2n])],
    [counts(NaN, 1n, Infinity, -Infinity)],
    [null],
    [[]],
    ["usage"],
  ],
  mutants: {
    "leaves cache writes out of the input total": ([usage]) => {
      const right = claudeNorm(usage ?? null);
      if (!(usage instanceof PyDict)) return right;
      const noWrites = new PyDict(usage.entries().filter(([key]) => key !== CACHE_WRITES));
      right.set(INPUT_TOKENS, claudeNorm(noWrites).get(INPUT_TOKENS));
      return right;
    },
  },
});

parity({
  name: "accounting._sum",
  target: target("_sum"),
  source: SOURCE,
  port: ([parts]) => sumUsage(parts ?? null),
  inputs: fc.oneof(
    { weight: 8, arbitrary: args(fc.array(codexUsageFields(1), { maxLength: 5 })) },
    {
      weight: 1,
      arbitrary: args(
        fc.array(codexUsageFields(0), { maxLength: 3 }).map((p): PyValue => new PyTuple(p))
      ),
    },
    { weight: 1, arbitrary: args(junk()) }
  ),
  examples: [
    [[]],
    [[new PyDict()]],
    [[dict({ input_tokens: 1n }), dict({ input_tokens: null, output_tokens: 2.5 })]],
    [[dict({ input_tokens: 2n ** 62n }), dict({ input_tokens: 2n ** 62n })]],
    [[dict({ input_tokens: "1" })]],
    [[dict({ input_tokens: [1n] })]],
    [[dict({ reasoning_output_tokens: true }), null]],
    [new PyDict()],
    [null],
  ],
  mutants: {
    "adds the first part only": ([parts]) => sumUsage(pyIter(parts ?? null).slice(0, 1)),
  },
});

parity({
  name: "accounting._model_usage_total",
  target: target("_model_usage_total"),
  source: SOURCE,
  port: ([usage]) => modelUsageTotal(usage ?? null),
  inputs: args(modelUsage(1)),
  examples: [
    [null],
    [new PyDict()],
    [NO_COUNTS],
    [perModel(HAIKU, 100n, 10n)],
    [new PyDict([...perModel(HAIKU, 100n, 10n).entries(), ...perModel(SONNET, 1n, 2n).entries()])],
    [new PyDict([[HAIKU, dict({ costUSD: 0.5 })]])],
    [new PyDict([[HAIKU, dict({ outputTokens: null })]])],
    [new PyDict([[HAIKU, dict({ outputTokens: "many" })]])],
    [new PyDict([[HAIKU, [1n]]])],
    [[HAIKU]],
    ["text"],
    [5n],
  ],
  mutants: {
    "returns zeros when no model carries a count": ([usage]) =>
      modelUsageTotal(usage ?? null) ?? sumUsage([]),
  },
});

parity({
  name: "accounting._message_ids",
  target: target("_message_ids"),
  source: SOURCE,
  port: ([events]) => messageIds(events ?? null),
  inputs: args(claudeEvents()),
  examples: TRACE_EXAMPLES,
  mutants: {
    "keeps the id of a message that has none": ([events]) => {
      const ids = messageIds(events ?? null);
      const unnamed = pyIter(events ?? null).some(
        (event) => event instanceof PyDict && event.get("type") === "assistant" && !isNamed(event)
      );
      return unnamed ? new PySet([...ids.values(), null]) : ids;
    },
  },
});

function isNamed(event: PyDict): boolean {
  const inner = event.get("message");
  return inner instanceof PyDict && inner.get("id") !== null;
}

const usageOfMessages: Port = (values) => {
  const [events, exclude] = values;
  return values.length > 1
    ? messagesUsage(events ?? null, exclude ?? null)
    : messagesUsage(events ?? null);
};

parity({
  name: "accounting._messages_usage",
  target: target("_messages_usage"),
  source: SOURCE,
  port: usageOfMessages,
  inputs: fc.oneof(args(claudeEvents()), args(claudeEvents(), excluded())),
  examples: [
    ...TRACE_EXAMPLES,
    [REPEATED_MESSAGE],
    [REPEATED_MESSAGE_WITHOUT_ID],
    [TRACES[5] ?? null, new PySet(["a"])],
    [TRACES[5] ?? null, ["c"]],
    [TRACES[5] ?? null, "abc"],
    [TRACES[5] ?? null, new PyDict([["a", 1n]])],
    [TRACES[9] ?? null, "abc"],
    [TRACES[9] ?? null, new Uint8Array([1])],
    [TRACES[9] ?? null, null],
    [TRACES[5] ?? null, 5n],
    // Ints in `exclude`, however large, are not the address of a message without an id.
    [TRACES[9] ?? null, [ADDRESS_LIKE]],
    [TRACES[9] ?? null, [256n, 2n ** 40n, 4.0e9]],
    [TRACES[9] ?? null, new PyTuple([ADDRESS_LIKE])],
    [TRACES[9] ?? null, new PySet([ADDRESS_LIKE])],
    [TRACES[9] ?? null, new PyDict([[ADDRESS_LIKE, 1n]])],
  ],
  mutants: {
    "counts a repeated message id again": (values) =>
      usageOfMessages([distinctIds(values[0] ?? null), ...values.slice(1)], {}),
    "counts the messages it was told to leave out": ([events]) => messagesUsage(events ?? null),
    "takes a large int in `exclude` for the address of a message without an id": (values) => {
      const [events, exclude] = values;
      if (!Array.isArray(events) || !holdsLargeInt(exclude ?? null)) {
        return usageOfMessages(values, {});
      }
      return usageOfMessages([events.filter((event) => !hasNoId(event)), exclude ?? null], {});
    },
  },
});

function hasNoId(event: PyValue): boolean {
  if (!(event instanceof PyDict) || event.get("type") !== "assistant") return false;
  const inner = event.get("message");
  return inner instanceof PyDict && !pyTruthy(inner.get("id"));
}

/** True for a list, tuple, set or dict that holds an int too large to be a byte. */
function holdsLargeInt(container: PyValue): boolean {
  if (typeof container === "string" || container instanceof Uint8Array) return false;
  if (container === null || typeof container !== "object") return false;
  const members = container instanceof PyDict ? container.keys() : pyIter(container);
  return members.some((member) => typeof member === "bigint" && member > 255n);
}

parity({
  name: "accounting.claude_usage",
  target: target("claude_usage"),
  source: SOURCE,
  port: ([events]) => claudeUsage(events ?? null),
  inputs: args(claudeEvents()),
  examples: [...TRACE_EXAMPLES, [STRAY_LINE_RESULT]],
  recorded: 200,
  mutants: {
    "stops at the first result": ([events]) => {
      if (!Array.isArray(events)) return claudeUsage(events ?? null);
      const first = events.findIndex(isResult);
      return claudeUsage(events.filter((event, index) => index <= first || !isResult(event)));
    },
    "ignores the messages after the last result": ([events]) => {
      if (!Array.isArray(events)) return claudeUsage(events ?? null);
      const last = events.findLastIndex(isResult);
      return claudeUsage(last < 0 ? events : events.slice(0, last + 1));
    },
    "counts a repeated message id again": ([events]) => claudeUsage(distinctIds(events ?? null)),
  },
});

parity({
  name: "accounting.claude_observed",
  target: target("claude_observed"),
  source: SOURCE,
  port: ([events]) => claudeObserved(events ?? null),
  inputs: args(claudeEvents()),
  examples: TRACE_EXAMPLES,
  mutants: {
    "reports no effort where the client reports none": ([events]) => {
      const seen = claudeObserved(events ?? null);
      if (seen.get("effort") === UNVERIFIED) seen.set("effort", null);
      return seen;
    },
    "reads the last init event": ([events]) =>
      claudeObserved(Array.isArray(events) ? events.toReversed() : (events ?? null)),
  },
});

const ALIASES: PyValue[] = ["haiku", "sonnet", "claude", "", HAIKU, "5-5"];

parity({
  name: "accounting.model_fallback",
  target: target("model_fallback"),
  source: SOURCE,
  port: ([requested, observed]) => modelFallback(requested ?? null, observed ?? null),
  inputs: fc.oneof(
    {
      weight: 8,
      arbitrary: args(
        fc.constantFrom(...ALIASES),
        fc.array(fc.constantFrom<PyValue>(HAIKU, SONNET, "claude-opus-5-6"), { maxLength: 3 })
      ),
    },
    { weight: 2, arbitrary: args(label(), fc.array(label(), { maxLength: 3 })) },
    { weight: 1, arbitrary: args(junk(), junk()) }
  ),
  examples: [
    ["haiku", [HAIKU, SONNET]],
    ["haiku", [HAIKU]],
    ["haiku", []],
    ["haiku", null],
    ["", [HAIKU]],
    [HAIKU, ["haiku"]],
    ["haiku", new PyTuple([HAIKU])],
    ["haiku", [[HAIKU]]],
    ["haiku", [["haiku"]]],
    ["haiku", [new PyDict([["haiku", 1n]])]],
    ["haiku", HAIKU],
    ["h", "haiku"],
    [null, [HAIKU]],
    ["haiku", [null]],
    ["haiku", [5n]],
    ["haiku", 5n],
  ],
  mutants: {
    "calls no observation no fallback": ([requested, observed]) =>
      modelFallback(requested ?? null, observed ?? null) ?? false,
    "asks for the model by its whole name": ([requested, observed]) => {
      const answer = modelFallback(requested ?? null, observed ?? null);
      if (answer !== false || !Array.isArray(observed)) return answer;
      return observed.some((model) => model !== requested);
    },
  },
});

parity({
  name: "accounting.claude_overage_ok",
  target: target("claude_overage_ok"),
  source: SOURCE,
  port: ([events]) => claudeOverageOk(events ?? null),
  inputs: args(rateEvents()),
  examples: [
    [[]],
    [null],
    [[dict({ isUsingOverage: false, overageEnabled: true })]],
    [[dict({ isUsingOverage: false, overageEnabled: false })]],
    [[dict({ isUsingOverage: 0n, overageEnabled: false })]],
    [[dict({ isUsingOverage: false, overageEnabled: 0n })]],
    [
      [
        dict({
          isUsingOverage: false,
          overageStatus: "rejected",
          overageDisabledReason: "org_level_disabled",
        }),
      ],
    ],
    [[dict({ isUsingOverage: false, overageStatus: "rejected" })]],
    [[dict({ isUsingOverage: false, overageEnabled: false }), new PyDict()]],
    [[dict({ isUsingOverage: true }), "text"]],
    [["text"]],
    [5n],
    [new PyDict([["isUsingOverage", false]])],
  ],
  mutants: {
    "passes a session without rate-limit events": ([events]) =>
      Array.isArray(events) && events.length === 0 ? true : claudeOverageOk(events ?? null),
    "takes any value that counts as false for an unused overage": ([events]) =>
      claudeOverageOk(
        eachEvent(events ?? null, (event) =>
          event.get("isUsingOverage") === 0n ? withField(event, "isUsingOverage", false) : event
        )
      ),
  },
});

const classify: Port = (values) => {
  const [events, timedOut, cancelled] = values;
  return values.length > 2
    ? classifyClaude(events ?? null, timedOut ?? null, cancelled ?? null)
    : classifyClaude(events ?? null, timedOut ?? null);
};

parity({
  name: "accounting.classify_claude",
  target: target("classify_claude"),
  source: SOURCE,
  port: classify,
  inputs: fc.oneof(
    { weight: 3, arbitrary: args(claudeEvents(), fc.constant(false)) },
    { weight: 1, arbitrary: args(claudeEvents(), flag()) },
    { weight: 1, arbitrary: args(claudeEvents(), flag(), flag()) }
  ),
  examples: [
    ...TRACES.map((events): PyValue[] => [events, false]),
    [STRAY_LINE_RESULT, false],
    [STRAY_LINE_RESULT.toReversed(), false],
    [TRACES[3] ?? null, true],
    [TRACES[3] ?? null, false, true],
    [TRACES[3] ?? null, true, true],
    [null, true],
    [null, false, "yes"],
    [null, [0n]],
    [[result("success", null, null), result("error_max_turns", null, null)], false],
    [[result("error_max_turns", null, null), result("success", null, null)], false],
    [[dict({ type: "result", subtype: "success", is_error: "no" })], false],
    [[dict({ type: "result", subtype: "success" })], false],
    [new PySet(), false],
    [new PySet([1n]), false],
    [new Uint8Array([1]), false],
  ],
  mutants: {
    "reads the first result": (values) =>
      classify(
        [
          Array.isArray(values[0]) ? values[0].toReversed() : (values[0] ?? null),
          ...values.slice(1),
        ],
        {}
      ),
    "lets a timeout win over a cancellation": (values) => {
      const answer = classify(values, {});
      return answer === "cancelled" && pyTruthy(values[1] ?? null) ? "timeout" : answer;
    },
  },
});
