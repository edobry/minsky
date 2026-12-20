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
- Each on-demand assessment performs one bounded read and caches readings privately under
  `~/.local/state/minsky/conductor`. It starts no background jobs. On macOS, the optional
  [background sampler](conductor-history.md#automatic-local-sampling-on-macos) and
  [hourly calibration replay](conductor-calibration.md#run-privately-on-macos) run separately
  when installed.

The [optional adaptive Claude refresh](conductor-history.md#optional-adaptive-claude-refresh)
uses Claude Code’s built-in usage command in a separate local Ops job. The
assessment path stays read-only with respect to provider requests.

## Passive Claude evidence (offline experiment)

**Keep passive readings out of history and advice.** Neither input below establishes
the signed-in account or when the provider measured usage. A future collector would
need independent evidence of both for that session, including across account changes.
A receipt time or scheduled reset cannot establish freshness.

| Source                                                                | Evidence                                                                                                                                                   | Limits                                                                                                                                                            |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code 2.1.353, stream-json                                      | One reported session emitted a `rate_limit_event` with two weekly entries in `rate_limit_info.unifiedWindows`. No five-hour entry was seen in that sample. | The selected entry was `seven_day_overage_included`. Its model scope is unknown, even in a Fable session. One sample says nothing about cadence or other clients. |
| [Claude Code status line](https://code.claude.com/docs/en/statusline) | The documented `rate_limits` fields include independent `five_hour` and `seven_day` percentages and Unix reset seconds.                                    | Documentation and synthetic replay only. No live status line was sampled. Both windows may be absent and a redraw can repeat old values.                          |

The installed Agent SDK 0.3.257 declaration for `SDKRateLimitInfo` lists the
top-level selector but omits `unifiedWindows`. The diagnostic therefore accepts
only the sampled CLI version. It requires a valid `seven_day` entry, a recognized
selector and agreement with the selected entry. It interprets utilization as a
fraction and reset time as Unix seconds. It returns only an unbound weekly
summary and a flag for the second entry. It never assigns a model.

For sessions Cockpit already drives, [the Claude transport](../src/cockpit/claude-transport.ts)
passes parsed events to [the host](../src/cockpit/driven-session-host.ts).
That boundary could supply events without changing user hooks. Its in-memory
log holds at most 2,000 events and subscriber callbacks run synchronously.
Any future capture would have to discard private fields immediately and keep
I/O off that path. This stream does not cover standalone terminals or other
clients. The experiment attaches no listener and makes no provider calls.

Run the synthetic replay with
`bun test ./packages/domain/src/capacity/claude-source.test.ts -t "passive Claude diagnostics"`.
The same numeric input, `0.25`, yields 25% from the event and 0.25% from the
status line. Repeated receipts leave observation time unknown. The fixtures
also exercise account changes, contradictory windows and malformed units.
