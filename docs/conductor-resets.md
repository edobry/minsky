# Codex reset announcements

A global announcement tells the Conductor service when capacity **might** return. Only an account
reading can show whether the allowance actually changed. A single post can describe the
previous rollout and announce the next one.

## Check a notice

From the checkout, run `bun --no-env-file scripts/check-codex-reset.ts --preview`.
This reads three public endpoints without consulting or changing your stored notices. It
prints a status and UTC times in milliseconds. `scheduled` is an attributed promise.
`agreed` means two trackers interpreted the same post and deadline the same way.
A late, missing or conflicting report leaves the timing uncertain.

On a Mac already enrolled in local Conductor, Ops runs the check even when Cockpit
is closed. The job is separate from private allowance collection. It has no database
connection, provider credentials or model calls. It cannot use a saved credit or change
a plan. Every request uses a fixed anonymous GET. As with any web request the
tracker receives the host's network address. It receives no account or usage fields.

## When the author gives a day without an hour

Some posts say “tomorrow” and nothing more. Conductor puts a small “Reset today” mark on
the Codex row that links to the post. It needs two readings that
agree: “today” or “tomorrow” in the author’s own post, counted from its publication date
in Los Angeles, and the date [Codex Resets](https://codex-resets.com/) filed for that
post. The tracker dates such a post to the end of that Pacific day, or to an instant inside
it once the hour is out. If it files another day, or the post hedges, states a time or is
about credits or a promotion, there is no day to show.

The author can give the hour later in a separate short post. While a day is current the
service also reads the [recent public captures](https://resetbeacon.com/api/v1/evidence?limit=20)
and adds the hour, shown in your local time, when all of these hold: the same author wrote
the post on or after the announcement, the whole post is a clock time with a Pacific zone
(“5pm PST”), and that instant equals the one the tracker filed. Anything else leaves the day
without an hour. A saved hour stays after the post leaves the recent page. It goes when the
tracker files another instant, or when a later copy of the post is deleted or says something
else. A general announcement that mentions “your rate limits” or “your usage” is not treated
as a message to one person; a reply that does still is.

A day is news, with or without an hour. It is not a deadline: it never adds room, changes the pace, moves the
coverage estimate or confirms that this account was refilled. It ends at midnight
Pacific. It also disappears when a reset reaches your account, when the tracker withdraws it or when the public reading is
more than five minutes old. While a day is current the service reads the tracker about
every four minutes instead of every five.

### What a supervisor sees about the day

The local `capacity.recommend` result carries the same news in `resetDay`, even when there is
no timed offer and no advice for the account. It gives the source link, the publication time,
the time the service first saw the post, the Pacific date and, once it is out, the hour.
Its `deadline` is always empty. Check the account before you plan around the day.

The service keeps the last 16 changes to the announced day beside the notice: a new day, a
moved day, a stated hour, or the loss of the day. Each has an `eventId` that stays the same on
every read. `withdrawn` means that the tracker stopped listing the day. `superseded` means that
it filed a later post or a result instead, or that the same post now carries a time. A lost day stays in
`resetDay` for 24 hours, even when its own date has passed. Two different answers for one
tracker generation are a dispute: they record no change, and the day is not shown until the
next coherent reading.

Each minute the Ops notice job also saves the newest change in the private notice outbox with
one reference, so a restart does not lose it. Nothing sends that reference yet. The sender
needs a service identity that this Mac does not have, and `resetDay.coordinator` reports
`pending` until it does. It will report the delivery, the acknowledgment and the decision
separately, because none of them proves the next. Reading the recommendation never sends a
message or starts work.

## When a reset reaches your account

For a day after a refill the row shows “Reset 5 min ago” with its age, and the bar fills
once when the page opens. A refill answers any reset announced before it, so that mark goes
away and does not return. A reset announced afterwards gets its own mark beside it.

Conductor sees a refill in the readings that the local service takes of your account about
once a minute. Weekly use has to fall by at least five points, the renewal has to move
later, and five successful readings spanning at least four minutes have to agree. Around a
reset the client can report the old and the new week in turn for some minutes, so the mark
appears a little after the reset. It names no cause: an ordinary weekly renewal looks the
same. A renewal or a used reset that Conductor records for Claude gets the same mark.

The Codex balance on the page comes from your Codex chats while they run. When their last
reading is no longer fresh, the page shows the service’s newer reading. That changes the
balance only. Run-out estimates and pace advice still rest on the chats’ readings.

## How Conductor checks sources

- [Codex Resets](https://codex-resets.com/llms.txt) documents the
  [v1 public API](https://codex-resets.com/api/openapi.json). The status response
  includes the source post, generation time and separate fields for the latest reset
  and the next schedule. Conductor ignores the watch prediction. For a
  timed announcement it accepts only a regular reset with an attributed post, a narrow
  Pacific time expression and a matching scheduled instant. It resolves tomorrow relative to publication in Los Angeles.
  Missing, contradictory and ambiguous local times remain unresolved.
- [Reset Beacon](https://resetbeacon.com/api/docs/) publishes a free read-only forecast.
  The check compares the post, author, source link, publication time, deadline, feed
  health and validity. The same post on two sites counts once. Neither public interface
  requires an account or offers evidence about your personal balance.
- [Tibo.cc](https://tibo.cc/guide/api) republishes the first source.
  [NextReset](https://nextreset.org/developers/) publishes historical records with
  explicit limits on coverage. Its build time can differ from observation time.
  These are useful for comparisons. Counting copies would exaggerate confidence.

Direct retrieval of the original X post bodies was unavailable during verification on
December 25, 2026. Attribution rests on tracker metadata and the text supplied by Codex
Resets. Agreement checks two interpretations of one post. A fresh disagreement suspends
the schedule. A withdrawal or timing mismatch can clear only on a newer coherent primary
reading with agreement. An explicit cancellation cannot be reversed by replaying the post.

[Codex Resets documents read-only access](https://codex-resets.com/api/openapi.json)
and [Reset Beacon documents anonymous public GETs](https://resetbeacon.com/api/docs/).
Both reads worked without an account. I could not verify separate terms for sustained
polling, redistribution rights or a numeric request allowance on either route. Conductor
does not republish post bodies. Cache headers describe freshness, not a service guarantee
or a polling entitlement. The primary feed advertises a one-minute shared cache and five
minutes of stale revalidation. Reset Beacon can cache status for a minute. Agreement ends
at the earliest of the primary freshness limit, the second feed's expiry and the deadline.
Replaying a cached primary reading cannot renew agreement.
Ops checks the due time each minute. Most reads are five minutes apart. While both
trackers agree on a future announcement, the service aims to refresh one minute and
fifteen seconds before the earliest expiry. That allows a scheduling tick and the full
child budget. It never extends the evidence or requests a new copy more than once per
minute. The primary feed and forecast run together. When an announcement is active or
there is no saved record, a due evidence request starts with them. If an expired record
is replaced by a new announcement, the service checks for replies on that same tick.
That request uses the time left in the fifteen-second child budget, reserving one second
to validate and save the result. Each request has at most eight seconds, a 64 KiB
response limit and no redirects.
A failed request increases the wait up to an hour. One overdue check suffices after sleep.

The private Conductor directory holds `codex-reset-notice.json` with up to 64 historical
entries, the active notice, source cursor, check times and retry state. The reader rejects
unsafe ownership or permissions. Failure remains visible without advancing the last
successful source read. Publication, public confirmation and local recovery are separate
times. A stale public response cannot prove that a reset took place.

## How the coordinator receives reset updates

While a dated announcement is open, the minute check also reads the
[20 most recent public captures](https://resetbeacon.com/api/v1/evidence?limit=20).
It reads this page even if the forecast is unchanged and the two schedules agree.
The evidence request has its own due time and backoff. Its result cannot refresh a schedule.
A different post in the forecast gives no opinion about the original. A different deadline
for the same post is a conflict. The coordinator can use the dated announcement for
planning. Account coverage and permission to accelerate require separate checks.
An attributed withdrawal has its own notice with no competing deadline. Edits follow
the source version sequence, even when the earlier version reached us after the edit.

When a minute check puts a schedule on hold, the service records a warning without
renewing the older schedule. A running reader can pick it up immediately. Losing
the original while two clocks already disagree adds a separate warning and keeps
both times. A stale edit sets the source order.
It can take effect once if the source later verifies that exact version as unchanged.
Each saved capture includes a SHA-256 fingerprint of its text with whitespace
trimmed and runs of whitespace collapsed to a single space. A recheck can refresh
that capture only if the fingerprint matches. A conflicting copy or an older record
without a fingerprint cannot cancel the reset. After a text conflict, the watcher
remembers when the conflict was checked. If the copy has no recheck time, the
watcher uses the time it first saw that conflicting text. Replaying the same copy
after a restart leaves that time unchanged. A different conflicting body or a newer
dated contradiction advances the cutoff. Only a later check matching the saved
text can verify that capture. A new version can supply new text.

The watcher sets aside resolved copies, then compares the remaining copies of each post.
If two copies disagree, it rejects the whole group for that post. A dispute about
the current announcement suspends the offer even if no earlier capture survives.
A dispute about a reply blocks that reply alone. A cached check at or before the
conflict cannot clear it. A newer matching capture can clear the conflict, and
the two fresh schedules still have to agree before restoring the offer.

The marker remembers up to 32 disputed copies by fingerprint and time. Each
fingerprint covers the normalized copy, including its version, check and removal
times. The cutoff is the latest check or removal time, or the first sighting of
an undated copy. A cached subset, repeated rows and a different order leave it
unchanged.

The watcher keeps up to 32 post versions. It protects the current announcement and
its conflict cutoff even when unrelated posts fill the page. A correction can take
its place, so the watcher also keeps the incoming version. It drops an older
uncontested follow-up first, then the oldest follow-up if all are disputed.

The marker keeps up to 32 fingerprints for undated conflicts. A new conflict always
enters the history. If several fingerprints belong to the same post, the watcher
drops an older one first so a busy post cannot displace the only evidence for a
linked reply. A newer verification clears the pending dispute. The marker keeps
up to 32 resolved fingerprints separately, shared by disputed pages and individual
copies. The watcher drops these resolved observations before comparing rows, so an old
contradiction on the same page cannot discredit a fresh matching recheck. A replay
after restart cannot suspend the offer again or clear a newer hold.
An unseen copy, a newly dated contradiction or an evicted fingerprint
can trigger another hold. The marker stores hashes, never the text of a dispute.

A check that says the body changed puts the old text in doubt. A replay of an older
check cannot make it current. The service records a restoration only after both
schedules agree and a fresh matching capture clears the hold.

“By” and “before” are upper bounds. “At” states a time. The parser accepts a short
follow-up sentence giving the time for an unambiguous next reset. It keeps a prior
completion separate. A new estimate in minutes is measured from publication.
An author match can prompt a recheck. Only a clear reference connects an update to
a specific announcement. A reply to someone else stays separate. A copy, correction
or retraction cannot add allowance.

The public cache keeps up to 32 recent changes, with a sequence number, post reference,
association, reason, and times for publication, upstream capture when available and
local detection. No raw post, account identifier or model request is needed.
A delay before upstream publication can consume the entire warning period.

Only the active Conductor Coordinator handles these batches. Follow the supervisor
register instructions in `/move-supervisors` to verify the `conductor` holder’s app,
conversation ID and `since` before reading and again before acknowledging.
After a transfer, leave pending items for the new holder. The implementation chat
maintains the code. Keep one foreground reader in the active coordinator chat.

```sh
bun --no-env-file scripts/codex-reset-delivery.ts --wait 300
```

It subscribes before reading and checks once more at timeout. A pending batch returns
immediately. With an active conversation, check for outstanding changes on entry and
after any interruption with `bun --no-env-file scripts/codex-reset-delivery.ts --pending`.
Inspect the source and reason, compare the private account readings and record the
pacing decision or continued hold before acknowledging the batch.

```sh
bun --no-env-file scripts/codex-reset-delivery.ts --received "$receipt" --execute
```

Use the exact non-null batch reference from the handled output. The private
`codex-reset-delivered.json` records the handled sequence and receipt time.
The receipt alone cannot identify who acted or which decision they made.
An acknowledgment cannot consume a newer event. A gap means older changes fell out
of the retained history. Reconcile the current schedule and account before proceeding.
A read error or a failed listener exits with an error. An empty batch means no new
items. If the conversation has no listener, delivery waits for its next read.
The service cannot launch a conversation, resume a stopped chat or grant work.

## How the Conductor service advises the supervisor

Each minute, the enrolled Mac's private `capacity-codex-pace` job reads the signed-in
Codex limits once, even with no active chat or announcement. It never opens a conversation
or starts a model turn. The private `codex-observations.json` file records dated windows,
the reported plan and reset count when available, and failed checks separately. Completed
pages stay in the same private directory. A general work pause does not turn off observation.

An earlier weekly renewal can be visible between two readings. Those readings alone
cannot identify its precise time or cause. A reading of 0% used is valid. A weekly-only
account supplies no five-hour window. A change of sign-in breaks comparisons.

When a dated announcement needs assessment, the job reuses that reading, checks the
plan separately and compares the limits with the passive sampler for the same account.
The private `codex-reset-pace.json` file keeps up to five weekly readings, the last host
sample and a short-lived decision. The public reader never receives these records.

The target is the weekly percentage left divided by hours to the stated deadline.
A rate of 4 means four percentage points of the weekly allowance per hour. The service
uses up to an hour of recent readings and needs at least half an hour. It allows for
rounding before suggesting extra work. A short limit, a change of account, missing
evidence or a busy host can prevent that suggestion. Check the timestamp on the
recommendation. It expires within a minute and can expire earlier when evidence does.

The Conductor supervisor reads that advice and decides whether to assign more work.
A reduced recommendation means fewer new tasks should start in parallel. When a
rounded reading could put the current pace on either side of the target, the reason
explains that the account may run out early. The applied pace remains unknown until
the supervisor confirms the change. An elevated recommendation covers one
read-only review of supplied material. The service cannot start an agent or change
its speed. A return to normal pace ends extra starts. Existing tasks continue.

At the stated time, the service stops recommending extra work against the old allowance.
It looks for a fall to near zero, a changed weekly renewal and a second reading of the
new period. A natural renewal, plan change or change in saved reset credits can leave
the cause unresolved. Public confirmation alone never proves an account refill.

## How the supervisor offers one review

The supervisor can offer one read-only review of supplied material at Standard
speed. In the private program call `writePrivateReset("review", evidence,
parseReviewEvidence)`, use the writer from `src/commands/ops/reset-store.ts` and
the parser from `packages/domain/src/capacity/reset-budget.ts`. Build the account
binding with `resetBinding` from the signed-in account. Include the dated
announcement, current plan and limits, time checked, protected demand and the
maximum duration of the available review. Supply the endpoints of an isolated
comparison at the same model, effort and speed from before the ordinary usage
sample. Omit the offer if that evidence is missing. Keep identifiers for work,
conversation text and credentials out of the record.

The service verifies the plan for every reading used to price the review or
protect ordinary work. The comparison must last exactly as long as the maximum
review duration. A shorter sample could miss a burst of usage. Missing or
conflicting evidence, a missing receipt or a receipt at least two minutes old
rules out extra work. The account check continues. With an elevated recommendation,
`usablePoints` gives the upper cost for the one review in weekly percentage
points. The service adds one point to the measured cost in each window to
account for rounding. A review must finish before the announced time and before
every applicable limit renews. Subtract the full duration from the earliest of
those times to get the cutoff for starting. A two-minute review with two minutes
and ten seconds left has less than ten seconds to start, even if the readings
remain fresh. Recheck the time, account, outstanding work and machine load before
assigning it. A past offer does not authorize a second review.

## When Codex would run out

The Cockpit reads up to the last hour of the signed-in account's shared usage.
It needs at least half an hour of readings from the same window and a current
balance. At six weekly percentage points per hour, 62 points left would last about
ten hours and twenty minutes. A shorter limit can run out first.

The estimate describes what would happen if the pace continued. A dated announcement
provides a separate comparison time. Neither proves a refill. An earlier exhausted
limit stays binding for that period. If account, window or timing evidence is
uncertain, the balance can still appear without a run-out estimate.

Before showing a suggestion to increase work, the Cockpit checks each displayed
window against the latest usage history read during the same request. A missing
or different reading, or exhaustion in any active window, hides the suggestion.
If the database already contains a reading newer than the request's time, the
Cockpit waits for the next refresh to compare the limits. The original balance
and its observation time remain visible.

## How to check the decision as the Conductor supervisor

Use the existing private capacity recommendation with Codex enabled. The optional
`resetOutlook` field comes from the enrolled service. Check `asOf` and
`expiresAt`, compare the recent and target percentage points per hour, and use the
stated deadline. Missing or expired advice gives no reason to add work. Leave
ordinary work and its existing safeguards in place.

When a verified announcement has a time, `resetOutlook.bound` distinguishes an
instant (`at`) from a deadline (`by`). For a deadline, the comparison assumes
the refill occurs at that latest stated time. An earlier refill could shorten
a gap. The forecast cannot establish when the account will actually change.

For a measured comparison, `paceBasis` names the direct weekly observation, the
first sample in its 30–60 minute interval, the weekly renewal and the range of
rates consistent with the rounded readings. The rate is in weekly percentage
points per hour. `conditionalCoverage.windows` uses the passive observations
shown in Cockpit. Their timestamps may differ. The balances and renewal times
must agree. Ignore each comparison at its `expiresAt` or when its evidence changes.

The saved decision keeps a rate without its original start time. The same
four points per hour could come from four points in an hour or two points in
half an hour. Rounding gives ranges of 3–5 and 2–6 respectively. Only show the
basis and comparison if the retained start is the earliest possible instant
in the hour or week, or if even starting at zero one millisecond earlier could
never have yielded that rate. The supervisor also needs a known live reset
credit count matching the assessment. When the interval or credit evidence
is missing, the ordinary balance and recommendation stand on their own.

The `before` interval ends at the first ordinary constraint or the stated time.
The `after` interval assumes one full replacement week at the measured rate,
with no carryover. It lasts at most seven days. A shorter limit can stop either
interval, and its renewal calls for reassessment. All timestamps are epoch
milliseconds. An interval includes its start and excludes its end.

With 20 points left at four points an hour, a refill six hours away leaves an
estimated one-hour gap. A full replacement would then last 25 hours if no
shorter limit intervenes. A missing interval, or a null one with
`unavailableReason`, cannot establish uninterrupted coverage. A confirmed empty
week can still have a conditional interval after the refill. Keep the reported
balance and ordinary recommendation separate from this example.

The private recommendation can also carry `resetOutlook.currentPeriod`.
It reports the current week when two consecutive fresh readings from both
account sources agree, even if the time of the change is unclear. The scheduled
check keeps writing the earlier record format until all readers support the
extra fields. During that rollout the observation can be absent.

Use `observedAt` for the reading time and `usedPercent` for weekly use.
`resetAt` is the current week's reported end. `confirmedAt` marks the first
corroboration of this week. It cannot date the refill. All four times, including
the observation's own `expiresAt`, use epoch milliseconds. Discard the observation
at expiry or sooner if the account sources disagree. A missing observation
leaves the transition unverified.

`timing` distinguishes an overlap from other uncertainty. `timingReason`
explains the unresolved evidence even after the announcement deadline.
This observation cannot confirm a cause, show that a credit was spent or
release work. Check `exhausted` and every shorter limit. A spent short window
still blocks work even with an entire week left.

The Conductor supervisor decides whether to change pace. A recommendation alone
cannot show that anyone applied it. The check starts no new agent, sends no Desktop
message and installs no timer. A supervisor that is not running sees the advice
only on its next check.

After applying a change, the Conductor supervisor can confirm it for the current
announcement using `writePrivateReset("applied", receipt, parseSupervisorPace)`.
Use the parser from `packages/domain/src/capacity/reset-journal.ts`. Include the
owner binding, plan, weekly renewal, announcement ID, announcement time,
deadline, confirmation time, the applied pace and the end of the instruction.
Use the actual start of the instruction. Keep the end within the announced time.
Replace the receipt when the instruction changes. If the supervisor issued a
reduced schedule with an explicit allowance, record its whole minutes per hour
(0 through 60) in `minutesPerHour`. The confirmed time and allowance belong to
that instruction. A reduced pace without a number leaves the allowance unknown.
Do not infer minutes from a recommendation.

In Cockpit, **In use** shows the current instruction that the Conductor
supervisor confirmed. **Recommended** shows what the Conductor service advises
now. A 25-minute allowance means background work may run for 25 minutes each
hour. It does not measure actual activity. The supervisor can raise that
allowance while keeping the pace below normal. Both instructions still read
**Slower**. An uncertain announcement can withhold extra work while those two
pace labels remain useful.

The optional `appliedAt` is the issue time in epoch milliseconds, between
`announcedAt` and the reading's `asOf`, inclusive. Only a matching, unexpired
reduced instruction with that time can supply `appliedMinutesPerHour`.
**Last confirmed pace** describes an earlier reading. Its timestamp does not
renew the instruction. A missing allowance means the number is unknown.

The service reads this record alongside the current account readings. A receipt
describes a decision the supervisor already communicated. It cannot grant extra
work, change an account setting or establish how much work each chat completed.
A new recommendation leaves the prior instruction visible until it expires or the
announcement changes or is cancelled. The command also drops the previous
recommendation as soon as it detects the change, even if the supervisor issued
no instruction. A refill already observed on the account remains visible.
A changed plan invalidates the previous
assessment even when the balances match. Without matching evidence the applied
pace remains unconfirmed.

For any suggestion to take on extra work the command also checks the latest
passive limits against the local account. If they disagree or any limit is
exhausted, the command omits the suggestion.

## Checking a completed reset push

Run `bun --no-env-file scripts/read-codex-reset-report.ts` on the enrolled Mac.
It checks the signed-in account before and after the local read. It prints the
latest aggregate without chat text, account identifiers, response IDs or task
labels. An unavailable result means there is no matching readable report.

After work stops, the supervisor records a complete local snapshot using
`writePrivateReset("receipt", snapshot, parseSupervisorReceipt)`. The schema
in `packages/domain/src/capacity/reset-receipts.ts` checks the owner binding,
announcement ID, announcement time and deadline. Include only measured work,
observations with known provenance. For each accelerated reading set `period`
to the window duration in minutes, a colon and its renewal in epoch milliseconds.
Both endpoints must match retained local samples for that account, including
the passive observation time and used percentage. Otherwise the comparison
stays unknown. The private history retains only the samples needed to check
these values. The printed report omits the period keys.

Use the original start and the end of the push for its interval. Workers that
finish later still count toward the result if they started during the push.
Usage stops at the earlier of that cutoff and the first observed refill.
Supply a later complete snapshot
to correct missing evidence. Keep it within the private file limit. The service
checks for it after each local assessment, including after a restart.

Only the supervisor's measured receipts establish what actually ran. Missing
receipts mean the activity is unknown. A recorded decision to make no extra
starts is a separate control. An announcement by itself proves neither. If the
account later confirms a refill, the service updates the same report. It keeps
the newest complete reports within the private file size limit.

Weekly plan value allocates the known monthly fee across the year by multiplying
it by 12 and dividing by 52. The incremental value range uses observed work
above the two comparison rates, bounded by the room that was usable at the
start. Shorter limits stay separate. API-equivalent prices model what those
responses would cost at the recorded rates. Only an actual bill change or
documented displaced cost can establish a cash saving.
