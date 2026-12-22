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
   list is not "no questions": tell him. Rows carry no deadline; get them with (no output: failed)
   `minsky tools asks list --state suspended --all-projects --limit 1000 | jq '.returned, (.asks[]|select(.deadline)|{id,deadline})'`
2. **Leave out** machine-made records (commit authorizations, review requests, failure notices)
   and asks already answered in a chat (see "His answers").
3. **Ask each running chat once** (`list_sessions`, `limit: 100`: `working`, `needs_input` or
   `isRunning`; in a terminal, `ListAgents`) for the question it most likely needs him for next:
   the ask it has or files, or "none". No follow-up. After ten minutes, name the silent chats.
4. **Rank.** Read the likely candidates in full with `asks_get`, and check that what they describe
   is still true. An old ask may have been overtaken.
5. **Give Eugene one list.**

## Ranking

1. Questions that stop work now or are due before he is back, the most blocking first.
2. Only count the rest: "30 more are open." Say how many of those also stop work.

"Stops" needs a named task, pull request or chat that cannot continue, from the ask or task record.
Old or important is not enough. Five is a ceiling.

## The list

At most five questions, numbered, most urgent first. Each is complete in itself:

- what is wanted
- why now
- the choices
- the recommendation, and whose it is
- what stops without an answer, and by when
- the web link to its ask

Never list a question twice; keep one ask. Write and link as `communication-contract.mdc` and
`cockpit-deeplinks.mdc` say; in a Claude app chat, use the ask's `link`.

## His answers

- **`authorization.approve`, a yes:** give him the web link to answer on the ask itself. Record
  and edit nothing: your record is no approval and uses the ask up.
- **All else in full, a no to an approval too:** `asks_respond`, in his words.
- **A partial answer:** not `asks_respond`, which closes it all. `asks_edit` the `question` (his
  answer, then what is still open) and `options`; if rejected on form, add
  `acknowledgeFormWarnings: true`.

Message the filing chat his exact words, their time and the chat they are in, to read there: its
wait misses an answer a chat recorded. After an edit, say its wait ended: wait anew, without a
`waiterId`. No second yes. An answer covers only what its ask names.

## Questions that come up later

A later question becomes an ask and waits. Carry on with other work; do not
message him or guess. Except an incident only he can fix: `asks_create` with `severity: "incident"`
pages his phone; send nothing else. While he is still replying, say it in chat.
