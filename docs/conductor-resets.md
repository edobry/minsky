# Codex reset announcements

A global announcement tells Conductor when capacity **might** return. Only an account
reading can show whether the allowance actually changed. A single post can describe the
previous rollout and announce the next one.

## Check a notice

From the checkout, run `bun --no-env-file scripts/check-codex-reset.ts --preview`.
This reads two public endpoints without consulting or changing your stored notices. It
prints a status and UTC times in milliseconds. `scheduled` is an attributed promise.
`agreed` means two trackers interpreted the same post and deadline the same way.
A late, missing or conflicting report leaves the timing uncertain.

On a Mac already enrolled in local Conductor, Ops runs the check even when Cockpit
is closed. The job is separate from private allowance collection. It has no database
connection, provider credentials or model calls. It cannot use a saved credit or change
a plan. It sends a fixed anonymous GET to each tracker. As with any web request the
tracker receives the host's network address. It receives no account or usage fields.

## How Conductor checks sources

- [Codex Resets](https://codex-resets.com/llms.txt) documents the
  [v1 public API](https://codex-resets.com/api/openapi.json). The status response
  includes the source post, generation time and separate fields for the latest reset
  and the next schedule. Conductor ignores the watch prediction. It accepts only a
  regular reset with an attributed post, a narrow Pacific time expression and a
  matching scheduled instant. It resolves tomorrow relative to publication in Los Angeles.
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
Ops checks the due time each minute, normally fetching after five minutes and as often
as once a minute near a deadline. Network requests run together with an eight-second
budget each, a 64 KiB response limit and no redirects. The child has fifteen seconds.
A failed request increases the wait up to an hour. One overdue check suffices after sleep.

The private Conductor directory holds `codex-reset-notice.json` with up to 64 historical
entries, the active notice, source cursor, check times and retry state. The reader rejects
unsafe ownership or permissions. Failure remains visible without advancing the last
successful source read. Publication, public confirmation and local recovery are separate
times. A stale public response cannot prove that a reset took place.
