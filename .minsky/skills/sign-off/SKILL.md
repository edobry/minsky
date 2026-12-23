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

1. **List the open asks for him:** `asks_list` with `state: "suspended"`, `summary: true`,
   `allProjects: true`, `limit: 1000`. Keep `routingTarget` `operator`. An unread or `truncated`
   list is not "no questions": tell him. Rows carry no deadline; use (no output: failed)
   `minsky tools asks list --state suspended --all-projects --limit 1000 | jq '.truncated, .returned, (.asks[]|select(.deadline)|{id,deadline})'`
2. **Leave out** machine-made records (commit authorizations and the like) and asks
   answered in a chat, once recorded as "His answers" says.
   Approvals stay.
3. **Ask each running chat once** (`list_sessions`, `limit: 100`: `working`, `needs_input` or
   `isRunning`; in a terminal, `ListAgents`) for the question it most likely needs him for next:
   the ask it has or files, or "none". No follow-up. After ten minutes, name the silent chats.
4. **Rank.** Read likely candidates with `asks_get` and check they still hold.
5. **Give Eugene one list.**

## Ranking

1. Questions that stop work now or are due before he is back (a deadline alone is enough),
   the most blocking first.
2. Only count the rest: "30 more are open." Say how many of those also stop work.

"Stops" needs a named task, pull request or chat that cannot continue, from the ask or task record.
Old or important is not enough. Five is a ceiling; two is a good list, and so is none.

## The list

At most five questions, numbered, most urgent first. Each is complete:

- what is wanted
- why now
- the choices
- the recommendation, and whose it is
- what stops without an answer, and by when
- the web link to its ask

Never list one question twice (two asks, or a chat's repeat). Write and link as
`communication-contract.mdc` and `cockpit-deeplinks.mdc` say.

## His answers

- **In full, typed in a chat (approvals too):** `asks_respond` with `chat` (the id of the chat he
  typed in), `quote` (some of his exact words, in whole words) and, when the ask has options,
  `option`. Minsky finds the message in that chat's file, reads all of it, and records the answer as
  his. He gives no second yes on the ask.
- **It says nothing was recorded:** the ask is still open. An approval needs a message of
  agreement and nothing else: one word Minsky does not know there, and it is refused, and the
  reason names the word. A choice needs the option named by its label, its number or a word only
  it has. If the reason is one of these, ask him once more, in one line.
  If the words were not found, quote him exactly. Do not record it without `chat` and `quote`
  instead: that closes the ask under your name and opens nothing.
- **A partial answer:** not `asks_respond`, which closes it. `asks_edit` the `question` (his
  answer, then what is still open) and `options`; if rejected on form, add
  `acknowledgeFormWarnings: true`.

The filing chat's wait ends on the recorded answer. After an edit its wait is over: it works on
and rereads the ask when he is back or it is told. An answer covers only what its ask names, not
what the question mentions beside it.

## Questions that come up later

A later question becomes an ask, filed by the chat that has it, and waits. Carry on with work that
does not need the answer; do not message him or guess. Except an incident only he can fix:
`asks_create` with `severity: "incident"` pages his phone; send nothing else. While he is still
replying, leave out the severity and say it in chat.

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
   usage as a number. If his message only answered the list, do what "His answers" says and start
   the watch again with `--start`. An answer he gives through a web link does not end it.
4. **If it ends with an error,** start it once more without `--start`. If that fails too, tell him
   when he is back that nobody looked, and since when.
