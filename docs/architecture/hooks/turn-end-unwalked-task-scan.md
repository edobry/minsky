# turn-end-unwalked-task-scan

Non-blocking `Stop` observer. Fires when a turn mints a task id and ends without making any
call that moves that task forward.

**Override:** `MINSKY_ACK_UNWALKED_TASK=1`

## What it detects

Within the just-completed turn:

1. A `mcp__minsky__tasks_create` call whose correlated `tool_result` reports `success: true` and
   carries a `taskId`.
2. No `tasks_status_set` / `session_start` / `tasks_dispatch` / `asks_create` in the same turn
   naming that id.

Both halves come from tool-call state read out of the transcript. Nothing about the message text
is consulted.

## Why it is not the untaken-action guard

`turn-end-untaken-action-scan` keys on the **surface phrase** in `last_assistant_message` — a
turn that _names_ a next action and doesn't take it. That is the loud shape, and its position
argument is sound: at `Stop` time anything in the final message had no tool call after it by
construction.

This guard targets the quiet shape. An agent diagnoses a live operator-reported problem, files a
task with a full spec, and ends the turn **naming no next action at all**. There is no phrase,
so the phrase-keyed guard has nothing to match and correctly stays silent.

The two are siblings, not duplicates, and they should not be merged: one keys on message text,
one on tool-call state. Folding them together would reintroduce exactly the phrase-dependence
this guard exists to escape. The announced-but-untaken shape is recorded in memory; this is its
unspoken twin.

## Why a hook, and not more prose

The `stop-at-handoff` failure mode appears on every surface that enforces the chain-walk in prose:
the `/plan-task` hand-off (a rule plus a Step 4 amendment) and the `/create-task` exit (a SKILL.md
§5 amendment) both depend on the agent routing through the skill. The `/create-task` enforcement
lives inside that skill's exit step, so it only fires when the agent routes _through the skill_;
a direct `mcp__minsky__tasks_create` call routes around it. This guard sits on the tool boundary,
which no prose layer can be routed past.

The generalizable point, and the reason this is hook-tier: **a fix scoped to a skill's exit step
is only as strong as that skill's invocation rate.** When the wrapped tool is directly callable,
the enforcement belongs on the tool boundary, not in the wrapper's prose.

The hook guards the `family:stop-at-handoff` failure family. Two prose fixes for that family did
not contain it: the auto-mode skill-chaining rule text, and the `/create-task` exit step, which a
direct `tasks_create` call bypasses. Enforcement at the `Stop` event is path-independent. The
hook dedups per task id.

An escalation budget keyed on a task's STATUS silently retires when a weaker fix ships, so the
budget for this mechanism is keyed on the failure itself.

## Legitimate non-fires

- The `tasks_create` errored — nothing was minted, so there is nothing to walk.
- The turn walked the task via any of the four tools.
- The turn filed an ask against the task: routing a principal-owned decision through the Ask
  substrate _is_ the legitimate halt (`/plan-task` Step 4's ask-or-cite-ask closeout).

## Legitimate fires the agent should answer in one line

A background or tracking task filed for later by design is a real case, and the guard cannot tell
it apart from an incident-response task — intent is not in the tool call. The advisory therefore
makes that a one-line answer rather than a fight. Same for: the principal deferred it, it needs
decomposition, or a parallel-work probe shows another actor holds it.

## Known limits

**Transcript lag.** Claude Code's hooks reference states that `transcript_path` "is written
asynchronously and may lag the in-memory conversation." If the minting call has not been flushed
when `Stop` fires, this guard sees nothing and stays silent — a false negative, and the same
silently-dead class as a detector whose dependency fails into an empty result. It is not masked:
the guard writes a `live` calibration record on every fire, so a guard that stops firing is
visible to the coverage-receipt check (`scripts/check-coverage-receipts.ts`) rather than quietly
dead. Conversely, a walk call sitting only in an unflushed tail produces one redundant reminder,
bounded by the per-task dedup.

**Cross-turn walks.** A turn that files a task and walks it in the _next_ turn fires once here.
That is intended — the chain-walk default is same-turn — but it means a deliberate two-turn split
costs one advisory beat.

## Cross-references

- `.minsky/hooks/turn-end-untaken-action-scan.ts` — phrase-keyed sibling
- `.minsky/hooks/turn-end-retro-scan.ts` — the other `Stop` guard, same shape
