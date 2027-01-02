# Conductor: temporary usage boosts and expiring reset grants

Providers sometimes run a dated promotion ("up to 2x usage until …") or hand an account a
one-off limit reset with its own use-by time. Conductor records these as structured,
operator-entered facts per signed-in account, reports them beside capacity recommendations, and
keeps observations taken during a boost out of calibration. It never applies an advertised factor
to a balance, never redeems anything, and never polls or scrapes a provider.

When Claude Code announces a usage boost on this Mac, Conductor notices it, fills in the record and
asks whether the account has it. Saving the answer stays the operator's step.

## What is and is not known automatically

No provider usage field that names a promotion, its window or its factor has been verified. The
Claude usage cache adapter reads `utilization.limits` and the weekly shares; the Codex adapter
reads rate-limit lines. A Claude boost can be noticed from Claude Code's own announcement, described
in the next section. Nothing is recorded by itself, so every promotion is entered by the operator:

- a **public announcement** is a _candidate_ only;
- what the operator saw **on their own account** is a structured _confirmation_
  (`shown` / `not-shown`, with the instant it was seen).

The provider meter is always used as read. If the provider already folded a boost into its
percentages, nothing here scales them again.

## Noticing a Claude boost

Claude Code keeps the promotion notices it shows in its own local state file (`~/.claude.json`, or
the same file under `CLAUDE_CONFIG_DIR`). Conductor reads two things there: the list of notices,
and, only while that list is not empty, an entry with the exact start, end and advertised factor.
It looks when the Conductor page reads the Claude limits and when `capacity promotions` is called.
Looking makes no request, runs on no schedule and saves nothing.

What comes out is one of three things:

- **A dated boost.** The page says until when Claude offers the boost, in the viewer's time zone,
  and that a chat can be told whether the account has it. `capacity promotions` returns it under
  `notice`, with a complete record and the commands for both answers.
- **Wording only.** No single entry with exact times was found, or the boost has not started. The
  page quotes what Claude Code shows and asks for nothing. For a boost with a known later start,
  `capacity promotions` also says when it starts, and says nothing once the account has decided on
  it. A date that appears only in that text is never used.
- **Nothing.** This means that no notice was seen, never that there is no promotion.

### Answering

`capacity promotions "$B"` lists the commands to run, in order, under `ifYes` and `ifNo`. As written
they only preview; add `--execute` to apply each one.

- **Yes, the account has it:** `record`, then `confirm --availability shown`.
- **No, it does not:** `record`, then `withdraw`. Do not use `confirm --availability not-shown` for
  this: calibration would still leave out every reading taken during the boost. Withdrawing puts
  those readings back.

For an extension of a decided boost, `ifNo` records the added time alone, under its own id, and
withdraws that record. The boost already decided stays as it was.

A boost counts as decided once its current version is confirmed or withdrawn, and is then not
raised again. A record that is neither is raised until it is completed. A boost entered by hand
counts too, whatever its id, when the two overlap and it ends no earlier. If Claude later announces
a later end, the boost is raised again with `extension: true`.

When there is no `notice`, `noticeOmitted` says why:

- `nothing-new`: no notice was seen, or the boost is already decided;
- `account-not-verified`: the binding could not be matched to the account signed in to Claude Code
  on this Mac;
- `replay`: `--at` asks about another instant, and the notice is only about now.

### Limits of the signal

- The fields are undocumented. Claude Code can rename or drop them at any time, and then nothing is
  noticed. The dated entry is recognized by its shape, because its name is a code name.
- The cache is used only while it is at most a day old.
- The cache belongs to the installation. Right after an account switch it can still describe the
  previous account.
- Nobody is interrupted. A boost is missed when neither the page nor the command is used while it
  runs.
- A second boost that overlaps one already decided and ends no later is not raised.
- If the promotion history cannot be read, the page raises no dated boost, because it may already
  have been decided. `capacity promotions` answers `store-unavailable`.
- Only Claude boosts are noticed. ChatGPT promotions, and boosts announced only elsewhere, are
  entered by hand as below.

### Unused resets are read from the usage page, not from this Mac

Claude shows the number of unused resets and their expiry only on its signed-in usage page
(Settings, Usage). The usage figures that Claude Code keeps on this Mac had no field for them on
2026-12-21, while an unused reset existed, and had none on 2026-12-24. Conductor never infers one
from a renewal or from the wording of a notice.

So the usage page is the source. A chat with a browser tool reads the page and passes its text to
`capacity reset-offers`, which stores how many unused resets there are, whether each is for the
whole week or one model, and until when. Nobody types a number. Until a reading is stored, and when
the stored one is older than six hours, unused resets are reported as not known. See
[Reset offers read from the usage page](conductor-capacity.md#reset-offers-read-from-the-usage-page).

This reading does not record a grant for you. The grants in this file's history are still the ones
an operator recorded and confirmed, and `capacity recommend` still plans with those. It reports the
reading beside them, with its age.

By the [help page on limit resets](https://support.claude.com/en/articles/17007452-what-is-a-limit-reset),
a used reset cannot be undone, the weekly limit still renews on its usual day, and unused resets are
lost when the plan is cancelled or downgraded.

Look again when the usage figures gain such a field or Claude Code documents one.

## Fable resets and hard work

A recorded Fable reset makes `capacity recommend --difficulty hard` put Fable first. That reset, or a
whole-week one, makes every answer for the account say when a reset is worth using. A whole-week reset
alone moves no work to Fable, because it gives back the work of every model alike. How that works is
described in
[conductor-recommend.md](conductor-recommend.md#hard-work-and-a-recorded-fable-reset).

A grant counts for this when all of these hold:

- its status is `active`: started, not past its use-by time, not withdrawn;
- its current version was confirmed `shown`, however long ago. The answer always gives that date;
- its `resetScope` contains `model:fable`, or `all` for a whole-week reset;
- its `models` are `null` or contain `fable`.

Compared with `usable`:

- **Wider:** a confirmation still counts after a weekly renewal, because unused resets are kept across
  it, so nobody has to confirm again every week.
- **Narrower:** the scope must include Fable, and `models`, when given, must name it. `usable` asks only
  that a scope is known and never looks at `models`.
- **The same:** `models: null` is accepted, because the scope already says what the reset clears.
- **`surfaces` is ignored by both.** A grant recorded for the web app only still moves hard work in the
  CLI to Fable: a reset clears the account's allowance, wherever that was used.

`usable` itself is unchanged. [Advice about surplus](#contract-for-surplus-guidance) needs it, and also a
match on the models and surfaces in `usableOnlyOn`, where unknown is not a match.

### Recording Fable resets

Copy the number of unused resets and the use-by time from the usage page (Settings, Usage). Resets
with the same use-by time are one record with a `count`. Each command previews until `--execute` is
added. The numbers and dates here are invented:

```bash
RESETS='{"id":"fable-resets","provider":"anthropic","plan":null,"source":"operator-observed","observedAt":"2026-11-04T12:00:00-05:00","timezone":"America/New_York","start":{"exact":null,"notBefore":null,"notAfter":"2026-11-04T12:00:00-05:00"},"endsAt":"2026-12-31T23:59:00-05:00","terms":{"kind":"reset-grant","count":3,"resetScope":["model:fable"],"models":null,"surfaces":null}}'
minsky observability capacity promotion record --account-binding "$B" --record "$RESETS"
minsky observability capacity promotion confirm --account-binding "$B" --id fable-resets \
  --confirmed-at 2026-11-04T12:00:00-05:00 --availability shown
```

A whole-week reset is a separate record with `"resetScope":["all"]`, as in the worked example below.

### After a reset was used

`capacity recommend` usually [notices a use](conductor-recommend.md#noticing-a-used-reset) in the stored
readings and asks for it to be recorded, but it never changes the record. When some are left, record the
same `id` again with the lower `count` and confirm it. The new version does not count until it is
confirmed:

```bash
RESETS=$(jq -c '.terms.count = 2' <<< "$RESETS")
minsky observability capacity promotion record --account-binding "$B" --record "$RESETS"
minsky observability capacity promotion confirm --account-binding "$B" --id fable-resets \
  --confirmed-at 2026-11-20T09:00:00-05:00 --availability shown
```

When none is left, withdraw it:

```bash
minsky observability capacity promotion withdraw --account-binding "$B" --id fable-resets
```

Only falls after the last confirmation are counted, so confirming also clears the notice. If no reset was
used, confirm the unchanged record again.

Record a use before you change the record of another reset. When Fable did nearly all the work, or its
share of the shared week is unknown, the readings do not show whether a Fable or a whole-week reset was
used. Such a use is taken as recorded once any reset is recorded again and confirmed after it, so changing
the other record drops the notice, and the used reset counts again. A reset recorded for the first time does
not do this, and confirming one of the two again only moves the notice to the other.

When the notice says that the used reset does not match a recorded one, no reset of that kind was recorded.
If it was one of the recorded resets after all, record its use as above; otherwise confirm the records
again.

Take a new reading before you confirm. The notice then shows the shared points that came back beside the
number that was expected. That a Fable reset gives back shared points is the offer's stated term and has
not been measured yet.

## Three things a popup mixes together

| Thing                                    | Where it lives         | Notes                                                                                |
| ---------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------ |
| Base plan and its natural weekly renewal | the sampler's readings | never edited here                                                                    |
| Usage boost (`usage-boost`)              | this history           | dated window, "up to" factor, usually unknown pools, peak exceptions and meter basis |
| Reset grant (`reset-grant`)              | this history           | individually redeemable, own use-by instant                                          |

A reset grant is never merged into the natural renewal, and never into the operator-supplied
Fable reset-offer evidence that `capacity assess --reset-evidence` reads. Each grant view says so
(`separateFrom: ["natural-renewal", "reset-offers"]`).

## Record shape

Every field is validated and there is no free-text field. Unknown facts are `null`. Instants are
epoch milliseconds or ISO 8601 **with an explicit offset**; a time without a zone is rejected so
nothing is silently assumed.

- `id`: lowercase id, unique per account; re-recording the same id creates a new version.
- `provider`: `anthropic` or `openai`. `plan`: a lowercase token, or `null`.
- `source`: `public-announcement` or `operator-observed`.
- `observedAt`, `timezone` (IANA name; display only), `endsAt` (boost end or grant use-by).
- `start`: `{ exact, notBefore, notAfter }`. When only a date is known with no zone, bound it by
  the earliest and latest instants that are that date anywhere (`+14:00` and `-12:00`).
- `terms` for a boost: `maxFactor` (advertised, never applied), `provenFactor`, `pools`
  (`all`, `model:<name>`), `models`, `surfaces`, `peakExceptions` (`none`/`present`/`unknown`),
  `meterBasis` (`pre-boost`/`includes-boost`/`unknown`).
- `terms` for a grant: `count`, `resetScope`, `models`, `surfaces`.

## Commands

`capacity promotion` changes the history and **previews unless `--execute` is given**.
`capacity promotions` reads it back. Both are local only (CLI, or stdio MCP), keyed by the
derived account binding token, which is never the account identifier. Get the token from
`minsky observability capacity recommend` (`promotions.claude.accountBinding`) or from
`minsky observability capacity assess anthropic --model fable` (`resets.accountBinding`).

```bash
B=<accountBinding>
```

### Worked example: the 21 December 2026 Claude Ultra offer

This one is entered by hand, for a promotion that Claude Code does not announce or whose terms are
known in more detail than its notice gives.

What was seen on the account at 18:29 EST on 21 Dec 2026: "up to 2x usage until Jan 3, 4 PM
PT, plus a limit reset to use by Dec 25, 2:59 AM EST". The
[official terms](https://support.claude.com/en/articles/19096155-holiday-2026-usage-promotion), read
on 22 Dec, add:

- The boost runs from 11:00 PT on 21 Dec to 16:00 PT on 3 Jan. Usage counts half toward the
  five-hour and weekly limits, on Ultra including Fable, so the affected pools are `all`.
- What was used before the start stays on the usage bar, and new usage fills it at half the rate.
  The meter therefore already includes the boost (`includes-boost`), and nothing may be scaled
  again.
- The reset clears all of these limits, Fable's included. It is used under Settings, Usage, by
  23:59 PT on 24 Dec, which is 02:59 EST on 25 Dec. The usual renewal times do not change.

The terms say nothing about peak hours and give no complete list of surfaces, and the factor was not
measured on this account, so those stay `unknown` / `null`. The pre-existing Fable resets and the
natural renewal at 02:00 EST on Tue 22 Dec are separate and are not entered here.

The [pace forecast](conductor-pace.md#when-an-offer-ends) keeps the measured balance and
rate. For this offer the timing is unknown because the peak terms are unknown. In a separate
case with no peak exceptions, one measured point per hour, ten points to the stop and
four hours of a confirmed offer of up to 2× could give seven to ten hours. A public
announcement alone cannot establish that the offer applies to this account.
A confirmed offer that covers every subscription surface keeps that coverage if the
provider also includes the API. An API-only offer has no effect on a subscription.

The boost, as a candidate from the announcement:

```bash
BOOST='{"id":"ultra-boost-2026-12","provider":"anthropic","plan":"ultra","source":"public-announcement","observedAt":"2026-12-21T18:29:00-05:00","timezone":"America/Los_Angeles","start":{"exact":"2026-12-21T11:00:00-08:00","notBefore":null,"notAfter":null},"endsAt":"2027-01-03T16:00:00-08:00","terms":{"kind":"usage-boost","maxFactor":2,"provenFactor":null,"pools":["all"],"models":null,"surfaces":null,"peakExceptions":"unknown","meterBasis":"includes-boost"}}'
minsky observability capacity promotion record --account-binding "$B" --record "$BOOST"            # preview
minsky observability capacity promotion record --account-binding "$B" --record "$BOOST" --execute  # apply
```

The reset grant, as seen on the account:

```bash
GRANT='{"id":"ultra-reset-2026-12","provider":"anthropic","plan":"ultra","source":"operator-observed","observedAt":"2026-12-21T18:29:00-05:00","timezone":"America/New_York","start":{"exact":null,"notBefore":null,"notAfter":"2026-12-21T18:29:00-05:00"},"endsAt":"2026-12-25T02:59:00-05:00","terms":{"kind":"reset-grant","count":1,"resetScope":["all"],"models":null,"surfaces":null}}'
minsky observability capacity promotion record --account-binding "$B" --record "$GRANT"
minsky observability capacity promotion record --account-binding "$B" --record "$GRANT" --execute
```

Both were shown on this account, so confirm each (preview, then apply):

```bash
for ID in ultra-boost-2026-12 ultra-reset-2026-12; do
  minsky observability capacity promotion confirm --account-binding "$B" --id "$ID" \
    --confirmed-at 2026-12-21T18:29:00-05:00 --availability shown
done
# then the same loop with --execute appended
```

Confirming the boost makes it operator-reported rather than a candidate. It still yields no usable
factor: the meter already includes the boost, and the factor and peak exceptions are unproven.

After the natural renewal (02:00 EST Tue 22 Dec), the grant is still valid until 25 Dec but its
availability reads `needs-reconfirmation`. Check the account and confirm again with the new
instant if it is still shown, or with `--availability not-shown` if it is gone. Until then it does
not count for surplus advice, but it still counts for
[hard work](#fable-resets-and-hard-work).

### Reversing a change

Nothing is deleted; every change is a new event, so history and calibration isolation survive.

```bash
minsky observability capacity promotion unconfirm --account-binding "$B" --id ultra-reset-2026-12 --execute
minsky observability capacity promotion withdraw  --account-binding "$B" --id ultra-boost-2026-12 --execute
# re-recording the same record restores a withdrawn promotion as a new version
```

Recording a changed record for an existing id is a new version and drops that promotion's
confirmation, since the confirmation was for the earlier terms.

### Readback for CLI supervisors

The binding is positional here. `--next-renewal-at` is the natural weekly renewal currently ahead,
copied from a capacity reading; without it no grant counts as currently confirmed.

```bash
minsky observability capacity promotions "$B" --next-renewal-at 2026-12-29T02:00:00-05:00
minsky observability capacity promotions "$B" --history                          # every version and confirmation
minsky observability capacity promotions "$B" --at 2026-12-22T02:30:00-05:00     # replay as of an instant
```

The readback also carries `notice` or `noticeOmitted`, described under
[Noticing a Claude boost](#noticing-a-claude-boost).

`capacity recommend` carries the same view per assessed account under `promotions`, using the
renewal it just read, without the notice.

## How promotions are evaluated

The scheduled pace comparison reads existing records for the same verified account
and checks its identity again after the read. The private notice database keeps the row
numbers of confirmed boosts that could explain the last week of measurements. A checksum
covers the account, file version, latest event, row numbers and time boundaries.
The next scheduled read fetches those rows in one query. It rebuilds the selection if
a row is missing, the checksum fails, a new event takes effect or a boost leaves the
lookback period. An expired boost can still explain an earlier measurement.
The comparison keeps current price terms
separate from a discount already present in earlier measurements. If the terms change
between queries, [Conductor rechecks the forecast](conductor-pace.md#when-an-offer-ends)
without asking the provider for another reading or changing the plan.

Status is derived from the instant, so expiry needs no operator action:
`pending`, `start-unverified` (inside the start bounds), `active`, `expired`, `withdrawn`.

A boost's `usableFactor` is non-null only when nothing is listed in `excludedBecause`:

- `candidate-only` / `unconfirmed` / `not-shown`: no `shown` confirmation on this account;
- `start-unverified`, or `status-<status>` when not live;
- `factor-unproven`: `provenFactor` is null ("up to" is never applied);
- `pools-unknown`: affected allowances unknown, so no allowance is treated as doubled;
- `peak-exceptions-unknown` / `peak-exceptions-present`;
- `meter-basis-unknown` / `meter-includes-boost`: the meter may already reflect the boost;
- `overlapping-boosts`: two live boosts touch the same pool, an unknown pool, or `all` (which
  covers every model pool); factors are never multiplied, and `combinedUpTo` reports only the largest advertised factor.

Even a usable factor is informational: `headroomAdjustment` is always `none`, and recommendations
rank on the provider meter as read.

A grant is `usable` only while live, confirmed `shown` within the current renewal window, and with
a known `resetScope`. `beforeNextRenewal` says whether it lapses before the natural renewal. A
`--next-renewal-at` that has already passed is treated as unknown: the renewal it named has
happened, so every grant needs reconfirmation and `beforeNextRenewal` is null.

`confirmedShownAt` is when the grant's current version was last confirmed `shown`, whatever its age,
or `null`. It feeds the [Fable reset advice](#fable-resets-and-hard-work) and never makes a grant
`usable`.

A grant carries its `models` and `surfaces`, and `usableOnlyOn` restates them: `usable` holds
only on those models and surfaces, and `unknown` means the grant did not say.

## Calibration isolation

The sampler persists every reading unchanged. When a reading falls inside a recorded boost window
for its own account, it first leaves a local mark, and only then publishes the reading. If the
promotion history cannot be read or the mark cannot be written, the tick withholds that
provider's readings and reports `persistence-failed`, so a boosted reading is never stored
unmarked. With no promotion history at all, nothing is marked and nothing is withheld. The calibration job then excludes:

- marked readings, for any boost still recorded (expired included);
- readings inside a boost window that predate when that boost was entered, for the whole
  provider, since stored readings do not carry the native account and could not have been marked;
- in the same way, unmarked readings inside a window that were imported after the fact (they have
  no receipt time), or were observed while the version of the record then in force did not cover
  them when they were observed, or had been replaced or withdrawn by the time they were received.

A boost with no stated start is taken to run from the earliest time any version of its record
shows it: the observation, or `start.notAfter` when that is earlier. Re-recording a boost with a
narrower window releases the marks outside it.

Withdrawing a boost releases both. Candidates are isolated too: an unknown effect is still a
possible effect. The calibration report states `promotional.status` (`applied` with an `isolated`
count, or `unavailable` when the local history could not be read). Reset grants are not isolated
here; a usage drop after a redemption is handled by the reset-offer evidence checks.

### What the evaluator reads

The hourly Mac job finishes reading quota rows before it opens a read-only SQLite
transaction for all bindings and their marks. Creating the Postgres cursor alone does
not start the query. Reading the marks first could include a newly published reading
without the mark the sampler committed just before publishing it. A correction that
arrives before the SQLite snapshot applies to the rows already read. Later quota rows
and changes wait for the next report.

Each binding has its own sequence starting at one. A new store or a file that holds only pace
plans has no promotion history. If just one promotion table is missing, a sequence skips a
change, or a mark has no matching boost, the evaluator reports isolation as `unavailable`.
It keeps the readings in the private report and does not claim zero exclusions.

`projectPromotions` matches marks to each account's current boost before removing account
and offer identifiers. Version 1 keeps the provider, effective intervals, receipt deadlines
and distinct marked observation keys. The reader checks the allowed keys and a checksum over
these fields, including the version. A missing snapshot fails validation even when no boost
was expected. A complete snapshot with two empty lists is valid.

The Mac currently builds and consumes this snapshot in memory. A future handoff must pair
it with the corresponding quota history and verify the publisher and freshness separately.
The checksum detects damage within a snapshot. It cannot detect an older, intact snapshot.

## Contract for surplus guidance

Advice that targets pre-renewal surplus reads `promotions` from `capacity recommend` (or
`capacity promotions`) and must:

- use a boost only through `usableFactor`, never `maxFactor` or `combinedUpTo`;
- treat a grant as spendable only when `usable` is true (not `confirmedShownAt`), only on the models and surfaces in
  `usableOnlyOn` (an `unknown` there is not a match), and never add it to the natural renewal's
  headroom;
- use `expiresAt` / `beforeNextRenewal` as the use-by deadline for a grant, independent of the
  renewal;
- surface `availability: needs-reconfirmation` and the `uncertainty` lines to the supervisor
  rather than assuming the grant is still there;
- treat a `status: unavailable` block as no promotion information, not as no promotion.

## Storage

`~/.local/state/minsky/conductor/promotions.sqlite`, owner-only (`0600`) in the owner-only
conductor state directory. Rows are keyed by the derived binding and re-validated on read, so a
hand-edited row fails the read instead of being trusted. Local file only; no shared database
schema is involved.

If the file exists but cannot be read or written (wrong owner or mode, a symlink, an invalid
row), the sampler reports `persistence-failed` for any tick with readings and stores none of
them until the file is fixed. Postgres can be healthy at the same time. Deleting the file drops
the recorded promotions; restore it or re-enter them instead.
