# Ask Mutation Command Reference

## Overview

An Ask is a structured question routed to a resolver (ADR-008). Four commands mutate one after it
exists, and picking between them is the whole of this document — they are close enough in shape to
be confused, and three of the four are irreversible in a way the fourth is not.

**The discriminating question is what you are changing**, not how much:

| You want to change                                                                 | Command        | Changes `state`?  |
| ---------------------------------------------------------------------------------- | -------------- | ----------------- |
| What the ask SAYS — question, title, options, context refs                         | `asks_edit`    | No                |
| Where the ask POINTS — parent task, or a routing target the router failed to write | `asks_repair`  | No                |
| Answering it — the resolver's decision, recorded                                   | `asks_respond` | Yes → `closed`    |
| Retiring it unanswered, with a record of who retired it                            | `asks_cancel`  | Yes → `cancelled` |

The first two are non-terminal and repeatable; the last two are terminal and are not.

## `asks_repair` — graph and routing fields

```bash
minsky tools asks repair <id> [--parent-task-id <mt#N>] [--repair-routing-target] [--editor <id>]
```

`id` accepts a full UUID, an unambiguous prefix (≥8 hex chars), or an `ask#N` short id.

### Why this is not part of `asks_edit`

`EditAskFields` (`packages/domain/src/ask/repository.ts`) is deliberately content-only. Its own
docblock states that lifecycle, routing and service-window fields "are owned by their respective
mechanisms (state machine, router, reaper) and are NOT reachable through `updateContent`." That
boundary is about who may REWRITE a field, and it is correct.

What it did not answer is what happens when the owning mechanism gets a field wrong, or never
writes it. `asks_repair` is that answer — a separate verb for correcting a mechanism's output,
rather than a widening of the surface a producer may rewrite.

### `--parent-task-id` — move the ask to a different parent

- The target task must exist. A reparent to a task nothing resolves is **refused**: every consumer
  that walks the graph from the parent side (`listByParentTask`, the cockpit task page, the sweeps)
  would simply never see the ask again.
- A **terminal** target task is **allowed**. Moving an ask onto a task that has since closed is a
  legitimate correction of the historical record, and the stale-suspended sweep no
  longer closes asks on parent-terminal for the class where that mattered.
- Reparenting to the parent it already has is refused as a no-op.

### `--repair-routing-target` — fill a target the router never persisted

**This flag takes no value, and that is the security property, not an ergonomic choice.** A verb
that set `routingTarget` from caller input would let an agent address an ask to itself and route
around the operator entirely. So:

1. There is no parameter that can name a target.
2. The value is re-derived by re-running the router (`policyFirstRoute` →
   `routeResultToOutcomeWrite`), so what lands is what the router itself would have chosen —
   including the rule that a creator-specified `"operator"` beats the kind→target default.
3. An ask that **already carries** a target is refused. Filling an absent field is a repair;
   replacing a present one is a re-route, and this verb is not that.

If the router would now resolve the ask by POLICY rather than route it, the command refuses. That
outcome is a _disposition_, not a routing target: stamping `policy` on a suspended row would leave
it exactly as invisible to the operator as the NULL being fixed, while looking repaired. Answer it
or retire it instead.

### When you need it

The originating case: an early return in the elicitation dispatch path skipped
`persistRouteOutcome`, so suspended asks landed carrying no `routingTarget` at all. The cockpit
inbox filters `routingTarget === "operator"` on both its list and resolve paths
(`src/cockpit/routes/asks.ts`), so those asks were invisible AND unresolvable there — while
remaining answerable through `asks_respond`, which accepts any suspended ask regardless of target.
An operator could not find them; an agent that knew the id could still answer them.

The dispatch path now persists the outcome. This verb exists for rows written before that, and for
the next mechanism that drops the field.

### Guarantees

- **State is never changed.** A suspended ask stays suspended and stays in the operator queue. This
  is not a disposal route — that is `asks_cancel`, which records who retired the ask and why.
- **Terminal asks are refused** (closed / cancelled / expired), enforced twice: a friendly
  pre-check, and an optimistic-concurrency `WHERE state NOT IN (...)` on the write, so a concurrent
  close between read and write cannot slip a repair onto a terminal row.
- **Provenance lands in the same write as the change.** Every repair appends a note to the
  append-only `metadata.editHistory` — the same array the content edits write — carrying the
  timestamp, the editor, the fields touched, and for a reparent the **prior parent** under
  `previous.parentTaskId`. A routing repair records no `previous`: it only ever fills an absent
  target, so there is no prior value to keep.

## `asks_respond` — whose answer is recorded

Minsky decides this from how the answer came in, never from what the caller says.

**Without `chat` and `quote`.** Over MCP the answer is stored under the calling agent's id, also
when the agent passes on what the operator said and whatever `responder` says; the result then
carries a `notice`. In a terminal it is `operator`, or the agent if the shell belongs to Claude Code
or Codex. An agent's answer still closes the ask: the operator can no longer answer it, it opens no
guard, and a blocking wait on it ends without a decision. Do not file the question again. Read the
closed ask by its id only to report what happened, do not act on it, and go on with the gated work
only when the operator confirms separately. To withdraw an ask, use `asks_cancel` and not an answer.

The chat that filed an ask for the operator cannot answer it this way: nothing is recorded, the ask
stays open, and the result has `recorded: false` and `refusal: "asker-answers-itself"`. What the
operator typed is recorded with `chat`, `quote` and `option`. The server takes these fields also when
the client's field list does not show them: a client can keep the list it read when it connected.
Reconnecting the client to Minsky (`/mcp` in Claude Code) loads the current one.

This refusal works only when Minsky stored which chat filed the ask. An ask without that, as one
filed in a terminal, is not protected: a plain answer from the filing chat closes it under the
agent's id.

**Answers typed in Codex Desktop.** Minsky checks the ingested conversation in Postgres.
For one Ask with options, send the exact question and its Ask link as the entire final message.
The link can precede or follow the question. The short number followed by the question also works.
For example, if the question is “Open the door?”, the complete message can be `ask#42 Open the door?`.
Supply the conversation ID in `chat`, the entire direct composer reply in `quote`, and its
`option`. Use a simple yes, no or an unambiguous option label. This question format does not
show numbered options, so a position alone cannot identify a choice. The usual meaning checks apply. Both the
question and the reply must postdate the last edit. The original message ID, text, time,
question and recorder are kept with the decision.

The ingestion step requires the Desktop completion and the retained input to share the same
native message ID. A client ID, text or timestamp cannot connect two different IDs. Other ID
layouts are unsupported. This check trusts the local client
on a single-user machine. A program deliberately imitating that client can produce the same
fields. A role label, a transcript search hit or an agent’s assertion alone cannot authorize an
answer. A queued, relayed, mixed, withdrawn or interrupted reply, a continuation, or a conflicting
capture leaves the decision with the operator. No Codex file is read by the answer command.
The server must confirm current capture for this request and keep the source stable through
commit. A stored answer alone could miss a later correction. With capture disconnected, out of date or unable to check, the Ask stays
open. The automatic Codex collector is not enabled. Use the original Ask in Cockpit when
current capture is unavailable. The answer command does not import earlier conversations.

If evidence is missing or uncertain, show the operator the link to the original Ask in Cockpit.
Do not retry without `chat` and `quote`, switch to an agent answer or file a second Ask.
The original wait still belongs to the filer.

**With `chat` and `quote`: an answer the operator typed in Claude.** The agent passes `chat` (the id
of the Claude chat), `quote` (some of his exact words, in whole words) and, when the ask has
options, `option`. Minsky opens that chat's file itself and looks for the words among the messages a
person sent after the ask was filed and last changed. The quote only finds the message. Whether it
answers the ask is read from the whole message:

- A message that asks something answers nothing: a question mark, or a sentence such as "can we
  proceed".
- Nothing is taken out of his message before it is read. Text in a code block, in quote marks or in
  a quoted passage is read like the rest of it.
- An approval (`authorization.approve`), and on any ask every option whose value or label says yes,
  counts only if every part of his message is known to be harmless there: a word of agreement
  ("yes", "ok", "go ahead", "do it", "approved"), a word of the chosen option's label or of the
  ask's title, one of a short list of fillers ("please", "thanks", "then", "it", "as you
  recommended"), or a plain mark between words (full stops, exclamation marks, one comma, colon or
  semicolon, a dash). One part that is on no list and nothing is stored; the reason names it. That
  is a word, as in "ok, shelve it", and also an emoji (a thumbs-up as much as a thumbs-down), a
  symbol, a bracket, a quote mark, and the marks of a code block or of a quoted passage. Words that
  say no, later or only-if ("no", "not", "later", "stop", "if", "after") stop it also when the
  title or the label holds them. A bare "yes" picks the approving option only when the ask has at
  most two options and one of them allows something.
- An option says yes when its value or its label does, also when the other one starts like a
  refusal. The value `approve` under the label "No objection, merge" is an approving option: a
  typed "no" never picks it, and a plain "yes" picks it under the rule above.
- A declining option, one about which nothing says yes, takes a bare "no" when the ask has at most
  two options and one of them declines. On an approval that message, too, must hold nothing
  unknown: "no" and "not yet" are stored, "No objection" and a no beside an emoji are not.
- Any other option must be named by his message: its label, its number ("2", "the second one") or a
  word that only this option has. A message that names another option is refused. Such a choice
  holds no permission, and its rule is looser: "red, shelve that" is stored as "red", because the
  list of refusals it checks is not complete.
- An approval without options is stored as `{ approved: true }` on a clear yes, the form the merge
  check, the command bridge and a blocking wait read. Anything else is refused.

**A message that waited while the chat was busy.** Its line is written when it is handed over, after
everything the chat wrote in the meantime. What he answered is what stood on his screen when he
typed, so Minsky goes by the time of typing, for a single message and for a numbered reply:

- The time of typing is that of the "enqueue" record the message left in the chat's file. A line
  handed over in the middle of a turn carries it as well. When the two differ, he may have typed at
  any moment between them. A message without such a record, or with a time that cannot be right,
  records nothing. A message typed while the chat was idle is read as its line stands.
- The message must be newer than the ask by its time of typing, not by the time of its line.
- A text written at or after that moment is neither what he answered nor a text in between. A text
  the chat was writing at that moment may have stood there in part: it holds no questions, and it
  counts as a text in between.
- If the chat went on before the message was handed over (a tool call counts too), a single message
  counts only when the ask was named (a link, `ask#N` or its whole title) in what was shown to him
  for certain before he typed. The chat could otherwise take it for the answer to a question he had not seen.

**A reply with numbered parts.** When the message that holds the quoted words has numbered parts
("1. Yes. 2. No. 3. The second one."), it is split at its numbers, and each ask is recorded with a
call of its own. Part N answers question N of the nearest numbered list that was shown to him
before the reply. The call for an ask reads only the part whose question names that ask: by a link
to it, its short number (`ask#N`) or its whole title. That part is read alone, by the rules above.
The tie between a part and an ask is never guessed, and every doubt records nothing:

- A number counts when it stands free, is followed by ".", ")" or ":" and a space, and words come
  after it. A decimal, a version, a time or a date ("1.5 hours", "v2.1", "3:30", "12.03.") holds no
  such number. At the start of the message, of a line, or after the end of a sentence it starts a
  part. The numbers start at 1 and rise by one. "2. the green one" is still one message that names
  the second option, and so are "1" and "1." alone. "1. yes" is a reply with one part.
- Inside a line a number starts a part only when the words before it are a whole answer by
  themselves: a bare yes or no, or the place of an option. So "1. yes 2. no 3. the second one" on
  one line has three parts. Any other number inside a line is left to the words before it: "1.
  take 2 of 3. yes" is one part. When such a number could go on the count as well, the reply can
  be split in two ways and records nothing: "1. I pick number 2. ok", "1. red 2. yes".
- Words before the first number, other than a plain greeting ("Hi,"), may be meant for every part
  and stop all of them. "Ok," and "About your questions:" are such words.
- So do words after the answer of the last part: "but not today", "forget the rest", "everything
  else next week", and also "Thanks!". The last part must be exactly its answer: a bare yes, a
  bare no, a bare number, or exactly the label or the place of one option ("Keep green", "the
  second one", "option 2"), closed by nothing but full stops or exclamation marks. An answer in
  free words can therefore not be the last part: where it ends cannot be told. Minsky reads the
  ask of the last part from the store, by the link or the short number in its question. If that
  question names no ask in one of these two ways, no label counts, and the last part must be a
  bare yes, no or number, or the place of an option.
- A condition, a question or a refusal inside an earlier part stops only that part.
- The numbered questions are read the same way as the reply. They must stand in the nearest text
  with numbers before his reply, and that text must have been shown to him for certain: a text of
  this chat whose record says that the turn ended on it (`stop_reason` is `end_turn`), or a
  question card. Any other text of the chat (beside a tool call, or with a missing, null or other
  stop reason), a line the app wrote into the chat (a recap, a command's output, a hook's message
  for him), and a line that another chat, an agent or a notification put into it, may not have been
  shown to him. Such a text holds no questions, and as the nearest one it stops every part. Other
  hook text, skill text, summaries and tool results were never shown and are not counted.
- Nothing that he may have been answering instead may stand between those questions and his reply.
  A text in between that was shown to him, or may have been, is allowed only when it is no question
  card and holds no question mark and no list of any kind: two markers of one style, one after the
  other, such as "1." "1)" "(1)" "1:" "#1" "Q1" "Question 1" "a)" "(a)" "A." or "First ... Second
  ...". A plain "Still working." is allowed. Anything else stops every part.
- Each of these records nothing: another text with numbers between the questions and the reply,
  two lists in the text that asks (also in two styles: "(1) ... (2) ..." or "a) ... b) ..." beside
  the numbered questions), questions that can be read in two ways (a number inside a line
  that may start a question, as in "1. Paint the gate 2. Merge the door change"), two questions
  that name the same ask, and more parts than questions (his numbers may then not be the chat's).
- A question must name one ask, for certain. A link or a short number does. A title does only as
  a whole, between characters that are no letters or digits ("Merge PR #45" is not named by
  "Merge PR #451"), and alone only when no other open ask has a title that holds it or stands in
  it. A question that names a second ask, by any mix of link, short number and title, records
  nothing. An ask that was closed before the call is not among the open ones.
- The numbered questions must stand after his previous message. If he typed another message in
  between, his numbers may answer something that was asked later without numbers, and nothing is
  recorded.
- A question he gave no part to stays open. A closed ask is not answered again.
- A reply that keeps the order without digits ("yes, yes, no, the second") is read as one message
  and stays refused.

For a chat that asks several questions at once this means: put them in one numbered list, alone in
its message at the end of a turn, not beside a tool call, with each question on a line of its
own, and name one ask in each question by its link or short number. Put a question that is
answered in free words before the last one.

Stored for such a reply: `response.inChat.part` holds the part's number, its words and the chat's
question, and `response.inChat.message` holds the whole reply. For an ask without options the
stored answer is the part.

Accepted: the answer is stored as `operator` with `answeredVia: "chat"`, and `response.inChat`
holds the chat, the time, his message, who recorded it and the ask as it stood. A message longer
than 2,000 characters is kept around the quoted words and marked `messageCut`. The answer opens
what any answer of his opens, and he need not answer on the ask again.

A refusal returns `recorded: false`, a `refusal` and a `notice`. This attempt recorded nothing.
An answer from another path may already have closed the Ask.

On `ask-changed`, stop. The question, owner or receipt may have changed, an answer may have
arrived in Cockpit, or the current record could not be verified. Keep the original answer and
note. Do not prompt again, refile, or act on the late reply. A read by ID can clarify the outcome.
It grants no authority. For a blocking Ask follow the [original wait and claim](background-polling.md#blocking-an-active-agent).

For the rows below `ask-changed`, follow the notice only after verifying by ID that the same
question still needs an answer. If clarification is needed and the repeat rules allow it, use one
line in ordinary prose with the original live link. Never open a second response form.

| Refused, with nothing recorded                               | `refusal`                       |
| ------------------------------------------------------------ | ------------------------------- |
| No supported chat source (including the phone channel)       | `no-chat-file`                  |
| The chat's file could not be read                            | `lookup-failed`                 |
| The words are in no message a person sent                    | `words-not-found`               |
| The words stand only in text someone else wrote              | `words-by-other-writer`         |
| He sent them only before the ask or its last change          | `words-too-old`                 |
| The Ask changed, closed or could not be verified on reread   | `ask-changed`                   |
| He sent it while the chat was busy, at a time not known      | `typing-time-not-known`         |
| The ask was not surely shown to him before he typed          | `question-not-shown-when-typed` |
| His message asks something                                   | `words-are-a-question`          |
| An approval, and his message is no clear yes                 | `words-are-no-clear-yes`        |
| His message names another option than the one given          | `words-name-another-option`     |
| His message does not name the option, or `option` is missing | `words-pick-no-option`          |
| His numbered reply can be split in more than one way         | `reply-split-unclear`           |
| Words before the first number, or after the last answer      | `words-around-the-parts`        |
| No numbered questions were shown to him before the reply     | `no-numbered-questions`         |
| Two numbered lists are in question                           | `two-numbered-lists`            |
| The numbered questions can be read in more than one way      | `questions-split-unclear`       |
| The last text with numbers may not have been shown to him    | `list-maybe-not-shown`          |
| A later message may be what he answered                      | `later-message-may-be-meant`    |
| No numbered question names this ask                          | `ask-not-named`                 |
| The question names two asks, or two questions name this ask  | `question-names-more-asks`      |
| His reply has no part with the number of the question        | `no-part-for-the-question`      |
| He typed another message between the questions and the reply | `he-wrote-in-between`           |
| His reply has more parts than there are questions            | `more-parts-than-questions`     |

When one part of his whole message kept it from being recorded, the result names that part in
`blockedBy`. A message is read as one answer and a sentence is never split between two asks. So a
sentence that answers two asks ("yes clear them and I will order later") is refused for both. When
his message holds a word that only the options of another waiting ask filed by the same chat have,
the result lists that ask in `mayAnswer` and the `notice` says that the part may belong to his
answer to it. An ask filed after he typed the message is not listed. The notice then holds the
question to put to him: a numbered list, one line for each ask. Each line names its ask, gives its
title without the marks that could be read as a number or a second list, and names the answers
that will be read for that ask: yes or no where a bare one picks an option, otherwise the names of
the options. His numbered reply is recorded with one call for each ask. This holds whatever kind of
option was picked. The refusal itself is the same with or without another ask. When the other asks
cannot be read, the plain notice is returned.

`option` without `chat` and `quote`, or only one of those two, is an error and nothing is recorded.

Never counted as sent by a person: what the chat wrote, tool results, summaries, hook and skill text,
messages from other chats and connectors (also when they waited while the chat was busy, with the
marks on either line of the record), lines without a mark that a person sent them, a helper agent's
chat, and the first message of any chat (a chat that Minsky starts opens with a prompt an agent
wrote). The answer covers the question as it stood and nothing it only mentions beside it. When the
chat had not named the ask just before his message, the answer is still recorded and
`inChat.questionShownBefore` is `false`.

The file is looked at again for up to 40 seconds, because a message typed while a chat is busy
reaches the file late; each later look reads only what was added. An older message with the same
words does not end that wait. The ask is read again right before the answer is stored.

What the name `operator` proves and what it does not:
[Ask-permission bridge](architecture/hooks/ask-permission-bridge.md#what-operator-on-an-answer-proves).

## Cross-references

- `docs/architecture/adr-008-attention-allocation-subsystem.md` — the Ask entity and its lifecycle.
- `packages/domain/src/ask/repair.ts` — the domain verb and the authority rule in full.
- `packages/domain/src/ask/edit.ts` — the content surface and its provenance keys.
- `packages/domain/src/ask/close-as-resolved.ts` — the two terminal paths.
- https://app.notion.com/p/439937f03cb4815b80d4e7be37bd33d2 — a point-in-time design brief for post-v1 inbox
  verbs. It predates these commands and treats `src/adapters/shared/commands/asks.ts` as a
  read-only anchor; the command registrations there, not that brief, are the current surface.
