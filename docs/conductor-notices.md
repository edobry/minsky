# Messages about the Claude plan

Conductor tells the account owner on the phone when something about the Claude week needs to be
known. There are five events, each told once. Nothing has to be opened or asked for.

| Event                   | When                                                        | Sound  |
| ----------------------- | ----------------------------------------------------------- | ------ |
| Week renewed            | a stored reading shows a new week after the old one ended   | silent |
| Readings stopped        | 180 failed Claude checks in a row                           | silent |
| Use a reset now         | Fable is at 95% and a recorded reset is unused              | rings  |
| Shared week nearly full | the shared week is at 95%, with or without a recorded reset | rings  |
| Capacity is back        | a week fell before its renewal time: a reset was used       | silent |

The two that ring are not sent when the week renews before the rest is used at the recent pace.
Silent messages arrive without a sound and wait. The messages look like this:

- `Claude week renewed Tue 2:00 AM. At 2:10 AM: Fable 0%, shared Claude week 0%. Next renewal Tue Dec 29, 2:00 AM.`
  Seen more than an hour late, it ends with `Seen 13 h late: no reading until 3:18 PM.`
- `Conductor has had no Claude reading for 3 h. Last: 10:52 PM, Fable 91%, shared Claude week 77%. The week renews Tue Dec 22, 2:00 AM and I will not see it until readings return. Tell the Conductor chat.`
- `At 11:55 AM Fable was at 95%, the shared Claude week at 74%. Time to use a Fable reset (2 left, use by Mar 8, 2:59 AM): Fable goes to 0 and about 48 shared points come back. Claude > Settings > Usage. Week renews Tue Dec 29, 2:00 AM.`
- `At 11:55 AM the shared Claude week was at 95%, Fable at 3%. At 100% all Claude work stops until it renews Tue Dec 29, 2:00 AM. No reset is recorded.`
  With a reset that helps:
  `At 11:55 AM the shared Claude week was at 95%, Fable at 60%. A Fable reset would give back about 30 shared points (2 left, use by Mar 8, 2:59 AM). Claude > Settings > Usage. Week renews Tue Dec 29, 2:00 AM.`
- `Claude capacity is back at 9:00 PM. Fable 16% to 1%, shared Claude week 100% to 1%: 99 shared points back. Good until the week renews Tue Dec 29, 2:00 AM. Waiting chats are woken; you need not tell anyone.`
  Silent. It is read from two stored readings in a row: Fable fell by 5 points or more before
  the renewal time, or Fable is under 5% and the shared week fell by 5 points or more. Both
  allowances are under 95% afterwards. No reset has to be recorded for it.

Every message with levels says when they were read, by the reading's own time and not the time of
sending, with the weekday when that was not today. A message read an hour late still says what it is
about.

A climb to 95% after a fall that had brought that level under 95% is a new event and is told again.
A fall that left the level at 95% or more is not: the shared week is counted for its own message, and
Fable for the message about a reset.

Times are in the time zone of the Mac.

## How it runs

Local Ops runs the loop `capacity-notices` every minute on a Mac enrolled for
[sampling](conductor-history.md#tray-managed-sampling-and-calibration-on-macos). It uses no model and
asks no provider anything.

1. A child process (`scripts/notice-capacity.ts`) reads the stored weekly readings, the sampler's
   outcomes and the [recorded resets](conductor-promotions.md), works out what is true now and files
   it in a private local file, `plan-notices.sqlite` in the Conductor state folder.
2. Ops checks for Codex changes as described below, then sends eligible messages to the owner's
   own Telegram chat, the channel `principal.notify`
   uses. The child never has the settings of that channel.

The rules for using a reset are those of [`capacity recommend`](conductor-recommend.md#hard-work-and-a-recorded-fable-reset).
A reset that [looks used](conductor-recommend.md#noticing-a-used-reset) is not named again. To see
that, the child asks the database only for the steps in which a week fell, and only while a week is
at 95%, so a reset that stays recorded for months does not make the check larger.

### Recording Codex changes

The same minute job reads the signed-in owner's stored Codex observations. Its first good
reading sets a starting point quietly. After that, changes to the plan, reset count and short
window can be recorded immediately. Two consecutive observations must agree on a new weekly
end. The producer must check the second observation before the first one's earliest window
ends and before the first observation is two minutes old. Equality at either deadline is too
late. A current stale, missing-account, conflict, invalid or changed head still waits for a
healthy reading. If such a row sits behind a later healthy same-owner head, Ops quietly
re-baselines at that head and does not compare across the gap. A later change after that
new starting point can still be recorded. A zero reading alone cannot establish a refill.
Small changes are compared with the last settled end so a series of one-minute shifts
cannot silently move that reference.

Ops saves the change, the pending personal message and one coordinator request ID with its
place in the history. Restarting preserves the original ID. The check runs on the same database
connection that claims messages. It expires at the first window end or two minutes after the
observation, whichever comes first. A failed Claude check still allows recording and prevents
new sends. An incomplete check can deliver eligible messages already waiting.

Claude phone enrollment alone leaves a Codex message pending. Sending one requires a separate
grant for the signed-in owner and a specific Telegram chat. Ops checks the outgoing chat ID
against that grant. After the final account and page reads, the host must confirm the owner
and the signed page together immediately before sending. The private outbox keeps a digest
of each archived page used for the comparison and of the part of the current page already
read. The sender rechecks them against the original request even after a restart. Missing
or changed evidence leaves the notice pending, as does a different destination. The
installed reader supplies no such grant or confirmation. Older notices without this proof
stay pending. The scheduled sender looks at up to six Codex candidates at a time.
Each missing record, expired candidate or failed delivery check reduces the search
budget for the rest of the run. After six such cases, Ops continues with Claude notices.
A later run resumes after the last unresolved change and circles back to earlier rows,
even after a restart. Older records can therefore delay another Codex notice.

If evidence disappears before sending, Ops defers the message for this run. A failed
check uses no delivery slot. If another sender recovers an outstanding claim during setup,
the original sender cannot start delivery. Recovery leaves the outcome unconfirmed because
the message may already have gone out. Ops never repeats it. A channel failure still stops
the run.

The coordinator also needs a separate protected delivery route and its own receipt. A saved
ID proves neither delivery nor permission to resume work.

### Checking the pace without issuing an instruction

Each minute the same check compares the stored Codex windows and the Claude observations in
the private notice file. A deferred Claude database read does not delay Codex. Reading an
older observation again cannot extend its lifetime. A missing or unverified source stays
uncovered. The comparison does not add Telegram messages or change which workers may run.

On the enrolled Mac, run `bun --no-env-file scripts/read-codex-reset-report.ts --pace` to
read the latest comparison for the signed-in Codex account. Each window has its own
observation time, coverage, remaining points and ordinary hourly rate. A missing short
window contributes no time or points. A current report that no reset is scheduled differs
from a withdrawn or disputed announcement. An unavailable source establishes none of these.

Check `coverage.manual` for duties a person still needs to cover, including independent
monitoring and delivery. `coverage.uncovered` lists providers with missing windows or
unverified access, billing, plan or control evidence. A known balance can still appear.
The ordinary rate is arithmetic to the signed renewal. Only the working rate reflects
the current instruction. When the check cannot verify current directions and holds,
Codex stays held. The enrolled job currently lacks that control input.

For a weekly comparison, `observedAt` dates the sample and `recordedAt` dates the
minute check. The private reader verifies the owner again before reading the latest
decision and comparison together. It calculates the rate at `calculatedAt` and checks
expiry at `checkedAt`. A balance can remain visible while the working rate is zero.

When the protected host supplies a decision, its preview binds the current week,
each shorter limit, the issuer's appointment and the prior revision. Confirmation
rechecks them before saving. To replace a pause from the minute check, the host
must identify that exact revision and time as a general pause. A matching record
alone is insufficient. Separate priorities, reserves and stop lines still apply.

If a shorter allowance runs out, a lower counter before renewal cannot restore
a positive weekly rate. The journal keeps the last verified reading across
repeated gaps and restarts. Even after the expected reset time, the weekly rate
stays at zero until a reading confirms the new short period.

For a target later than weekly renewal, `instruction.targetAt` keeps the requested
time while the current guide ends at renewal. No points carry into the next week.

A new decision waits for the next matching comparison. During that gap the private
report returns a zero working rate and `withdrawalReason` of `pending-comparison`.
Other reasons distinguish expired evidence, changed weeks, observations or notices,
and unverified controls. The ordinary rate can still be shown while the signed
observation is fresh. The report cannot issue an instruction or release a worker.

The private journal gives each material comparison a stable reference. Reading it
cannot acknowledge delivery, authorize a worker or release a pause. A missed check
needs evidence from after the miss. A Claude reserve applies only to its verified week.

To check a work deadline, replace `--pace` with `--pace-until`, followed by the deadline and
the weekly reset time from that comparison. Give both times in UTC with milliseconds and
a trailing `Z`. For example, for a deadline of 7 pm EST on December 29 and a fictional
weekly renewal on January 4, the arguments are
`--pace-until 2026-12-30T00:00:00.000Z 2027-01-04T20:00:00.000Z`.
The report divides the weekly points left by the hours to the work deadline. It withholds
the preview unless the current signed week matches, the deadline is still ahead and the
controls have verified that the balance is available for discretionary work.
This is a one-off comparison. It neither predicts a refill nor records a decision.

## Why a message comes only once

- Each event has a key made of times from the stored data, such as the new renewal time. A restart, a
  sleeping Mac or a database that was away delays a message and never repeats it.
- A message is marked before it is handed over. If Ops ends in between, or the connection breaks
  after the request went out, it may have arrived, so it is not sent again. A missing message is
  better than a repeated one.
- A waiting message takes the newest figures, and is dropped when it is no longer true. One about a
  nearly full week is dropped at the latest when that week renews or the named reset can no longer be
  used, also when nothing could be read then.
- What is already true when the loop first runs on a Mac is stored and not sent.
- At most six messages in 24 hours, the ringing ones first, and one about stopped readings.
  "Capacity is back" is never held back and does not count among the six: it comes once per used
  reset and is the message that says an earlier warning no longer holds.
- A message whose reading is more than a day old is not sent.

Failed checks are counted, not hours, so a sleeping Mac is not a stoppage. The checker looks at least
once an hour, so 180 failed checks, one a minute, are three missed looks.

## Checking it

```sh
curl -fsS http://127.0.0.1:48767/health |
  jq '.loops[] | select(.name == "capacity-notices")'
sqlite3 -readonly "$HOME/.local/state/minsky/conductor/plan-notices.sqlite" \
  "SELECT datetime(decided_at/1000,'unixepoch') AS decided_utc, kind, outcome FROM notice"
```

`lastRunAt` moves every minute. The child reads the local tick file first and connects to the
database only when a Claude reading was stored since its last read, or that read is five minutes
old. A tick fails, and `lastErrorAt` moves, when a source cannot be
read or a message was not delivered. The Ops log names the kind of failure without its details.

An empty `outcome` is waiting. The others are `baseline` (true at the first run), `sent`,
`unconfirmed` (may have arrived), `covered` (another message said it), `too-old` and `over-cap`.

To see what the loop would have said over the stored days, without sending anything:

```sh
bun scripts/notice-capacity.ts --replay "$(mktemp -d)"
```

It prints the time and kind of each notice. The texts hold real balances and go only to that folder.
A second folder after it makes the replay read the tick file and the recorded resets from there, so
it can run over copies.

## Chats that wait for capacity

A chat that is told to wait does not ask anyone whether a reset was used. It starts

```sh
minsky observability capacity wait
```

with Bash in the background and ends its turn. The command uses no Claude. Every 20 seconds it reads
two local files, `plan-notices.sqlite` and `sampler-health.sqlite`, opens no database connection,
asks no provider and writes nothing. When it ends, the chat is woken. Over MCP the command refuses,
because a tool call would hold the turn it is meant to free.

| First line printed | Exit code | When                                                                                                                        |
| ------------------ | --------- | --------------------------------------------------------------------------------------------------------------------------- |
| `not-short`        | 0         | At the start, the newest reading is at most 30 minutes old and both allowances are under 85%.                               |
| `capacity-back`    | 0         | A used reset was seen in a reading newer than the one the wait started from.                                                |
| `week-renewed`     | 0         | The weekly renewal was seen in such a reading.                                                                              |
| `readings-stopped` | 3         | The last 180 Claude checks of the sampler stored no reading.                                                                |
| `jobs-not-running` | 4         | No new sampler tick, or an unreadable file, on 45 looks in a row (15 minutes awake); at once when there is no notices file. |
| `time-over`        | 5         | `--max-minutes` has passed, or the renewal is three hours overdue and unseen; in both cases only after 45 more looks.       |

After the first line come the text of the notice, or the levels, and what to do next. Only the three
ends with exit code 0 say that capacity is there. The others say that it is unknown.

- A level that merely reads lower later on ends nothing. Only a stored event does.
- Why 85% and not 95%: `capacity recommend` plans with the reading plus the use since, up to 6 points
  in 30 minutes, and calls a week nearly full from 94% on. So it can say `wait` at a reading under
  95%. Below 85% it cannot, and it names the wait command only for the shared week or the Fable week
  at 85% or more. A chat is therefore never sent from one command to the other and back.
- A wait started before any reading is known takes its starting point from the first reading that
  appears. An event newer than the start of the command always counts.
- The message to the phone is not what wakes a chat. The wait reads the filed event itself.
- The command sleeps with the Mac. It counts looks, not hours, so a night of sleep is neither a
  stoppage nor a wait that took too long.
- From the reset to the wake-up: the next reading (at most 10 minutes near the limit), the sampler's
  next tick, the next notices check, the next look. At most about 12 minutes.

Not covered: a chat that reached its limit before it started the wait, since it has no turn left to
start it with; a chat whose app was closed; an order among the chats that are woken together; chats
of other providers; a reset after which an allowance is still at 95% or more.

## What it does not cover

- Ops not running, or the Mac off or asleep. The loop stops with it.
- A Claude sampler without a reading in the last day or so. Codex recording requires a current
  local observation for the signed-in account. A historical gap behind that observation is
  re-baselined rather than compared.
- Which reset was used. A fall is told without a name; the number left of a recorded reset still
  has to be recorded by hand.
- Why readings stopped. See [sampling health](conductor-history.md#inspect-sampling-health).
- Asking for a used reset to be recorded. `capacity recommend` says so when it is asked.
