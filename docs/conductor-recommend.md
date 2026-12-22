# Recommending an account and model for a worker

`capacity.recommend` answers one question for a proposed workload: which signed-in account and
model should take a worker, or should the worker wait. It is advisory. It dispatches, schedules,
spends, redeems and switches nothing, and it changes no setting.

Code: `packages/domain/src/capacity/recommendation.ts` (pure builder),
`src/adapters/shared/commands/capacity-recommend.ts` (command and local collection),
`packages/domain/src/capacity/running-workers.ts` (Claude work already running).

```
minsky observability capacity recommend --demand '{"all/300":{"low":2,"high":5},"all/10080":3}'
minsky observability capacity recommend --demand '{...}' --workers 3 --duration-minutes 90
minsky observability capacity recommend --demand '{...}' --pin '{"account":"claude","model":"opus"}'
minsky observability capacity recommend --demand '{...}' --detail
```

The same tool is `capacity.recommend` over MCP. Like `capacity.assess` it serves only a local CLI
or an MCP process serving stdio and nothing else. A process serving HTTP, including the shared
daemon, refuses the call before any read and returns no balance.

To ask which plan a program such as the PR reviewer uses, see
[Which plan each program uses](conductor-capacity.md#which-plan-each-program-uses).

## What it answers

The default answer is concise: a `decision`, a one or two sentence `summary`, `confidence`, reason
codes, the evidence time and validity, the binding allowance, the next check and the alternatives.
`--detail` adds every ranked option with every window.

| Decision         | Meaning                                                                          |
| ---------------- | -------------------------------------------------------------------------------- |
| `assign`         | The top option fits (or is a tight fit, or an explicitly allowed paid fallback). |
| `wait`           | Every eligible option exceeds an allowance; `waitUntil` is the earliest renewal. |
| `needs-evidence` | The top option is unknown: stale or missing evidence, or missing demand.         |
| `none`           | Nothing is eligible: outage, unverified identity, exhausted, or an unusable pin. |

The binding allowance is the one with the highest demand over remaining headroom. It carries its
usage, headroom, projected usage range, time to renewal, the sustainable pace (headroom over time
to renewal), the recent pace and the pace the stated duration would need.

## Inputs

- `--demand`: points ONE worker draws per allowance, keyed `<scope>/<durationMinutes>`. A number is
  a point, `{low, median?, high}` a range, `null` an explicit unknown. **Nothing is inferred**: an
  allowance with no entry is reported as `demand-missing`.
- `--workers`: parallel workers; total demand is the per-worker demand times the count. Each option
  reports how many workers the stated demand supports.
- `--bound`: which end of a stated range decides the fit. Default `high`.
- `--pin`: a fixed assignment (a benchmark). It is evaluated alone and never substituted. A pin
  that cannot run answers `none` or `wait`, never another account or model. A pin naming a client
  that could not be assessed answers `unknown`.
- `--models` narrows the options, not the candidates: a pin on a model the filter leaves out
  answers `none` with the pin marked ineligible, not an unknown account.
  It takes `sonnet,opus` or `["sonnet","opus"]`; a name no model has is refused with the known names.
- `--duration-minutes`: how long one worker is expected to run. It reports the pace the job needs and
  what [work already running](#claude-work-already-running) would draw meanwhile.
- `--priority`, `--detail`.

## How options are ranked

Not by percent alone. In order:

1. Fit class: fits, tight, unknown, paid fallback, exceeds. An unknown subscription option ranks
   ahead of a paid fallback, so missing evidence is requested before money is offered; a paid
   fallback is offered as the answer only when every subscription option is known to exceed. A tight fit is coverage of 0.8 or more
   at the chosen bound, or a recent pace above the sustainable pace.
2. A live preference.
3. The sooner renewal of the longest window: headroom about to renew is the cheapest to spend.
4. Lower coverage of the binding allowance.
5. Input order (Claude before Codex, models in catalog order).

A window counts only with fresh, applicable evidence and a stated demand. An allowance the latest
answer omits is unknown (`window-unreported`) even if an older fresh row exists, so it is never a
definite fit. A known exceed is still
reported when another window has a gap, but a gap is never turned into a fit.

## Claude work already running

Several chats on one machine can share one Claude subscription. When the top option is a Claude one,
the answer carries `runningWork.claude.summary`, one sentence about them:

> 5 Claude workers and 2 main chats are active on this machine, yours included; at the recent pace
> all use together would draw 30 points of the all 300-minute allowance in 90 minutes, beside 5
> stated for this job, with 80 left.

It is information only. The decision, ranking, confidence and every balance are the same with and
without it, and nothing is subtracted from headroom. Weigh the shared draw yourself.

- **The draw** is the recent pace of the provider's meter times `--duration-minutes`. The meter covers
  the whole account, so the draw includes use from other devices and claude.ai. The sentence picks
  the allowance that would have the fewest points left after the draw and the stated demand. Without
  a duration it gives the points an hour. Without a recent pace it ends with "recent pace unknown".
- **A worker counts as running** when its transcript was written to in the last 15 minutes, its last
  turn has not ended and its side file does not say finished. A transcript cut off partway counts as
  running. **A main chat counts as active** when its transcript was written to in the same time,
  whether or not its last turn ended. Your own chat and workers are included.
- `--detail` adds, under `runningWork.claude`, both counts by model with the weighted tokens used so
  far (`workersByModel`, `mainChatsByModel`) and the draw on every Claude allowance (`sharedDraw`).
  It is present whenever any option is a Claude one. A worker or chat is listed under the model it
  used last, with all its tokens. Tokens cover its whole transcript, each message counted once, in
  the unit described in [conductor-demand.md](conductor-demand.md#token-use-from-local-transcripts).
  They are null when part of the use has no listed price.

Limits:

- A worker that stops without an end mark still counts for up to 15 minutes. That is common: on one
  machine, 50 of 153 workers silent for more than an hour had no mark, so the count tends to be too
  high. The other way round, a worker silent for more than 15 minutes is not counted.
- Only transcripts under this user's Claude folder (`CLAUDE_CONFIG_DIR`, else `~/.claude`) are seen.
  They do not name an account, so work done under another login in the same folder counts too.
- The read stops after 3 seconds. A read that passes the limit, or meets one folder or file it cannot
  read, answers "Running work unknown" with the cause. It is never shown as zero, and the
  recommendation is still served.
- No path, prompt, chat, worker or agent type name is returned, and nothing is stored. A model outside
  the ranked Claude names is shown as `other`.

To repeat it, start a Claude worker, then run this while it works and again 15 minutes after it stops.
The worker count falls by one if nothing else changed:

```
minsky observability capacity recommend --demand '{"all/300":5,"all/10080":3}' --duration-minutes 90 --detail
```

## Evidence limits

- The candidate set is the signed-in local clients of this process: at most one Claude and one
  Codex account. Other subscriptions are not visible here and are not compared.
- Identity is proved by a verifier that reads the client's own config or session header and must
  name the same account as the collected snapshot; otherwise the client is `identity-unverified`.
  The proof is native: it needs no reference key and no key file, and it creates none. It is
  issued to the same registry as the keyed proofs, so a copy or a hand-built object is never
  accepted. No account identifier appears in the result.
- Codex models come from the client's own `models_cache.json` under its home directory
  (`CODEX_HOME`, else `~/.codex`), read at run time. Only entries listed as visible and available
  count; only their slugs are used and no other catalog field is emitted. The path must be an
  absolute regular file (a symlink is refused) within a size and entry cap, and every slug must be
  a valid model name. A missing, oversized or malformed catalog leaves Codex not assessed
  (`catalog-unavailable`) and a pin on it `unknown`: there is no built-in model list to fall back
  on. A pin on a model the catalog lacks is ineligible, never replaced by another.
- The freshness horizon is the same provisional 90 seconds `capacity.assess` uses. Past it a
  window is stale and the answer is `needs-evidence`; the next check is immediate.
- The recent pace needs two readings of the same allowance and reset window at least 90 seconds
  apart. The private snapshot cache keeps one row per allowance, so it cannot supply them. The
  command reads the bounded stored quota history of the same subscription from the local database
  (read-only, one query, the last 6 hours, at most 5000 rows) and combines it with the live row.
  Rows must have been observed and received by the assessment time and must match a live allowance;
  the newest must be within the freshness horizon. A missing, failing, oversized or malformed
  history leaves the pace unknown and the answer is still served. The 90 seconds, 6 hours and 5000
  rows are provisional, not calibrated.
- Demand ranges are as supplied. Demand inferred from history is not wired into the command; the
  builder accepts `inferred` ranges with a confidence label for a caller that has them.
- The next check reflects evidence expiry or renewal times. It does not consult the opt-in Claude
  refresh policy, so it never promises a refresh will be allowed.
- Reading a client may refresh the private local snapshot cache, as `capacity.assess` does.
  No dispatch record is made. When local decision telemetry is opted in, a default (`decide`) call
  also queues one sanitized observation in the local ledger file after the answer is returned; pass
  `intent: diagnostic` (CLI `--intent diagnostic`) for benchmarks and other non-decision calls. See
  [conductor-decision-telemetry.md](conductor-decision-telemetry.md). With telemetry off, which is
  the default, nothing else is written.

The advice can be offered to a supervisor with a runnable launch path and adoption tracking; see
[conductor-delegation-offer.md](conductor-delegation-offer.md).

## Verification

```
bun test --preload ./tests/setup.ts packages/domain/src/capacity/recommendation.test.ts
bun test --preload ./tests/setup.ts packages/domain/src/capacity/live-account.test.ts
bun test --preload ./tests/setup.ts packages/domain/src/capacity/running-workers.test.ts
bun test --preload ./tests/setup.ts packages/domain/src/capacity/transcript-usage-files.test.ts
bun test --preload ./tests/setup.ts src/adapters/shared/commands/capacity-recommend.test.ts
```

The domain tests replay a December-style trial with injected time: fresh and stale evidence, a
short-window bottleneck, swapped renewal horizons that swap the answer, a fixed benchmark pin, a
provider outage and missing or unknown demand. Each case asserts the decision and the reason
codes, so a change in the explanation is a change in the test. No test reads a clock, a client file
or a provider.

## Promotions

The local command's response carries a `promotions` block per assessed account:
temporary usage boosts and expiring reset grants, why any uplift is excluded, and the account's
binding token. The ranking itself is unchanged by it. See
[conductor-promotions.md](conductor-promotions.md) for recording, readback and the contract surplus
guidance must follow.
