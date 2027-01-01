---
name: catch-up
description: >-
  Use on "update me", "catch me up", "what were we doing", "where are we",
  "remind me why" or a summary request during ongoing work. Explain the goal,
  progress, current state and next step in chat. Unlike /handoff, save nothing.
user-invocable: true
---

# Catch-Up Skill

Reconstructs the thread for a principal who has stepped away, context-switched, or is reading a
long scrollback and cannot see the shape of it anymore.

## Why this is not `/handoff`

They look similar and answer different questions. Picking wrong produces a technically-correct
summary that does not help.

|          | `/handoff`                               | `/catch-up`                        |
| -------- | ---------------------------------------- | ---------------------------------- |
| Audience | the NEXT agent, or future-you            | the principal, now                 |
| Timing   | conversation end                         | any time the thread is lost        |
| Output   | a durable memory record + a chat pointer | chat prose only, nothing persisted |
| Assumes  | the reader shares the motivation         | the reader has LOST the motivation |

**The load-bearing difference is the WHY.** A handoff can open with "shipped mt#X, mt#Y; queue is
mt#Z" because the next agent's job is to resume, and motivation is recoverable from the specs. A
catch-up that opens that way has answered the least useful question. The principal can read a task
list; what they cannot reconstruct is the chain from _what they originally asked for_ to _whatever
is on the screen now_ — especially when the work drifted, which is exactly when they ask.

Also distinct from `/retrospective` (analysis of a failure, to produce a durable fix) and
`/incident-memo` (cross-incident synthesis). Both look backward to LEARN. This looks backward to
ORIENT, and then forward.

## Choose what belongs before drafting

Answer a narrow question directly. For "update me" during ongoing work, recover the
original goal. Use the requested time range first. Otherwise start from the last
relevant human direction or contact. Peer messages, timers, assistant updates and
compaction do not move that boundary. Never assume what the reader saw. If the
boundary is uncertain, name the earliest reliable point and the gaps.

Use only permitted records. Make an independent list of material events before
choosing references. Include completed work, failed attempts that changed the plan,
recovery and its effects, interrupted workers, open work, decisions and next steps.
Explain each case ID by the work it represents.

Check claims about the whole effort against earlier results and the decisions they
informed. Follow a pointer to its evidence or state the gap. A missing score says
nothing about completion. Keep studies separate. For a bounded report, label any
earlier context needed to explain today's direction and keep it outside the count.

## The four parts

For a general catch-up, cover these in order, in plain prose. Allow 1–3 sentences
each unless the principal asks for depth.

1. **What we were doing** — the concrete work. Name the tasks.
2. **Why** — the originating request or trigger, and the chain from it to here. Quote the
   principal's own words where they exist; if the work started from a handoff, an ask, or an
   incident, say which. **If the work DRIFTED from that origin, this is where you say so** — a
   catch-up that presents the current state as if it were the plan is the failure this part exists
   to prevent.
3. **Current state** — what is merged, in review, blocked, or abandoned. Verified, not recalled
   (below).
4. **What's next** — the honest next move, including "nothing here; start fresh" when that is true.

## Supervisor execution

When the reader is a **supervisor** (or Eugene said continue / no hold), part 4 is not a closing
sentence — it is a launch order for this same turn:

- After naming the next bounded slice, **start it in the same turn**: dispatch a worker, run
  `session_commit`, push a PR tail, or arm an explicit blocked wait — never hand the principal a
  "next step" prose line and stop.
- **Parallelize independent tails** while CI, review, or merge blocks one path; do not serialize
  on a wait when disjoint work is eligible (see mem#1530).
- **Do not ask permission** to start obvious queue work after Eugene said continue or lifted a hold;
  handover or catch-up boilerplate does not override that.
- **Status answers** name what actually ran: a launched worker id, a completed action, or a blocked
  wait with what was tried and the receipt — not a plan alone.

## Verify the answer

Run `refs_status` on every task, PR and Ask you plan to mention. Check other
claims at their source, including deployments and service health. Mark anything
you could not verify as unknown. Compare the draft with the event list, restore
missing work and verify any references you add.

### Example with invented records

For "update me" after yesterday's work, an open review alone would miss four merges.

> You asked for faster search without losing matches. Before yesterday, a filter
> raised recall by nine points, so you chose to keep it. Yesterday we merged
> indexing, caching, deduplication and pagination. I fixed the setup failure and
> resumed the checks. A worker stopped before reporting, so its edits are unverified.
> The ranking change is in review. Its comparison has no score yet. I'll check
> whether it finished and inspect the interrupted edits.

For "Did yesterday's comparison finish?" answer just that question.

> I couldn't verify completion. There's no score yet.

If only a pointer to the earlier study is available, qualify the claim.

> I found a reference to the earlier study but couldn't verify its result.

## Shape and register

- **Prose, not a status table.** The principal is reconstructing a narrative; a table of task IDs
  makes them do that work themselves.
- **Deeplink the entities** per `cockpit-deeplinks.mdc`, so any of it is one click away.
- **Follow the Tier-1 budget** (`communication-contract.mdc`) unless the principal asked for depth.
  "Contextualize it" is a request for the WHY, not a licence for length.
- **Lead with the correction if there is one.** If something you told the principal earlier turned
  out to be wrong — an estimate, a claim about value, a status — the catch-up is where it gets
  fixed, near the top, not buried in part 3.
- **No process vocabulary.** Gate letters, criterion IDs, and skill-internal labels are
  audit-trail, not orientation (`user-preferences.mdc §Plain-language first`).

## What not to do

- **Do not persist it.** No memory record, no spec write-back. A re-orientation is disposable by
  nature, and `/handoff` already owns the durable path (mt#2911). If the conversation genuinely
  needs a durable checkpoint, that is `/handoff` — say so and offer it, rather than doing both.
- **Do not use it as a turn-ender.** A catch-up that ends with an implicit "so, what now?" hands
  the principal work they asked you to do. Close with the actual next move.
- **Do not auto-trigger.** Unlike `/handoff`, nothing about conversation shape tells you the
  principal has lost the thread — only they know that. Fire on request.
