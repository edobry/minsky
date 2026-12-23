# Messages about the Claude plan

Conductor tells the account owner on the phone when something about the Claude week needs to be
known. There are four events, each told once. Nothing has to be opened or asked for.

| Event                   | When                                                        | Sound  |
| ----------------------- | ----------------------------------------------------------- | ------ |
| Week renewed            | a stored reading shows a new week after the old one ended   | silent |
| Readings stopped        | 180 failed Claude checks in a row                           | silent |
| Use a reset now         | Fable is at 95% and a recorded reset is unused              | rings  |
| Shared week nearly full | the shared week is at 95%, with or without a recorded reset | rings  |

The two that ring are not sent when the week renews before the rest is used at the recent pace.
Silent messages arrive without a sound and wait. The messages look like this:

- `Claude week renewed Tue 2:00 AM. Now: Fable 1%, shared Claude week 4%. Next renewal Tue Jan 5, 2:00 AM.`
  Seen more than an hour late, it adds `Seen 5 h late: no reading until 7:10 AM.`
- `Conductor has had no Claude reading for 3 h. Last: 9:15 PM, Fable 40%, shared Claude week 35%. The week renews Tue Jan 5, 2:00 AM and I will not see it until readings return. Tell the Conductor chat.`
- `Fable is at 95%, shared Claude week 60%. Time to use a Fable reset (2 left, use by Feb 1, 9:00 AM): Fable goes to 0 and about 48 shared points come back. Claude > Settings > Usage. Week renews Tue Jan 5, 2:00 AM.`
- `Shared Claude week is at 95%, Fable 20%. At 100% all Claude work stops until it renews Tue Jan 5, 2:00 AM. No reset is recorded.`
  With a reset that helps, it says instead how many shared points come back.

Times are in the time zone of the Mac.

## How it runs

Local Ops runs the loop `capacity-notices` every five minutes on a Mac enrolled for
[sampling](conductor-history.md#tray-managed-sampling-and-calibration-on-macos). It uses no model and
asks no provider anything.

1. A child process (`scripts/notice-capacity.ts`) reads the stored weekly readings, the sampler's
   outcomes and the [recorded resets](conductor-promotions.md), works out what is true now and files
   it in a private local file, `plan-notices.sqlite` in the Conductor state folder.
2. Ops then sends what is waiting to the owner's own Telegram chat, the channel `principal.notify`
   uses. The child never has the settings of that channel.

The rules for using a reset are those of [`capacity recommend`](conductor-recommend.md#hard-work-and-a-recorded-fable-reset).
A reset that [looks used](conductor-recommend.md#noticing-a-used-reset) is not named again. To see
that, the child asks the database only for the steps in which a week fell, and only while a week is
at 95%, so a reset that stays recorded for months does not make the check larger.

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
- At most three messages in 24 hours, the ringing ones first, and one about stopped readings.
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

`lastRunAt` moves every five minutes. A tick fails, and `lastErrorAt` moves, when a source cannot be
read or a message was not delivered. The Ops log names the kind of failure without its details.

An empty `outcome` is waiting. The others are `baseline` (true at the first run), `sent`,
`unconfirmed` (may have arrived), `covered` (another message said it), `too-old` and `over-cap`.

To see what the loop would have said over the stored days, without sending anything:

```sh
bun scripts/notice-capacity.ts --replay "$(mktemp -d)"
```

It prints the time and kind of each notice. The texts hold real balances and go only to that folder.

## What it does not cover

- Ops not running, or the Mac off or asleep. The loop stops with it.
- A sampler that has not had a single Claude reading in the last day or so, and ChatGPT readings,
  which come only with activity.
- A reset that is not recorded and confirmed. Conductor cannot see it.
- Why readings stopped. See [sampling health](conductor-history.md#inspect-sampling-health).
- A second climb to 95% in one week after a reset was used. Only the first is told.
- Asking for a used reset to be recorded. `capacity recommend` says so when it is asked.
