// The Codex half of accounting.py, against the port. Where these inputs are aimed:
//   - usage is summed over every completed turn; with none, the LAST cumulative count of the
//     session records is taken, and with neither there is no usage
//   - a meter record without the credit flag is kept, and only `False` on every meter clears
//     the credit check: a missing flag, `0`, `'false'` or `None` leaves it unknown
//   - one effort is reported as it is, several as `mixed:` and their sorted texts, none or only
//     None as unverified
//   - a payload that is a str still answers `'rate_limits' in payload`, and then fails
//   - the cost is rounded to nine digits by Python's rule: an exact tie goes to the even digit
import * as fc from "fast-check";
import { args } from "../../harness/arbitraries";
import type { Port } from "../../harness/differential";
import type { OracleTarget } from "../../harness/oracle";
import { parity } from "../../harness/suite";
import { pyIter } from "../../py/access";
import { PyDict, PyTuple, type PyValue } from "../../py/values";
import {
  classifyCodex,
  codexApiEquivalent,
  codexObserved,
  codexPaidCredits,
  codexUsage,
} from "../../../agent/accounting";
import { NULL_COUNT_RECORDS, NULL_COUNT_TURNS, STRAY_LINE_TURNS } from "./findings";
import {
  codexEvents,
  codexUsageFields,
  flag,
  junk,
  label,
  meter,
  sessionRecords,
  tiedUsage,
} from "./inputs";

const SOURCE = "agent/accounting.py";
const LUNA = "gpt-6-luna";
const TURN_COMPLETED = "turn.completed";
const EVENT_MSG = "event_msg";
const TOKEN_COUNT = "token_count";
const TURN_CONTEXT = "turn_context";
const HAS_CREDITS = "has_credits";

function target(fn: string): OracleTarget {
  return { module: "accounting", fn, sysPath: ["agent"] };
}

function dict(fields: Record<string, PyValue>): PyDict {
  return new PyDict(Object.entries(fields));
}

function turn(input: PyValue, cached: PyValue, output: PyValue, reasoning: PyValue = 0n): PyDict {
  return dict({
    type: TURN_COMPLETED,
    usage: dict({
      input_tokens: input,
      cached_input_tokens: cached,
      output_tokens: output,
      reasoning_output_tokens: reasoning,
    }),
  });
}

function counted(total: PyValue, rateLimits?: PyValue): PyDict {
  const payload = dict({ type: TOKEN_COUNT, info: dict({ total_token_usage: total }) });
  if (rateLimits !== undefined) payload.set("rate_limits", rateLimits);
  return dict({ type: EVENT_MSG, payload });
}

function context(model: PyValue, effort: PyValue): PyDict {
  return dict({ type: TURN_CONTEXT, payload: dict({ model, effort }) });
}

function credits(flagValue: PyValue): PyDict {
  return dict({ credits: dict({ [HAS_CREDITS]: flagValue }) });
}

const TOTAL = dict({ input_tokens: 900n, cached_input_tokens: 300n, output_tokens: 40n });
const LATER = dict({ input_tokens: 1900n, cached_input_tokens: 700n, output_tokens: 90n });

const usage: Port = (values) => {
  const [events, records] = values;
  return values.length > 1
    ? codexUsage(events ?? null, records ?? null)
    : codexUsage(events ?? null);
};

/** A trace without a completed turn, so that the session records decide. */
function noTurns(): fc.Arbitrary<PyValue> {
  return fc.constantFrom<PyValue>(
    [],
    [dict({ type: "turn.started" })],
    [dict({ type: TURN_COMPLETED })],
    [dict({ type: TURN_COMPLETED, usage: null })],
    new PyTuple()
  );
}

parity({
  name: "accounting.codex_usage",
  target: target("codex_usage"),
  source: SOURCE,
  port: usage,
  inputs: fc.oneof(
    { weight: 3, arbitrary: args(codexEvents()) },
    { weight: 2, arbitrary: args(codexEvents(), sessionRecords()) },
    { weight: 4, arbitrary: args(noTurns(), sessionRecords()) }
  ),
  recorded: 200,
  examples: [
    [[turn(100n, 40n, 10n), turn(300n, 200n, 30n, 5n)]],
    [NULL_COUNT_TURNS],
    [[], NULL_COUNT_RECORDS],
    [[turn(100n, 40n, 10n)], [counted(TOTAL)]],
    [[], [counted(TOTAL)]],
    [[], [counted(TOTAL), counted(LATER)]],
    [[], [counted(TOTAL), counted(null), counted(new PyDict())]],
    [[], []],
    [[]],
    [[dict({ type: TURN_COMPLETED })], [counted(TOTAL)]],
    [[dict({ type: TURN_COMPLETED, usage: new PyDict() })]],
    [[dict({ type: TURN_COMPLETED, usage: "text" })]],
    [[dict({ type: TURN_COMPLETED, usage: [1n] })]],
    [[turn(1n, null, 2.5), turn("1", 0n, 0n)]],
    [[turn(1.5, true, 2n ** 70n)]],
    [[], [dict({ type: EVENT_MSG, payload: null })]],
    [[], [dict({ type: EVENT_MSG, payload: "text" })]],
    [[], [dict({ type: EVENT_MSG, payload: dict({ type: TOKEN_COUNT, info: "text" }) })]],
    [[], [counted("text")]],
    [[], [counted([1n])]],
    [[], ["text"]],
    [[], null],
    [["text"]],
    [null],
    [new PyDict()],
  ],
  mutants: {
    "takes the first turn only": (values) => {
      const [events, ...rest] = values;
      if (!Array.isArray(events)) return usage(values, {});
      const first = events.findIndex(
        (event) => event instanceof PyDict && event.get("type") === TURN_COMPLETED
      );
      const kept = events.filter(
        (event, index) =>
          index <= first || !(event instanceof PyDict) || event.get("type") !== TURN_COMPLETED
      );
      return usage([kept, ...rest], {});
    },
    "takes the first count of the session": (values) => {
      const [events, records] = values;
      if (!Array.isArray(records)) return usage(values, {});
      return usage([events ?? null, records.toReversed()], {});
    },
  },
});

parity({
  name: "accounting.codex_observed",
  target: target("codex_observed"),
  source: SOURCE,
  port: ([records]) => codexObserved(records ?? null),
  inputs: args(sessionRecords()),
  recorded: 200,
  examples: [
    [[]],
    [[context(LUNA, "high")]],
    [[context(LUNA, "high"), context("gpt-6-mini", "low")]],
    [[context(LUNA, "high"), context(LUNA, "high")]],
    [[context(LUNA, null)]],
    [[context(LUNA, null), context(LUNA, "high")]],
    [[context(null, ""), context("", 0n)]],
    [[context(LUNA, 1n), context(LUNA, true), context(LUNA, 1.5), context(LUNA, null)]],
    [[context(LUNA, "\uff5a"), context(LUNA, "😀"), context(LUNA, "a")]],
    [[context(1n, "high"), context("a", "high")]],
    [[context(["a"], "high")]],
    [[context(LUNA, ["high"])]],
    [[dict({ type: TURN_CONTEXT })]],
    [[dict({ type: TURN_CONTEXT, payload: "text" })]],
    [[counted(TOTAL, credits(false)), counted(TOTAL, new PyDict()), counted(TOTAL, null)]],
    [[counted(TOTAL)]],
    [[dict({ type: EVENT_MSG, payload: "no rate_limits here" })]],
    [[dict({ type: EVENT_MSG, payload: ["rate_limits"] })]],
    [[dict({ type: EVENT_MSG, payload: 5n })]],
    [[dict({ type: EVENT_MSG })]],
    [["text"]],
    [null],
  ],
  mutants: {
    "drops a meter that says nothing": ([records]) => {
      const seen = codexObserved(records ?? null);
      seen.set(
        "meters",
        pyIter(seen.get("meters")).filter((value) => value instanceof PyDict && value.size > 0)
      );
      return seen;
    },
    "reports one effort of several": ([records]) => {
      const seen = codexObserved(records ?? null);
      const effort = seen.get("effort");
      if (typeof effort === "string" && effort.startsWith("mixed:")) {
        seen.set("effort", effort.slice("mixed:".length).split(",")[0] ?? null);
      }
      return seen;
    },
  },
});

parity({
  name: "accounting.codex_paid_credits",
  target: target("codex_paid_credits"),
  source: SOURCE,
  port: ([meters]) => codexPaidCredits(meters ?? null),
  inputs: fc.oneof(
    { weight: 8, arbitrary: args(fc.array(meter(), { maxLength: 4 })) },
    { weight: 1, arbitrary: args(junk()) }
  ),
  examples: [
    [[]],
    [null],
    [[credits(true)]],
    [[credits(false)]],
    [[credits(false), credits(false)]],
    [[credits(false), credits(true)]],
    [[new PyDict(), credits(true)]],
    [[new PyDict()]],
    [[dict({ credits: null })]],
    [[dict({ credits: new PyDict() })]],
    [[credits(null)]],
    [[dict({ credits: dict({ balance: "0" }) })]],
    [[credits("false")]],
    [[credits(0n)]],
    [[credits(0)]],
    [[credits(1n)]],
    [["not-a-dict"]],
    [[credits(false), new PyDict()]],
    [[credits(false), credits(null)]],
    [[credits(false), credits("no")]],
    [new PyTuple([credits(false)])],
    [new PyDict([["credits", dict({ [HAS_CREDITS]: false })]])],
    ["text"],
    [5n],
  ],
  mutants: {
    "treats a missing flag as no credits": ([meters]) => {
      const answer = codexPaidCredits(meters ?? null);
      return answer === null && Array.isArray(meters) && meters.length > 0 ? false : answer;
    },
    "takes any value that counts as true for credits": ([meters]) => {
      const answer = codexPaidCredits(meters ?? null);
      const some = (Array.isArray(meters) ? meters : []).some((value) => {
        const inner = value instanceof PyDict ? value.get("credits") : null;
        return inner instanceof PyDict && inner.get(HAS_CREDITS) === 1n;
      });
      return some ? true : answer;
    },
  },
});

parity({
  name: "accounting.classify_codex",
  target: target("classify_codex"),
  source: SOURCE,
  port: ([events, timedOut]) => classifyCodex(events ?? null, timedOut ?? null),
  inputs: fc.oneof(
    { weight: 3, arbitrary: args(codexEvents(), fc.constant(false)) },
    { weight: 2, arbitrary: args(codexEvents(), flag()) }
  ),
  examples: [
    [[dict({ type: "thread.started" })], false],
    [STRAY_LINE_TURNS, false],
    [STRAY_LINE_TURNS.toReversed(), false],
    [[turn(1n, 0n, 1n)], true],
    [[turn(1n, 0n, 1n)], false],
    [[dict({ type: TURN_COMPLETED }), "text"], false],
    [["text", dict({ type: TURN_COMPLETED })], false],
    [[], false],
    [[], "yes"],
    [null, true],
    [null, false],
    [new PyDict(), 0n],
    [5n, []],
  ],
  mutants: {
    "ignores the timeout": ([events]) => classifyCodex(events ?? null, false),
    "asks that the last event is a completed turn": ([events, timedOut]) => {
      const answer = classifyCodex(events ?? null, timedOut ?? null);
      if (answer !== "completed" || !Array.isArray(events)) return answer;
      const last = events.at(-1);
      return last instanceof PyDict && last.get("type") === TURN_COMPLETED ? answer : "infra_error";
    },
  },
});

/** A model name: the one with a rate card most of the time. */
function model(): fc.Arbitrary<PyValue> {
  return fc.oneof<{ weight: number; arbitrary: fc.Arbitrary<PyValue> }[]>(
    { weight: 10, arbitrary: fc.constant(LUNA) },
    { weight: 1, arbitrary: fc.constantFrom<PyValue>("gpt-6-mini", "", null) },
    { weight: 1, arbitrary: label() }
  );
}

const cost: Port = ([name, counts]) => codexApiEquivalent(name ?? null, counts ?? null);

function usageOf(input: PyValue, cached: PyValue, written: PyValue, output: PyValue): PyDict {
  return dict({
    input_tokens: input,
    cached_input_tokens: cached,
    cache_write_input_tokens: written,
    output_tokens: output,
  });
}

parity({
  name: "accounting.codex_api_equivalent",
  target: target("codex_api_equivalent"),
  source: SOURCE,
  port: cost,
  inputs: fc.oneof(
    { weight: 6, arbitrary: args(model(), codexUsageFields(0)) },
    { weight: 2, arbitrary: args(model(), codexUsageFields(1)) },
    { weight: 3, arbitrary: args(fc.constant(LUNA), tiedUsage()) },
    { weight: 1, arbitrary: args(junk(), junk()) }
  ),
  recorded: 200,
  examples: [
    [LUNA, usageOf(1_000_000n, 0n, 0n, 0n)],
    // 1/1024 of a dollar: ten digits ending in 5, held exactly. Python rounds it to ...562.
    [LUNA, usageOf(0.5, 0n, 0.5, 1953n)],
    [LUNA, usageOf(1.5, 0n, 1.5, 5859n)],
    [LUNA, usageOf(123_456n, 100_000n, 2_000n, 7_891n)],
    [LUNA, usageOf(10n, 20n, 0n, 0n)],
    [LUNA, dict({ input_tokens: 1n, cached_input_tokens: 0n, output_tokens: 3n })],
    [LUNA, dict({ input_tokens: 1n, cached_input_tokens: 0n })],
    [LUNA, dict({ input_tokens: 1n, output_tokens: 3n })],
    [LUNA, dict({ input_tokens: "1", cached_input_tokens: 0n })],
    [LUNA, usageOf("1", 0n, 0n, 0n)],
    [LUNA, usageOf(1n, 0n, 0n, "3")],
    [LUNA, usageOf(null, 0n, 0n, 0n)],
    [LUNA, usageOf(true, false, 0n, 2n)],
    [LUNA, usageOf(10n ** 400n, 0n, 0n, 0n)],
    [LUNA, usageOf(1e308, 0n, 0n, 1e308)],
    [LUNA, usageOf(NaN, 0n, 0n, 0n)],
    [LUNA, usageOf([1n], [1n], 0n, 0n)],
    [LUNA, new PyDict()],
    [LUNA, null],
    [LUNA, [1n]],
    [LUNA, "text"],
    [LUNA, 5n],
    ["unknown-model", dict({ input_tokens: 1n })],
    [null, usageOf(1n, 0n, 0n, 0n)],
    [[LUNA], usageOf(1n, 0n, 0n, 0n)],
  ],
  mutants: {
    "rounds a tie away from zero": ([name, counts]) => {
      const answer = codexApiEquivalent(name ?? null, counts ?? null);
      const [usd, provenance] = answer.items;
      if (typeof usd !== "number" || !Number.isFinite(usd)) return answer;
      return new PyTuple([Math.round(usd * 1e9) / 1e9, provenance ?? null]);
    },
    "charges cached input at the full rate too": ([name, counts]) => {
      if (!(counts instanceof PyDict) || typeof counts.get("cached_input_tokens") !== "bigint") {
        return cost([name ?? null, counts ?? null], {});
      }
      const uncached = new PyDict([
        ...counts.entries().filter(([key]) => key !== "input_tokens"),
        ["input_tokens", sumOf(counts.get("input_tokens"), counts.get("cached_input_tokens"))],
      ]);
      return cost([name ?? null, uncached], {});
    },
  },
});

function sumOf(a: PyValue, b: PyValue): PyValue {
  return typeof a === "bigint" && typeof b === "bigint" ? a + b : a;
}
