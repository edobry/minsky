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
the background. An ask whose receipt the chat cannot use gets another command, whose answer cannot
be claimed (see below).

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
- The Stop input has `background_tasks` (Claude Code 2.1.353 and later), and no running command
  in it contains `asks wait-for-response` with this ask's id, its `ask#N` id or the first eight
  or more characters of its id among the arguments. A wait counts wherever it stands in a
  command, also inside a loop, and wherever the id stands: options may come first. The value of
  `--waiter-id` is not taken for an id.
- The turn was not continued by a Stop hook (`stop_hook_active`).

Claude Code documents `background_tasks` as the tasks in flight, each with a `status`, and does
not list the values of `status`. An entry that carries a `status` counts as running only when it
says `running`. An entry without one counts as running.

## The command it names

The wait command needs the receipt (`waiterId`) the chat passed when it filed the ask. The check
takes it from the chat's own record: the latest wait command that an asks tool returned for this
ask, anywhere in the transcript. Only the asks tools count as a source: a task spec that quotes a
wait command is not one. So a chat that has lost the receipt from its context, after a
compaction or because the ask is older than this check, still gets a command it can claim with.
The command is built from the two ids, never copied from a tool result.

Before naming that command the lookup checks that the receipt can still take the answer: the ask
must still store the value made from this receipt and the ask's present wording. The lookup uses
the domain's own function for this, the one the wait command uses.

## An ask without a usable receipt gets a wait that cannot be claimed

If there is no such receipt (the ask was filed without one, its wording was edited since, or the
record does not show the command), the check holds all the same and names another command:

```
for n in $(seq 96); do minsky tools asks wait-for-response <id> --timeout-seconds 1800 | grep -Eq '"(resolved|terminal)": *true' && break; sleep 20; done
```

A wait without a receipt ends by itself after 30 minutes at the latest, and exits 0 whether or not
the answer came. The loop repeats it until its output says that the ask was answered or has ended
another way. Claude Code wakes a chat when the whole background command ends, so the chat is woken
once, when the answer is there. The rounds are counted. After two days without an answer the
command ends and the chat is woken to look. A wait that fails at once (the ask is gone, the
database cannot be reached) ends the command after about half an hour, with the errors in its
output, and does not run for ever.

The answer such a wait reports cannot be claimed. The hold marks the ask "no receipt" and says
not to act on it: the loop only tells the chat when the ask is answered. The chat then reads the
ask by its id for reporting only, and acts only after a successful claim or separate explicit
operator confirmation. A chat that has the receipt somewhere uses the claimable command instead. The ids of these asks are also in the log (`withoutReceipt`). In the
replay 60 of 71 open asks without a wait were of this kind. Not handled yet: giving such an ask a
new receipt. Once that exists, this branch can name the command that returns it.

## One wait for each ask

The wait command waits for one ask, so a chat with several open asks runs one wait for each. One
running wait uses 90 to 150 MB of memory and no model calls. With the five asks a hold can name,
that is 450 to 750 MB for each hold. The most asks one chat had open without a wait at one stop
in the replay was 10: all of them waited for would be 0.9 to 1.5 GB. The hold also says to
cancel an ask that is no longer needed. One wait for all asks of a chat would use one process; it
needs a change to the wait command, which this check does not make.

## Limits

- The turn a Stop hook continued is never held again.
- One hold names at most 5 asks, oldest first, and counts the rest.
- At most 3 holds for one ask in one chat within 12 hours. A command that fails where the chat
  runs it would otherwise hold every stop. A hold counts for every ask it covers, also the ones
  it only counts as "more", so a chat with many open asks is held 3 times and not 3 times for
  each 5 of them. Further stops are logged as `limit`.
- The database lookup, connection included, gives up after 2.5 seconds. A failed or late lookup,
  a Stop input without `background_tasks`, a stop without a transcript, or an unreadable hold
  store is logged as `could-not-look`. It is never a hold. A failed query is logged by its
  cause, not by the query text.
- The query returns at most 50 asks, and only of the kinds the chat acts on.
- Workers (they end with `SubagentStop`) and runs without a person (`sdk-cli`) are left out.

The lookup reads the ask table directly, as the wait command does. It does not go through
Minsky's server, so it works while the server restarts.

## Records

- **Evaluation log** `unwaited-ask-evaluations.jsonl`: one line for every stop looked at, with
  the outcome (`hold`, `silent`, `limit`, `could-not-look`), the reason, the ids of the asks
  named, the ids of the asks without a usable receipt, and the number of background commands. No
  title, no question, no receipt.
- **Calibration log** `unwaited-ask-calibration.jsonl`: the same line for everything but silence.
- **Hold store** `turn-end-unwaited-ask/holds.jsonl` in the Minsky state folder: time,
  conversation and ask ids of each hold. Beyond 1,000 holds the older half is dropped.

## Measured

`scripts/replay-unwaited-ask-check.ts` runs the decision over recorded chats and today's ask
table. Over the stops of 2026-12-20 to 24, run on 2026-12-24:

| Stops                                                        | Count |
| ------------------------------------------------------------ | ----- |
| Looked at, in 59 chats                                       | 2,409 |
| Silent: no open ask of this chat                             | 933   |
| Silent: the turn was continued by a Stop hook                | 290   |
| Silent: a wait runs for every open ask                       | 209   |
| Held                                                         | 131   |
| Not held: the same ask was held three times before (`limit`) | 846   |

The 131 holds cover 71 asks in 13 chats. 60 of the 71 have no usable receipt, so their hold names
the wait that cannot be claimed. A live chat starts the waits after a hold, and its later stops
are then silent. The replay cannot start a wait, so it holds the same asks three times in every
12 hours and then counts `limit`: 71 asks in 13 chats is the nearer figure for live use. A chat
that ignores every hold is the replay's case. The most one chat got there was 36 holds in the
five days, for asks it kept filing.

The replay is approximate. It rebuilds what was running at each stop from the transcript, where a
background command counts as running from its start until its end is reported. An ask counts as
open from the time it reached the operator until it was answered or closed. A receipt counts as
usable when the transcript up to the stop shows its command; edits are not replayed.

### The lookup against its 2.5 seconds

Run as a new process each time, against the local database, on 2026-12-24: 12 lookups took 143 to
809 ms, connection included, 11 of them under 240 ms. The sibling `turn-end-own-work-check` has run live since 2026-12-22
with the same limit and the same way to the database. It does not look on every stop: of its
1,280 logged stops, 44 took 150 ms or longer, 7 of those between 1 and 2.5 s, and 4 ran past the
limit. So a slow lookup happens on a busy machine. A lookup that runs past the limit is logged as
`could-not-look`, and that stop is not held. A longer limit would fit: the guard's own budget in
the registry (3 s) and the Stop dispatcher's summed timeout in `.claude/settings.json` would rise
by the same amount.

## Covers

- A chat that stops while an ask it filed is open and no wait for it runs.
- An ask whose receipt the chat no longer has in its context, when its record still shows it.
- An ask filed without a receipt, or edited since: the chat is woken by a wait it cannot claim
  with, and told so.

## Does not cover

- Claiming the answer of an ask without a usable receipt: the chat can report it, and acts only
  after the operator confirms separately.
- A wait that Claude Code lists with a `status` other than `running` although it still runs: the
  check would then hold a chat that is being woken. The values of `status` are not documented.
- The app is closed or the computer sleeps: the wait itself pauses then.
- A chat that ends on an error: its Stop hook may not run.
- A chat that ignores the hold. It is logged, and held at most three times in 12 hours for the
  same ask.
- A dated promise with no ask and no timer.
- A client other than Claude Code: it gets no wait command and keeps its turn open instead.
