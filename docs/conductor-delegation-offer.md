# Delegation offer and adoption tracking

At the point where a supervisor is about to delegate a worker, `scripts/offer-delegation.ts` asks
the real local `capacity.recommend` path and prints a short offer: the recommended assignment, why,
a runnable command through the opt-in worker interval wrapper under the same decision id, an
override path and a safe fallback. It launches nothing, schedules nothing, spends nothing, switches
no model and messages nobody. The supervisor copies the command, or does not.

Code: `packages/domain/src/capacity/delegation-offer.ts` (pure offer, delivery plan, adoption
fold), `delegation-offer-store.ts` (private local store), `delegation-offer-flow.ts` (injected
edges), `scripts/offer-delegation.ts` (CLI). Existing commands, the command registry and global
settings are unchanged; the recommend command only gained two exports for local callers.

## One command flow

```bash
# 0. once per machine: opt in to local decision telemetry and worker intervals
bun scripts/decision-telemetry.ts --enable

# 1. offer: asks capacity.recommend, mints the decision id, prints the offer
bun scripts/offer-delegation.ts offer --supervisor sup-a --kind implementation --size m \
  --request '{"demand":{"all/300":{"low":2,"high":5},"all/10080":3}}'

# 2. acknowledge the choice (adopt or override) BEFORE launching, against the latest notice this
#    supervisor received. A run is attributed to the acknowledgments recorded by its start time;
#    one recorded afterwards does not attribute it (`started-without-acknowledgment`).
bun scripts/offer-delegation.ts ack --decision-id dec_... --supervisor sup-a --choice adopt

# 3. adopt: run the printed `adopt:` line, replacing <worker command> with the real one.
#    It is the same wrapper as scripts/run-worker-interval.ts with --decision-id filled in.
#    The worker command after `--` must itself select the offered model; the wrapper flags
#    before `--` only label the run and configure nothing.
MINSKY_WORKER_INTERVALS=1 bun scripts/run-worker-interval.ts --provider anthropic \
  --model claude-sonnet --kind implementation --size m --decision-id dec_... \
  -- claude -p --model sonnet < prompt.txt

# 4. read what happened, optionally against a manual baseline you supply
bun scripts/offer-delegation.ts status --decision-id dec_... \
  --manual-handoffs 5 --manual-request-to-start-minutes 25
```

Retry a decision with `--decision-id dec_...` as an offer flag (not inside `--request`). A
`decisionId` inside `--request` that differs from the flag is refused as `conflicting-decision-id`,
and a malformed id is refused; neither is ignored.

The `override:` line is the same wrapper with `<provider>` and `<model>` left for the supervisor to
fill, still carrying the decision id so the outcome joins. A pinned request (`"pin"` in
`--request`) is never swapped, in any state: an assignment offers `adopt` only, and an unavailable,
waiting or unassessed pinned answer offers no launch and no choice. Its fallback says to ask again
later or start a new decision with a different pin.

## What is offered, and when it is quiet

- `assign` prints the adopt and override paths. `wait`, `needs-evidence`, `none` and an unavailable
  answer print no launch path, only the reason and what to do next.
- Kind and size are the caller's labels. Unstated ones stay as `<kind>` and `<size>`; nothing is
  guessed. A model label the worker ledger would reject disables the launch path and says so.
- Each notice stores the choices it offered (`adopt`, `override`, or none). An acknowledgment for a
  choice that was not offered, or from a supervisor never told, is refused (`choice-not-offered`,
  `no-delivered-notice-for-this-supervisor`) and nothing is recorded.
- Output appears only when the command is run. Repeating an offer for the same decision to the
  same supervisor, with the same constraints, prints one line saying it is unchanged. Evidence
  timestamps alone do not change a notice; the recommendation, account, model, reason codes,
  binding allowance, next-check reason, kind, size, pin, demand, other request constraints and the
  headroom/projected figures (5-point buckets) do. Pin, demand and request are stored only as 8-hex
  digests. Concise and detailed answers to the same question are one notice.
- The history check and the delivery append run in one store transaction, so two simultaneous
  offers to one supervisor deliver once.
- A retry that carries the decision id and finds those facts changed prints
  `changed since last notice:` with the field names, before any launch path. A supervisor who was
  never told sees the difference against the latest notice anyone received for the decision.

## Stages and what each one means

`status` folds recorded evidence only. Each stage is a separate fact:

| Stage         | Evidence                                                             |
| ------------- | -------------------------------------------------------------------- |
| requested     | the recommendation record under the decision id (decision telemetry) |
| delivered     | an offer event per supervisor (this store)                           |
| acknowledged  | an adopt or override event, tied to the notice it answered           |
| launch failed | a worker interval with status `spawn-failed`                         |
| started       | a worker interval that really started                                |
| completed     | a finished interval, with how many exited zero                       |

A missing record is reported as `unobserved` or null, never as "did not happen". Flags name
inconsistencies instead of resolving them: `capture-not-confirmed` (a notice was delivered but no
recommendation record exists: the write is still pending, failed or refused),
`started-without-acknowledgment`, `ambiguous-acknowledgment`, `adopted-model-differs`,
`acknowledgment-predates-changed-notice`, `inconsistent-interval-record`, `multiple-intervals`,
`start-precedes-request` (timing left null, never clamped).

Currency is per supervisor and judged at each run's start, by event time rather than log order. An
acknowledgment answers a supervisor's latest notice only if it carries that notice's key and was
given at or after that delivery. One given before a changed notice, or before the same notice was
delivered again (A, B, A), does not attribute a later run: that run is
`started-without-acknowledgment` until the latest notice is acknowledged. The status stage and the
stale-acknowledgment flag use the same rule. Equally-timed deliveries with different keys refuse
an acknowledgment (`ambiguous-latest-notice`) and are never suppressed as identical. A run is tied to the
answering acknowledgments latest at its start, and is flagged `ambiguous-acknowledgment` when
supervisors chose differently, adopted different assignments (the interval carries no supervisor, so
whose choice it followed is unknowable), one supervisor's earlier answer was superseded while
others' stand, or equally-timed events disagree. An interval whose folded record contradicts itself
(for example spawn-failed plus a finish) is counted under `unconfirmedRuns`, not as a start.

`timing` separates declared waits from unobserved gaps: the time from request to first start, the
union of closed declared waits inside it, the remainder as unobserved, and a count of waits still
open. Declare waits with `bun scripts/decision-telemetry.ts wait begin|end|abandon`.

## Trust and privacy

- Only a local caller is served. A remote or HTTP-serving caller gets no balance, no decision id
  and no write; the offer says to run `bun scripts/offer-delegation.ts offer` on the machine with
  the signed-in clients.
- The `surplus`, `claim`, `release` and `surplus-preview` commands read no provider or client
  file. They assess only the input passed to them, against this machine's claim history.
- Delivery and acknowledgment are recorded only when decision telemetry is opted in. With it off
  the offer still prints, is marked untracked, has no `--decision-id`, and nothing is written.
- Offer events hold the opaque decision id, a supervisor label (`[A-Za-z0-9_.:-]{1,32}`), a 16-hex notice
  key, an enum choice and enum facts. No prompt, command line, path, free text or account
  identifier is stored. The file is `delegation-offers.sqlite` in the private capacity state
  directory, separate from the telemetry and worker-interval files, and bounded (past 20,000
  events an append is refused, never pruned). The store validates every event against closed values
  (enums, bounded labels, buckets, digests) and refuses anything else; unreadable rows are counted.
- Surplus advice and claims are a second table in the same file, under the same opt-in and with its
  own limit of 20,000 events. They hold the supervisor label, 16-hex digests of the job id and of
  the advice, the advice status, times and expiries, and for a claim its claim id and, per pool,
  the pool label given in the input (`[A-Za-z0-9_.:-]{1,32}`) and the percent reserved. The job id,
  plan, demand figures and the rest of the input are not stored.
- Storage failures print a fixed `delivery not recorded: <reason>` line and never change the offer.

## Evidence limits

- A start is a wrapper-recorded interval. Work launched without the wrapper, on another machine, or
  interactively is invisible, so `started` can undercount. Exclusivity is never inferred; see
  `conductor-handoff.md` for attestation.
- `adopted-model-differs` compares the recorded provider and model label with the offered one.
  It does not read the worker's own configuration.
- The manual comparison uses figures the caller supplies. `supervisorActions` counts recorded
  deliveries, acknowledgments and launch attempts; a missing time leaves its figure null.
- An acknowledgment is the supervisor's statement, not proof the worker ran under that choice.

## Pre-renewal surplus advice

When included capacity would otherwise lapse at renewal, the same script can say whether ONE
supervisor should pull one authorized, discretionary job forward onto a stronger model. It is
advice to that supervisor only: it schedules nothing, messages nobody, resets nothing, never
assumes overage or a paid plan, and never touches a pinned evaluation.

Code: `packages/domain/src/capacity/surplus-opportunity.ts` (pure rule, claims, delivery),
`surplus-claim-store.ts` (its own table in the same private `delegation-offers.sqlite`, same
opt-in and same immediate transaction), `surplus-opportunity-flow.ts` (injected edges).

### Input

Everything is explicit, bounded and labelled with its provenance; nothing is read from a provider
by this step. Pass it as `--surplus '<json>'` or `--surplus-file <path>`:

```json
{
  "pools": [
    {
      "id": "shared",
      "models": ["*"],
      "plan": "max",
      "source": "provider",
      "usedPercent": 79,
      "capturedAt": 1797920880000,
      "validForMinutes": 15,
      "renewsAt": 1797922800000
    },
    {
      "id": "fable",
      "models": ["fable"],
      "plan": "max",
      "source": "provider",
      "usedPercent": 99,
      "capturedAt": 1797920880000,
      "validForMinutes": 15,
      "renewsAt": 1797922800000
    }
  ],
  "demand": {
    "shared": {
      "ordinaryHigh": 5,
      "interactiveHigh": 4,
      "unreflectedCommitments": 2,
      "uncertainty": 3,
      "provenance": "operator-stated"
    }
  },
  "job": {
    "id": "review-5693",
    "authorized": true,
    "discretionary": true,
    "pinned": false,
    "userPriority": false,
    "alreadyCommitted": false,
    "currentModel": "sonnet",
    "suggestedModel": "opus",
    "strongerBenefit": "yes",
    "incremental": { "shared": { "low": 2, "high": 4 } }
  }
}
```

- `usedPercent` is the provider-reported effective utilization, used as-is. Only `source:
"provider"` readings supply capacity. A `promotion` (`status`, optional `endsAt`) carries no
  factor: it never adds capacity, and its end only shortens how long advice is valid. Any extra
  key (a multiplier, a grant) is refused as `bad-surplus-input`.
- `validForMinutes` is at most 60 and states how long that reading may back advice.
- Demand is the high-end figure through renewal, per pool, in percent of that pool: ordinary use,
  interactive use, committed work the meter does not yet show, and uncertainty. A `null` (or a
  pool with no entry) is unknown, never zero.
- `incremental` is the job's extra use on the suggested model for every pool that model draws on
  (`*` pools plus pools naming it). A missing pool abstains.

### Rule

Surplus per pool = `100 - usedPercent - reserved - ordinaryHigh - interactiveHigh -
unreflectedCommitments - uncertainty`, where `reserved` is other supervisors' unreleased claims
that are live, or that expired after the pool's reading was captured. The job
fits a pool when surplus is at least its incremental high. Answers:

| Status        | When                                                                                   |
| ------------- | -------------------------------------------------------------------------------------- |
| `suggest`     | the job is eligible, evidence is fresh, and it fits every applicable pool              |
| `conditional` | a demand component is unknown; names the largest total it may reach for the job to fit |
| `abstain`     | any reason below                                                                       |

Abstention reasons: `no-job`, `not-authorized`, `not-discretionary`, `pinned`, `user-priority`,
`already-committed`, `no-stronger-benefit`, `benefit-unknown`, `same-model`, `no-applicable-pool`,
`unlisted-pool` (`incremental` names a draw on a pool that is not in `pools` for the suggested
model),
`evidence-unverified`, `evidence-stale`, `post-renewal`, `incremental-unknown`,
`insufficient-surplus`, `surplus-claimed`, `job-claimed-elsewhere` (another supervisor holds a live
claim on this job), `claim-history-unreadable` (some claim rows could not be read, so other
reservations are unknown).

Comparisons use full precision; figures are only rounded for display, and then toward less
headroom. A promotion that has already ended makes a reading captured before its end stale.

Every answer names its audience (the one supervisor), the recommendation, the per-pool rationale,
and for a non-abstention a `recheck` time and a `hard expiry`: the earliest of the reading's
validity, the renewal and any promotion end. The recheck is halfway to it.

Delivery suppresses advice only when every actionable figure (remaining, reserved, surplus,
conditional bound, incremental need, plan, renewal, promotion end, reasons) is unchanged and the
hard expiry is no earlier than the one already told. A fresher reading of the same facts is
suppressed until the told expiry passes, and a suggestion withdrawn for lack of a job is delivered
again when the job returns; a shorter validity or any changed bound is delivered. Advice with no job withdraws any
suggestion the supervisor still holds. With `offer --surplus`, the whole surplus input is
validated before the offer records anything.

### Commands

```bash
# read-only: assess against recorded claims; records nothing
bun scripts/offer-delegation.ts surplus-preview --supervisor sup-a --surplus-file surplus.json

# advice, deduplicated per supervisor and job: identical advice prints one "unchanged" line;
# a suggestion that no longer holds (renewal, new load, plan change, expired evidence) prints
# "withdrawn:" with the reasons
bun scripts/offer-delegation.ts surplus --supervisor sup-a --surplus-file surplus.json

# the same advice appended to an offer or a retry
bun scripts/offer-delegation.ts offer --supervisor sup-a --kind review --size s \
  --decision-id dec_... --surplus-file surplus.json

# before launching: re-check and reserve in one transaction
bun scripts/offer-delegation.ts claim --supervisor sup-a --surplus-file surplus.json

# give it back if unused
bun scripts/offer-delegation.ts release --supervisor sup-a --claim-id clm_...
```

### How two supervisors avoid spending the same surplus

A claim re-runs the rule against the claims already recorded and records the job's incremental
high per pool, inside the same immediate write transaction the offer store uses. A second
supervisor's assessment then sees that share as `reservedBySuggestions`, reported separately from
`committedUnreflected` (actual remaining committed work), and abstains with `surplus-claimed` if
the rest no longer fits; its claim is refused as `not-claimable`. A job already claimed by anyone
is refused as `job-already-claimed`. A claim expires at the advice's hard expiry and is never
extended: after it, recheck with fresh evidence and claim again. An expired claim that was not
released still counts against a reading captured before it expired, since that reading cannot show
what the work spent. Only the newest unreleased claim per job and supervisor counts, so claiming a
job again does not reserve it twice. Only its claimer can release a claim, expired or not.
With telemetry off no claim is made, since exclusivity could not be recorded. If any stored row
cannot be read, claims are refused (`claim-history-unreadable`) and advice abstains, because the
unreadable row may be a live reservation.

Limits: claims are local to this machine's state directory. A supervisor on another machine, or
one who launches without claiming, is not seen. A claim is a statement of intent, not proof the
work ran.

### Replay: 79% shared, 99% Fable, renewing together at 02:00 EST

With the input above at 01:30 EST: the shared pool has 21% remaining and 14% high-end demand, so
7% surplus. The discretionary review needs up to 4%, so `suggest` Opus, hard expiry 15 minutes
after capture. A pinned benchmark abstains `pinned`. A Fable suggestion abstains
`insufficient-surplus` (1% remaining in the Fable pool). After supervisor A claims, supervisor B's
other review sees 4% reserved and 3% left, abstains `surplus-claimed`, and B's claim is refused.
Stale evidence, the renewal passing, an already-committed job, user priority and no job each
abstain.

## Verification

```bash
bun test --preload ./tests/setup.ts packages/domain/src/capacity/delegation-offer.test.ts
bun test --preload ./tests/setup.ts packages/domain/src/capacity/surplus-opportunity.test.ts
bun test --preload ./tests/setup.ts src/adapters/shared/commands/capacity-delegation-offer.test.ts
```

The first file replays synthetic traces with injected time: fixed pins, identical notices
suppressed, changed constraints before retry, two supervisors, a failed launch apart from an
acknowledgment, absent and inconsistent records, and the manual comparison. The second covers the
surplus rule, claims and delivery, also with injected time. The third drives the real
`capacity.recommend` path, the real flows, stores, script and wrapper with every edge injected.
Nothing reads a client file, a provider or the user's state directory; the one file a test reads
is a surplus input it writes to a temporary folder.
