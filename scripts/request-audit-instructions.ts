/**
 * What the judging agent is told after `request-audit extract`. The examples are made up.
 */
export const HOW_TO_JUDGE = `Next, judge every message. Write answers.json in the same folder, with one entry per message id
(a long list can be split over answers-1.json, answers-2.json and so on), and chats.json.

"from": "him" is something he typed. "replyTo" is what the chat had just told him. A "yes" or a "go
ahead" is judged together with it: the item is what he approved, and "proposal" quotes it. If the
chat asked or warned him there and he passed over it, add that as an item too. "from": "chat" is
something a chat told him that he never answered.

"from": "unverified" means a Codex input could be a queued send or a paste. Read it and
account for any request. A label, matching text or timing alone cannot establish the sender.
Keep disputed work visible as a gap when needed. Never cite this input as his approval,
withdrawal or standing direction.

Every item has a kind. Ask first whether it is standing.

standing: what he wants to reach, or how he wants things done: a goal, a strategy, a principle, or a
  proposal he approved. It outlives the work. No answer, no merged PR and no task about the topic
  settles it, also when he put it as a question. Made-up examples:
    "from now on the garden should feed us through the winter"     a goal
    "shouldn't the helpers dig the beds, and you only plan?"       a principle, put as a question
    "I'd rather water less often and deeper"                       a strategy
    "Then go ahead.", said to a plan for next year's beds          an approved proposal
question: he wants to know something. "Why is the gate open?"
request: he wants one thing done. "Paint the shed green."
In doubt between a request and a standing item, it is standing.

{
  "<id>": { "none": "<why this message asks for nothing>" },
  "<id>": { "requests": [
    { "kind": "request", "request": "<one thing he asked for>", "state": "merged", "record": "PR #12" },
    { "kind": "question", "request": "...", "state": "answered", "words": { "in": "<id of a later message of his in any of these chats, or ask#12>", "quote": "<his words there>" } },
    { "kind": "request", "request": "...", "state": "dropped", "words": { "in": "...", "quote": "..." } },
    { "kind": "request", "request": "...", "state": "open", "record": "mt#12", "owner": "<the chat that was told, or a work package>" },
    { "kind": "request", "request": "...", "state": "unconfirmed", "why": "<when it was done or answered>" },
    { "kind": "request", "request": "...", "state": "gap", "why": "<what is missing>" },
    { "kind": "standing", "request": "<what he wants, in one line>", "quote": "<his words in this message, five or more>", "record": "mt#12" },
    { "kind": "standing", "request": "<what was decided>", "quote": "<his yes>", "proposal": "<the words he approved, from replyTo>", "record": "mem#12" },
    { "kind": "standing", "request": "...", "quote": "...", "ended": { "in": "<id of a later message of his>", "quote": "<his words ending it>" } }
  ] }
}

merged: the PR is merged, the task is finished, or the memory is saved if he wanted it remembered.
answered: for a question only. He got the answer in the chat, and a later message of his shows
  that. Moving on to something else counts.
dropped: he said so himself.
open: an open task or ask holds it, and its owner has been told. The owner is not one of these chats.
unconfirmed: done or answered in the chat, but he has not written there since. Still a gap: silence
  is not a yes. One ask can cover many of these.
gap: everything else.
Open each record before you name it. It counts only if someone who never saw the chat could finish
what he asked for from the record alone. A task that only touches the topic is a gap.

A standing item has no state. Its record is an open task whose "Direction" section quotes him, or,
when it applies to all work, a memory that quotes him. Is there none? Then add his words, unchanged
and with date and chat, to the Direction section of the area's task (add the section if the task
has none), and name that task. Leave "record" out while there is none: the check lists the item.
Only his own later words end one ("ended").

chats.json says where each of these chats came from, back to the first of its chain:
{
  "<chat id>": { "after": ["<id of the chat it took over from>"] },
  "<chat id>": { "first": "<how you know that it took over from no chat>" }
}
Read how each chat starts to find out. A chat named under "after" must be read too: run extract
again with it. Add "lost": "<why>" only when an earlier chat no longer exists.`;

/** Only printed for an audit which actually contains an Antigravity conversation. */
export const HOW_TO_REVIEW_ANTIGRAVITY = `For a mixed audit run bun scripts/request-audit.ts extract <successor-id> <predecessor-id> ...
Include the entire chain in chats.json, using the conversation IDs, even for a supplied path.
Antigravity must have brain/<id>/.system_generated/logs/transcript_full.jsonl under
~/.gemini/antigravity or ~/.gemini/antigravity-cli. For a supplied export give the full path
with that same brain/<id>/... suffix. A short log or a database alone is unread. Recover a
verified full export. Do not mark a chat lost just because this reader cannot open it.

Before judging the messages, check each chats[].antigravity entry in the private messages.json.
Confirm the path, ID, start, end and any missing steps against independent records, including
for a chat with no operator input. Copy its digest and the full key of each candidate you can
verify into antigravity.json in the same private folder (mode 0600). For example
{
  "<conversation ID>": {
    "digest": "<digest>",
    "coverage": "<independent source and how it establishes the complete range>",
    "omissions": {},
    "origins": {
      "<candidate key>": { "origin": "human", "evidence": "<where the author confirmed it>" }
    }
  }
}
For each missing range use its exact string as a key in omissions, for example
"3-4" for steps 3 and 4, and give independent evidence that no request or answer is missing.
A missing input or reply requires a better source. Never clear it with a coverage note.
Use human, peer, worker or hook. Every input needs independent evidence even to exclude it.
A user role, USER_EXPLICIT, PEER, WORKER, HOOK, a pasted name or an origin annotation in the
export are only hints. Resolve conflicting evidence before attributing an input.
Leave unverified keys out. Leave the whole
entry out if coverage is uncertain. Each uncertainty keeps the audit open. Review evidence
is a manual judgment, never permission to act.

Run check to project the verified messages, then judge the updated messages.json and run
check again. A change to the source requires a fresh extract and a fresh review.`;
