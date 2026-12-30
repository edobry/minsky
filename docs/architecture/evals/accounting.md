# Benchmark accounting: usage, outcomes, cost and fingerprints of a trial

`evals/agent/accounting.py` turns the recorded events of one benchmark trial into numbers: how
many tokens the trial used, how it ended, what it would have cost, which model answered. It also
computes the hashes that say which harness produced a result. It reads values it is handed and
files it is pointed at, and changes nothing.

This page says what the module does, function by function, and what each statement rests on. It
is the specification the TypeScript port, `evals/agent/accounting.ts`, is held to. The method of
the port, and how to run its checks, is in [the porting guide](../../evals-typescript-port.md).

## Which code runs

The Python runs every trial. The TypeScript is used by nothing but its checks: Python cannot
import it, so it starts to run trials when the client that calls it is ported and switched, in
one change. Until then the two exist side by side and the Python file is not edited.

## Names

Functions are camelCase in TypeScript. Constants keep their names.

| Python                 | TypeScript           | Called from outside the module by                                                              |
| ---------------------- | -------------------- | ---------------------------------------------------------------------------------------------- |
| `UNVERIFIED`           | `UNVERIFIED`         | `client.py`, `paired_client_protocol.py`, the two `paired_*_identity.py`                       |
| `UNAVAILABLE`          | `UNAVAILABLE`        | `client.py`, `adapter.py`, the two `paired_*_identity.py`                                      |
| `OUTCOMES`             | `OUTCOMES`           | tests only                                                                                     |
| `SCORED_OUTCOMES`      | `SCORED_OUTCOMES`    | tests only                                                                                     |
| `USAGE_KEYS`           | `USAGE_KEYS`         | nobody                                                                                         |
| `CODEX_RATE_CARDS`     | `CODEX_RATE_CARDS`   | nobody                                                                                         |
| `_parse_lines`         | `parseLines`         | `client.py`, `adapter.py`, `paired_client.py`, `paired_client_trusted.py`                      |
| `codex_usage`          | `codexUsage`         | `client.py`, `adapter.py`, `paired_client.py`, `paired_client_trusted.py`                      |
| `codex_observed`       | `codexObserved`      | `client.py`, `paired_client_protocol.py`, `paired_native_identity.py`                          |
| `codex_paid_credits`   | `codexPaidCredits`   | `client.py`                                                                                    |
| `claude_usage`         | `claudeUsage`        | `client.py`, `adapter.py`, `paired_client.py`, `paired_client_trusted.py`, `comparison/run.py` |
| `_sum`                 | `sumUsage`           | nobody                                                                                         |
| `_message_ids`         | `messageIds`         | nobody                                                                                         |
| `_messages_usage`      | `messagesUsage`      | nobody                                                                                         |
| `_model_usage_total`   | `modelUsageTotal`    | nobody                                                                                         |
| `_claude_norm`         | `claudeNorm`         | nobody                                                                                         |
| `claude_observed`      | `claudeObserved`     | `client.py`, `paired_client_protocol.py`, `paired_native_identity.py`                          |
| `model_fallback`       | `modelFallback`      | `client.py`                                                                                    |
| `claude_overage_ok`    | `claudeOverageOk`    | `client.py`, `comparison/run.py`, `comparison/batch.py`                                        |
| `classify_claude`      | `classifyClaude`     | `client.py`, `comparison/run.py`                                                               |
| `classify_codex`       | `classifyCodex`      | `client.py`                                                                                    |
| `codex_api_equivalent` | `codexApiEquivalent` | `client.py`                                                                                    |
| `digest`               | `digest`             | `client.py`                                                                                    |
| `tree_digest`          | `treeDigest`         | `client.py`                                                                                    |
| `harness_fingerprint`  | `harnessFingerprint` | `client.py`                                                                                    |

`_parse_lines` is private by its name and is called from four other files, so it is specified
here like a public function. The other private helpers are specified too, because the public
functions are defined by them. `_MODEL_USAGE_KEYS` has no exported counterpart.

## The values it works on

A trace is the output of a client program, one JSON document per line. Parsed, it is a list of
events, each a dict. Nothing checks that: the functions read whatever they are handed, and what
they do with a value of the wrong type is part of their behaviour, because a trace is written by
a program this repository does not control.

The port therefore works on the value model of the porting guide, in which a Python int is a
`bigint`, a dict is a `PyDict`, and a raised exception is a `PyError` that carries the Python
class name. Two implementations agree on a call when they return equal values or raise the same
class, and leave the arguments in the same state. Exception messages are not compared.

### What a value of the wrong type does

These hold in every function below. They follow from the Python statements, and each is in the
recorded answers.

- Something that cannot be iterated where a list is read (`None`, a number, a bool) raises
  `TypeError`.
- An event, record or part whose field is read with `.get` and that is no dict raises
  `AttributeError`. A str is read character by character and a dict key by key, so `"ab"` in the
  place of a list of events raises `AttributeError`, and `""` or `{}` counts as no events.
- `x or {}` and `x or 0` take the default for every value that counts as false: `None`, `0`,
  `""`, `[]`, `{}`, `False`. A value that counts as true and has the wrong type goes on and
  fails at its next use.
- Counts are added as Python adds them: int, float and bool add, the result is a float as soon as
  one of them is; `None`, a str or a list raises `TypeError`.
- A list, dict or set where a set member or dict key is needed raises `TypeError`.
- Sorting values that have no order between them, such as a str and an int, raises `TypeError`.
- `any`, `all`, `next` and the sums over a generator stop at the item that decides, so an item
  of the wrong type after it raises nothing. The port keeps the order of the Python's statements
  for this reason.

## Behaviour

Line numbers are those of `evals/agent/accounting.py`.

### Constants

`UNVERIFIED` is `'unverified'` and `UNAVAILABLE` is `'unavailable'`. `OUTCOMES` is the tuple
`('completed', 'turn_cap', 'timeout', 'harness_invalid', 'infra_error', 'cancelled')`: every
trial ends in exactly one. `SCORED_OUTCOMES` is its first three. `USAGE_KEYS` is the tuple
`('input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens',
'reasoning_output_tokens')`; every usage dict this module returns has exactly these keys, in
this order. `CODEX_RATE_CARDS` holds one model, `gpt-6-luna`, with the prices per million tokens
`input` 0.1, `cached` 0.01, `cache_write` 0.125, `output` 0.5 and `provenance`
`'list-price-cited'`.

The recording `accounting.constants` compares every public name of the module that is a value
with the port's, so a constant added to the Python fails the check until the port has it.

### `_parse_lines(lines)` (lines 25-32)

Returns a list with `json.loads(line)` for every line, in order. A line for which `json.loads`
raises `ValueError` is left out, silently. Nothing else is caught.

- Python's JSON reader takes `NaN`, `Infinity` and `-Infinity`, keeps the last of two equal keys,
  and takes any JSON value, so a line `"note"` or `[1, 2]` becomes an event that is no dict.
- An empty line, a line of spaces, a line with something after the document, and a line that
  starts with a byte order mark are no JSON and are left out.
- A line that is no str (a number, `None`, a list) raises `TypeError`.

The callers hand it `text.splitlines()`. `splitlines` ends a line at a line feed, a carriage
return and the pair of them, and also at U+000B, U+000C, U+001C, U+001D, U+001E, U+0085, U+2028
and U+2029. The recording `accounting.trace_events` covers the two steps together; see L-017 in
the ledger for what follows from it.

### `codex_usage(events, session_records=())` (lines 37-58)

Returns a dict `usage`, `turns`, `source`.

1. The turns are the `usage` of every event whose `type` is `'turn.completed'` and whose `usage`
   counts as true. If there is one, `usage` is the sum of each key of `USAGE_KEYS` over the
   turns, a missing key counting 0; `turns` is their number; `source` is `'turn.completed'`. The
   session records are not looked at.
2. Otherwise the records are read in order. A record whose `type` is `'event_msg'` and whose
   `payload.type` is `'token_count'` offers `payload.info.total_token_usage`; the last such
   value that counts as true wins. If there is one, `usage` holds its value for each key of
   `USAGE_KEYS`, 0 for a missing key, **as it is**: nothing is added, so a `null` or a str stays
   one. `turns` is 0 and `source` is `'session.token_count'`.
3. Otherwise `usage` is `None`, `turns` is 0 and `source` is `'unavailable'`.

A count in a turn that cannot be added (`null`, a str) raises `TypeError`; a turn's `usage` that
counts as true and is no dict raises `AttributeError`.

### `codex_observed(session_records)` (lines 61-75)

Returns a dict `models`, `effort`, `meters`.

- Every record whose `type` is `'turn_context'` gives its `payload.model` and `payload.effort`,
  `None` when missing. `models` is the sorted list of the models that count as true.
- `effort` is the one effort seen, as it is, when exactly one was seen and it is not `None`. It
  is `'unverified'` when none was seen or only `None`. Otherwise it is `'mixed:'` followed by the
  efforts as text, sorted by code point and joined with commas; `None` is written `None`, so one
  turn with an effort and one without give `'mixed:None,high'`.
- `meters` is the list of `payload.rate_limits` of every record whose `type` is `'event_msg'`
  and whose payload has the key, in order. A value of `{}` or `null` is kept: dropping it would
  let the remaining meters clear the credit check.

### `codex_paid_credits(meters)` (lines 78-96)

Three answers. `None` when `meters` counts as false. Otherwise each meter gives a flag:
`meter.credits.has_credits` when the meter and its `credits` are dicts, else `None`. The answer
is `True` when some flag **is** `True`, `False` when every flag **is** `False`, and `None`
otherwise. The test is identity: `1` is not `True` and `0` is not `False`.

### `claude_usage(events)` (lines 101-139)

One client process can write several `result` events. A result's `usage` covers the stretch
since the result before it; its `modelUsage` and `total_cost_usd` cover the whole process.

Returns a dict. `model_usage` is always the sorted list of the model names found as keys of any
result's `modelUsage`, and `results` the number of result events.

1. If there is a result, the total is `_model_usage_total` of the **last** result's
   `modelUsage`, with `source` `'result.modelUsage'`. If that is `None` and some result has a
   `usage` that counts as true, the total is the `_claude_norm` of every such `usage`, summed,
   with `source` `'result'`.
2. If a total was found, the assistant messages **after** the last result are added: each
   message id once, and no id that appears before the last result. If there are any, `source`
   gets `'+assistant.tail'`. The dict then has `usage`, `source`, `usd` (the last result's
   `total_cost_usd`, or `None`), `model_usage`, `results` and `tail_messages`.
3. Otherwise, with no result or with results that carry no counts at all, the total is
   `_messages_usage` over all events. With no message that has usage, `usage` is `None` and
   `source` `'unavailable'`; else `source` is `'assistant.messages'`. `usd` is `None` in both,
   also when a result carried a cost, and the dict has no `tail_messages`.

### `_sum(parts)` (lines 142-147)

Returns a usage dict that starts at 0 for each key of `USAGE_KEYS` and adds `part.get(key, 0)
or 0` for every part: a missing, `null` or zero count adds nothing.

### `_message_ids(events)` (lines 150-151)

Returns the set of `message.id` of every event whose `type` is `'assistant'`, without `None`. An
id of `0`, `""` or `False` stays in the set.

### `_messages_usage(events, exclude=())` (lines 154-167)

Returns a tuple `(usage, count)`. Events whose `type` is `'assistant'` and whose `message.usage`
counts as true are read in order. A message is counted by its `id` when that counts as true, and
otherwise by the address of the message object. A message whose id was already counted, or is
`in exclude`, is skipped. `usage` is the sum of `_claude_norm(message.usage)` over the counted
messages and `count` their number.

`in exclude` is Python's `in` for whatever `exclude` is: membership for a list, tuple or set,
key lookup for a dict, and a search for a part of the text when both are str.

For a message without an id, Python asks whether `exclude` holds the address of the message
object. That address is a number Python picks when the object is made, and it differs from run
to run, so no value handed in is that address. In the port a list, tuple, set or dict therefore
never holds it, whatever numbers it holds. Anything else answers as Python answers for any int
that is no byte: `TypeError` for a str, `None` or a number, and `ValueError` for bytes.
`_message_ids`, the only place in the module that makes an `exclude`, returns ids and never an
address.

### `_model_usage_total(model_usage)` (lines 173-181)

`None` when `model_usage` counts as false, or when none of its values is a dict with at least
one of `inputTokens`, `cacheReadInputTokens`, `cacheCreationInputTokens`, `outputTokens`.
Otherwise the sum, over those values, of `_claude_norm` of the four counts, a missing one
counting 0.

### `_claude_norm(u)` (lines 184-194)

Returns a usage dict from Claude's fields. With `read` = `cache_read_input_tokens or 0` and
`written` = `cache_creation_input_tokens or 0`:

- `input_tokens` is `(input_tokens or 0) + read + written`: the whole input, cache included;
- `cached_input_tokens` is `read`, `cache_write_input_tokens` is `written`;
- `output_tokens` is `output_tokens or 0`;
- `reasoning_output_tokens` is always 0.

Only `input_tokens` is computed. The other three are handed on as they are when they count as
true, so a str there is returned and a str among the input counts raises `TypeError`.

### `claude_observed(events)` (lines 197-209)

Returns a dict from the **first** event whose `subtype` is `'init'`, whatever its `type`:
`init_model` is its `model`, `client_version` its `claude_code_version`, `api_key_source` its
`apiKeySource`, each `None` when missing or when there is no such event. `effort` is its
`effort` when that counts as true and `'unverified'` otherwise. `message_models` is the sorted
list of `message.model` over the assistant events, without `None`.

### `model_fallback(requested, observed_models)` (lines 212-220)

`None` when `observed_models` counts as false. Otherwise `True` when some observed model does
not contain `requested`, and `False` when all do. "Contains" is Python's `in`: for two str, a
search for a part of the text. So `'haiku'` matches `'claude-haiku-5-5'`, `''` matches every
model and is never a fallback, and a `requested` of `None` raises `TypeError`.

### `claude_overage_ok(rate_events)` (lines 223-230)

`False` when `rate_events` counts as false. Otherwise `True` only when every event has
`isUsingOverage` that **is** `False`, and either `overageEnabled` that **is** `False`, or
`overageStatus == 'rejected'` together with `overageDisabledReason == 'org_level_disabled'`. A
missing field, a `null` and a `0` are not `False`.

### `classify_claude(events, timed_out, cancelled=False)` (lines 233-246)

Returns one of `OUTCOMES`, decided in this order:

1. `'cancelled'` when `cancelled` counts as true; the events are not read;
2. `'timeout'` when `timed_out` counts as true; the events are not read;
3. from the **last** event whose `type` is `'result'`, found by reading the events from the end:
   `'infra_error'` when there is none; `'turn_cap'` when its `subtype` is `'error_max_turns'`;
   `'completed'` when its `subtype` is `'success'` and its `is_error` counts as false;
   `'infra_error'` otherwise.

It never returns `'harness_invalid'`; the client sets that. Events that cannot be read from the
end, such as a set, raise `TypeError`.

### `classify_codex(events, timed_out)` (lines 249-254)

`'timeout'` when `timed_out` counts as true. Otherwise `'completed'` when some event has `type`
`'turn.completed'`, read from the start, and `'infra_error'` when none has.

### `codex_api_equivalent(model, usage)` (lines 266-274)

Returns a tuple `(usd, provenance)`. `(None, 'unavailable')` when the model has no rate card or
`usage` counts as false. Otherwise, with the card's prices per million tokens,

```text
usd = ((input - cached - written) * input_rate + cached * cached_rate
       + written * cache_write_rate + output * output_rate) / 1e6
```

rounded with `round(usd, 9)`, which rounds the exact binary value and a tie to the even digit.
`input`, `cached` and `output` are read with `usage[key]`, so a missing one raises `KeyError`;
`written` is `cache_write_input_tokens` or 0 when missing. The terms are computed left to right,
so a count of the wrong type raises `TypeError` before a missing `output_tokens` raises
`KeyError`. An int too large for a float raises `OverflowError`. `provenance` is the card's.

### `digest(data)` (lines 279-282)

The SHA-256 of `data` as 64 hex digits. A str is hashed as UTF-8; a str that holds half a
surrogate pair raises `UnicodeEncodeError`. Bytes are hashed as they are. Anything else raises
`TypeError`.

### `tree_digest(root, relpaths)` (lines 285-295)

One SHA-256 over the names in `relpaths`, taken in sorted order. For each name:

1. the path is `Path(root) / name`;
2. its files are every file below it, sorted as paths, when it is a folder; the path itself when
   it exists and is no folder; none when it does not exist;
3. the hash takes `'\0path\0'` and the name as it was given, as UTF-8;
4. for each file the hash takes `'\0file\0'` and the file's path from `root`, then the file's
   bytes.

"Below it" is `rglob('*')`: hidden files and empty files are included. A link to a file counts
as that file. A link to a folder met on the way down is not entered, though a name or a root
that is itself such a link is. A link that leads nowhere, or to itself, counts as nothing.
"Sorted as paths" compares the parts of a path one by one, so `a/b` comes before `a.txt`. A name
that is no str raises `TypeError`.

### `harness_fingerprint(parts)` (lines 298-300)

Returns a dict: `sha256` is `digest(json.dumps(parts, sort_keys=True))` and `parts` is the very
value handed in. `json.dumps` writes with `', '` and `': '` between items, sorts the keys of
every dict by code point, and writes every character outside ASCII as `\uXXXX`. A value JSON
cannot write, or keys that cannot be sorted together, raise `TypeError`.

## What the statements rest on

Every function has a check in `evals/parity/agent/accounting/` that declares the Python
function, a generator of inputs, examples picked by hand for the cases above, and at least one
port that is wrong on purpose. Python's answers to a fixed list of inputs are committed in
`evals/parity/golden/`; the table gives what each recording holds.

| Recording                         | Cases | Returned | Raised                                              |
| --------------------------------- | ----- | -------- | --------------------------------------------------- |
| `accounting.constants`            | 1     | 1        |                                                     |
| `accounting._parse_lines`         | 114   | 101      | `TypeError` 13                                      |
| `accounting.trace_events`         | 114   | 114      |                                                     |
| `accounting.codex_usage`          | 225   | 180      | `AttributeError` 31, `TypeError` 14                 |
| `accounting.codex_observed`       | 222   | 186      | `AttributeError` 13, `TypeError` 23                 |
| `accounting.codex_paid_credits`   | 124   | 123      | `TypeError` 1                                       |
| `accounting.claude_usage`         | 232   | 186      | `AttributeError` 24, `TypeError` 22                 |
| `accounting._sum`                 | 109   | 64       | `AttributeError` 15, `TypeError` 30                 |
| `accounting._message_ids`         | 131   | 116      | `AttributeError` 11, `TypeError` 4                  |
| `accounting._messages_usage`      | 146   | 119      | `AttributeError` 14, `TypeError` 11, `ValueError` 2 |
| `accounting._model_usage_total`   | 112   | 91       | `AttributeError` 11, `TypeError` 10                 |
| `accounting._claude_norm`         | 113   | 86       | `AttributeError` 19, `TypeError` 8                  |
| `accounting.claude_observed`      | 131   | 108      | `AttributeError` 16, `TypeError` 7                  |
| `accounting.model_fallback`       | 116   | 100      | `TypeError` 16                                      |
| `accounting.claude_overage_ok`    | 113   | 98       | `AttributeError` 13, `TypeError` 2                  |
| `accounting.classify_claude`      | 146   | 129      | `AttributeError` 13, `TypeError` 4                  |
| `accounting.classify_codex`       | 113   | 106      | `AttributeError` 5, `TypeError` 2                   |
| `accounting.codex_api_equivalent` | 225   | 157      | `KeyError` 36, `OverflowError` 1, `TypeError` 31    |
| `accounting.digest`               | 112   | 92       | `TypeError` 17, `UnicodeEncodeError` 3              |
| `accounting.tree_digest`          | 119   | 114      | `UnicodeEncodeError` 5                              |
| `accounting.tree_digest.names`    | 105   | 91       | `TypeError` 12, `UnicodeEncodeError` 2              |
| `accounting.tree_digest.roots`    | 105   | 8        | `TypeError` 97                                      |
| `accounting.harness_fingerprint`  | 113   | 103      | `TypeError` 10                                      |

The two `ValueError` answers of `_messages_usage` are Python refusing to look for a number over
255 in bytes handed in as `exclude`.

Four kinds of evidence, in the order they were built:

1. **Recorded answers**, replayed through the port on every pull request, without Python. They
   are a list of their own, shorter than the live one: the hand-picked examples of each function
   and 100 or 200 generated cases (the table above). The guide says why they are not the live
   list and what makes a short list enough
   ([Two lists of inputs](../../evals-typescript-port.md#two-lists-of-inputs)).
2. **Live comparison.** With `PARITY_LIVE=1` each recording is asked of live Python again, and
   the port is compared with live Python on 2,000 fresh generated inputs for every function (one
   call for the constants).
3. **Real trial records.** With `PARITY_RECORDS` every `agent/session.jsonl` below the folders
   named is read by both sides: the lines, the parsed events, `claude_usage`, `claude_observed`,
   `codex_usage`, `classify_claude` under each of the four combinations of its flags and
   `classify_codex` under both values of its flag. Each side hashes what it gets and only hashes
   and counts are compared. Each combination of flags is an answer of its own, a hash or the
   class of the exception: taken as one list, a call that raises would stand for the whole list
   and hide the calls after it, and a timed-out or cancelled trial is classified before any
   event is read. No real record makes a classifier raise (none holds a line that is JSON and no
   object), so the live run also replays five records made up for it, in which such a line
   stands before or after the last event, and a port that classifies a timed-out trial wrongly
   has to be caught on each of them.
   Every record found is compared or the run fails: a record that keeps changing while it is
   read is reported, not left out. The run this page rests on read 122 records with 37,878
   events and found no difference. Of
   those records 106 hold exactly one `result` event and 16 hold none. None holds several, so
   what `claude_usage` does with several rests on the first two kinds of evidence and on the
   ported tests of `MultipleResults`, named below.
4. **Ports that are wrong on purpose.** 40 of them, at least one for each function, such as
   "leaves cache writes out of the input total", "stops at the first result", "rounds a tie away
   from zero", "sorts keys by UTF-16 unit" and "ends a line where JavaScript does". Each has to
   be caught by the recorded cases and again on fresh inputs.

`tree_digest` is compared on real folders. The check describes a tree as a value; Python and the
port each build it in a temporary folder of their own and hash it there. Both sides refuse a
tree, a root or a name that could lead out of that folder, before anything is built or read. The trees hold nested
folders, hidden and empty files, files whose content is not text, links to files and to folders,
links that lead nowhere, and roots spelled with a trailing slash or through a link.

### Lines of the Python that the inputs run

The oracle records which lines of `accounting.py` run inside each function a call enters. Every
function of the file is entered by some recording, and in every recording but two no line of an
entered function is left unreached. The exceptions are two recordings of `tree_digest`.
`accounting.tree_digest.names` asks for names under a root that does not exist, inside a
temporary folder of its own: lines 290, 293 and 294 (the files below a folder, and what is hashed
for a file) cannot run there. `accounting.tree_digest.roots` hands in a root that is no str,
which raises on line 289 where the path is made: lines 290 to 294 cannot run there.
`accounting.tree_digest` runs all of them. So every line inside a function is run by a recorded
input. Lines outside functions are the imports
and constants, which run when the module is loaded.

### The module's Python tests

`evals/agent/test_accounting.py` holds 23 tests. The 14 whose subject is this module are ported
to `evals/agent/accounting.test.ts` with the same fixtures and assertions: the six of
`ClaudeTraces`, and of `CodexTraces` the eight not named below.

`evals/agent/test_cancellation.py` holds seven more tests of this module, its class
`MultipleResults`: traces with several results, taken from the token counts of one real trial.
They are ported to `evals/agent/accounting.results.test.ts`. The other classes of that file test
the client and the adapter.

Of `test_accounting.py`, the other nine call the client or the matrix and are ported with those:

| Test                                                                  | Subject           |
| --------------------------------------------------------------------- | ----------------- |
| `CodexTraces.test_unknown_credit_evidence_never_claims_zero_spend`    | `client.py`       |
| `CodexTraces.test_explicit_false_credit_evidence_confirms_zero_spend` | `client.py`       |
| `Limits` (2 tests)                                                    | `client.py`       |
| `Frozen.test_changed_fingerprint_is_rejected`                         | `client.py`       |
| `Metrics` (2 tests)                                                   | `client.py`       |
| `Matrix` (2 tests)                                                    | `pilot/matrix.py` |

## Findings

Where the Python does something that looks wrong, the port does the same and the finding is in
`evals/parity/LEDGER.md`, with a test in `evals/parity/agent/accounting/findings.test.ts` that
reads Python's own recorded answer:

- L-017: a line end inside a JSON str cuts a trace line in two, and the event is lost;
- L-018: a `null` count stops `codex_usage` and counts as 0 for Claude;
- L-019: a trace line that is JSON and no object raises or not, by where it stands;
- L-020: a message without an id is counted once for each time the stream repeats it;
- L-021: `tree_digest` gives the same hash for a missing name and an empty folder;
- L-022: `tree_digest` writes no lengths, so two different trees can have one hash;
- L-023: the inputs the port refuses.

None of them is fixed here.

## What is covered and what is not

Covered: every function and constant of the module, for inputs made of `None`, bool, int, float,
str, list, tuple, dict and set in any nesting, well-formed or not; for `tree_digest`, real trees
as described above; for the trace readers, every trial record in the folders the live run was
pointed at.

Not covered, and refused by the port with an ordinary error so that it stops instead of going
on with a guess:

- a trace line that is bytes instead of str, which Python decodes;
- an int of more than 4300 digits, which Python's JSON reader refuses and `_parse_lines` then
  leaves out as no JSON;
- more than 500 levels of nesting in one JSON line, where Python raises `RecursionError` at a
  depth that depends on the interpreter;
- NaN as a model name, a message id or an effort, and a set as one of several values to sort;
- a set of several lines handed to `_parse_lines`, whose order Python does not promise;
- for `tree_digest`: a file name that is not UTF-8; a name in `relpaths` that is an absolute
  path or leads out of the root; a file that cannot be read; a tree that changes while it is
  hashed; sockets, pipes and devices.

Not covered and not refused, because the port cannot see it: an `exclude` holding the very
number that one Python process gave a message object as its address. Python then leaves that
message out, in that process only. The port never does. No input can be written down that holds
such a number, since Python picks it when the object is made.

Not compared at all: exception messages; how long a call takes; what happens when two calls run
at once. Other machines: the recordings name Python 3.13 on macOS, and `tree_digest` was
compared on that file system only.

## Fingerprints and comparability of results

The client stamps every trial with `harness_fingerprint(parts)`, and one part, `runner`, is
`tree_digest` over every Python file directly in `evals/agent/` and `local.sb`. Results are
compared only between trials with the same fingerprint. Three things keep results from before
and after this port comparable.

- **The port changes no fingerprint.** It adds TypeScript files, and a recording adapter in
  Python under `evals/parity/`. Neither is read by the hash. This was measured, not assumed: the
  `runner` digest of the checkout is the same value with the port's files in place as without
  them, and `accounting.py` has the same SHA-256 as before.
- **The port computes the same fingerprints.** `digest`, `tree_digest` and `harness_fingerprint`
  give byte-identical hashes in both implementations for the same input, including keys outside
  ASCII and trees with links. When the client is switched to TypeScript, a fingerprint computed
  over the same files and parts is the same string.
- **The switch itself changes `runner` once**, because it removes Python files from the hashed
  folder. That is a matter for the client's port: its specification says which files the hash
  covers afterwards and records the two values. Nothing in this module decides it.

Who reads a whole folder was searched for, since a file added to such a folder could change a
result without anyone naming it. The search was for `glob`, `rglob`, `iterdir`, `listdir`,
`scandir`, `os.walk` and `copytree` in the Python under `evals/`. Two places read
`evals/agent/` itself, and both take `*.py` only: the `runner` digest (`client.py`, in
`freeze`) and the preflight's digest (`harness_preflight.py`, in `digests`), which also takes
the folders `dev` and `shim` whole. The other hits read task folders, job folders, workspaces
and fixtures. So a `.ts` file directly in `evals/agent/` is read by neither, and nothing of the
port is placed in `dev` or `shim`.

## Existing TypeScript that was not reused

The repository has TypeScript that reads usage from transcripts:
`packages/domain/src/capacity/transcript-usage.ts`,
`packages/domain/src/subagent/transcript-metrics.ts` and `evals/agent/comparison/cost.ts`. None
computes this module's numbers from the same input. They do not read `result` events, they
remove repeated messages by other rules, they do not reproduce what Python does with a field of
the wrong type, and they count toward a plan's allowance instead of a trial's cost. A port built
on them would differ from the Python in the cases this page lists, so the port is written from
the Python, statement by statement.
