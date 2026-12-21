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

## Fable reset offers and conditional outcomes

A supervisor can ask whether an unused reset exists and how redeeming it before or after a job
would change both weekly balances.

**Sourcing.** No supported, read-only source of unused reset inventory is verified. The Claude
usage cache adapter reads only `utilization.limits` and weekly shares; no adapter or
`RawResetEvidence` names an unused offer, its expiry or its refund rule. So the inventory is
**unknown** unless the local operator supplies evidence, and it is always reported as
`operator-supplied` — a time-limited record of what someone saw, never a live reading. This is an
open sourcing gap: automatic ingestion needs a source verified read-only and independently of the
signed-in page. A scheduled weekly renewal (`scheduledRenewalAt`) is reported separately and is
never an offer.

```bash
minsky observability capacity assess anthropic --model fable \
  --reset-evidence '{"recordedAt":1797768000000,"scope":"model:fable","weeklyResetAt":1797940800000,
    "scopedResetAt":1797940800000,"accountBinding":"0123456789abcdef",
    "usedPercentAtRecording":{"shared":68.7,"scoped":92},
    "offers":[{"id":"a","expiresAt":1797782400000}],
    "terms":{"restores":"scoped-to-zero","refund":"scoped-share"}}' \
  --reset-demand '{"scopedPoints":2,"sharedPoints":1}'
```

MCP: `capacity_assess` with `resetEvidence` and `resetDemand`, stdio only. The `resets` field
(present for a scoped model or when either argument is given) in a sanitized sample, with
50% share, 68.7% shared and 92% Fable used:

```json
{
  "status": "available",
  "unusedCount": 1,
  "scheduledRenewalAt": 1797940800000,
  "evidence": { "provenance": "operator-supplied", "ageMs": 3600000, "validUntil": 1797789600000 },
  "issues": [],
  "comparison": {
    "status": "computed",
    "hypothetical": true,
    "spendableHeadroom": { "shared": 31.3, "scoped": 8 },
    "scenarios": {
      "none": { "status": "feasible", "sharedHeadroomPercent": 30.3, "scopedHeadroomPercent": 6 },
      "resetFirst": {
        "status": "feasible",
        "sharedHeadroomPercent": 76.3,
        "scopedHeadroomPercent": 98
      },
      "workFirst": {
        "status": "feasible",
        "sharedHeadroomPercent": 77.3,
        "scopedHeadroomPercent": 100
      }
    }
  }
}
```

- `status` is one of `no-evidence`, `unknown-inventory`, `known-zero`, `expired`,
  `unknown-terms`, `available` or `unusable`; `unusedCount` is `null` when unknown and `0` only
  when known zero.
- Refund rule: redeeming restores the scope to 0% and, with `refund: "scoped-share"`, credits the
  shared allowance with the scope's used percent times its share. One offer is redeemed per
  scenario; the three scenarios are alternatives, never cumulative.
- Evidence needs `accountBinding`, `weeklyResetAt` and `scopedResetAt`. Copy `accountBinding`
  from a prior assessment's `resets.accountBinding`: a local token derived from the signed-in
  subscription, never its identifier. Evidence is `unusable` (offers withheld, but the
  no-redemption baseline is kept) when it is stale (default 6 h, at most 24 h via `validForMs`),
  future-dated, for another scope, unbound or bound to another subscription, when either
  current weekly renewal is missing or differs from the recorded one, when retained redemption
  state cannot be read, or when usage fell since recording without a valid confirmed use.
- `confirmedUsed` counts only when dated after `recordedAt` and not after the assessment, naming an
  offer in this evidence that had not expired (an unnamed one must fit exactly one unexpired offer;
  otherwise it is `ambiguous-confirmation` and nothing is assigned). Duplicates count once. It
  explains a usage drop only for a reading taken at or after the confirmation; a reading taken
  before `recordedAt` cannot establish a later drop.
- Redemptions are retained in a private local ledger (`reset-ledger.json`, keyed by the binding
  token, offer id and expiry only), so replaying the original import cannot revive a spent
  offer. Raw usage history is untouched. Without that state, evidence is withheld.
- `spendableHeadroom` is the current observed headroom and never changes with a scenario.
  Scenario outcomes are hypothetical, not advice, and not confirmed reset history.
- When the work (`durationMinutes`) would finish at or after either weekly renewal, every scenario
  is `unsupported` (`completion-crosses-renewal`). `workFirst` is also `unsupported` when every
  offer expires before completion, or when completion passes the evidence deadline (fresh
  confirmation is required), and `infeasible` (with the binding limit) when the work does not fit
  first. Missing, expired or unusable inventory leaves only `none` computed; the two
  redemption scenarios are `unsupported` with the reason.
- Stale or missing readings withhold the comparison. Collection cadence and stored history are
  unchanged; this adds no polling.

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
