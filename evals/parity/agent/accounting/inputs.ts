/**
 * Generators of what `accounting` is handed: client traces, session records, usage counts, and
 * the same with a field missing, null, of the wrong type, or repeated.
 *
 * Most of a generated trace is well-formed, so that the checks reach the lines that add up
 * usage. The rest is aimed at what the Python does with input nobody wrote on purpose.
 *
 * Left out, because the value model refuses them (see `evals/parity/py/values.ts`):
 *   - NaN where the Python hashes or sorts a value (a message id, a model name, an effort);
 *   - a set among model names, and bytes or a tuple among several efforts, which the Python
 *     sorts or prints with rules that are not reproduced.
 */
import * as fc from "fast-check";
import {
  pyAny,
  pyCount,
  pyFloat,
  pyHashable,
  pyInt,
  pyRecord,
  pyScalar,
  pyStr,
} from "../../harness/arbitraries";
import { PyDict, PySet, PyTuple, type PyValue } from "../../py/values";

type Gen = fc.Arbitrary<PyValue>;

function holdsNaN(value: PyValue): boolean {
  if (typeof value === "number") return Number.isNaN(value);
  if (Array.isArray(value)) return value.some(holdsNaN);
  if (value instanceof PyTuple) return value.items.some(holdsNaN);
  if (value instanceof PyDict) return value.values().some(holdsNaN);
  return false;
}

/** Anything at all, without NaN: what a field holds that nobody expected. */
export function junk(): Gen {
  return pyAny().filter((value) => !holdsNaN(value));
}

/** A value that counts as false, of each type that has one. */
export function falsy(): Gen {
  return fc.constantFrom<PyValue>(null, false, 0n, 0, "", [], new PyDict(), new PyTuple());
}

/** True or false as written, and other values that only count as one of them. */
export function flag(): Gen {
  return fc.oneof<{ weight: number; arbitrary: Gen }[]>(
    { weight: 6, arbitrary: fc.boolean() },
    { weight: 2, arbitrary: fc.constantFrom<PyValue>(null, 0n, 1n, 0, "", "false", [], [0n]) }
  );
}

/**
 * A token count: mostly a plain count, sometimes missing-as-null, a float, a bool, or a value
 * that is no number. `odd` scales how often it is anything but a plain count.
 */
export function count(odd = 1): Gen {
  return fc.oneof<{ weight: number; arbitrary: Gen }[]>(
    { weight: 12, arbitrary: pyCount() },
    { weight: odd, arbitrary: fc.constantFrom<PyValue>(null, 0n, 0, false, true) },
    { weight: odd, arbitrary: pyFloat() },
    { weight: odd, arbitrary: pyInt() },
    { weight: odd, arbitrary: fc.oneof(pyStr(), junk()) }
  );
}

/** A name a set holds and `sorted` orders: a str, sometimes another scalar or a tuple. */
export function label(): Gen {
  const scalar = pyScalar().filter((value) => !holdsNaN(value));
  return fc.oneof<{ weight: number; arbitrary: Gen }[]>(
    { weight: 6, arbitrary: pyStr() },
    { weight: 3, arbitrary: scalar },
    {
      weight: 1,
      arbitrary: fc.array(scalar, { maxLength: 2 }).map((i): PyValue => new PyTuple(i)),
    },
    { weight: 1, arbitrary: fc.constantFrom<PyValue>([], ["x"], new PyDict()) }
  );
}

const MODELS = ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-6", "\uff5a", "😀"];

function model(): Gen {
  return fc.oneof<{ weight: number; arbitrary: Gen }[]>(
    { weight: 8, arbitrary: fc.constantFrom<PyValue>(...MODELS) },
    { weight: 1, arbitrary: fc.constantFrom<PyValue>(null, "") },
    { weight: 1, arbitrary: label() }
  );
}

/** Fields nobody reads, before or after the ones that are read. */
function others(): fc.Arbitrary<[PyValue, PyValue][]> {
  return fc.array(fc.tuple(fc.constantFrom<PyValue>("session_id", "uuid", "extra"), junk()), {
    maxLength: 2,
  });
}

/** A dict of the given fields, or now and then a false value or anything else in its place. */
function recordOr(fields: Record<string, Gen>, odd = 1): Gen {
  return fc.oneof<{ weight: number; arbitrary: Gen }[]>(
    { weight: 14, arbitrary: pyRecord(fields, others()) },
    { weight: odd, arbitrary: falsy() },
    { weight: odd, arbitrary: junk() }
  );
}

// ---------------------------------------------------------------- Claude

/** The `usage` of a Claude message or result. */
export function claudeUsageFields(odd = 1): Gen {
  return recordOr(
    {
      input_tokens: count(odd),
      output_tokens: count(odd),
      cache_read_input_tokens: count(odd),
      cache_creation_input_tokens: count(odd),
    },
    odd
  );
}

/** A message id: one of a few, so that ids repeat; or one that counts as false; or none. */
function messageId(): Gen {
  return fc.oneof<{ weight: number; arbitrary: Gen }[]>(
    { weight: 8, arbitrary: fc.constantFrom<PyValue>("m1", "m2", "m3") },
    { weight: 2, arbitrary: fc.constantFrom<PyValue>(null, "", 0n, false, 0) },
    { weight: 1, arbitrary: label() }
  );
}

function eventType(usual: string): Gen {
  return fc.oneof<{ weight: number; arbitrary: Gen }[]>(
    { weight: 14, arbitrary: fc.constant<PyValue>(usual) },
    { weight: 1, arbitrary: fc.constantFrom<PyValue>("assistant", "result", "user", null, 0n) }
  );
}

function assistant(odd: number): Gen {
  return pyRecord({
    type: eventType("assistant"),
    message: recordOr({ id: messageId(), model: model(), usage: claudeUsageFields(odd) }, odd),
  });
}

/** One model's entry in a result's cumulative `modelUsage`. */
function modelEntry(odd: number): Gen {
  return fc.oneof<{ weight: number; arbitrary: Gen }[]>(
    {
      weight: 10,
      arbitrary: pyRecord({
        inputTokens: count(odd),
        outputTokens: count(odd),
        cacheReadInputTokens: count(odd),
        cacheCreationInputTokens: count(odd),
        costUSD: pyFloat(),
      }),
    },
    // An entry without token counts, as some client versions write it.
    {
      weight: 2,
      arbitrary: fc.constantFrom<PyValue>(new PyDict(), new PyDict([["costUSD", 0.5]])),
    },
    { weight: odd, arbitrary: junk() }
  );
}

/** A result's `modelUsage`: entries by model name, or empty, or missing, or something else. */
export function modelUsage(odd = 1): Gen {
  const name = fc.oneof<{ weight: number; arbitrary: Gen }[]>(
    { weight: 12, arbitrary: fc.constantFrom<PyValue>(...MODELS) },
    { weight: 1, arbitrary: pyHashable() }
  );
  return fc.oneof<{ weight: number; arbitrary: Gen }[]>(
    {
      weight: 10,
      arbitrary: fc
        .array(fc.tuple(name, modelEntry(odd)), { maxLength: 3 })
        .map((entries): PyValue => new PyDict(entries)),
    },
    { weight: 2, arbitrary: fc.constantFrom<PyValue>(null, new PyDict()) },
    { weight: odd, arbitrary: junk() }
  );
}

function result(odd: number): Gen {
  return pyRecord({
    type: eventType("result"),
    subtype: fc.constantFrom<PyValue>("success", "success", "error_max_turns", "error", null),
    is_error: flag(),
    usage: claudeUsageFields(odd),
    total_cost_usd: fc.oneof(pyFloat(), pyScalar()),
    modelUsage: modelUsage(odd),
  });
}

function init(): Gen {
  return pyRecord({
    type: fc.constant<PyValue>("system"),
    subtype: fc.constantFrom<PyValue>("init", "init", "init", "status", null),
    model: model(),
    effort: fc.oneof(fc.constantFrom<PyValue>(null, "", "high", "low", 0n), junk()),
    claude_code_version: pyScalar(),
    apiKeySource: pyScalar(),
  });
}

/** A list of events, sometimes a tuple, rarely something that is no sequence of events. */
function stream(event: Gen, odd: number): Gen {
  const events = fc.array(event, { maxLength: 8 });
  return fc.oneof<{ weight: number; arbitrary: Gen }[]>(
    { weight: 20, arbitrary: events },
    { weight: 2, arbitrary: events.map((items): PyValue => new PyTuple(items)) },
    { weight: odd, arbitrary: junk() }
  );
}

/**
 * A Claude stream-json trace: an init event, assistant messages whose ids repeat, result
 * events, and messages after the last result. Two thirds of the traces are clean enough to be
 * added up; the rest carry more of what is missing or of the wrong type.
 */
export function claudeEvents(): Gen {
  const trace = (odd: number) =>
    stream(
      fc.oneof<{ weight: number; arbitrary: Gen }[]>(
        { weight: 10, arbitrary: assistant(odd) },
        { weight: 5, arbitrary: result(odd) },
        { weight: 2, arbitrary: init() },
        { weight: 1, arbitrary: pyRecord({ type: fc.constantFrom<PyValue>("user", "system") }) },
        { weight: odd, arbitrary: junk() }
      ),
      odd
    );
  return fc.oneof({ weight: 2, arbitrary: trace(0) }, { weight: 1, arbitrary: trace(1) });
}

/** The ids `_messages_usage` leaves out: a set or list of ids, or another kind of container. */
/**
 * An int the size of an address. No message has it for an id, and Python never finds the address
 * of a message in what a caller hands in.
 */
export const ADDRESS_LIKE = (1n << 200n) + 1n;

export function excluded(): Gen {
  const ids = fc.subarray<PyValue>(["m1", "m2", "m3", "", 0n, ADDRESS_LIKE]);
  return fc.oneof<{ weight: number; arbitrary: Gen }[]>(
    { weight: 4, arbitrary: ids.map((items): PyValue => new PySet(items)) },
    { weight: 2, arbitrary: ids },
    { weight: 1, arbitrary: ids.map((items): PyValue => new PyTuple(items)) },
    { weight: 1, arbitrary: fc.constantFrom<PyValue>("m1m2", "", new Uint8Array([1]), null, 5n) },
    { weight: 1, arbitrary: junk() }
  );
}

/** Rate-limit events, as `claude_overage_ok` reads them. */
export function rateEvents(): Gen {
  const off = fc.constantFrom<PyValue>(false, false, false, true, null, 0n, 0);
  return stream(
    recordOr({
      isUsingOverage: off,
      overageEnabled: off,
      overageStatus: fc.constantFrom<PyValue>("rejected", "rejected", "allowed", null),
      overageDisabledReason: fc.constantFrom<PyValue>(
        "org_level_disabled",
        "org_level_disabled",
        "out_of_credits",
        null
      ),
    }),
    1
  );
}

// ---------------------------------------------------------------- Codex

/** The `usage` of a Codex turn, and the cumulative count in its session records. */
export function codexUsageFields(odd = 1): Gen {
  return recordOr(
    {
      input_tokens: count(odd),
      cached_input_tokens: count(odd),
      cache_write_input_tokens: count(odd),
      output_tokens: count(odd),
      reasoning_output_tokens: count(odd),
    },
    odd
  );
}

/** A Codex `exec --json` trace: completed turns among other events. */
export function codexEvents(): Gen {
  const trace = (odd: number) =>
    stream(
      fc.oneof<{ weight: number; arbitrary: Gen }[]>(
        {
          weight: 8,
          arbitrary: pyRecord({ type: eventType("turn.completed"), usage: codexUsageFields(odd) }),
        },
        {
          weight: 4,
          arbitrary: pyRecord({ type: fc.constantFrom<PyValue>("turn.started", "item.completed") }),
        },
        { weight: odd, arbitrary: junk() }
      ),
      odd
    );
  return fc.oneof({ weight: 2, arbitrary: trace(0) }, { weight: 1, arbitrary: trace(1) });
}

/** The `rate_limits` of one meter record. */
export function meter(): Gen {
  return recordOr({
    credits: recordOr({
      has_credits: fc.constantFrom<PyValue>(false, false, false, true, null, 0n, 1n, "false"),
      balance: pyScalar(),
    }),
    primary: junk(),
  });
}

function payload(odd: number): Gen {
  return fc.oneof<{ weight: number; arbitrary: Gen }[]>(
    {
      weight: 14,
      arbitrary: pyRecord({
        type: fc.constantFrom<PyValue>("token_count", "token_count", "agent_message", null),
        info: recordOr({ total_token_usage: codexUsageFields(odd) }, odd),
        rate_limits: meter(),
        model: model(),
        // One of a few efforts, so that a trace holds one, several, or none.
        effort: fc.oneof<{ weight: number; arbitrary: Gen }[]>(
          { weight: 8, arbitrary: fc.constantFrom<PyValue>("high", "high", "low", null) },
          { weight: 1, arbitrary: pyScalar().filter((value) => !holdsNaN(value)) },
          { weight: 1, arbitrary: fc.constantFrom<PyValue>([], new PyDict()) }
        ),
      }),
    },
    { weight: 1, arbitrary: falsy() },
    // A payload that is no dict and still answers `'rate_limits' in payload`.
    {
      weight: odd,
      arbitrary: fc.constantFrom<PyValue>(
        "rate_limits",
        "no rate_limits here",
        ["rate_limits"],
        5n
      ),
    },
    { weight: odd, arbitrary: junk() }
  );
}

/** The records of a Codex session file. */
export function sessionRecords(): Gen {
  const records = (odd: number) =>
    stream(
      fc.oneof<{ weight: number; arbitrary: Gen }[]>(
        {
          weight: 12,
          arbitrary: pyRecord({
            type: fc.constantFrom<PyValue>(
              "event_msg",
              "event_msg",
              "turn_context",
              "session_meta"
            ),
            payload: payload(odd),
          }),
        },
        { weight: odd, arbitrary: junk() }
      ),
      odd
    );
  return fc.oneof({ weight: 2, arbitrary: records(0) }, { weight: 1, arbitrary: records(1) });
}

/**
 * A usage whose cost at list price is an odd number of 1024ths of a dollar: ten decimal digits
 * ending in 5, which a float holds exactly. Rounding it to nine digits is an exact tie.
 */
export function tiedUsage(): fc.Arbitrary<PyDict> {
  return fc.integer({ min: 0, max: 4000 }).map((n) => {
    const odd = 2 * n + 1;
    return new PyDict([
      ["input_tokens", odd / 2],
      ["cached_input_tokens", 0n],
      ["cache_write_input_tokens", odd / 2],
      ["output_tokens", BigInt(odd * 1953)],
    ]);
  });
}
