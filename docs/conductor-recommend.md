# Recommending an account and model for a worker

`capacity.recommend` answers one question for a proposed workload: which signed-in account and
model should take a worker, or should the worker wait. It is advisory. It dispatches, schedules,
spends, redeems and switches nothing, and it changes no setting.

Code: `packages/domain/src/capacity/recommendation.ts` (pure builder),
`src/adapters/shared/commands/capacity-recommend.ts` (command and local collection),
`packages/domain/src/capacity/planning-balance.ts` (the balance planned with from an older reading),
`packages/domain/src/capacity/recommendation-summary.ts` (the plain sentences),
`packages/domain/src/capacity/running-workers.ts` (Claude work already running),
`packages/domain/src/capacity/reset-strategy.ts` (ranking hard and routine work with a Fable reset),
`packages/domain/src/capacity/reset-use.ts` (noticing a used reset).

```
minsky observability capacity recommend
minsky observability capacity recommend --difficulty hard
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

## Reading one allowance inside a local service

A trusted local service can call `readAllowancePaces` from
`packages/domain/src/capacity/allowance-pace-reader.ts`, even in a process serving HTTP.
Pass the provider, an original proof from the signed-in account verifier, the matching native
account ID and the requested allowances. Each allowance names its limit, scope and duration.
Supply the assessment time in epoch milliseconds and `withRecentHistory` from `recent-history.ts`
for the read-only local store. Missing or mismatched proof gives `account-not-named` before any
read. Keep those inputs private. This adds no network route or database grant, and the command
restrictions above still apply.

Results follow the request order. Each gives the newest reading's age in milliseconds, the
allowance length in minutes and its renewal time in epoch milliseconds. Missing times are null.
The result contains no account label or balance.

- `on-pace` means recent use would last through renewal.
- `runs-out` gives `runsOutAt`, the projected instant of exhaustion at the recent pace. A
  projection can already be in the past. A busy morning may overstate the rest of the week.
- `used-up` means a reading showed exhaustion. It holds until the stated renewal, even after
  six hours of silence. A change of plan ends the earlier plan's evidence.
- `unknown` gives a reason, for example a missing reading, contradictory readings, a passed
  renewal or an unreadable store.

`classifyAllowancePace` in `allowance-pace.ts` takes readings already bound to one subscription.
Pass all its allowances and the requested key so a plan change on another allowance counts.
Use only evidence observed and received by the assessment time. The local reader includes older
outstanding exhaustion and intervening readings, with a cap of 5,000 rows and a statement timeout.
An incomplete read gives `unknown`.

The projection fits at most six hours, starting over at a renewal or a fall of at least one
point. It needs 30 minutes between readings and a newest reading at most 30 minutes old.
Worker advice needs only 90 seconds between readings, so its answer can differ. Neither the
projection nor the reader checks a provider, estimates the cost of the next job or launches work.

## What it answers

The default answer is concise: a `decision`, a one or two sentence `summary`, `confidence`, reason
codes, the evidence time and validity, the binding allowance, the next check and the alternatives.
`--detail` adds every ranked option with every window.

| Decision         | Meaning                                                                                     |
| ---------------- | ------------------------------------------------------------------------------------------- |
| `assign`         | The top option fits (or is a tight fit, or an explicitly allowed paid fallback).            |
| `wait`           | Every eligible option exceeds an allowance or is full; `waitUntil` is the earliest renewal. |
| `needs-evidence` | The top option is unknown: no usable reading, or an unknown model scope.                    |
| `none`           | Nothing is eligible: outage, unverified identity, or an unusable pin.                       |

The binding allowance is the one with the highest demand over remaining headroom. It carries its
usage, headroom, projected usage range, time to renewal, the sustainable pace (headroom over time
to renewal), the recent pace and the pace the stated duration would need. With no estimate it is
the allowance that limits most: the worst verdict, then the least room.

### Answering from the last reading

Readings of the Claude account arrive about every ten minutes. Until this change the command
needed one younger than 90 seconds and otherwise answered "cannot rank yet", which left it able to
answer about a tenth of the time. It now plans with the last reading when that is at most
**30 minutes** old:

- The balance planned with is the reading plus the use since, at the recent pace of that
  allowance. A reading of 60% taken 8 minutes ago at 12 points an hour is planned as 61.6%.
  `usedPercent` stays the reading as taken; `plannedUsedPercent` is what headroom, sustainable
  pace, projected use and the fit are computed from.
- With no known pace it assumes **12 points an hour**, says so (`pace-unknown`) and lowers the
  confidence to `low`. It does not refuse.
- The window carries `evidence-aged` in place of `evidence-stale`, and the summary names the age:
  `(reading 8m old, 1.6 points added)`, right after the room and the renewal
- `evidence.basis` is `last-reading`, `evidence.ageMs` the age, and the answer is valid until the
  reading is 30 minutes old or the allowance renews, whichever comes first. Confidence is at most
  `medium`.

It still answers "cannot rank yet" for a reading older than 30 minutes, a reading taken before a
renewal or with no known renewal time, conflicting readings, a reading from the future, an
allowance the last answer left out and unknown usage. A reading from before a renewal is never
planned with for the time after it. A client or snapshot store that cannot be read is not
assessed, as before.

### Checking the advice afterwards

Run `bun --no-env-file scripts/report-planning-balance.ts --since 2026-12-20T12:00Z --until 2026-12-25T12:00Z`
with the start and end of the period to check. Use timestamps with a zone. The start is included
and the end excluded for both decisions and pairs. A decision can still have a later outcome
after the end, up to that allowance's renewal or the present, whichever comes first.
The command reads the local decision ledger and the signed-in Claude
account's stored weekly history. It contacts no provider and prints only aggregates.

`decisions` counts the last attempt of each decision in the range that used an older reading.
The ledger stores ages and reasons, so the report reconstructs the plan with the current rule
at the recorded decision time. It matches the exact reading time, using only evidence received
by then. The ledger names the client, not a subscription. If the account changed, restrict the
range to the current account. Missing or ambiguous evidence, a missing model and no next
reading in the same renewal count as `unknown`. A shortfall is the next reading minus planned
usage in percentage points, floored at zero. It includes use after the decision. For Fable the
larger shortfall counts once. `distinctReadingTimes` shows how many different snapshots underlie
the comparisons. Of the assignments with a usable reading in the next hour (`withinHour`),
`nearLimit` counts those followed by 98% or more on either applicable allowance within that hour.

`pairs` compares every pair of readings 5 to 30 minutes apart within the same allowance and
renewal. It treats the earlier reading as the last available and checks the plan against the
later one. `unprojected` uses the earlier reading alone and `lastHour` uses only the previous
hour for pace. The summary gives the median, 95th percentile, maximum and number over two points.

Lower the reading age limit or raise the room floor if two `assign` answers reach that 98%
threshold within any five days (`maxNearLimitInFiveDays`), or if more than 5% of planned pairs
fall short by more than two points (`pairs.planned.overTwo` divided by `pairs.planned.count`).
The report changes no settings.

### No estimate: ranked by room

`--demand` is optional. An allowance with no estimate, or with `null`, is judged by the room it has
left (`room-only`), from the planned balance:

| Room                                                    | Verdict   | Reason code                     |
| ------------------------------------------------------- | --------- | ------------------------------- |
| Under **6 points**                                      | `exceeds` | `nearly-full`                   |
| More, but the recent pace is above the sustainable pace | `tight`   | `recent-pace-above-sustainable` |
| More, and the pace is within it or unknown              | `fits`    |                                 |

No projected use, coverage or supported worker count is given for such an allowance. An allowance
with a stated estimate keeps the rules it had, on the planned balance. A caller who states an
estimate and has a reading younger than 90 seconds gets the answer and the wording from before.

The sentences name the allowance, how much is left, when it renews and how old the reading is.
Times are in the zone of the machine. Numbers below are made up:

| Case             | Summary                                                                                                                                                                           |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plenty of room   | `Use claude/sonnet for routine work: the shared week has 62% left, renews in 4d0h (reading 8m old, 1.6 points added). Judged by room.`                                            |
| Little room      | `Use claude/sonnet for routine work, but room is short: the shared week has 12.4% left, renews in 6d6h; at the recent pace (4 points an hour) it lasts about 3h. Judged by room.` |
| Nearly full      | `Wait: every Claude model is nearly full. The shared week has 5% left (under 6 points), renews in 6d6h at 2026-12-25 13:00 EST.`                                                  |
| Reading too old  | `Cannot rank yet: the last reading is 1h4m old and the limit is 30m. Readings normally come every 10 minutes; check that the checker is running.`                                 |
| Before a renewal | `Cannot rank yet: the last reading was taken before the renewal at 2026-12-19 06:58 EST.`                                                                                         |

Model, room, renewal and the age of the reading come first, within the first 240 characters, so a
reader that shortens the sentence keeps them. When several models of one account are in the top
class, `Also with room: opus, fable, haiku.` follows, so the list order is not read as a choice.
The hint about hard work is last.

With an estimate for only some allowances, the binding allowance is the one with the worst
verdict. Among equals, two allowances with an estimate compare by coverage, any other pair by the
least room. The worker count is unknown as soon as an allowance judged by room is short or nearly
full; otherwise it is counted from the estimates, and the sentence says the others were judged by
room.

A reading that was refused shows no headroom. A full allowance, whether its reading is fresh or
older, answers `wait` with its renewal time instead of `none`. A `wait` because
everything is nearly full ends with `A recorded reset could give room back, see resetStrategy.`
when the [`resetStrategy` block](#the-resetstrategy-block) names a reset.

### The three numbers

Measured on 2026-12-22 over 48 hours of stored readings of one Claude account. They live in
`planning-balance.ts`.

| Number                                       | Value                 | Evidence                                                                                                                                                                                                                    |
| -------------------------------------------- | --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Oldest reading planned with                  | 30 minutes, inclusive | The pause between readings had a median of 9.7 minutes and was under 24 minutes 95% of the time. Past 30 minutes almost no more time is covered: by then the checker has stopped, and that needs a report, not an estimate. |
| Pace assumed when none is known              | 12 points an hour     | The largest rise seen within 30 minutes was 5.7 points; 12 an hour adds 6 in that time.                                                                                                                                     |
| Room below which an allowance is nearly full | 6 points              | One 30-minute pause can use 5.7 points.                                                                                                                                                                                     |

Back-test over 586 pairs of readings 5 to 30 minutes apart in the same renewal period, the earlier
one taken as "the last reading": with no projection the later reading was higher by up to 5.7
points and by more than 2 points in 3.8% of pairs. With the projection the largest shortfall was
1.5 points and no pair was short by more than 2.

Rerun that comparison over the stored quota history before changing any of the three numbers.
Use the [two checks above](#checking-the-advice-afterwards) before changing these numbers.

### What the answer does not know

- Use from another device or surface between two readings.
- A reset used or a boost started since the last reading. The answer can then be `wait` or "room is
  short" while there is room; it corrects itself with the next reading.
- Whether one very large job fits. Room says only whether the allowance is close to its end. State
  an estimate with `--demand` when the size of the job matters.
- What a point costs. No cost per worker is assumed.
- With an older reading an answer can be `wait` as well as `assign`. That errs on the cautious
  side, and the sentence names the age.

## Inputs

- `--demand`: points ONE worker draws per allowance, keyed `<scope>/<durationMinutes>`. A number is
  a point, `{low, median?, high}` a range, `null` an explicit unknown. Optional. **No cost is
  inferred**: an allowance with no entry, or with `null`, is
  [judged by its room](#no-estimate-ranked-by-room).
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
  [below](#hard-work-and-a-recorded-fable-reset). Without an estimate it also decides which Claude
  model is named first (see [ranking](#how-options-are-ranked)). With an estimate, `routine` or
  leaving it out changes nothing. Difficulty is never guessed from the work.
- `--priority`, `--detail`.

## How options are ranked

Not by percent alone. In order:

1. Fit class: fits, tight, unknown, paid fallback, exceeds. An unknown subscription option ranks
   ahead of a paid fallback, so missing evidence is requested before money is offered; a paid
   fallback is offered as the answer only when every subscription option is known to exceed. A tight fit is coverage of 0.8 or more
   at the chosen bound, or a recent pace above the sustainable pace.
2. A live preference.
3. A confirmed Fable reset can put Fable first for [hard work](#hard-work-and-a-recorded-fable-reset)
   or for [routine work with weekly history and room in both weeks](#routine-work-with-a-recorded-fable-reset).
   A tight Fable fit then ranks with the fits, unless the caller prefers another tight option.
4. For options ranked by room, the usual order is Sonnet, Opus, Fable, Haiku for routine work
   or when no difficulty is given and Opus, Fable, Sonnet, Haiku for hard work. Haiku is last
   because it is meant for simple search and formatting only. A model the order does not list
   (a Codex model) comes after the listed ones, in input order. The sentence says which order
   it applied (`for routine work`, `for hard work`), and when no
   difficulty was given it adds how to ask for hard work. With a stated estimate this step is
   skipped.
5. The sooner renewal of the longest window: headroom about to renew is the cheapest to spend.
6. Lower coverage of the binding allowance.
7. Input order (Claude before Codex, models in catalog order).

A window counts only with usable, applicable evidence: a reading younger than 90 seconds, or one
up to 30 minutes old that is [planned with](#answering-from-the-last-reading). An allowance the latest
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

### Routine work with a recorded Fable reset

With no demand estimate and no difficulty or `--difficulty routine`, Conductor normally names
Sonnet first for Claude. A confirmed, unused Fable reset can move Fable ahead when it fits
and both **planned** weekly balances have enough room. Fable use can be recovered by a Fable
reset. Sonnet and Opus use cannot. At a half share, using all 100 Fable points returns up to
50 shared points on reset.

Conductor first checks the [weekly readings since confirmation](#noticing-a-used-reset).
An empty result means no use was seen. If the check fails, Conductor keeps the usual
routine ranking and says it cannot tell whether the reset was used.

The Fable week still has a limit. Routine work can crowd out hard work before the reset.
The largest observed half-hour increase was 5.7 points, so the rule allows six Fable points
for routine work and keeps another six for hard work.

- Fable needs **12 points left**, or at most **88% used** after adding use since the reading.
- The shared week needs **at least six points left** or **12 times Fable's reported share**,
  whichever is larger. A half share needs six shared points. A three-quarter share needs nine.
- If either week has less room, the two weeks cannot be compared or the share is unknown,
  the usual order applies. A nearly full allowance can still mean waiting. The reset adds
  no room to the calculation.

An empty demand map counts as no estimate. A supplied demand entry keeps the usual routine
ranking. This preference only changes the model within Claude when the ordinary recommendation
already assigns Claude. A pin, model filter or preference still applies. For an assignment by
room, `resetStrategy.text` names the selected Claude model and explains a limiting balance.

### The `resetStrategy` block

It is in every answer that assessed the Claude account while a reset counts, whether or not the work
is hard. Without one it appears only for hard work. If the promotion history cannot be read, there is
no block and the ranking is the usual one.

| `state`                   | When                                              | What `text` says                                      |
| ------------------------- | ------------------------------------------------- | ----------------------------------------------------- |
| `prefer-fable`            | a Fable reset counts and neither week is at 95%   | Fable preference, routine limits and refund           |
| `whole-week-reset-only`   | only a whole-week reset counts, neither at 95%    | what it gives back; hard work is ranked as usual      |
| `use-reset-now`           | Fable's week is at 95% or more                    | time to use a reset, which one, what comes back       |
| `shared-week-nearly-full` | the shared week is at 95% or more                 | what a reset gives back now, without a verdict        |
| `renewal-comes-first`     | one is at 95%, but the week renews before it ends | when the week renews; keep the reset                  |
| `reset-looks-used`        | every recorded reset looks used                   | what was seen; record the use                         |
| `no-reset-recorded`       | hard work, and no reset counts                    | hard work is ranked as usual; where to record a reset |

- **`backs`** lists Fable while a Fable reset counts. Routine work also needs a successful
  check for reset use and enough room in both weeks before the reset changes the ranking.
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
A Fable reset is recorded (1, use by 2026-12-31 23:59 EST, last confirmed 2026-11-04). Give hard work to Fable instead of Opus: a reset gives back the shared points Fable uses, 15 so far. For routine work without an estimate, consider Fable only if weekly history is available and both weeks cover 12 Fable points, including 6 for hard work.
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
- The freshness horizon is the same provisional 90 seconds `capacity.assess` uses, and "current"
  keeps that meaning for `capacity.assess`, eligibility and decision telemetry. Past it this
  command plans with the reading for up to 30 minutes
  ([above](#answering-from-the-last-reading)). Past 30 minutes the window is stale and the answer
  is `needs-evidence`; the next check is immediate.
- A collection that fails and falls back to cached readings still marks the account unavailable.
  The 30 minutes apply to a reading the client reported, not to a failed read.
- The recent pace needs two distinct readings of one allowance at least 90 seconds apart.
  It uses the first and last usable readings since the latest renewal time change or drop of
  **one percentage point or more** between consecutive readings. A reset can lower the meter
  while leaving the renewal date unchanged. A smaller correction stays in the calculation.
  A negative net change or too little time since a fall leaves the pace unknown.
  The private snapshot cache keeps one row per allowance, so it cannot supply both readings. The
  command reads the bounded stored quota history of the same subscription from the local database
  (read-only, one query, the last 6 hours, at most 5000 rows) and combines it with the live row.
  Rows must have been observed and received by the assessment time and must match a live allowance;
  the newest must be at most 30 minutes old, the same limit as for a reading. A missing, failing,
  oversized or malformed history leaves the pace unknown and the answer is still served; an older
  reading is then planned with at 12 points an hour. The 90 seconds, 6 hours and 5000
  rows are provisional, not calibrated.
- While a recorded reset counts, a second read-only query fetches the weekly readings since its last
  confirmation, at most 50,000 rows (about 100 days). A missing or failed query, a malformed row
  or a result over the limit leaves `uses` null. Hard work still follows the confirmed record.
  The reset gives Fable no priority for routine work.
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
bun test --preload ./tests/setup.ts packages/domain/src/capacity/recommendation-last-reading.test.ts
bun test --preload ./tests/setup.ts packages/domain/src/capacity/planning-balance.test.ts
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
binding token. No balance or fit is changed by it. A confirmed Fable reset can change the
order for [hard work](#hard-work-and-a-recorded-fable-reset) and for
[routine work without an estimate](#routine-work-with-a-recorded-fable-reset) when the
weekly history is available and both weeks have room. See
[conductor-promotions.md](conductor-promotions.md) for recording, readback and the contract surplus
guidance must follow.

## The pace plan in force

Every answer of the local command carries a `pacePlan` block that names the
[pace plan](conductor-pace.md) in force. Its `state` is one of:

- `active` or `ended`: a plan is recorded. The block then also holds its name, strategy, the ask it
  came from, who set it and when.
- `none`: no plan is recorded for the account.
- `unavailable`: the plan record cannot be read, or the Claude account could not be assessed. The
  plans are kept per account, so with no assessed account there is none to read them for.

This holds for an answer of kind `unknown` as well, such as a pinned account that could not be
assessed. A caller the command does not serve gets no block. It is the same record the Conductor
page reads. The ranking and its wording do not change with the plan.

## Waiting for capacity

When the answer is `wait`, the first option is a Claude account, and what it waits for is the shared
week or the Fable week at a reading of 85% or more, the answer carries
`waitCommand: "minsky observability capacity wait"` and its `summary` ends with how to use it: start
the command with Bash and `run_in_background: true`, then end the turn. It uses no Claude, and its
end wakes the chat when a used reset or the weekly renewal was seen, or when that can no longer be
told. Start it at the `wait` answer, while the chat still has a turn. Its ends are listed with
[the notices](conductor-notices.md#chats-that-wait-for-capacity).
