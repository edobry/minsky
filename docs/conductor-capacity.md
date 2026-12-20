# Capacity assessment (local, on demand)

`capacity.assess` answers one question for one provider: given what the signed-in local client
reports about its usage allowances, does an estimated workload fit, and what should you do next?
It is advisory. It never blocks work, changes a setting, switches a model or account, or schedules
anything.

## Running it

CLI:

```bash
minsky observability capacity assess openai --estimates '{"none/10080":5}'
minsky observability capacity assess anthropic --model opus \
  --estimates '{"all/10080":5,"all/300":20,"model:opus/10080":5}'
```

The provider is positional. The CLI prints the structured result; there is no `--json` flag.

MCP: the `capacity_assess` tool (`capacity.assess`), with `provider`, `model` and `estimates`
arguments.

- `provider` — `openai` (Codex) or `anthropic` (Claude Code).
- `model` — optional. Only the exact names `fable`, `opus`, `sonnet` and `haiku` are recognized.
  Any other name, including a variant such as `claude-fable-5`, is treated as unknown, so every
  model-scoped allowance stays a possible constraint instead of being ruled out.
- `estimates` — optional percentage points per allowance, keyed `<scope>/<durationMinutes>`
  (`300` is the session window, `10080` the weekly one). `null` says the demand is unknown; an
  allowance left out counts as missing demand.

The command takes no account, path, credential or time argument. It identifies the account from
the local client itself: for Codex, the session in `CODEX_THREAD_ID` or `CODEX_SESSION_ID` (if
both are set and differ, the answer is `identity-conflict`); for
Claude Code, the version reported by `claude --version` and the signed-in account in its local
config.

## Reading the result

A result is either `kind: "assessment"` or `kind: "unknown"` with a `reason` and an `explanation`.

An assessment carries:

- `observations` — one per applicable allowance: usage, headroom, reset time, freshness,
  availability and the gaps that keep it from a definite answer.
- `scenario` — whether the workload fits, the limiting allowance and a forecast range.
- `action` — a suggested next step (`proceed`, `proceed-with-caution`, `wait-for-reset`,
  `refresh-evidence`, `estimate-demand`, `specify-model`) with an explanation.
- `collection` — `collected`, or `cached` with the read failure (for example `unavailable` when
  the client was offline) when earlier readings for the same account were used. A cached reading
  keeps its own freshness, but its `availability` reports the current read (`offline` for an
  unreadable source or a timeout, `interrupted` otherwise) and confidence drops accordingly.

Account identifiers never appear in the output.

## Limitations

- Callers must be local: the CLI, or MCP over a stdio server the client spawned itself. A
  process serving MCP over HTTP, including the shared local daemon, answers
  `untrusted-caller`, because its environment does not describe the connected client's account.
- Freshness uses a provisional 90-second horizon for every source.
- Claude Code's version comes from the `claude` on `PATH`, which may differ from the running
  client. Only versions whose usage cache format is known are read; others answer
  `unsupported-version`.
- Readings are cached privately under `~/.local/state/minsky/conductor`. Nothing is collected in
  the background; each call is one bounded read.
