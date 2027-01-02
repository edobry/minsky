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

Over standalone stdio MCP the tool is `capacity_pace-plan` with the same `plan` and `execute`.
The personal daemon's capacity read permission does not authorize this operation.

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

## Area priorities

Open **Conductor → Area priorities** below the Claude forecast. If the shell shows all projects,
choose one in the panel. **Set order** or **Edit order** opens a draft. Add areas, move them with
the arrow buttons, remove one or clear the list. The buttons also work with Tab and Enter.
**Undo** steps back through the draft. **Review changes** shows what the new order would mean.
Only **Save order** changes the stored preference. If another tab saved first, compare your
draft with the new order before replacing it.

The current order belongs to the project on this host. The private SQLite file that stores pace
plans keeps one row per project and no edit history. The project ID and a change counter guard
against stale writes. The private `POST /api/conductor/area-priorities` endpoint accepts a local,
authenticated browser or the [configured owner](configuration-guide.md). The editor uses
`read` and `save` for a flat list. Earlier `priority` notes appear separately when available.
A provider plan change or a supervisor transfer leaves the project ranking intact.

The handover register supplies area keys. The editor counts Minsky tasks marked ready, in
progress or blocked in this project. One `area:<key>` tag assigns the task for counting.
Topic tags grant no membership or authority. Missing, unrecognized and conflicting tags appear
as gaps. An in-progress task can have zero or several workers. A missing register or unreadable
task source leaves the saved order intact and counts unavailable.

### Tied priorities and chat preferences

Use the same endpoint with a single project slug in `project` and one of these `action` values.

| Action           | Request and result                                                                                                                                      |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read-policy`    | Read `saved` (state, revision token and policy) and `effective` (current ranks, unresolved labels and chat checks).                                     |
| `preview-policy` | Send `expected` equal to `saved.token` and a complete `policy`. The reply adds `preview` without writing.                                               |
| `save-policy`    | Send the same fields to replace that revision. Read the returned `saved` and `effective` again because the appointment or provider evidence can change. |

Start from `saved.policy`. Keep `version` at 2 and `projectId` unchanged. Each entry in `groups`
holds peer keys in `areas` and unverified labels in `unresolved`. Groups are ordered. Other
registered areas stay equal unless explicitly listed in `excluded`. A matching label alone
does not rank a registered key. An old flat order reads as one key per group.

Each `chats` entry specifies `area`, `app`, `conversation` and `binding`. A `holder` binding needs
`since`, `tenure` and `revision`. A `direct` binding needs its assignment `reference`. Set a
positive `weight`, an `exemption` or both. Weights 100 and 50 divide one area's ordinary share
in a two-to-one ratio. An exemption needs `scope`, `evidence`, `effect` set to
`exempt-from-pacing`, `startsAt` in UTC milliseconds and a `review`. The review's `kind` is
`until-superseded` or `period`. A period also needs `pool`, `plan`, `period`, `revision` and
`expiresAt` in UTC milliseconds. The service must independently verify new chat preferences.
The register alone cannot do this. Exempt work still uses provider capacity.

On `409 conflict`, reread and compare before trying again. A saved tie, unresolved label,
exclusion or chat preference makes the flat editor return `409 grouped-policy`. Use
`read-policy` to inspect it. To restore flat editing, deliberately save only single-key
groups with empty `unresolved`, `excluded` and `chats` arrays. This removes those preferences.
To clear the ranking as well, save empty `groups`. An unreadable preference returns
`503 unavailable`. Avoid replacing it with an empty draft.

### Comparing possible starts

**Compare schedules** uses the displayed order, including unsaved changes. Use **Edit
assumptions** to set hypothetical requests, job lengths, existing work, model groups and
eligibility. The comparison covers one hour. It assumes no replenishment within that hour.
The two Antigravity groups, Gemini and Other, each need room in both windows. Supply estimated
additional starts rather than percentages. A stale reading makes that group ineligible.
A simulated start consumes a place and both allowances for the chosen group.

To pin an area's requests to a model, enter its name next to the group. In the allowances below,
clear **reading missing or stale** for that model and enter its remaining starts for each window.
If only one model window has a separate cap, use the group value for the other window. A pin waits
while its limits are unknown. Starting it consumes both the model and group allowances. Areas
using the same model name within a group share that limit, ignoring case and surrounding spaces.
Model names are scenario inputs. Conductor never substitutes another model.

Strict rank considers the highest eligible area first. Equal time chooses the least worker time
already served or committed. Weighted time divides that total by the area's explicit weight.
All weights start at one. Rank breaks ties. When an area is waiting, another can take its
opening and finish. The original area competes again at the next opening. Existing workers
finish even when starts are on hold. The bars count only time within the hour, while allocation
charges the whole reservation immediately. For an area with work already in progress, each
comparison separates minutes on its existing worker from minutes assigned to new starts.

Open **Supervisor brief** and copy the assumptions and recommendations to the supervisor
conversation to share exactly this comparison. Only the order persists. The preview observes
no live worker queue. It cannot see or control manual starts, external agents or background
services. Supervisors must check actual capacity, holds, dependencies, model restrictions and
machine load before starting work.

Before testing live scheduling, compare the same eligible requests including refusals, count
commitments only once, and measure wait by area, completions through review and unused
allowance. Decide how unassigned work and long waits should be treated. A live allocator would
also need to coordinate simultaneous requests for the last place.

## The read

```bash
minsky observability capacity pace --json
```

Use `capacity_pace` over standalone stdio MCP or the authenticated personal MCP daemon.
It reads the provider signed in on the Mac. The Cockpit serves the native fields at
`POST /api/conductor/pace` (body `{}`, `Content-Type: application/json`), under the same rule as the
Conductor readings: a direct local request or the verified owner over Tailscale, never cached. It
answers 200 with the read, 503 when the read cannot be put together, 403 when the request is
refused.

The payload's type is `PaceRead` in `packages/domain/src/capacity/pace-read-types.ts`. In one
payload:

- **plan**: the plan in force with its fields and where it was set, or that there is none; and
  the last few plans.
- **verdict** compares usage with the plan when it supplies a target. It can also report a
  stop, a five-hour pause, no plan or an unknown comparison. A current plan may name who works or rests, or protect a reserve with a
  matching stop line. When it has no daily share, course or shared-week target, the verdict is
  `no-pace-target` with the measured `usedPercent`. For example, five points reserved and a stop
  at 95% protect those points even without a roster. This says nothing about worker activity or
  hours left. Missing or old readings and binding limits still take priority.
- **levels**: the shared week, the Fable week and the five-hour window, each with its level, the
  time of its reading, its age, when it renews, its pace and when it would be full.
- **today**: the day's limit and share, what was used since the day began (`usedPoints`: the rises
  of the shared week; a fall is left out), the room left up to the limit (`leftPoints`: the limit
  less the level now) and when the limit is reached. `leftPoints` is what can still be used before
  work stops for the day. It is not the share less what was used: the two differ after a used reset,
  or when the day began above the limit of the day before.

  `startsAt` is the one instant the day is counted from: `usedPoints`, `sharePoints` and the pace
  of today all begin there. It is the end of the course day before, and for the first day 24 hours
  before its own end. When the plan began inside the day (its `startsAt`, else `chosenAt`), it is
  the plan's start instead: what was used before the plan began, a used reset included, is not
  counted, and without a daily share the share is the rise from the plan's start level to the
  day's limit. A plan whose start is still ahead leaves the day as the course states it.

- **course**: the line the plan itself expects, and when it reaches each line.
- **forecast**: when today's limit, the stop line and a full week are reached at the measured
  pace and under the plan, each with and without the recorded reset, and for each allowance whether
  it fills before it renews.
- **reset**: whether a reset is recorded, how many uses are left, what it would give back now, and
  the moment to use it; and every recorded reset that still counts, each with what is left of it and
  what it would give back now.
- **roster** and **needsPrincipal**: who works and rests, and the one thing waiting for the owner.
- **series**: the readings as points. Each weekly level from the first reading of its week; the
  five-hour window over the last six hours, across its renewals.
- **events**: what happened inside the series, oldest first. A `renewal` for each level, at the
  first reading after it, and a `reset-use` for each fall since the shared week began that was not a
  renewal. The events are a history: a use stays in them when the reset's record is confirmed
  again, runs out or is withdrawn. `capacity recommend` names a use only until it is recorded, so
  the two can differ, and the count in `reset.left` follows the recommendation.

  Each `reset-use` says whether a recorded reset matches it (`attributed`): one of its kind that
  existed by then, had not run out and had not been withdrawn before the fall, whatever became of
  its record since. With none it is `false`, and the fall is an event all the same. `clears` is the
  kind of reset, read from where the shared week ended, else from the record. It is unknown with
  `kind-unknown` when the fall fits both kinds (Fable did nearly all the work, or its share of the
  shared week is unknown) and no record says which; `expectedPointsBack` is then unknown as well.

The payload carries numbers, times and state codes. It carries no sentence to show: the words
belong to the page. It holds no account, subscription or binding identifier.

### Combined pace on the private read

The default `liveFleetHost()` has no protected workload reader. Even with current Claude and
Codex readings it returns native comparisons alone. The server needs a trusted
`readWork(projectId, asOf)` that ties the queue, reservation journal, effective setting and
exemption evidence to the same project, revision and time. The independent provider list must
match the workload. A missing contributor leaves a subtotal unless the host verifies that the
provider is outside this mix. An occupied slot or an already assigned job cannot fill a new
placement. If there is no running or eligible work, the feasible rate can be zero even when
provider capacity remains.

Connecting the reader enables a private comparison. Only the scheduler can authorize a start
after it rechecks the current assignment, reservations and allowance.

When the service can identify a workload, the private HTTP response can also include
`fleetPace` version 1. Its `asOf` matches `assembledAt`. The `mixId` identifies the same mix of
accepted jobs throughout. A percentage point on one account may buy a different amount of work
on another. The service estimates jobs per hour for that mix before combining provider rates.

Each interval in `history` and `outlook` includes its start and excludes its end. Times are UTC
milliseconds. Each supported rate includes a central value, bounds, a basis, an observation time
and a validity limit. An unknown rate is null with a reason.

- `availableRate` combines independent provider capacity under any shared limits. Those limits
  have their own observation and expiry, even when the queue is empty. Each provider keeps its
  reserves, renewal times and observations. A renewal time alone supplies no new balance.
- `feasibleCeiling` accounts for eligible demand, machine capacity, commitments and exempt work.
  A flexible job can use only one share of capacity across its eligible providers. A reservation
  reduces the capacity available for new work. Running work needs an occupied machine and funding
  for the same job on the same provider in every applicable window. It contributes at most the
  smallest remaining rate those windows fund. Exempt work draws from the allowance first,
  including any part of a reservation already in the exempt forecast. When the remaining allowance
  covers only some claims and their shares are unknown, the ceiling stays unknown.
  The service keeps job identities private.
- `effectivePace` requires an applied setting and dated evidence for any exceptions. On a private
  503 the evidence must be independent of Claude. A proposed plan alone leaves it unknown.
- `observedRate` uses measured history. It is always null in the outlook.

If a provider lacks a conversion, `coverage.knownSubtotal` reports only the supported part.
Shared limits still apply to the known providers in each group. Both combined capacity figures
stay null. Each source keeps its dated periods where available.
`firstConstraint` names a provider and the limit that first reduces its available rate.
Overlapping estimates alone cannot establish when that reduction took place.
`firstUncoveredAt` marks the start of a sustained shortfall after eligible substitutions.
For example, an applied rate of 6 jobs per hour can survive a fall from 8 to 7. A later fall to
4 leaves 2 jobs per hour uncovered. A null event alone gives no assurance about future supply.

The service omits `fleetPace` when it cannot identify a mix. Failure of the optional calculation
leaves the native response intact. A private 503 for `not-signed-in` or `store-unavailable`
can include independent evidence. It keeps the original reason and includes no Claude readings.
Neither the assignment details nor account identifiers appear in the projection. This read
does not start work or change the pace.

### Unknown is a value

Whatever cannot be known says so, with a reason, in place of a guess: `{ "known": false,
"reason": "…" }` for a value, `{ "state": "unknown", "reason": "…" }` for a time or a block.
The payload has one `assembledAt` time; each reading keeps its own time and age.

Five reasons say that a thing does not apply, which is an answer and not a gap in what is known:
`not-in-plan`, `every-level-renews-first`, `no-reset-left`, `no-use-seen` and `record-withdrawn`.
They are the constants of `DOES_NOT_APPLY` in `packages/domain/src/capacity/pace-read-types.ts`.
The read emits them from there and the page's own list is typed by them, so the page writes no
"unknown" for them and a code the read does not send cannot be listed on the page.

When the stored readings cannot be read at all, the plan still comes back and every level is
unknown with `history-unavailable`. A recorded reset is then still named, but how many of its uses
are left, and when it was last used, are unknown with `readings-unknown`: a use shows only as a
fall in the readings, so without them the recorded count is not repeated as if it were checked.
When no account is signed in, or the plan history cannot be read, the whole read is
`{ "kind": "unknown", "reason": "…" }`.

### Values the page takes as they are

The page works none of these out; each is in the read.

- `plan.pacePerHourNow`: the plan's pace now, in points of the shared week per hour: what the plan
  means to use over the stretch of its line that holds now. That is the rise of the line there,
  and 0 from the line's last point on. A plan with a daily share and no line: that share over 24
  hours. It is never negative. Two stretches are not read off the line alone:

  - The stretch that holds the planned reset. The limits after that moment include what the reset
    gives back, so the line rises by less than the plan uses, or falls. The pace is the plan's
    daily share over 24 hours when it states one. Otherwise it is the rise with what the reset
    gives back added, by the Fable level the plan names for that moment, as the plan's forecast
    without the reset takes it. Unknown with `plan-names-no-fable-level-for-the-reset` or
    `fable-share-unknown` when that is not known.
  - A stretch that falls where no reset is planned: the daily share over 24 hours, else unknown
    with `plan-line-falls`.

  Also unknown with `plan-not-begun` before the plan's start (whether or not it has a line),
  `plan-states-no-start-level` when the plan has begun and its line starts only at its first
  stated point, `plan-ended`, or `not-in-plan` when the plan states neither a line nor a daily
  share.

- `verdict.code`, on a verdict of `unknown`: `reading-old` when the shared week's newest reading
  is older than a pace is measured from (30 minutes; the reason is then `readings-too-old`),
  `no-reading` when the shared week could not be read, `no-expected-level` when the plan gives no
  level to compare with now. From a reading that old the read gives no verdict. A full 5-hour
  window is still a pause then: a window that is read has not renewed, and a full one stays full
  until it does. With no plan in force the verdict is `no-plan` whatever the age of the reading.
- `needsPrincipal.askLink`: the web address of the ask, from the configured link origin
  (`mcp.entityLinks`). Unknown with `no-ask`, with `needs-the-ask-uuid` when the plan names its ask
  by a short id, which is only a label, or with `no-link-configured`. The page links this address.
  When the read gives none and names the ask by its uuid, the page links the ask's page in its own
  Cockpit by a path, with no host in it. It makes no address from a short id.
- `reset.lostIfUsedNow`: what using the reset now gives up, as `fablePoints` and `sharedPoints`:
  the part of each allowance it clears that is not yet used. A Fable reset clears Fable's week,
  and its unused part counts in shared points by `sharedPointsPerFablePoint`. A whole-week reset
  clears the shared week as well, so its `sharedPoints` are 100 less the shared week's level.
  Unknown with `no-reset-left`, `reset-expired`, `record-withdrawn` or `levels-or-share-unknown`.
- `levels[].emptyAtForecast`: which forecast a level's `emptyAt` belongs to. It is always
  `without-reset`: a level runs out at its own measured pace with no reset used, and for the
  shared week `emptyAt` equals `forecast.measured.withoutReset.empty`.

A renewal time for a level whose state is `unknown` has no field of its own:
`forecast.allowances[].renewsAt` holds each level's renewal time, or the level's own reason. A
level's renewal time is known only from a reading of that level, so it is unknown exactly when the
level is.

Not in the read: an address for the Conductor chat. Nothing configured names that chat, and its id
changes whenever the chat is replaced.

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

A measured time has an `earliest` and a `latest` bound. These reflect both the measured paces
and any change in consumption when a confirmed offer ends. If some cases reach a line before
renewal and others do not, `open` is true and `latest` is the renewal time. The inputs include the
level, the time it was read, the paces and the lines.

### When an offer ends

The scheduled comparison checks the same account's recorded terms even between weekly
queries. It compares the current price of each observed Claude allowance with the last price
for that account and period. The comparison includes which models and subscription apps
qualify. Changing only their order has no effect. A change in coverage or expiry produces one private
planning review for all affected levels. The review uses the measured forecast and the
operator's existing stop line. If a deferred query leaves too few readings to project a
time, the review records that uncertainty. The next query keeps its original due time.

The first reading sets a baseline. Restarting the job or repeating the same input cannot
issue a second review. A change of owner or renewal starts a new comparison. Renewal times
for one week may differ by up to a minute and still count as the same period. A missing
reading preserves the comparison key only. An unreadable promotion history also keeps the
last known terms and files no review. The next successful read of those same terms is
silent. If that successful read is the first comparison, it sets the baseline. A review
grants no work and sends no message.

`forecastOfferBasis` reports whether Conductor could read the signed-in account’s promotion
history. An empty history permits the ordinary forecast. An unreadable history leaves the measured
projection unknown with reason `promotions-unreadable`. The reported level, measured rates and
operator’s own targets remain visible.

`forecastOffers` lists the affected levels, expiry (`endsAt`), factor bounds and any uncertainty.
When peak exceptions are known to be absent, a rate measured entirely inside an offer
that lasts through renewal needs no adjustment
(`measured-pace`). For a `proven-discount`, Conductor works out how much of the measurement
fell under the discount and applies it only for the covered part of the forecast. Adjacent offers
each apply over their own interval. Overlapping terms that cannot be reconciled leave the affected
projection unknown.

If peak exceptions exist or the account has no evidence about them, a peak hour can cost
more than the next off-peak hour even before the offer ends. Without their schedule,
the affected projection is unknown (`peak-rate-unavailable`). Measured use stays visible.

For a `conditional-range` without peak exceptions, the maximum is one possible outcome. For example,
at 85% used, a 95% stop and one point per hour measured during a discount with four hours left,
a proven 2× factor gives four hours at one point per hour and three hours at two. An offer of
up to 2× gives a range of seven to ten hours if renewal comes later. Neither case changes the
85% reading. See the [Claude example](conductor-promotions.md#worked-example-the-21-december-2026-claude-ultra-offer).

Instead of a time, a forecast can say:

- `reached`: the level is already at the line.
- `renews-first`: the allowance renews before the line is reached, with the renewal time.
- `unknown`, with the reason. When the pace cannot be measured there is no time.

The renewal time is the one the stored readings carry, never a constant.

### With the recorded reset

A [recorded reset](conductor-promotions.md#fable-resets-and-hard-work) has a recommended moment:
when Fable reaches the level at which `capacity recommend` advises a reset (95), or when the shared
week reaches the plan's stop line, whichever comes first, and before the reset expires. Where the
plan states no stop line, or one above 95, the shared week's line is 95 as well. The forecast says
which rule decided (`rule`) and the level it names (`ruleLevelPercent`).

A reset that is still valid after the renewal is kept, as `capacity recommend` keeps it, while the
level that would call for it does not fill before the week renews: the moment is then
`renews-first`. A stop line the plan states under 95 is the exception. It stops new work whether or
not the week would fill, so reaching it calls for the reset, also while the reset is kept at 95.

Where an offer changes the forecast, compare the current measured cases with renewal
for both spending and keeping a reset. At 95% used, one discounted hour at one point per
hour and one ordinary hour at two points per hour leave two points at renewal. A grant
valid beyond renewal can wait even if an earlier six-hour average suggested using it.
The forecast calls for use now only when the cases agree or the plan's lower stop is reached.

Until the reset is used, the shared week runs as it does without one. A line it crosses before
that moment is reached at that crossing, and a line it is already past is `reached`. At the moment
itself the shared week falls by what the reset gives back and goes on at the same pace, so a line
above that level is reached later than without the reset.

What a reset gives back is computed from the Fable level and Fable's stored share of the shared
week, as in the promotion commands. An advertised factor is never applied to a balance.

### The reset's state

`reset.state` is `not-yet`, `now`, `used`, `missed` or `none`.

- `used` is judged as `capacity recommend` judges it: by a fall in the stored readings since the
  reset was confirmed, also when that confirmation lies before this week.
- A reset that ran out this week is `used` when such a fall was seen before it ran out, and
  `missed` when none was. The fall counts when the reading before it was taken before the reset
  ran out. `missed` with `lastUsedAt` unknown for `readings-unknown` means the readings since the
  confirmation could not be read, so a use cannot be ruled out. `needsPrincipal` names a used reset
  only while a recorded reset still counts: for one that has run out there is no record left to
  correct. While the shared week cannot be read, "this week" is the last seven days.
- A reset whose record was withdrawn is `used` as well, when this week's readings show a fall that
  is attributed to it. `lastUsedAt` is the last such fall, `left` is 0 and `recorded` is empty.
  `validUntil`, `givesBackNow` and `sharedPercentAfter` are unknown with `record-withdrawn`, which
  is how this case is told from a reset that ran out (`reset-expired`, with its expiry in
  `validUntil`). The withdrawn record's expiry is not repeated: a date still ahead beside "none
  left" would contradict it. `confirmedAt` is when the record was last confirmed, or unknown with
  `never-confirmed`. `needsPrincipal` does not name it. With no such fall seen this week, or with
  the week's readings unread, the state is `none` with `no-reset-recorded`, as before a reset was
  ever recorded. When one reset ran out this week and another had its record withdrawn after a
  use, the one that came to its end last is reported: the later of the use and of the running out.
- The reset state is `now` exactly when `reset.moment.when` is `reached`. Only then does
  `needsPrincipal` name a reset to use. A stop set below 95 still takes precedence.
- In ordinary conditions, the renewal comparison uses the same recent pace as
  `capacity recommend`, measured over the last six hours from two readings at least 90 seconds
  apart. The newest must be no older than 30 minutes. The read uses stored observations and the
  recommendation takes a new one, so their observation times may differ.
- If an offer changes consumption before renewal, the forecast checks that comparison again.
  A change in cost can make the allowance fill before renewal even when a constant pace would
  leave room. If a possible discount changes whether a line is reached before or after a reset,
  the affected time can be `unknown` with reason `offer-effect-unproven`. These projections
  neither grant a reset nor use one.

The readings since a reset's confirmation can reach back before this week. The Cockpit server
keeps that earlier part in memory between requests and asks the database only for what has been
added, and for the whole of it again every 30 minutes. The commands read it whole each time.

## `capacity recommend`

Every answer of a local recommendation carries a `pacePlan` block. For a plan that is `active` or
`ended` it holds the name, strategy, the ask it came from, who set it and when. It is `none` when
no plan is recorded, and `unavailable` when the plan record cannot be read or the Claude account
could not be assessed: the plans are kept per account. The ranking and its wording do not change
with the plan.

## Storage

Plans are kept in the same private local file as the promotion history
([requirements](conductor-promotions.md#storage)), in a table of their own, one row per recorded
plan. The file is readable by its owner only, and a plan is checked again every time it is read.
No plan is stored in the shared database.

The pace read opens the file for reading only, for the plans and for the promotion history alike.
It creates no file and no table: a missing file, an empty one and one that holds only plans or only
promotions are each left exactly as they were. Of the commands on this page only
`pace-plan --execute` writes. `capacity recommend` reads the plans the same way.

A read for reading only repairs nothing either. If a write to the file was cut off before it
finished, the pace read says the plans or the promotions cannot be read until a command that may
write, such as the background sampler, has opened the file.

## Not handled yet

- The five-hour window is reported only when the stored readings hold it. Where the sampler stores
  weekly readings only, that level is unknown with `no-readings`, and the verdict cannot say
  "paused by the five-hour window".
- `needsPrincipal` is derived from the plan and the reset state. It does not look up open asks.
- A plan that began before its first course day's own start still counts the day's share and the
  day's use from two different instants: the share is the rise from the plan's start level, and
  the use is counted from the day's start, 24 hours before its end. The plan states no level for
  the day's start, so the share cannot be counted from there. The two agree when the plan begins
  at the day's start or inside the day.
- A plan that began inside a later course day and states no start level gives an unknown share
  for that day (`not-in-plan`), unless it states a daily share: without a level at the plan's
  start there is nothing to count the rise from.
- The thresholds above (3 readings, 10 minutes, 30 minutes, a fall of 1 point, a tolerance of 2
  points) are chosen starting values, not measured ones.
