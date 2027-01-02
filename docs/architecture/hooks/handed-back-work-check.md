# handed-back-work-check

**Event:** `Stop` (Claude); Codex also `PreToolUse` on its message tools · **Posture:** live (`HOLD_ENABLED` is `true`) · **Override:**
`MINSKY_HOOK_OVERRIDE=handed-back-work-check` · **Modules:**
`.minsky/hooks/handed-back-work-check.ts`, `handed-over-step.ts`, `open-answer.ts`, `codex-chat.ts`

## What it catches

A closing message that hands work back to the person, in one of two shapes:

- **A step to carry out.** "Create a key and add it in the settings", "the restart is yours to
  run", "can you paste the output?".
- **Their own question, left open.** They asked something, and the answer says "I haven't checked"
  or "I haven't established whether …".

The first hold asks two questions. May you do this step? Must the person do anything at all?
Being unable to do it one way does not show that the person has to do it. A permission refusal
still applies by every route. The check can ask for evidence. It grants no permission.

## Why the detector before it did not stop the pattern

`operator-deferral-detector` was built for the same failure, and the failure went on. Three
reasons, read from its log, its code and a recorded evening on which nine messages in a row asked
the person for two steps that turned out not to be needed:

1. **It never speaks.** It has only ever logged. Nothing it found reached an agent.
2. **It looks too late.** It reads a turn when the person's next message arrives. That evening it
   looked at the last request three seconds after the person had answered it.
3. **It listens for a reason, not for a request.** It knows "requires access", "I can't" and "shall
   I". It looked at all nine messages and matched none.

So this check speaks from its first day, runs before the turn ends, and reads the request itself.
It needs no stated limit, and an attempt in the same turn does not silence it: that evening the
agent had tried, and turned the refusal into a request.

## How it decides

`judgeMessage` gets three plain values: the closing text, what the person typed last, and the tool
calls since then. The text is the last message of the turn together with the words on the desktop
app's wrap-up card, if the card came after the turn's last stop.

**A step** (`handed-over-step.ts`) is one of these:

- asked for: "please open …", "you'll only have to paste …", "can you run …?";
- called the reader's own: "yours to run", "only you can do", "for you to merge", "needs a key from
  you";
- an instruction ("Open the menu") in a part of the text that speaks to the reader: under a heading
  or line such as "What I need from you", with "you" or "your" in the step, beside a request
  ("Please approve it. Then restart it."), or before "tell me when it is done".

These are not steps: quotes, code and tables; the writer's own plan; options under a question; a
pointer to look at a result; how to undo something; what somebody may do if they like; a decision
("yours to set"); what is so already ("open for you", "set for Monday").

**An open answer** (`open-answer.ts`) needs a question in the person's last message. Then:

- "I haven't checked …" or "I didn't look into …" counts whatever tools ran. A thorough answer to
  one half is how the other half gets dropped.
- "I haven't established …", "I couldn't verify …", "I can't tell" counts only when nothing was
  looked up since the question. After a look it may be the honest end of a real check. It is also
  left alone when the text says what was checked, or when the unknown lies in the future.
- What only the person knows ("whether you want …") never counts.

A call that never ran is no look: a hook stopped it, auto mode refused it, or the person declined
it. A look that ran and found nothing is one.

**What passes**, and is logged with its reason:

| Reason           | Example                                                     |
| ---------------- | ----------------------------------------------------------- |
| `approval`       | "Accept the card once it appears"; "tap Allow"              |
| `person-only`    | a passkey, a CAPTCHA, a one-time code, something on a phone |
| `money-or-usage` | a purchase, a plan, a usage reset                           |
| `asked-for`      | the person typed "how do I …" or "give me the steps"        |

A request to type a password is held on purpose. It is not one of the steps only the person can do.

Each act of a sentence needs a reason of its own: "approve the card and restart the service" is
held for the restart. The way to an act is no act: "open the app and tap Allow" passes. Words
beside the act give no reason: "restart the daemon so that your phone reconnects" is held.
"Confirm whether it still runs" asks for a look, not for a yes, and is held too. What the writer or
a program does is not the reader's act: "approve it so I can deploy it and restart the service"
passes.

## How often the check can hold a turn

The first hold covers a step or an unanswered question. Only a held step can get one further
hold before the next message the person types. It applies to the first different closing text
when the writer cites its own limit without addressing whether the step is needed. Repeating
the same blocked command is insufficient. A decision only the person can make, a physical
act or a code sent to their phone still counts as their part.

The writer can name another way to finish without the person, or say where it looked for the
capability and what it found. Check the task and memory. When there is no task, say so and
check memory and the relevant skills, tool folders or owner. The check reads the explanation.
It cannot establish that a search took place. A permission decision does not excuse a separate
request for work.

The chat's small hold record keeps a digest of the original step until a different answer
arrives. A duplicate cannot trigger the second hold. The second hold leaves no pending
digest, so a third cannot follow. Older records without the field allow no extra hold.
A message typed while the agent was working starts a fresh turn. A peer message, a background
notice or a compaction summary does not.

The step reader distinguishes an agent's own work list, advice about a possible notice, options
for a pending decision, a hypothetical walkthrough and a reported assignment to the writer.
It checks separate requests beside them.

A turn that another Stop hook continued is read like any other. `stop_hook_active` decides only
when the file cannot be read or written: such a turn is then not held again, so a broken file
cannot cause a loop.

## What the agent is told

The text quotes at most three steps and asks: was each tested as needed, is there a way without
it, is a yes all that is missing? For an open answer it asks which check would settle it, and
whether that can run now, "reading only what it needs and changing nothing". Then the agent keeps
its honest "not checked", or says in a line why the check cannot run. Both texts say that what was
refused stays refused by any route, so that a question about another way is not read as leave to
get around a refusal.

In Claude Code the person may already have seen the first closing message when Stop runs.
The feedback asks the agent to name a route that avoids the step or explain why it remains
necessary. An earlier request may still be visible even when the agent changes course.

## Records

- **Evaluation log** `handed-back-work-evaluations.jsonl`: one line for every closing message
  looked at, with the outcome (`hold`, `held-before`, `passed`, `silent`, `no-typed-message`,
  `transcript-unreadable`).
- **Calibration log** `handed-back-work-calibration.jsonl`: the lines with a finding, with the
  message as it was judged, so that a reviewer can judge them too. Quotes and code are blanked:
  what a chat pastes stays out of the logs.
- **After a hold**, the next closing message of that chat is logged with `afterHold`: `still` says
  whether it still hands work back, `typedSince` whether the person typed in between. That is the
  figure that says whether the check helps. It counts wording only: a step that stands is
  `still: true` although the agent did its part.

`scripts/replay-handed-back-work.ts` runs the check over recorded Claude chats and Codex chats
and counts the live log. Codex counts are printed separately and carry no transcript text:

```
bun scripts/replay-handed-back-work.ts --since 2026-12-22T00:00Z --list
```

## When it goes back to logging only

For a first hold, count it as wrong when the text gives no step and leaves no question open.
Both logs mark a follow-up about an agent's limit with `recheck: true`. Read that reply together
with the preceding step in the same stretch. Count the recheck as wrong if there was no real
handoff, the reply offers no limit, or it already establishes why the person must act or how the
agent can finish without them. A limit alone can leave the earlier step unresolved even if the
reply does not repeat it. Include these holds in the same sample and denominator.

The calibration review
reads this log whenever 10 new holds have come in, about every two days at the measured rate. Once
30 holds are read it decides: above one in five wrong, `HOLD_ENABLED` is set to `false`. Whether a
step could have been avoided is a separate label and does not count as wrong.

## Measured

The shipped code over recorded chats, run on 2026-12-30:

| Closing messages               | 15–21 December | 22–29 December |
| ------------------------------ | -------------- | -------------- |
| Looked at                      | 741            | 3,113          |
| Held: a step                   | 30             | 49             |
| Held: an open answer           | 18             | 15             |
| Not held: held once before     | 4              | 29             |
| Passed, for one of the reasons | 8              | 27             |
| No typed message in the chat   | 36             | 513            |

- **Wrong:** all 112 holds of December were read by the author of the check. 5 gave no step (2 and
  3), and none of the 33 open answers was wrong. The wordings were tuned on both weeks, so expect
  more in live use.
- **An older style of writing:** in August, 4,890 closing messages gave 127 holds. 53 holds of its
  last ten days were read only after the wordings had been tuned on the rest: 11 were wrong. Four
  of those 11 are recognised as no step since.
- **Missed:** of 118 random December messages that speak to the reader and were not flagged, 5 did
  give a step (three of the five are found since). Scaled up, the check finds about three in four
  of the steps there are.
- **Time:** about 2 ms on the largest chat (301 MB). The dispatcher has parsed the chat already.

## Does not cover

## Codex

The same judgement runs in Codex at two places: before `request_user_input_async`,
`send_message_to_user_async` or `request_user_input` shows anything, and at `Stop`. Question
tools are judged on their titles, not their options. A refusal of a message tool can be sent
again unchanged. The same step at `Stop` then passes. One hold covers both places between two
messages the person typed. A reply to a question card starts a new stretch. Codex does not get
Claude's second recheck hold. A `Stop` hold is `{"decision":"block","reason":…}` with exit 0.
A chat file that cannot be read holds nothing, and the log says so. A `codex exec` prompt counts
as the typed stretch start. Listing the entries is not trust: the person reviews them in Codex
with `/hooks`.

- **Steps inside a filed ask or in the composing tool's input.** Not handled yet. They were rare:
  14 of 3,063 asks in two weeks.
- **The app's question tool.** Its option labels say what the agent will do, so the recogniser
  misreads them.
- **A request that names no step** ("Waiting on you: the three settings from my last message"), one
  whose words do not say who acts ("approve it so I can go on, then restart the Mac"), and other
  wordings it does not know. If a missed case costs the person a reply, the next step is a
  model that confirms candidates, not another pattern (ADR-024).
- **A chat the person never typed in.** Its messages go to the chat that started it.
- **Workers and runs without a person** (`sdk-cli`).
