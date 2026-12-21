# Recommending an account and model for a worker

`capacity.recommend` answers one question for a proposed workload: which signed-in account and
model should take a worker, or should the worker wait. It is advisory. It dispatches, schedules,
spends, redeems and switches nothing, and it changes no setting.

Code: `packages/domain/src/capacity/recommendation.ts` (pure builder),
`src/adapters/shared/commands/capacity-recommend.ts` (command and local collection).

```
minsky observability capacity recommend --demand '{"all/300":{"low":2,"high":5},"all/10080":3}'
minsky observability capacity recommend --demand '{...}' --workers 3 --duration-minutes 90
minsky observability capacity recommend --demand '{...}' --pin '{"account":"claude","model":"opus"}'
minsky observability capacity recommend --demand '{...}' --detail
```

The same tool is `capacity.recommend` over MCP. Like `capacity.assess` it serves only a local CLI
or an MCP process serving stdio and nothing else. A process serving HTTP, including the shared
daemon, refuses the call before any read and returns no balance.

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
- `--models`, `--priority`, `--duration-minutes`, `--detail`.

## How options are ranked

Not by percent alone. In order:

1. Fit class: fits, tight, paid fallback, unknown, exceeds. A tight fit is coverage of 0.8 or more
   at the chosen bound, or a recent pace above the sustainable pace.
2. A live preference.
3. The sooner renewal of the longest window: headroom about to renew is the cheapest to spend.
4. Lower coverage of the binding allowance.
5. Input order (Claude before Codex, models in catalog order).

A window counts only with fresh, applicable evidence and a stated demand. A known exceed is still
reported when another window has a gap, but a gap is never turned into a fit.

## Evidence limits

- The candidate set is the signed-in local clients of this process: at most one Claude and one
  Codex account. Other subscriptions are not visible here and are not compared.
- Identity is proved by the verifier that read the client's own config or session header and must
  name the same account as the collected snapshot; otherwise the client is `identity-unverified`.
- The freshness horizon is the same provisional 90 seconds `capacity.assess` uses. Past it a
  window is stale and the answer is `needs-evidence`; the next check is immediate.
- The recent pace comes from the retained snapshot rows of the current reset window and needs two
  readings at least 90 seconds apart; otherwise it is unknown. The 90 seconds is provisional, not
  calibrated.
- Demand ranges are as supplied. Demand inferred from history is not wired into the command; the
  builder accepts `inferred` ranges with a confidence label for a caller that has them.
- The next check reflects evidence expiry or renewal times. It does not consult the opt-in Claude
  refresh policy, so it never promises a refresh will be allowed.
- Reading a client may refresh the private local snapshot cache, as `capacity.assess` does.
  Nothing else is written; no dispatch record is made.

## Verification

```
bun test --preload ./tests/setup.ts packages/domain/src/capacity/recommendation.test.ts
bun test --preload ./tests/setup.ts packages/domain/src/capacity/live-account.test.ts
bun test --preload ./tests/setup.ts src/adapters/shared/commands/capacity-recommend.test.ts
```

The domain tests replay a December-style trial with injected time: fresh and stale evidence, a
short-window bottleneck, swapped renewal horizons that swap the answer, a fixed benchmark pin, a
provider outage and missing or unknown demand. Each case asserts the decision and the reason
codes, so a change in the explanation is a change in the test. No test reads a clock, a client file
or a provider.
