# Conductor: temporary usage boosts and expiring reset grants

Providers sometimes run a dated promotion ("up to 2x usage until …") or hand an account a
one-off limit reset with its own use-by time. Conductor records these as structured,
operator-entered facts per signed-in account, reports them beside capacity recommendations, and
keeps observations taken during a boost out of calibration. It never applies an advertised factor
to a balance, never redeems anything, and never polls or scrapes a provider.

## What is and is not known automatically

No provider usage field that names a promotion, its window or its factor has been verified. The
Claude usage cache adapter reads `utilization.limits` and the weekly shares; the Codex adapter
reads rate-limit lines. So every promotion is entered by the operator:

- a **public announcement** is a _candidate_ only;
- what the operator saw **on their own account** is a structured _confirmation_
  (`shown` / `not-shown`, with the instant it was seen).

The provider meter is always used as read. If the provider already folded a boost into its
percentages, nothing here scales them again.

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

What was seen on the account at 18:29 EST on 21 Dec 2026: "up to 2x usage until Jan 3, 4 PM
PT, plus a limit reset to use by Dec 25, 2:59 AM EST". The public announcement gives Dec 21 as
the start date. The exact start, peak exceptions, the reset's scope, the affected pools and the
actual factor are **unverified**, so they are entered as `null` / `unknown`. The pre-existing
Fable resets and the natural renewal at 02:00 EST on Tue 22 Dec are separate and are not entered
here.

The boost, as a candidate from the announcement:

```bash
BOOST='{"id":"ultra-boost-2026-12","provider":"anthropic","plan":"ultra","source":"public-announcement","observedAt":"2026-12-21T18:29:00-05:00","timezone":"America/Los_Angeles","start":{"exact":null,"notBefore":"2026-12-21T00:00:00+14:00","notAfter":"2026-12-22T00:00:00-12:00"},"endsAt":"2027-01-03T16:00:00-08:00","terms":{"kind":"usage-boost","maxFactor":2,"provenFactor":null,"pools":null,"models":null,"surfaces":null,"peakExceptions":"unknown","meterBasis":"unknown"}}'
minsky observability capacity promotion record --account-binding "$B" --record "$BOOST"            # preview
minsky observability capacity promotion record --account-binding "$B" --record "$BOOST" --execute  # apply
```

The reset grant, as seen on the account:

```bash
GRANT='{"id":"ultra-reset-2026-12","provider":"anthropic","plan":"ultra","source":"operator-observed","observedAt":"2026-12-21T18:29:00-05:00","timezone":"America/New_York","start":{"exact":null,"notBefore":null,"notAfter":"2026-12-21T18:29:00-05:00"},"endsAt":"2026-12-25T02:59:00-05:00","terms":{"kind":"reset-grant","count":1,"resetScope":null,"models":null,"surfaces":null}}'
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

Confirming the boost makes it operator-reported rather than a candidate; it still yields no
usable factor while the factor, pools, peak exceptions and meter basis are unknown.

After the natural renewal (02:00 EST Tue 22 Dec), the grant is still valid until 25 Dec but its
availability reads `needs-reconfirmation`. Check the account and confirm again with the new
instant if it is still shown, or with `--availability not-shown` if it is gone.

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

`capacity recommend` carries the same view per assessed account under `promotions`, using the
renewal it just read.

## How promotions are evaluated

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
  provider, since stored readings do not carry the native account and could not have been marked.

Withdrawing a boost releases both. Candidates are isolated too: an unknown effect is still a
possible effect. The calibration report states `promotional.status` (`applied` with an `isolated`
count, or `unavailable` when the local history could not be read). Reset grants are not isolated
here; a usage drop after a redemption is handled by the reset-offer evidence checks.

## Contract for surplus guidance

Advice that targets pre-renewal surplus reads `promotions` from `capacity recommend` (or
`capacity promotions`) and must:

- use a boost only through `usableFactor`, never `maxFactor` or `combinedUpTo`;
- treat a grant as spendable only when `usable` is true, only on the models and surfaces in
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
