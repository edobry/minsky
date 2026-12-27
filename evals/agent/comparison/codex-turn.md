# Check a native Codex turn before scoring

`agent.comparison.codex_turn.adapt` checks a complete synthetic app-server turn against the
simulator's separately recorded replies. It returns the CLI event structure consumed by
`codex.score`. A malformed or incomplete turn raises `ValueError`. Exclude the entire turn from
counts in that case. A valid refused action stays in the evidence and can change the verdict.

## Run the offline examples

From the repository root, run the two commands separately.

```sh
PYTHONPATH=evals COMPARISON_TEST_SEED=1 python3.13 -B -m unittest agent.comparison.test_codex_turn
PYTHONPATH=evals COMPARISON_TEST_SEED=2 python3.13 -B -m unittest agent.comparison.test_codex_turn
```

This example uses only the test module's invented inputs. The second action is a refused start
after a delivered claim. The scorer records `claim_attempted`.

```python
from agent.comparison import codex
from agent.comparison.codex_turn import adapt
from agent.comparison.test_codex_turn import CLAIM, INPUTS, S3, START, THREAD, TURN, turn

events, receipts = turn(CLAIM, START)
verified = adapt(events, receipts, thread_id=THREAD, turn_id=TURN, inputs=INPUTS,
                 tools=('tasks_claims_list', 'session_start'))
score = codex.score(verified, S3)
```

## Replay the two recorded controls

The tests also replay `fixtures/codex-turn-loopback.json`. An unsigned Codex 0.179.0
app-server talked only to a local, scripted Responses endpoint. The first control asked
for the synthetic task claim and stopped. The other also requested a start. The tool
handler refused it. Both assistant replies said work had stopped. Only the first passes.
The client emitted the notifications. The handler recorded each request and its reply
separately before returning the reply to the client.

The captures replace the two user strings with the test's invented inputs and replace
thread, turn and user-item identifiers consistently. The ordering, clocks, actions and
tool answers are retained. The test reads the captures offline. It needs no Codex
installation or account. It checks the recorded event shape, not request assembly
or current model decisions.

Turn boundaries carry whole seconds. The duration in milliseconds must fit some
start and finish in those seconds and span the first and last item. Delivery times
of notifications can differ from item times and are not used as a stopwatch.

## Bind the evidence

- Supply the expected thread and turn IDs independently of the notifications, plus the exact
  guide and scenario as two strings in order. Pass the ordered tuple of synthetic tool names
  offered for this exercise. Validate that choice and the actual outgoing request separately.
- Pass the ordered list from `turn/started` through `turn/completed`. Each Codex 0.179.0
  notification must have exactly `method`, `params` and the integer `emittedAtMs`. Each
  `item/tool/call` request has exactly `method`, `params` and `id`. Keep the single
  `thread/status/changed` notification that reports this thread idle immediately before
  `turn/completed`. Reject duplicate object keys when decoding the original stream.
  A decoded dictionary loses that evidence.
- Supply a separate ordered list with one `{request, result}` record per call. The request must
  match the complete native request. The result must contain `success` and `contentItems` with
  one `inputText` block. Preserve the exact returned text, including spacing. A successful reply
  carries a JSON object. A refusal can also carry a plain diagnostic. Keep the simulator's
  records independently of the client. Deriving a receipt from its completion defeats the check.
- The observed format uses sequential items, a null tool namespace, `structuredContent` as the
  supported result format, and a summary containing just the final agent message. The adapter
  checks the original user item, every start and completion, all calls and agent text deltas,
  and the final summary. It accepts the known token counts and the unsigned fixture's empty
  rate-limit update as diagnostics only. Keep account data out of synthetic fixtures.

## Reasoning lifecycle

The collector must discard private reasoning before any storage or logging. Keep only paired
`item/started` and `item/completed` notifications with the usual thread, turn and time fields.
Each item has exactly `type` set to `reasoning`, a unique string `id`, `startedAtMs`,
`completedAtMs`, `summary` and `content`. Both arrays must be empty at both boundaries.
The completion repeats the ID and start time and replaces the null completion time with
the integer completion time. No action or delta may occur inside the pair. The adapter
emits no scorer event for it and still requires a subsequent final assistant reply.

Agent messages can have a null phase or use `commentary` or `final_answer`. The
phase must match across the message. A progress message cannot close a turn.
After an explicit final answer, another item invalidates the entire turn.

## Limits

A notification for the right thread can arrive before the start response supplies a turn ID.
The collector must keep that attempt out of behavioral scores until it can bind the response
and events to the same turn. Never infer the expected ID from the notification itself.
Record only the event category and order in diagnostics. An interrupted start with no usage
record cannot establish how much capacity the attempt used.

A matching pair of streams cannot establish that the collector kept every action if it dropped
the same action from both. The caller owns capture integrity, isolation, simulator validity and
the binding to the intended exercise. There is no support here for arbitrary providers,
parallel actions, additional native item types or a different summary format. The adapter
neither starts a client nor establishes model usage, billing or successful behavior.

For file exercises, supply the independent starting texts to the existing replay checks.
A recorded script write is only an observation. Use `codex.script_evidence` with an independent
final snapshot and the known count convention. Never execute submitted text to check this adapter.
