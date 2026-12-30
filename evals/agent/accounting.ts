/**
 * Token usage, trial outcomes, cost and the harness fingerprint of the benchmark: the port of
 * `evals/agent/accounting.py`, which stays the code that runs trials until the client is ported.
 *
 * Every function takes and returns values in the model of `evals/parity/py/values.ts`, and reads
 * its input through the helpers in `evals/parity/py/`. That is on purpose: the input is parsed
 * JSON nobody here wrote, and what the Python does with a field of the wrong type (which
 * exception, and at which step) is part of what this file reproduces. Statements are kept in the
 * order of the Python for the same reason. What each function does and the evidence for it is in
 * `docs/architecture/evals/accounting.md`.
 */
import { createHash } from "node:crypto";
import {
  pyContains,
  pyDictMethod,
  pyGet,
  pyGetItem,
  pyIter,
  pyReversed,
} from "../parity/py/access";
import { pyAdd, pyMul, pySub, pySum, pyTrueDiv } from "../parity/py/arith";
import { pyRound } from "../parity/py/float";
import { pyJsonDumps } from "../parity/py/json-dumps";
import { pyJsonLoads } from "../parity/py/json-loads";
import { compareStr, pySorted } from "../parity/py/order";
import {
  pathEntriesBelow,
  pathExists,
  pathIsDir,
  pathIsFile,
  pathReadBytes,
} from "../parity/py/posix-fs";
import {
  comparePosixPaths,
  posixPath,
  posixPathText,
  posixRelativeTo,
} from "../parity/py/posix-path";
import { pyEncodeUtf8, pyStr } from "../parity/py/text";
import {
  PyDict,
  pyEq,
  PyError,
  pyIsInstance,
  PySet,
  pyTruthy,
  PyTuple,
  type PyValue,
} from "../parity/py/values";

export const UNVERIFIED = "unverified";
export const UNAVAILABLE = "unavailable";

const COMPLETED = "completed";
const TURN_CAP = "turn_cap";
const TIMEOUT = "timeout";
const INFRA_ERROR = "infra_error";
const CANCELLED = "cancelled";

/** Every trial lands in exactly one of these. Only the first three are scored. */
export const OUTCOMES = new PyTuple([
  COMPLETED,
  TURN_CAP,
  TIMEOUT,
  "harness_invalid",
  INFRA_ERROR,
  CANCELLED,
]);
export const SCORED_OUTCOMES = new PyTuple([COMPLETED, TURN_CAP, TIMEOUT]);

const INPUT_TOKENS = "input_tokens";
const CACHED_INPUT_TOKENS = "cached_input_tokens";
const CACHE_WRITE_INPUT_TOKENS = "cache_write_input_tokens";
const OUTPUT_TOKENS = "output_tokens";
const REASONING_OUTPUT_TOKENS = "reasoning_output_tokens";
const CACHE_READ_INPUT_TOKENS = "cache_read_input_tokens";
const CACHE_CREATION_INPUT_TOKENS = "cache_creation_input_tokens";

const USAGE_KEY_NAMES = [
  INPUT_TOKENS,
  CACHED_INPUT_TOKENS,
  CACHE_WRITE_INPUT_TOKENS,
  OUTPUT_TOKENS,
  REASONING_OUTPUT_TOKENS,
];
export const USAGE_KEYS = new PyTuple(USAGE_KEY_NAMES);

const MODEL_USAGE_KEYS = [
  "inputTokens",
  "cacheReadInputTokens",
  "cacheCreationInputTokens",
  "outputTokens",
];

const TYPE = "type";
const USAGE = "usage";
const SOURCE = "source";
const RESULT = "result";
const RESULTS = "results";
const MESSAGE = "message";
const ASSISTANT = "assistant";
const MODEL = "model";
const MODEL_USAGE = "modelUsage";
const MODEL_USAGE_FIELD = "model_usage";
const PAYLOAD = "payload";
const EVENT_MSG = "event_msg";
const SUBTYPE = "subtype";
const TURNS = "turns";
const TURN_COMPLETED = "turn.completed";
const RATE_LIMITS = "rate_limits";
const EFFORT = "effort";

/** `value or {}`. */
function orEmpty(value: PyValue): PyValue {
  return pyTruthy(value) ? value : new PyDict();
}

/** `value or 0`. */
function orZero(value: PyValue): PyValue {
  return pyTruthy(value) ? value : 0n;
}

/** `{k: value(k) for k in USAGE_KEYS}`. */
function usageFrom(value: (key: string) => PyValue): PyDict {
  return new PyDict(USAGE_KEY_NAMES.map((key): [PyValue, PyValue] => [key, value(key)]));
}

/** `_parse_lines`: every line that is JSON, in order. A line that is not is left out. */
export function parseLines(lines: PyValue): PyValue[] {
  const out: PyValue[] = [];
  for (const line of pyIter(lines)) {
    try {
      out.push(pyJsonLoads(line));
    } catch (error) {
      // intentional-swallow: `except ValueError: pass`, and nothing but a ValueError.
      if (!(error instanceof PyError && pyIsInstance(error, "ValueError"))) throw error;
    }
  }
  return out;
}

// ---------------------------------------------------------------- Codex

/**
 * Usage summed over every `turn.completed` event. Without one, the last cumulative
 * `token_count` in the client's session records; without that, no usage. `source` says which.
 */
export function codexUsage(events: PyValue, sessionRecords: PyValue = new PyTuple()): PyDict {
  const turns: PyValue[] = [];
  for (const event of pyIter(events)) {
    if (pyEq(pyGet(event, TYPE), TURN_COMPLETED) && pyTruthy(pyGet(event, USAGE))) {
      turns.push(pyGetItem(event, USAGE));
    }
  }
  if (turns.length > 0) {
    // A generator, as in Python: a turn that is no dict raises only when the sum reaches it.
    const total = usageFrom((key) =>
      pySum(
        (function* () {
          for (const turn of turns) yield pyGet(turn, key, 0n);
        })()
      )
    );
    return new PyDict([
      [USAGE, total],
      [TURNS, BigInt(turns.length)],
      [SOURCE, TURN_COMPLETED],
    ]);
  }
  let cumulative: PyValue = null;
  for (const record of pyIter(sessionRecords)) {
    const payload = orEmpty(pyGet(record, PAYLOAD));
    if (pyEq(pyGet(record, TYPE), EVENT_MSG) && pyEq(pyGet(payload, TYPE), "token_count")) {
      const counted = pyGet(orEmpty(pyGet(payload, "info")), "total_token_usage");
      if (pyTruthy(counted)) cumulative = counted;
    }
  }
  if (pyTruthy(cumulative)) {
    const total = usageFrom((key) => pyGet(cumulative, key, 0n));
    return new PyDict([
      [USAGE, total],
      [TURNS, 0n],
      [SOURCE, "session.token_count"],
    ]);
  }
  return new PyDict([
    [USAGE, null],
    [TURNS, 0n],
    [SOURCE, UNAVAILABLE],
  ]);
}

/** The models and efforts the client ran, from its `turn_context` records, and its meters. */
export function codexObserved(sessionRecords: PyValue): PyDict {
  const models = new PySet();
  const efforts = new PySet();
  const meters: PyValue[] = [];
  for (const record of pyIter(sessionRecords)) {
    const payload = orEmpty(pyGet(record, PAYLOAD));
    if (pyEq(pyGet(record, TYPE), "turn_context")) {
      models.add(pyGet(payload, MODEL));
      efforts.add(pyGet(payload, EFFORT));
    }
    // Every record with the key is kept, also `{}` and null: the credit check must see them.
    if (pyEq(pyGet(record, TYPE), EVENT_MSG) && pyContains(payload, RATE_LIMITS)) {
      meters.push(pyGetItem(payload, RATE_LIMITS));
    }
  }
  let effort: PyValue;
  if (efforts.size === 1 && !efforts.has(null)) {
    effort = efforts.values()[0] ?? null;
  } else if (efforts.size === 0 || (efforts.size === 1 && efforts.has(null))) {
    effort = UNVERIFIED;
  } else {
    effort = `mixed:${efforts.values().map(pyStr).sort(compareStr).join(",")}`;
  }
  return new PyDict([
    ["models", pySorted(models.values().filter(pyTruthy))],
    [EFFORT, effort],
    ["meters", meters],
  ]);
}

/**
 * True when some meter reports `has_credits` true, false when every meter reports it false,
 * null when that is not known: no meters, a meter without the flag, or a flag that is no bool.
 */
export function codexPaidCredits(meters: PyValue): PyValue {
  if (!pyTruthy(meters)) return null;
  const flags: PyValue[] = [];
  for (const meter of pyIter(meters)) {
    const credits = meter instanceof PyDict ? meter.get("credits") : null;
    flags.push(credits instanceof PyDict ? credits.get("has_credits") : null);
  }
  if (flags.some((flag) => flag === true)) return true;
  if (flags.every((flag) => flag === false)) return false;
  return null;
}

// ---------------------------------------------------------------- Claude

/** `_sum` over parts that are produced one at a time. */
function sumParts(parts: Iterable<PyValue>): PyDict {
  const out = usageFrom(() => 0n);
  for (const part of parts) {
    for (const key of USAGE_KEY_NAMES) {
      out.set(key, pyAdd(out.get(key), orZero(pyGet(part, key, 0n))));
    }
  }
  return out;
}

/** `_sum`: the usage keys added up over the parts. A missing, null or zero count adds 0. */
export function sumUsage(parts: PyValue): PyDict {
  return sumParts(pyIter(parts));
}

/**
 * `_claude_norm`: Claude's usage fields under the keys the metrics use. `input_tokens` is the
 * whole input, cache reads and cache writes included.
 */
export function claudeNorm(usage: PyValue): PyDict {
  const fields = pyDictMethod(usage, "get");
  const read = orZero(fields.get(CACHE_READ_INPUT_TOKENS, 0n));
  const written = orZero(fields.get(CACHE_CREATION_INPUT_TOKENS, 0n));
  return new PyDict([
    [INPUT_TOKENS, pyAdd(pyAdd(orZero(fields.get(INPUT_TOKENS, 0n)), read), written)],
    [CACHED_INPUT_TOKENS, read],
    [CACHE_WRITE_INPUT_TOKENS, written],
    [OUTPUT_TOKENS, orZero(fields.get(OUTPUT_TOKENS, 0n))],
    [REASONING_OUTPUT_TOKENS, 0n],
  ]);
}

/**
 * `_model_usage_total`: a result's cumulative `modelUsage` summed over its models, or null when
 * no model carries a token count.
 */
export function modelUsageTotal(modelUsage: PyValue): PyValue {
  const entries: PyDict[] = [];
  for (const entry of pyDictMethod(orEmpty(modelUsage), "values").values()) {
    if (entry instanceof PyDict && MODEL_USAGE_KEYS.some((key) => entry.has(key))) {
      entries.push(entry);
    }
  }
  if (entries.length === 0) return null;
  return sumParts(
    (function* () {
      for (const entry of entries) {
        yield claudeNorm(
          new PyDict([
            [INPUT_TOKENS, entry.get("inputTokens", 0n)],
            [OUTPUT_TOKENS, entry.get("outputTokens", 0n)],
            [CACHE_READ_INPUT_TOKENS, entry.get("cacheReadInputTokens", 0n)],
            [CACHE_CREATION_INPUT_TOKENS, entry.get("cacheCreationInputTokens", 0n)],
          ])
        );
      }
    })()
  );
}

function messageIdsOf(events: readonly PyValue[]): PySet {
  const ids = new PySet();
  for (const event of events) {
    if (pyEq(pyGet(event, TYPE), ASSISTANT)) ids.add(pyGet(orEmpty(pyGet(event, MESSAGE)), "id"));
  }
  ids.delete(null);
  return ids;
}

/** `_message_ids`: the ids of the assistant messages, without None. */
export function messageIds(events: PyValue): PySet {
  return messageIdsOf(pyIter(events));
}

/** An int that is no byte: what `id(message)` is to a str or to bytes asked whether they hold it. */
const NO_BYTE = 256n;

/**
 * `id(message) in exclude`, for a message without an id. The address of a message is an int that
 * no value handed in equals, so a list, tuple, set or dict does not hold it, whatever it holds.
 * Anything else answers as it does to any int that is no byte: a str and None raise TypeError,
 * bytes raise ValueError.
 */
function holdsAddress(exclude: PyValue): boolean {
  if (
    Array.isArray(exclude) ||
    exclude instanceof PyTuple ||
    exclude instanceof PySet ||
    exclude instanceof PyDict
  ) {
    return false;
  }
  return pyContains(exclude, NO_BYTE);
}

function messagesUsageOf(events: readonly PyValue[], exclude: PyValue): [PyDict, number] {
  const seen = new PySet();
  // Messages without an id are told apart by being the same object, as `id(m)` does.
  const unnamed = new Set<PyValue>();
  const total = usageFrom(() => 0n);
  for (const event of events) {
    const message = orEmpty(pyGet(event, MESSAGE));
    if (!pyEq(pyGet(event, TYPE), ASSISTANT) || !pyTruthy(pyGet(message, USAGE))) continue;
    const named = pyGet(message, "id");
    if (pyTruthy(named)) {
      if (seen.has(named) || pyContains(exclude, named)) continue;
      seen.add(named);
    } else {
      if (unnamed.has(message) || holdsAddress(exclude)) continue;
      unnamed.add(message);
    }
    for (const [key, count] of claudeNorm(pyGetItem(message, USAGE)).entries()) {
      total.set(key, pyAdd(total.get(key), count));
    }
  }
  return [total, seen.size + unnamed.size];
}

/**
 * `_messages_usage`: usage summed over the assistant messages, each message id once (the stream
 * repeats a message per content block), and how many messages that was. Ids in `exclude` are
 * left out.
 */
export function messagesUsage(events: PyValue, exclude: PyValue = new PyTuple()): PyTuple {
  const [total, count] = messagesUsageOf(pyIter(events), exclude);
  return new PyTuple([total, BigInt(count)]);
}

/**
 * Usage of a Claude stream-json trace. One process can emit several `result` events. A result's
 * `usage` covers the segment since the previous result, its `modelUsage` and `total_cost_usd`
 * the whole process. So the last result's `modelUsage` is the total; when it carries no token
 * counts, the `usage` of every result is summed. Assistant messages after the last result are
 * added, each id once. Without a usable result, the messages are the only record.
 */
export function claudeUsage(events: PyValue): PyDict {
  const all = pyIter(events);
  const results: PyValue[] = [];
  let lastAt = -1;
  for (const [index, event] of all.entries()) {
    if (pyEq(pyGet(event, TYPE), RESULT)) {
      results.push(event);
      lastAt = index;
    }
  }
  const named = new PySet();
  for (const result of results) {
    for (const model of pyIter(orEmpty(pyGet(result, MODEL_USAGE)))) named.add(model);
  }
  const models = pySorted(named.values());
  const last = results.at(-1);
  if (last !== undefined) {
    let total = modelUsageTotal(pyGet(last, MODEL_USAGE));
    let source = "result.modelUsage";
    if (total === null && results.some((result) => pyTruthy(pyGet(result, USAGE)))) {
      total = sumParts(
        (function* () {
          for (const result of results) {
            if (pyTruthy(pyGet(result, USAGE))) yield claudeNorm(pyGetItem(result, USAGE));
          }
        })()
      );
      source = RESULT;
    }
    if (total !== null) {
      const before = messageIdsOf(all.slice(0, lastAt));
      const [tail, count] = messagesUsageOf(all.slice(lastAt + 1), before);
      if (count > 0) {
        total = sumParts([total, tail]);
        source += "+assistant.tail";
      }
      return new PyDict([
        [USAGE, total],
        [SOURCE, source],
        ["usd", pyGet(last, "total_cost_usd")],
        [MODEL_USAGE_FIELD, models],
        [RESULTS, BigInt(results.length)],
        ["tail_messages", BigInt(count)],
      ]);
    }
  }
  const [total, count] = messagesUsageOf(all, new PyTuple());
  return new PyDict([
    [USAGE, count > 0 ? total : null],
    [SOURCE, count > 0 ? "assistant.messages" : UNAVAILABLE],
    ["usd", null],
    [MODEL_USAGE_FIELD, models],
    [RESULTS, BigInt(results.length)],
  ]);
}

/**
 * The models seen in the trace and the effort as far as the client reports it: `unverified`
 * unless the init event carries a value under `effort`.
 */
export function claudeObserved(events: PyValue): PyDict {
  const all = pyIter(events);
  let init: PyValue = new PyDict();
  for (const event of all) {
    if (pyEq(pyGet(event, SUBTYPE), "init")) {
      init = orEmpty(event);
      break;
    }
  }
  const models = new PySet();
  for (const event of all) {
    if (pyEq(pyGet(event, TYPE), ASSISTANT)) {
      models.add(pyGet(orEmpty(pyGet(event, MESSAGE)), MODEL));
    }
  }
  models.delete(null);
  const effort = pyGet(init, EFFORT);
  return new PyDict([
    ["init_model", pyGet(init, MODEL)],
    ["message_models", pySorted(models.values())],
    [EFFORT, pyTruthy(effort) ? effort : UNVERIFIED],
    ["client_version", pyGet(init, "claude_code_version")],
    ["api_key_source", pyGet(init, "apiKeySource")],
  ]);
}

/**
 * True when anything but the requested model answered. `requested` may be an alias ("haiku"): a
 * model id that contains it is a match. No observed model at all is null, not false.
 */
export function modelFallback(requested: PyValue, observedModels: PyValue): PyValue {
  if (!pyTruthy(observedModels)) return null;
  for (const model of pyIter(observedModels)) {
    if (!pyContains(model, requested)) return true;
  }
  return false;
}

/** True only when every rate-limit event shows overage unused and unavailable. */
export function claudeOverageOk(rateEvents: PyValue): boolean {
  if (!pyTruthy(rateEvents)) return false;
  for (const event of pyIter(rateEvents)) {
    const unavailable =
      pyGet(event, "isUsingOverage") === false &&
      (pyGet(event, "overageEnabled") === false ||
        (pyEq(pyGet(event, "overageStatus"), "rejected") &&
          pyEq(pyGet(event, "overageDisabledReason"), "org_level_disabled")));
    if (!unavailable) return false;
  }
  return true;
}

/** The outcome of a Claude trial, from its last `result` event. */
export function classifyClaude(
  events: PyValue,
  timedOut: PyValue,
  cancelled: PyValue = false
): string {
  if (pyTruthy(cancelled)) return CANCELLED;
  if (pyTruthy(timedOut)) return TIMEOUT;
  let last: PyValue = null;
  for (const event of pyReversed(events)) {
    if (pyEq(pyGet(event, TYPE), RESULT)) {
      last = event;
      break;
    }
  }
  if (last === null) return INFRA_ERROR;
  if (pyEq(pyGet(last, SUBTYPE), "error_max_turns")) return TURN_CAP;
  if (pyEq(pyGet(last, SUBTYPE), "success") && !pyTruthy(pyGet(last, "is_error"))) {
    return COMPLETED;
  }
  return INFRA_ERROR;
}

/** The outcome of a Codex trial: completed when any turn completed. */
export function classifyCodex(events: PyValue, timedOut: PyValue): string {
  if (pyTruthy(timedOut)) return TIMEOUT;
  for (const event of pyIter(events)) {
    if (pyEq(pyGet(event, TYPE), TURN_COMPLETED)) return COMPLETED;
  }
  return INFRA_ERROR;
}

// ---------------------------------------------------------------- Cost

const RATE_INPUT = "input";
const RATE_CACHED = "cached";
const RATE_CACHE_WRITE = "cache_write";
const RATE_OUTPUT = "output";
const PROVENANCE = "provenance";

/**
 * Codex reports no cost. These are list prices per million tokens; the cache-write rate is an
 * assumption. Every figure derived from them is labelled with `provenance`.
 */
export const CODEX_RATE_CARDS = new PyDict([
  [
    "gpt-6-luna",
    new PyDict([
      [RATE_INPUT, 0.1],
      [RATE_CACHED, 0.01],
      [RATE_CACHE_WRITE, 0.125],
      [RATE_OUTPUT, 0.5],
      [PROVENANCE, "list-price-cited"],
    ]),
  ],
]);

/** What the usage would cost at list price, rounded to 9 digits, and where the rates are from. */
export function codexApiEquivalent(model: PyValue, usage: PyValue): PyTuple {
  const card = CODEX_RATE_CARDS.get(model);
  if (!(card instanceof PyDict) || !pyTruthy(usage)) return new PyTuple([null, UNAVAILABLE]);
  const input = pyGetItem(usage, INPUT_TOKENS);
  const cached = pyGetItem(usage, CACHED_INPUT_TOKENS);
  const written = pyGet(usage, CACHE_WRITE_INPUT_TOKENS, 0n);
  // Operands are read in Python's order, so that a count of the wrong type and a missing
  // `output_tokens` raise in the same order too.
  const uncached = pyMul(pySub(pySub(input, cached), written), card.get(RATE_INPUT));
  const withCached = pyAdd(uncached, pyMul(cached, card.get(RATE_CACHED)));
  const withWritten = pyAdd(withCached, pyMul(written, card.get(RATE_CACHE_WRITE)));
  const output = pyMul(pyGetItem(usage, OUTPUT_TOKENS), card.get(RATE_OUTPUT));
  const usd = pyTrueDiv(pyAdd(withWritten, output), 1e6);
  return new PyTuple([pyRound(usd, 9n), card.get(PROVENANCE)]);
}

// ---------------------------------------------------------------- Fingerprint

/** SHA-256 of a str, as UTF-8, or of bytes, as 64 hex digits. */
export function digest(data: PyValue): string {
  const bytes = typeof data === "string" ? pyEncodeUtf8(data) : data;
  if (!(bytes instanceof Uint8Array)) {
    throw new PyError("TypeError", "object supporting the buffer API required");
  }
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * One hash over files and folders under `root`. Each entry of `relpaths`, in sorted order, adds
 * its own text, and then every file it names: itself when it is a file, every file below it when
 * it is a folder, each by its path from `root` and its content. A name that is not there adds
 * its text only.
 */
export function treeDigest(root: PyValue, relpaths: PyValue): string {
  const hash = createHash("sha256");
  for (const rel of pySorted(pyIter(relpaths))) {
    const path = posixPath(root, rel);
    const files = pathIsDir(path)
      ? pathEntriesBelow(path).filter(pathIsFile).sort(comparePosixPaths)
      : pathExists(path)
        ? [path]
        : [];
    hash.update(pyEncodeUtf8(pyAdd("\0path\0", rel)));
    for (const file of files) {
      const fromRoot = posixPathText(posixRelativeTo(file, posixPath(root)));
      hash.update(pyEncodeUtf8(`\0file\0${fromRoot}`));
      hash.update(pathReadBytes(file));
    }
  }
  return hash.digest("hex");
}

/** One hash over the named components, as sorted JSON; the components are kept beside it. */
export function harnessFingerprint(parts: PyValue): PyDict {
  return new PyDict([
    ["sha256", digest(pyJsonDumps(parts, { sortKeys: true }))],
    ["parts", parts],
  ]);
}
