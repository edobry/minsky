# Conductor: the pace plan and the run-out forecast

Conductor keeps the plan the account owner chose for spending the Claude week, and answers one
read: where the week stands against that plan, how fast it is being used, and when each line is
reached. The Cockpit's Conductor page, `capacity recommend` and the command line all read the same
record, so they cannot name different strategies.

It is advice. Nothing here starts, stops or pauses work, presses a reset, or asks a provider
anything. The read uses only what is already stored: the recorded plans, the
[promotion history](conductor-promotions.md) and the readings the
[background sampler](conductor-history.md#automatic-local-sampling-on-macos) saved.

## Recording a plan

```bash
minsky observability capacity pace-plan '<plan as JSON>'            # preview, writes nothing
minsky observability capacity pace-plan '<plan as JSON>' --execute  # records it
```

Over MCP the tool is `capacity_pace-plan` with the same `plan` and `execute`.

Without `--execute` the command prints the plan as it would be stored and the plan it would
replace, and writes nothing. With it, the plan is added to the history and becomes the plan in
force. A plan is never edited or deleted: a new plan replaces the one before, and the earlier one
stays readable. To go back, record the earlier plan again.

The plan is for the account signed in to Claude Code on this machine. No account is named on the
command line and none is printed.

| Field                                | Required | Meaning                                                                                       |
| ------------------------------------ | -------- | --------------------------------------------------------------------------------------------- |
| `name`                               | yes      | The name as the owner chose it, at most 80 characters                                         |
| `why`                                | yes      | One plain sentence, at most 240 characters                                                    |
| `strategy`                           | yes      | `fable-first-while-reset-unused`, `spread-evenly`, `full-speed` or `other`                    |
| `setBy`, `chosenAt`                  | yes      | Who chose it and when                                                                         |
| `source`                             | no       | Where it was set: `{ "kind": "chat" \| "ask" \| "task", "id": "…", "at": … }`                 |
| `ask`                                | no       | The ask it came from: `ask#N` or the ask's id                                                 |
| `validUntil`                         | no       | When the plan ends; after it the plan is shown as ended and sets no limit                     |
| `startsAt`, `startPercent`           | no       | Where the plan's line begins; absent, the time it was chosen                                  |
| `dailySharePoints`                   | no       | The day's share of the shared week, in points                                                 |
| `stopLinePercent`                    | no       | The shared-week level at which new work stops                                                 |
| `reservePoints`                      | no       | Points kept for the owner's own use                                                           |
| `tolerancePoints`                    | no       | How far from the line still counts as on plan; 2 when absent                                  |
| `course`                             | no       | Up to 14 days, each `{ "date": "YYYY-MM-DD", "endsAt": …, "limitPercent": … }`                |
| `targets`                            | no       | Up to 6 of `{ "level": "shared-week" \| "fable-week" \| "five-hour", "percent": …, "at": … }` |
| `resetPlannedAt`                     | no       | When the plan means to use the recorded reset                                                 |
| `priority`, `working`, `resting`     | no       | The order of the chats, and who works and who rests                                           |
| `rosterDecidedBy`, `rosterDecidedAt` | no       | Who decided that, and when                                                                    |

An instant is epoch milliseconds or an ISO time with an explicit offset. Unknown fields are
refused. A refusal names the fields and repeats none of the values.

A day in `course` ends at the time the plan states. The read does no time-zone arithmetic of its
own: "today" is the course day that covers the present moment, and with no course there is no
"today".

## The read

```bash
minsky observability capacity pace --json
```

Over MCP the tool is `capacity_pace`. The Cockpit serves the same payload at
`POST /api/conductor/pace` (body `{}`, `Content-Type: application/json`), under the same rule as the
Conductor readings: a direct local request or the verified owner over Tailscale, never cached. It
answers 200 with the read, 503 when the read cannot be put together, 403 when the request is
refused.

The payload's type is `PaceRead` in `packages/domain/src/capacity/pace-read-types.ts`. In one
payload:

- **plan**: the plan in force with its fields and where it was set, or that there is none; and
  the last few plans.
- **verdict**: on plan, ahead, behind, stopped for today, paused by the five-hour window, no plan
  or unknown, with the two numbers compared and the tolerance.
- **levels**: the shared week, the Fable week and the five-hour window, each with its level, the
  time of its reading, its age, when it renews, its pace and when it would be full.
- **today**: the day's limit, what is used and left of the share, and when the share ends.
- **course**: the line the plan itself expects, and when it reaches each line.
- **forecast**: when today's limit, the stop line and a full week are reached at the measured
  pace and under the plan, each with and without the recorded reset, and for each allowance whether
  it fills before it renews.
- **reset**: whether a reset is recorded, what it would give back now, and the moment to use it;
  and every recorded reset that still counts, each with what it would give back now.
- **roster**, **needsPrincipal**, **series** and **events**: who works and rests, the one thing
  waiting for the owner, the readings as points, and reset uses and renewals as events.

The payload carries numbers, times and state codes. It carries no sentence to show: the words
belong to the page. It holds no account, subscription or binding identifier.

### Unknown is a value

Whatever cannot be known says so, with a reason, in place of a guess: `{ "known": false,
"reason": "…" }` for a value, `{ "state": "unknown", "reason": "…" }` for a time or a block.
The payload has one `assembledAt` time; each reading keeps its own time and age.

When the stored readings cannot be read at all, the plan still comes back and every level is
unknown with `history-unavailable`. When no account is signed in, or the plan history cannot be
read, the whole read is `{ "kind": "unknown", "reason": "…" }`.

## How the pace is measured

The pace is in points of the allowance per hour, from the stored readings only. It is never typed
in.

- A level only rises inside one week. A fall is a reset or a renewal, so the readings are cut into
  stretches at every fall of a point or more and at every change of the renewal time. The pace is
  measured inside the newest stretch only. A reset in the middle of the window never gives a
  negative or an inflated pace.
- Two windows are measured: the last hour, and today (since the plan's day began; with no course,
  the last 24 hours). Each says how many readings it used and from when to when.
- A window with fewer than 3 readings in the newest stretch, or readings less than 10 minutes
  apart from first to last, or a newest reading older than 30 minutes, has no pace. It says which:
  `too-few-readings`, `span-too-short`, `readings-too-old` or `no-readings`.

Right after a reset the pace is therefore unknown for a short while, until the new stretch has
enough readings.

## How a forecast is given

Every forecast time is a range: `earliest` from the faster of the two measured paces, `latest`
from the slower. When only one pace is known the two are equal. When the slower pace would not
reach the line before the allowance renews, the range is open at the far end (`open: true`) and
`latest` is the renewal time. A forecast names its inputs: the level, the time it was read, the
paces and the lines.

Instead of a time, a forecast can say:

- `reached`: the level is already at the line.
- `renews-first`: the allowance renews before the line is reached, with the renewal time.
- `unknown`, with the reason. When the pace cannot be measured there is no time.

The renewal time is the one the stored readings carry, never a constant.

### With the recorded reset

A [recorded reset](conductor-promotions.md#fable-resets-and-hard-work) is used at the moment that
gives the most back: when Fable reaches the level at which `capacity recommend` advises it, or when
the shared week reaches the stop line, whichever comes first, and before the reset expires. The
forecast says which rule decided. After that moment the shared week falls by what the reset gives
back and goes on at the same pace.

What a reset gives back is computed from the Fable level and Fable's stored share of the shared
week, as in the promotion commands. An advertised factor is never applied to a balance.

The reset's state is the one `capacity recommend` reports: `not-yet`, `now`, `used`, `missed`
(it expired unused this week) or `none`.

## `capacity recommend`

The local recommendation names the plan in force in a `pacePlan` block: its state, name, strategy,
the ask it came from, who set it and when. The ranking and its wording do not change with the plan.

## Storage

Plans are kept in the same private local file as the promotion history
([requirements](conductor-promotions.md#storage)), in a table of their own, one row per recorded
plan. The file is readable by its owner only, and a plan is checked again every time it is read.
Reading never changes the file. No plan is stored in the shared database.

## Not handled yet

- The five-hour window is reported only when the stored readings hold it. Where the sampler stores
  weekly readings only, that level is unknown with `no-readings`, and the verdict cannot say
  "paused by the five-hour window".
- `needsPrincipal` is derived from the plan and the reset state. It does not look up open asks.
- The thresholds above (3 readings, 10 minutes, 30 minutes, a fall of 1 point, a tolerance of 2
  points) are chosen starting values, not measured ones.
