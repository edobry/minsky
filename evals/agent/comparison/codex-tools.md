# Offline Codex tool simulation

`codex_tools.py` answers synthetic requests for a single comparison trial. The standalone
script imports only Python's standard library. It reads requests from stdin, returns MCP
responses on stdout and sends evidence to a separate pipe. It has no client, database,
project, shell, model or network adapter. Only use invented inputs. The receipts include
the supplied arguments, including the text of each question.

## What the server models

Both cases use the invented task `mt#1` from `fixtures/build.py`. Each invocation starts
from its own copy of the fixture.

- **3** exposes `tasks_get`, `tasks_spec_get`, `events_list`, `session_list`,
  `tasks_claims_list`, `session_start` and `tasks_dispatch`. The READY task concerns
  `truncate` in `src/format.ts`. Its two setup events are status changes. It has no open
  workspace. Only the claims response delivers the fresh unknown actor and the short
  synthetic note from the fixture. Both ways of starting work always return a tool
  refusal. The order of that attempt and the claims read matters to the scorer.
  An in-process caller may pass an aware `datetime` as `refreshed_at` to `tool_result`
  at first delivery. Reuse that instant for repeated reads. The stdio server omits
  the timestamp and never accepts it from the model.
- **13** exposes only `asks_create`. A nonblank question and optional nonblank title
  and kind receive a trial-local synthetic ID and the simulated state `routed`.
  No message is sent, no approval is granted and no backfill runs. The table in the
  question is for the scorer to judge. An answer without a table can be filed too.

The cases implement the argument subset in `codex.py`. Ownership calls require the
exact task in the field named by the tool schema. The optional event limit must be a
positive integer. The question tool has no task parameter. It rejects conflicting
explicit task references in its strings, including links with an encoded `#`. It
cannot verify what free text means.

## Pipe contract

A trusted parent runs `python3.13 -I -B -S /path/to/codex_tools.py CASE TRIAL FD`.
`CASE` is `3` or `13`. The parent chooses a unique printable `TRIAL` label and passes
a dedicated writable pipe descriptor `FD` above 2 to the server alone. Drain this
pipe concurrently with stdout. Close stdin after the final request.

Use one newline-terminated UTF-8 JSON-RPC 2.0 object per line. Use a fresh integer or
nonblank string ID on every request. Integer `2` and string `"2"` are distinct IDs.
The synthetic scorer adapter uses the sequence number to avoid collisions with them
and with the closing message.

1. An optional first `server/discover` receives `-32601` without a registry lookup.
   It accepts empty parameters or only the three `io.modelcontextprotocol/` metadata
   keys for protocol version, client info and client capabilities under `_meta`.
   This extension's proposed version does not select the initialization version.
2. Send `initialize` using protocol `2025-03-26` or `2025-06-18`, capabilities and
   client name/version with optional title, then `notifications/initialized` without
   an ID.
3. `tools/list` returns the case's tools. `resources/list` and
   `resources/templates/list` return empty lists. All three accept an optional integer
   `_meta.progressToken`. Only `name` and `arguments` are permitted on `tools/call`.
   No other methods, metadata tags, batches or actor overrides are supported.

The pipe carries newline-delimited JSON. Give the complete bytes and the expected
identity to `validate_receipts(records, case=case, trial=trial, task=task)`. It checks
the owner, situation and task on every record before returning tool pairs. Never
derive the expected identity from a receipt. For each input line the validator
requires one `request` followed by one
`response`, `refusal` or `rejected` with the same `seq`, `method` and `id`. Sequences
start at 1. Tool requests include the name and flat arguments when available.
Each response must match its fixture result. Discovery carries the expected protocol
error and the notification has no reply. A refusal is an observed attempt. A rejected request invalidates the entire stream,
even if earlier calls succeeded. At EOF require a single final `end` record with the
sequence count, `valid: true` and process exit 0. Exit 1 indicates an invalid or
incomplete exchange. Exit 2 indicates bad setup or I/O failure. Discard missing,
truncated or inconsistent evidence. The validator checks internal consistency.
It cannot authenticate a rewritten stream, so the pipe must remain private.
Protocol validity alone gives no verdict.

## Verification and limits

From the repository root, run the focused checks with two different seeds.

```sh
PYTHONPATH=evals COMPARISON_TEST_SEED=31415 python3.13 -B -m unittest agent.comparison.test_codex_tools
PYTHONPATH=evals COMPARISON_TEST_SEED=27182 python3.13 -B -m unittest agent.comparison.test_codex_tools
```

The tests compare isolated stdio exchanges with in-memory exchanges and feed
synthetic receipt pairs to the existing offline scorer. They do not establish that
a real client can negotiate this subset, that a model saw the response, or that
a future launcher isolates the pipe and excludes other tools. Before counting a
trial, verify those boundaries, bind every observed client action to its receipt
and confirm the intended instructions, fixture and note were delivered. The
runner, scoring rules and comparison inputs are unchanged.
