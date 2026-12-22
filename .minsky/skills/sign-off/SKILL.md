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
   answered in a chat, except approvals.
3. **Ask each running chat once** (`list_sessions`, `limit: 100`: `working`, `needs_input` or
   `isRunning`; in a terminal, `ListAgents`) for the question it most likely needs him for next:
   the ask it has or files, or "none". No follow-up. After ten minutes, name the silent chats.
4. **Rank.** Read the likely candidates in full with `asks_get`, and check that what they describe
   is still true.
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

- **`authorization.approve`, a yes or part of one:** give him the web link to answer there. Record
  and edit nothing: your record uses the ask up, unapproved. Tell the filing chat only that
  he was sent the link; it waits for the ask itself.
- **Else in full (a no to an approval too):** `asks_respond`, in his words.
- **A partial answer:** not `asks_respond`, which closes it. `asks_edit` the `question` (his
  answer, then what is still open) and `options`; if rejected on form, add
  `acknowledgeFormWarnings: true`.

Otherwise message the filing chat his exact words, time and chat to read there: its wait misses a
chat's record. After an edit its wait is over: it works on and rereads the ask when he is back or it
is told. Except for approvals, no chat asks him for a second yes. An answer covers only what its ask
names.

## Questions that come up later

A later question becomes an ask, filed by the chat that has it, and waits. Carry on with work that
does not need the answer; do not message him or guess. Except an incident only he can fix:
`asks_create` with `severity: "incident"` pages his phone; send nothing else. While he is still
replying, leave out the severity and say it in chat.
