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

## Routing eligibility policy (domain contract)

`resolveEligibility` in `packages/domain/src/capacity/eligibility.ts` decides which
(account, model) assignments an advisory recommendation may consider. It is a pure domain
function with no CLI or MCP surface yet: it reads no clock, credential, provider or store, and
it does not rank by quota, dispatch, spend, redeem or switch models. A later ranking layer
consumes its output.

**Inputs** (all parameters, including `assessedAt`):

- `candidates` — verified accounts, each with an opaque handle (`id`), its `AccountRef`, an
  `verified` account (the exact object `verifyClaudeAccount` / `verifyCodexAccount` returned,
  recognised by the verifier's own registry; `fromVerifiedAccount` builds one), its `billing` and
  its allowed models.
- `state`, `horizons` — the existing `CapacityState` and freshness horizons.
- `catalog` — model capability tiers, supplied by the caller. This module defines none.
- `workload` — `priority` (`background` | `normal` | `high`) and an optional
  `minCapabilityTier`.
- Optional policy: `exclusions` and temporary `preferences` (selectors on handle, provider and
  model; preferences carry `expiresAt`), a `pin`, and `allowPaidFallback`.

**Behavior an agent can rely on:**

- Only verified subscription accounts are eligible. An account whose `verified` object is
  missing, copied, hand-built or for a different account than the one named,
  with no capacity records, or whose provider answered `offline` / `interrupted` is excluded
  with a reason; its sibling accounts and providers stay usable.
- Each assignment is judged from its own account's readings. Two subscriptions from one
  provider are never combined, and no account reference or other account's reading appears in
  the output; assignments are named by handle.
- Evidence gaps (stale, unknown or missing readings, an unknown model scope) do not exclude. The
  assignment stays eligible with the gaps listed. Absent evidence is itself listed:
  `no-windows` when no allowance applies and `unreported-window` when the latest answer omitted
  one, so an empty `gaps` means fully evidenced. Only fresh, applicable, exhausted evidence that
  was observed and received by `assessedAt` excludes; later evidence is a `future-evidence` gap.
- A `pin` evaluates exactly one (account, model). If it is ineligible, the result is empty with
  the reason (`pin.reason`); it never falls back to another model or account. Preferences do not
  apply to a pin, and an exclusion naming it makes it ineligible.
- A preference only reorders eligible assignments, and only while `assessedAt < expiresAt`.
  Expired preferences are reported in `expiredPreferences`.
- Paid fallback is excluded unless `allowPaidFallback` is true, then ranks after every
  subscription assignment and carries no windows.
- `priority` is carried through and does not change eligibility. Any unknown field, including
  an identity-like one such as `requester`, rejects the whole request as `invalid-request`.
- A selector naming an unknown handle rejects the request (`unknown-account`); two candidates
  with the same account identity reject it (`duplicate-account`).

**Evidence limits.** Eligibility is only as good as the readings behind it, with the same
provisional freshness horizons as above. It does not estimate demand, so it cannot say a workload
fits. Capability tiers are the caller's claims. Identity is verifier-produced, but the module
checks that a verified object was issued for the account, not that it is still current. Priority is not yet used to order or defer work.

**Reproducible verification.** The synthetic fixtures need no provider, credential or clock:

```bash
bun test --preload ./tests/setup.ts packages/domain/src/capacity/eligibility.test.ts
```

Each acceptance case has its own test: a pin stays fixed when its model is exhausted, two
subscriptions from one provider keep separate readings, an offline provider leaves its sibling
usable, a temporary Claude preference expires at an injected `assessedAt`, and unknown accounts
are rejected without leaking another account's data.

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
