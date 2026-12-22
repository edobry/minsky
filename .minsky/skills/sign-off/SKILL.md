---
name: sign-off
description: >-
  When Eugene says in the coordinating chat that he is stepping away ("going to
  bed", "back tomorrow"): collect the open questions, rank them, and give him
  one list of at most five. Never start it on a guess.
user-invocable: true
---

# Sign-Off

Eugene gets one short list of the questions that would stop work while he is away, and answers them
before he leaves.

## When it starts, and who runs it

It starts when Eugene says he is stepping away: "going to bed", "stepping away", "back tomorrow" or
words that plainly mean it. The chat that coordinates the others runs it, when he says it there.

Do not start it on a guess. A late hour, a long silence or a goodbye to one topic is not him
leaving. If his words are unclear, ask.

"Before he is back" means the time he gave. If he gave none, assume the next morning, and say so in
the list.

## Steps

1. **List the open asks for him** with `asks_list`: state `suspended`, `summary: true`, and a
   `limit` high enough that nothing is cut off. Keep the rows whose `routingTarget` is `operator`.
   If the list cannot be read, tell him that. Never present it as no questions.
2. **Leave out** machine-made records (commit authorizations, review requests, automatic failure
   notices) and asks already answered in a chat. Record such an answer on its ask with
   `asks_respond`.
3. **Ask each running chat once** for the question it is most likely to need him for next. Ask it
   to reply with the ask it has or files for that question, or with "none". One message per chat,
   no follow-up. Wait up to ten minutes, then name the chats that did not reply.
4. **Rank.** Read the likely candidates in full with `asks_get`, and check that what they describe
   is still true. An old ask may have been overtaken.
5. **Give Eugene one list.**

## Ranking

1. Questions that stop work now, or have a deadline before he is back.
2. Among the rest of those, what blocks the most work goes first.
3. Everything else is only counted: "30 more are open." If any of those also stops work and did not
   fit, say how many.

"Stops" needs something you can name: a task, a pull request or a chat that cannot continue, taken
from the ask or the task record. A question that is merely old or important does not qualify. Five
is a ceiling. Two is a good list, and so is none.

## The list

At most five questions, numbered, most urgent first. Each is complete in itself:

- what is wanted
- why now
- the choices
- the recommendation, and whose it is
- what stops without an answer, and by when
- the web link to its ask

No question appears twice: when two asks or a chat's reply put the same question, keep one and link
the ask. Write it as `communication-contract.mdc` says for questions to him, and link as
`cockpit-deeplinks.mdc` says for the surface you are on. In a Claude app chat that means the `link`
field of the ask.

## His answers

Record each answer on its ask with `asks_respond`, in his words, and tell the chat that filed it.
No chat asks him for a second yes. An answer covers only what its ask names. If he answered part of
a question, the rest stays open.

## Questions that come up later

A question that first comes up after the list becomes an ask and waits. The chat carries on with
work that does not need the answer. It does not message him about it or guess the answer.

## The hourly watch

While he is away, a program looks once an hour for three things: chats that stopped although they
have work of their own, a broken main branch, and a reviewer without quota. It uses no model.

1. **Start it once he has the list**, in this chat and in the Minsky folder, with Bash and
   `run_in_background: true`. Then end your turn.

   ```
   bun scripts/hourly-watch.ts --execute --start
   ```

2. **When it ends, it wakes you.** Do the steps it prints, with the messages word for word, and
   nothing else. The last step starts it again, without `--start`.
3. **His next typed message in this chat ends it.** It then prints a short report for him, with the
   usage as a number. If his message only answered the list, record the answers and start the watch
   again with `--start`.
4. **If it ends with an error,** start it once more without `--start`. If that fails too, tell him
   when he is back that nobody looked, and since when.
