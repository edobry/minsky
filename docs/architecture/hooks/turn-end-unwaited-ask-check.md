# turn-end-unwaited-ask-check

**Event:** `Stop` · **Posture:** live (`HOLD_ENABLED` is `true`) · **Override:**
`MINSKY_HOOK_OVERRIDE=turn-end-unwaited-ask-check` · **Module:**
`.minsky/hooks/turn-end-unwaited-ask-check.ts`

## What it catches

A chat that stops while an ask it filed is still open and nothing will wake it when the answer
comes. An answer reaches a stopped chat only through the background wait that `asks_create` hands
back as `waitCommand`. A chat that does not start it learns of the answer only when somebody
writes to it again.

The chat gets one hold before it stops: the ids of the asks and, for each, the command to start in
the background. An ask for which no such command exists is logged and not held (see below).

## How it decides

`decideUnwaitedAsks` is the whole decision. It gets the Stop input, the transcript, the ask
lookup, the earlier holds and the clock as arguments. The live guard and the replay call the same
code. It reads state only. It does not read the closing message, and it does not ask the chat
whether the answer matters for its remaining work.

It holds when all of this is true:

- An ask is in state `suspended` and routed to the operator.
- The ask's `filedByAgentId` names this conversation.
- Its kind is one the asking chat acts on: `authorization.approve`, `direction.decide`,
  `capability.escalate`, `stuck.unblock` or `information.retrieve`. A `coordination.notify` ask
  only informs, and a `quality.review` ask is answered by a machine.
- The Stop input has `background_tasks` (Claude Code 2.1.353 and later), and no command in it
  contains `asks wait-for-response` followed by this ask's id, its `ask#N` id or the first eight
  or more characters of its id. A wait counts wherever it stands in a command, also inside a
  loop.
- The turn was not continued by a Stop hook (`stop_hook_active`).

## The command it names

The wait command needs the receipt (`waiterId`) the chat passed when it filed the ask. The check
takes it from the chat's own record: the latest wait command that an asks tool returned for this
ask, anywhere in the transcript. So a chat that has lost the receipt from its context, after a
compaction or because the ask is older than this check, still gets a command it can claim with.
The command is built from the two ids, never copied from a tool result.

Before naming that command the lookup checks that the receipt can still take the answer: the ask
must still store the value made from this receipt and the ask's present wording. The lookup uses
the domain's own function for this, the one the wait command uses.

## An ask without a usable receipt is logged, not held

If there is no such receipt (the ask was filed without one, its wording was edited since, or the
record does not show the command), the check does not hold. It logs the stop as `no-receipt` with
the ask's id. The only wait such an ask can have ends after 30 minutes at the latest, so a chat
told to keep one running would be woken every 30 minutes for as long as the ask is open, and
could still not claim the answer. In the replay 60 of 71 open asks without a wait were of this
kind, in 12 chats, one of them with 14. Not handled yet: giving such an ask a new receipt. Once
that exists, this branch can name the command that returns it.

## One wait for each ask

The wait command waits for one ask, so a chat with several open asks runs one wait for each. One
running wait uses 90 to 150 MB of memory and no model calls. With the five asks a hold can name,
that is 450 to 750 MB. One wait for all asks of a chat would use one process; it needs a change to
the wait command, which this check does not make.

## Limits

- The turn a Stop hook continued is never held again.
- One hold names at most 5 asks, oldest first, and counts the rest.
- At most 3 holds for one ask in one chat within 12 hours. A command that fails where the chat
  runs it would otherwise hold every stop. Further stops are logged as `limit`.
- The database lookup, connection included, gives up after 2.5 seconds. A failed or late lookup,
  a Stop input without `background_tasks`, or an unreadable hold store is logged as
  `could-not-look`. It is never a hold.
- Workers (they end with `SubagentStop`) and runs without a person (`sdk-cli`) are left out.

The lookup reads the ask table directly, as the wait command does. It does not go through
Minsky's server, so it works while the server restarts.

## Records

- **Evaluation log** `unwaited-ask-evaluations.jsonl`: one line for every stop looked at, with
  the outcome (`hold`, `silent`, `no-receipt`, `limit`, `could-not-look`), the reason, the ids of
  the asks held, the ids of the asks without a usable receipt, and the number of background
  commands. No title, no question, no receipt.
- **Calibration log** `unwaited-ask-calibration.jsonl`: the same line for everything but silence.
- **Hold store** `turn-end-unwaited-ask/holds.jsonl` in the Minsky state folder: time,
  conversation and ask ids of each hold. Beyond 1,000 holds the older half is dropped.

## Measured

`scripts/replay-unwaited-ask-check.ts` runs the decision over recorded chats and today's ask
table. Over the stops of 2026-12-20 to 24, run on 2026-12-24:

| Stops                                                        | Count |
| ------------------------------------------------------------ | ----- |
| Looked at, in 59 chats                                       | 2,371 |
| Silent: no open ask of this chat                             | 921   |
| Silent: the turn was continued by a Stop hook                | 287   |
| Silent: a wait runs for every open ask                       | 200   |
| Not held: only asks without a usable receipt (`no-receipt`)  | 750   |
| Held                                                         | 25    |
| Not held: the same ask was held three times before (`limit`) | 188   |

The 25 holds are for 11 asks in 5 chats. A live chat starts the wait after the first hold, and its
later stops are then silent. The replay cannot start a wait, so it holds each ask up to three
times and then counts `limit`: 11 is the nearer figure for live use. The 750 `no-receipt` stops
are for 60 asks in 12 chats.

The replay is approximate. It rebuilds what was running at each stop from the transcript, where a
background command counts as running from its start until its end is reported. An ask counts as
open from the time it reached the operator until it was answered or closed. A receipt counts as
usable when the transcript up to the stop shows its command; edits are not replayed.

## Covers

- A chat that stops while an ask it filed with a receipt is open and no wait for it runs.
- An ask whose receipt the chat no longer has in its context, when its record still shows it.

## Does not cover

- An ask filed without a receipt, or edited since: logged, not held.

- The app is closed or the computer sleeps: the wait itself pauses then.
- A chat that ends on an error: its Stop hook may not run.
- A chat that ignores the hold. It is logged, and held at most three times for the same ask.
- A dated promise with no ask and no timer.
- A client other than Claude Code: it gets no wait command and keeps its turn open instead.
