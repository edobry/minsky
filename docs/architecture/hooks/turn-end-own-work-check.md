# turn-end-own-work-check

**Event:** `Stop` · **Posture:** log only (`PUSH_ENABLED` is `false`) · **Override:**
`MINSKY_HOOK_OVERRIDE=turn-end-own-work-check` · **Module:**
`.minsky/hooks/turn-end-own-work-check.ts`

## What it catches

A chat that stops by itself although it could go on, or that leaves a question where nobody is
told about it:

1. **Open work.** No work is running and no timer is set, while the chat still owns a task it
   could start.
2. **Unfiled question.** The closing message asks the principal something and the chat has no
   open ask.

In either case the chat is meant to get one push before it stops: start a named task or say what
each one waits for; file the ask now. As shipped it only logs what it would have pushed, because
too many of those pushes were wrong (see [Measured](#measured)).

## How it decides

`decideOwnWork` is the whole decision. It gets the Stop input, the transcript, the task lookup,
the earlier pushes and the clock as arguments. The live guard and the replay call the same code.

**Open work** needs all of this:

- The Stop input has `background_tasks` and `session_crons` (Claude Code 2.1.353 and later), and
  both show nothing that works. Two background commands are waits and not work: the wait for an
  ask (`minsky tools asks wait-for-response …`), and a `minsky session pr` watch on one pull
  request, which keeps only its own task busy. Any other command counts as work.
- The principal wrote nothing since the previous stop, neither at the start of the turn nor
  while the chat was busy.
- The chat filed the task or took it on (session start, dispatch, claim, a status set to
  PLANNING or further), or it belongs to a work package the chat holds.
- The task is open and not BLOCKED, has no unfinished dependency and no open child, no other
  conversation has claimed it within 24 hours, and no open ask is about it.
- This chat has not been pushed about exactly this set of tasks before. A set that has changed
  counts as new.

**Unfiled question** reads the `ask` field of the app's `wrap_up` tool in this turn, otherwise the
last question in the last paragraph of the closing message. If the chat has any open ask, the
check is silent, because it cannot tell whether that ask is about the same question.

**The chat's own words are only used to stay silent**, never to fire: a sentence that says what a
task waits for or whose it is, a task handed to another chat, a spec that says "Backlog" or "do
not build it now", a statement that everything is paused, an offer to write something down, a
question that is only announced. What the chat said about a task counts until it takes the task up
again. If only one task is left and the chat asks or waits for
something, that is taken to be about this task.

## Limits

- The turn a Stop hook continued is never pushed again (`stop_hook_active`).
- At most 3 pushes in a chat and 20 in all chats, counted since the principal's last message or
  over 12 hours, whichever is shorter. Of the 3, at most 2 are for questions alone.
- A second push for the same reason says when the first one was.
- The database lookup, connection included, gives up after 2.5 seconds. A failed or late lookup,
  a missing list, an unreadable transcript or push store is logged as `could-not-look`. It is
  never a push.
- Workers (they end with `SubagentStop`) and runs without a person (`sdk-cli`) are left out.

## Records

- **Evaluation log** `own-work-evaluations.jsonl`: one line for every stop looked at, with the
  outcome, the reason of each condition, the task ids, why other open tasks were left out, and
  the **names** of the Stop input's fields and the lengths of its two lists. No contents.
- **Calibration log** `own-work-calibration.jsonl`: the same line for everything but silence,
  that is `push`, `held` (a limit held it back) and `could-not-look`.
- **Push store** `turn-end-own-work/` in the Minsky state folder: `pushes.jsonl` and the time of
  the principal's last message. Beyond 1,000 pushes the older half is dropped. While the check only logs, a would-be push counts as a push, so
  the limits behave as they would live.

## Measured

Replay of 929 recorded stops from 2026-12-20 to 22 (`scripts/replay-own-work-check.ts`). The rules
were tuned on one half of the chats and then frozen for the other half. Two readers labelled all 43
pushes by hand, the second without seeing the first labels. They agree on 35.

|                              | Pushes | Wrong, first reader | Wrong, second reader |
| ---------------------------- | ------ | ------------------- | -------------------- |
| Half used for tuning         | 19     | 3 (16%)             | 5 (26%)              |
| **Other half, rules frozen** | **24** | **8 (33%)**         | **10 (42%)**         |
| — of these: open work        | 8      | 4                   | 6                    |
| — of these: question only    | 16     | 4                   | 4                    |

The limit was one in five, so the check ships without pushing. The most common causes: tasks that a
chat had left unstarted or handed over on purpose, then polite offers taken for questions.

Some causes were fixed afterwards, where a fact allowed it, and the review of the change found more
faults. The same chats then give 19 and 21 pushes. Of the 20 labelled ones in the other half, the
first reader calls 4 wrong and the second 6. **This is not an independent measurement**, because the
rules were corrected after looking at these chats.

The replay is approximate: it rebuilds what was running from the transcript, takes today's
dependencies, and counts a claim refreshed after the stop as fresh at the stop.

## Switching it on

1. Label the `push` lines of the evaluation log from a few days, by the rule in [What it
   catches](#what-it-catches), with a second reader who does not see the first labels. Continue only
   if at most one in five is wrong. The Stop input of the desktop app must have been recorded (see
   below).
2. Set `PUSH_ENABLED` to `true`. In `registry-turn-end-guards.ts` add `advisoryEffect()`, remove
   `renderProbe` and give the entry a canary that produces a push.
3. Update this page, the entry in `hook-observers.mdc` and the description in
   `interceptor-descriptions.ts`.

A push is `additionalContext` on `Stop`: Claude Code continues the turn once and gives the chat
the text. No change to the dispatcher is needed. The `contextPriority` of 20 keeps the push first
if other Stop checks speak at the same time.

## Checking the Stop input of the desktop app

After the guard is live, let any chat in the app stop once, then read its newest line:

```bash
cat ~/.local/state/minsky/projects/*/own-work-evaluations.jsonl |
  jq -c 'select(.entrypoint == "claude-desktop") | {timestamp, stopInput}' | tail -1
```

`backgroundTasks` and `sessionCrons` must be numbers. `null` means that this version of the app
does not send the list, and condition 1 can never fire there.

## Covers

- A chat that stops by itself while it owns work it could start.
- A question to the principal that stands only in a closing message.

## Does not cover

- A chat that ends on an error: its Stop hook may not run. Not handled here; an hourly watch over
  all chats is planned.
- A chat that is busy with the wrong things.
- A question in a chat that already has an open ask about something else.
- A chat that ignores the push. It is not pushed again for the same tasks.
- A wait written as a home-made loop. It counts as work, so the check stays silent.
