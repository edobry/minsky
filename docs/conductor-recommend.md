# Recommending an account and model for a worker

`capacity.recommend` answers one question for a proposed workload: which signed-in account and
model should take a worker, or should the worker wait. It is advisory. It dispatches, schedules,
spends, redeems and switches nothing, and it changes no setting.

Code: `packages/domain/src/capacity/recommendation.ts` (pure builder),
`src/adapters/shared/commands/capacity-recommend.ts` (command and local collection),
`packages/domain/src/capacity/running-workers.ts` (Claude work already running),
`packages/domain/src/capacity/reset-strategy.ts` (hard work and a recorded Fable reset),
`packages/domain/src/capacity/reset-use.ts` (noticing a used reset).

```
minsky observability capacity recommend --demand '{"all/300":{"low":2,"high":5},"all/10080":3}'
minsky observability capacity recommend --demand '{...}' --workers 3 --duration-minutes 90
minsky observability capacity recommend --demand '{...}' --difficulty hard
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
  When the local Codex model list cannot be read, a name shaped like a Codex slug is accepted, so a
  typo such as `sonet` is not caught: the answer lists Codex as `catalog-unavailable`.
- `--duration-minutes`: how long one worker is expected to run. It reports the pace the job needs and
  what [work already running](#claude-work-already-running) would draw meanwhile.
- `--difficulty hard`: the work is design, an unclear bug, a risky change or a review of important
  code. While a Fable reset is recorded, Fable is then ranked first; see
  [below](#hard-work-and-a-recorded-fable-reset). `routine`, or leaving it out, changes nothing.
  Difficulty is never guessed from the work.
- `--priority`, `--detail`.

## How options are ranked

Not by percent alone. In order:

1. Fit class: fits, tight, unknown, paid fallback, exceeds. An unknown subscription option ranks
   ahead of a paid fallback, so missing evidence is requested before money is offered; a paid
   fallback is offered as the answer only when every subscription option is known to exceed. A tight fit is coverage of 0.8 or more
   at the chosen bound, or a recent pace above the sustainable pace.
2. A live preference.
3. For hard work only: Fable, while a Fable reset is recorded. A tight Fable fit then ranks with the
   fits, unless the caller prefers another option that is tight.
4. The sooner renewal of the longest window: headroom about to renew is the cheapest to spend.
5. Lower coverage of the binding allowance.
6. Input order (Claude before Codex, models in catalog order).

A window counts only with fresh, applicable evidence and a stated demand. An allowance the latest
answer omits is unknown (`window-unreported`) even if an older fresh row exists, so it is never a
definite fit. A known exceed is still
reported when another window has a gap, but a gap is never turned into a fit.

## Hard work and a recorded Fable reset

Fable has its own weekly allowance and also draws on the shared one. Using a Fable reset sets
Fable's week to zero and gives back the shared points that Fable used. So while an unused reset is
recorded, hard work is cheapest on Fable. A reset counts once it is
[recorded and confirmed](conductor-promotions.md#fable-resets-and-hard-work); Conductor never
assumes one.

With `--difficulty hard` and a reset that counts:

- a Fable option that fits, or is a tight fit, is ranked ahead of Opus and the rest. A tight fit is
  included because the aim is to use Fable's week faster than its sustainable pace, and that alone
  makes it tight. Its `fit` still says `tight`;
- the option carries `resetBacked: true` and the reason `reset-backed`. When the reset is what put Fable
  first, the summary ends by saying so;
- a job that exceeds Fable's week or the shared week still goes elsewhere or waits. What a reset
  would give back is never counted as room.

A whole-week reset alone changes no order: it gives back the work of every model alike, so Opus work costs
no more than Fable work. With both recorded, the Fable reset is the reason, also when the whole-week one
expires first.

A pin, a `--models` filter and a preference work as before.

### The `resetStrategy` block

It is in every answer that assessed the Claude account while a reset counts, whether or not the work
is hard. Without one it appears only for hard work. If the promotion history cannot be read, there is
no block and the ranking is the usual one.

| `state`                   | When                                              | What `text` says                                      |
| ------------------------- | ------------------------------------------------- | ----------------------------------------------------- |
| `prefer-fable`            | a Fable reset counts and neither week is at 95%   | give hard work to Fable; what a reset would return    |
| `whole-week-reset-only`   | only a whole-week reset counts, neither at 95%    | what it gives back; hard work is ranked as usual      |
| `use-reset-now`           | Fable's week is at 95% or more                    | time to use a reset, which one, what comes back       |
| `shared-week-nearly-full` | the shared week is at 95% or more                 | what a reset gives back now, without a verdict        |
| `renewal-comes-first`     | one is at 95%, but the week renews before it ends | when the week renews; keep the reset                  |
| `reset-looks-used`        | every recorded reset looks used                   | what was seen; record the use                         |
| `no-reset-recorded`       | hard work, and no reset counts                    | hard work is ranked as usual; where to record a reset |

- **`backs`** lists the models to rank first for hard work: Fable while a Fable reset counts, else none.
- **`reset`** is the one to use first: the earliest use-by time. A whole-week reset clears Fable too,
  so it counts as well. With the same use-by time the Fable reset goes first.
- **`sharedPointsBack`** is Fable's used percent times Fable's share of the shared week, which each
  reading carries, and at most what the shared week has used. For a whole-week reset it is all of
  the shared use. It is null when the share is unknown, when a weekly reading is missing or already
  renewed, or when the two weeks do not renew together. In the last three cases no reset is named
  for use. `sharedPercentAfter` is what the shared week would then read.
- **`ceiling`** appears when the shared week fills before Fable reaches 95%: how many more Fable
  points it allows, where Fable stops, and what a Fable reset would give back then.
- **`uses`** lists the probable uses seen since the last confirmation; see
  [below](#noticing-a-used-reset). It is null when the stored readings could not be read.
- **The renewal comes first** when the recent pace of the week that reached 95%, times the hours
  left, is less than the points left, and the reset is still valid after the renewal. With no known
  pace the text gives both times instead.

Limits:

- It is advice. Only the account owner can use a reset, on the signed-in usage page, and it cannot be
  undone. Conductor uses none, switches no model and sends no message.
- That the shared points come back is the offer's stated term. No use of a Fable reset has been
  measured yet, so treat the number as an expectation and take a new reading afterwards.
- The recent pace covers the last few hours at most. After a quiet spell it is low, and the renewal
  can seem to come first when it will not.
- When the reading behind the numbers is older than the 90-second horizon, the text says how old it is,
  and asks for a new one before a reset is used.

### Noticing a used reset

While a reset counts, the answer also looks at the stored weekly readings since that reset was last
confirmed. Within one week a used percent only grows. When Fable falls by five points or more before the
week renews, a reset was probably used. The text then says so first:

> A Fable reset looks used: Fable went from 96% to 0.4% and the shared week from 70% to 22.1% before the
> weekly renewal, seen 2026-11-04 13:00 EST. Expected about 48 shared points back, observed 47.9. The
> record still says 1: record the use (docs/conductor-promotions.md), or confirm it again if no reset was
> used.

- **The record is not changed.** A Fable or whole-week reset still counts until as many uses were seen as
  the record has resets; a record without a count has one. After that it backs nothing and is not named
  for use until it is [recorded or confirmed again](conductor-promotions.md#after-a-reset-was-used).
- **The clock tells the weekly renewal.** Once the renewal time of the earlier reading has passed, a fall is
  the renewal and is not reported, even if the later reading still shows the old time. Before that, a fall
  is a use even if the renewal time changed, because a reset may move it. A reading taken less than a
  minute before the renewal counts as after it.
- **Expected** is what the reset gives back by the offer's terms, from the reading before the fall.
  **Observed** is how far the shared week really fell. Work done between the two readings makes it smaller.
- **Which reset it was** is read from the shared week: near zero means a whole-week reset, near what a Fable
  reset would leave means a Fable reset. A whole-week reset is also noticed when Fable had hardly been
  used and the shared week alone fell. A fall that fits both, which is common when Fable did nearly all the
  work, is counted against the reset that expires first.
- **A use counts only against a reset of its own kind.** If none of that kind was recorded, the text says
  that a reset looks used that does not match a recorded one. Every recorded reset still counts.
- `uses` gives each one with the grant's `id` (null when it matches none), its `kind`, the time it was seen
  (`seenAt`), both weeks before and after, `expectedPointsBack` and `observedPointsBack`.

What is missed or mistaken:

- a use with no stored reading between it and the weekly renewal, or between it and new work that brought
  Fable back to within five points of the old level;
- a use between the last reading and a confirmation, which is taken as already recorded;
- a use that fits both kinds, when a record was [entered again and
  confirmed](conductor-promotions.md#after-a-reset-was-used) after it, even for the other reset;
- one wrong low reading, or a reset the provider gave to everyone, looks like a use. Confirm the record
  again to clear it.

The five points are chosen, not measured.

### Repeating it

With invented readings, run this in the repository. It prints the text for three weeks: 40% shared with
Fable at 30%, 70% with 96%, and 96% with 36%. The fourth text follows a fall from 70% and 96% one hour
later.

```bash
bun -e '
import { evaluatePromotions, foldPromotions, promotionChangeSchema } from "./packages/domain/src/capacity/promotions.ts";
import { resetStrategy } from "./packages/domain/src/capacity/reset-strategy.ts";
const now = Date.parse("2026-11-04T12:00:00-05:00");
const record = { id: "fable-reset", provider: "anthropic", plan: null, source: "operator-observed",
  observedAt: now, timezone: "America/New_York", start: { exact: now, notBefore: null, notAfter: null },
  endsAt: "2026-12-31T23:59:00-05:00",
  terms: { kind: "reset-grant", count: 1, resetScope: ["model:fable"], models: null, surfaces: null } };
const events = [
  { action: "record", record },
  { action: "confirm", id: record.id, confirmedAt: now, availability: "shown" },
].map((c, i) => ({ seq: i + 1, appliedAt: now, change: promotionChangeSchema.parse(c) }));
const { grants } = evaluatePromotions(foldPromotions(events), { now, nextRenewalAt: null });
const weeks = (shared, fable, observedAt) => [["all", shared, null], ["model:fable", fable, 0.5]].map(
  ([scope, usedPercent, share]) =>
    ({ scope, durationMinutes: 10080, usedPercent, share, resetAt: now + 3 * 86400000, observedAt }));
for (const [shared, fable] of [[40, 30], [70, 96], [96, 36]]) {
  console.log(resetStrategy({ now, grants, readings: weeks(shared, fable, now), hard: true }).text);
}
const later = now + 3600000;
const seen = { history: weeks(70, 96, now), readings: weeks(22.1, 0.4, later) };
console.log(resetStrategy({ now: later, grants, ...seen, hard: true }).text);'
```

```
A Fable reset is recorded (1, use by 2026-12-31 23:59 EST, last confirmed 2026-11-04). Give hard work to Fable instead of Opus: a reset gives back the shared points Fable uses, 15 so far. Routine work stays on Sonnet.
Fable is at 96%. Time to use the Fable reset: it sets Fable to 0 and gives back about 48 shared points. Only the account owner can use it, in Claude under Settings, Usage; it cannot be undone. The week renews 2026-11-07 12:00 EST; the reset is lost if unused after 2026-12-31 23:59 EST. Afterwards record the use (docs/conductor-promotions.md) and take a new reading.
The shared week is at 96%. A Fable reset gives back about 18 shared points now. Only the account owner can use it, in Claude under Settings, Usage; it cannot be undone. The week renews 2026-11-07 12:00 EST; the reset is lost if unused after 2026-12-31 23:59 EST. Afterwards record the use (docs/conductor-promotions.md) and take a new reading.
A Fable reset looks used: Fable went from 96% to 0.4% and the shared week from 70% to 22.1% before the weekly renewal, seen 2026-11-04 13:00 EST. Expected about 48 shared points back, observed 47.9. The record still says 1: record the use (docs/conductor-promotions.md), or confirm it again if no reset was used. Until then hard work is ranked as usual.
```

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
  When an allowance renews before the job ends, its draw stops at the renewal, and only the share of
  the stated demand that falls before it is charged, assuming the job uses it evenly. The sentence
  says so. What is drawn after the renewal is not counted. The decision and its fit still set the
  whole stated demand against the headroom now, so they can be stricter than this sentence.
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
- While a recorded reset counts, a second read-only query fetches the weekly readings since its last
  confirmation, at most 50,000 rows (about 100 days). If it fails or finds more, a use is unknown and the
  advice is as without it.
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
bun test --preload ./tests/setup.ts packages/domain/src/capacity/reset-strategy.test.ts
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
binding token. No balance or fit is changed by it. The one effect on the order is
[hard work while a Fable reset is recorded](#hard-work-and-a-recorded-fable-reset). See
[conductor-promotions.md](conductor-promotions.md) for recording, readback and the contract surplus
guidance must follow.
