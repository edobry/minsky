# retrospective-completeness-detector

**Event:** `UserPromptSubmit` · **Mode:** sends one note per retrospective; never blocks ·
**Calibration log:** `<state dir>/projects/<key>/retrospective-completeness-calibration.jsonl` ·
**Override:** `MINSKY_SKIP_RETRO_COMPLETENESS`

## What it does

When the just-completed turn produced retrospective-shaped work, it checks two things the
`/retrospective` skill requires and nothing else verifies. The first is sent to the agent as a
note; the second is only recorded.

1. **Section completeness against the DECLARED triage level.**
   - Every level: `### Triage`.
   - `Process failure` / `Repeated failure`: the full set — `Incident`, `Agent error`,
     `Failure mode`, `Root cause`, `Recurrence check`, `Fixes`, `Verification`.
   - `Repeated failure`, **or** any stated family recurrence count ≥ 3: `Escalation`.
2. **The Step 5 liveness check actually ran.** Every `mt#` id the output cites must have had its
   status read in-turn by a `tasks_status_get` / `tasks_get` call. This is keyed on tool-call
   STATE, not on prose claiming the check was performed.

## The note

When required parts are missing, the agent gets one note with its next prompt. It names the parts,
or, when the retrospective stands in a file the closing message does not link, it names the file
and says to tell the user where the full version is. Nothing is blocked.

- **Once per retrospective.** A retrospective is identified by its `Skill` call, or by its turn
  when there is none. The same retrospective judged again at a later prompt, or amended in a
  following turn, gets no second note. The marks live in a per-session file of their own beside the
  trigger-scan store.
- **Not while it is being written.** If the turn's last step is a tool call, the retrospective is
  still in progress and is not judged yet.
- **Not without a session id.** There would be nowhere to remember that the note was sent.
- **Next prompt, not turn end.** ADR-031 keeps this family's notes at `UserPromptSubmit`; a note
  at `Stop` would continue the turn by itself. The price is the known gap: the last turn of a chat
  gets no note.

A failure anywhere in the check records a `degraded` marker and sends nothing. The check reads the
transcript already loaded for the dispatch and does no other I/O besides the small mark file; over
the recorded cases it took 1 to 5 ms, and about 120 ms on a 97 MB chat.

## What counts as a part

A part is present under a **label**: a `##` to `####` heading, or a bold lead-in that opens a line
or follows the end of a sentence (`**Incident.** …`). A word in a sentence is not a label.

- A combined heading counts for each part it names (`### Agent error / failure mode`).
- The skill's own wording for a part counts: "structural gap" for Failure mode, "would this have
  prevented it" for Verification, "what went wrong" for Incident. "Verification Error" is an error
  type, not the Verification part.
- An Escalation part shows that the recurrence check ran.
- The triage level is read wherever it is stated, also inline. The compressed form
  (`**Correction noted** … **Fix** … **Memory saved**`) is the minor level unless a higher level is
  stated.
- **Fixes is held to state.** A task or memory written during the retrospective is the record of
  the fix, whatever label the chat reports it under.

## A retrospective in a file, a task or a memory

A retrospective written in the same turn to a file, a task or a memory counts, if the closing
message links it: a file by its path or file name, a task or memory by its id. The text is read
from the write call itself, so nothing is read from disk or the database
(`.minsky/hooks/retrospective-artifacts.ts`).

Only a text that holds at least three of the parts is taken for the retrospective. A new fix-task's
spec or a recurrence entry on a memory is something the retrospective produced, and lends it no
parts.

Seen: `Write`, `Edit`, the session file tools, a shell here-document (`cat > path <<EOF`, with a
variable assigned in the same command), `tasks_create`, `tasks_spec_patch`,
`tasks_spec_search_replace`, `tasks_edit`, `memory_create`, `memory_patch`, `memory_update`.

Not seen: a file written by a subagent or a script, a file copied or moved into place, and any
other shell write. A retrospective that exists only there is judged by the chat alone.

## How it was measured

The check logged only from 2026-08-03. Before it was allowed to speak, the 50 recorded findings
(2026-08-30 to 2026-12-22) were replayed from their chats and sorted by hand. A finding is right
when the turn closes a retrospective not recorded before and every part it names is really absent,
in the chat under its label or an obvious equivalent and in anything the closing message links.

|                              | Notes | Right | Wrong    |
| ---------------------------- | ----- | ----- | -------- |
| As it logged                 | 46    | 6     | 40 (87%) |
| Changed check, first replay  | 25    | 18    | 7 (28%)  |
| Changed check, second replay | 24    | 23    | 1 (4%)   |

Why the 40 were wrong: 12 repeated a retrospective already recorded, 11 had the parts as bold
lead-ins, 7 had a part under a combined or equivalent heading, 6 were the compressed minor form, 3
stated the triage level outside a heading, 1 stood complete in an unlinked file. Four records
named no part at all.

Six of the seven wrong notes in the first replay named Fixes for a retrospective that had recorded
its fix; that is the reason Fixes is held to state. The one wrong note left is a triage-only skill
call that produced no text. Three of the 23 are close calls; counted as wrong they give 4 of 24.

The bar for speaking is at most one wrong note in five. **Both replays use the same 50 cases the
changes were made from, so the 4% is a fit, not a forecast.** Two rounds of changes were made and
then stopped. `NOTE_LIVE` in the hook is the switch: if a later review of the log finds more than
one in five wrong, turn it off rather than widen a matcher. Each record carries a `note` field
(`sent`, `already-sent`, `withheld-in-progress`, `no-session`, `off`, `none`) for that review.

## Why it exists

The skill's output format is prose the agent is trusted to produce. A retrospective missing
`### Verification`, the family `### Escalation`, and every liveness check is indistinguishable —
to every mechanism in this repo — from a complete one. The only other detector is a careful human
reader. Two failure modes it guards against:

| Pressure                                      | What gets omitted                                                                                                                           |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| batch volume — many incidents handled at once | every Step 6 Verification, the family Escalation, all Step 5 liveness checks                                                                |
| correction pressure — a single incident chain | Triage, agent-error taxonomy, structural-gap category, Recurrence check, Verification; family membership ASSERTED without running the count |

A memory-tier reminder does not contain the second failure mode, which is the argument for a
detector rather than another prose reminder. The generalized root is that **completeness degrades
under any pressure gradient, and omission carries no signal** — batch volume is only one such
gradient.

Family: `retrospective-under-run`. The tooling half of that family is that `memory_update` is
wholesale-replace-only, which is why a family-root append can be deferred instead of done.

## Design decisions

**Why `UserPromptSubmit` and not `Stop` — ADR-031.** This detector is _tool-inspecting_: it reads
the turn's `tool_use` blocks for the `Skill{skill:"retrospective"}` invocation and for
`tasks_status_get` calls. Per ADR-031's sub-operation table, tool calls are read at
`UserPromptSubmit`, where the transcript has had the **most** flush time — not at `Stop`, where it
has had the least. It slices against the `Stop`-recorded anchor when one exists and degrades to
`resolveCompletedTurn` when it does not. It deliberately inherits ADR-031's known gap: the final
turn of a conversation is not scanned by any prompt-time detector.

**Why ADR-024's ladder does not govern the matching.** That ADR scopes itself to detectors matching
paraphrasable **trigger phrases**, where recall misses drive the rung choice. This detector matches
**section headings whose exact text the skill mandates** — a heading is present or it is not, so
there is no recall axis to widen and Rung 2 (embedding) does not apply. Choosing deterministic
matching here is therefore not the regex-arms-race anti-pattern ADR-024 exists to end. Two of its
cross-cutting invariants **do** apply and are honored: a scan that throws records a `degraded`
marker rather than silently passing, and records carry `source: "live"` for the coverage-receipt
done-gate.

**Why `unknown` triage is treated as the full set.** An output with retrospective-shaped headings
that never declares a triage level has skipped Step 0.5. The compressed format is legitimate only
as an explicit call, so an undeclared level cannot claim it.

**Primary false-positive risk.** A correctly-compressed `Minor correction` retrospective. It is
covered by an explicit test and gets no note. The other side of that: a repeated failure written in
the compressed form with no level stated passes as minor. The check cannot judge whether the level
is the right one.

## Calibration record shape

```jsonc
{
  "source": "live",
  "timestamp": "2026-08-03T20:00:00.000Z",
  "session_id": "…",
  "triggered_by": "skill-invocation" | "output-shape",
  "triage": "minor" | "process" | "repeated" | "unknown",
  "family_count": 5,
  "missing_sections": ["Verification", "Escalation"],
  "unverified_task_ids": ["mt#NNNN"],
  "note": "sent",
  "linked_artifacts": 1,       // only when a linked text was read
  "unlinked_artifacts": 1,     // only when the retrospective stands unlinked
  "missing_if_linked": []      // with the line above
}
```

A `degraded` record carries `{ "degraded": "<error message>" }` in place of the finding fields.

## What stays log-only

The list of unread task ids. It names every `mt#` id in the retrospective's text, fix target or
not (0 to 45 per recorded finding), and was not sorted. It is recorded and never sent.

## Cross-references

`.claude/skills/retrospective/SKILL.md` (the required-section contract) ·
`.minsky/hooks/retrospective-trigger-scanner.ts` (sibling: whether a retro FIRES; also the source
of the reused `hasRetrospectiveSkillInvocation` helper) ·
`docs/architecture/adr-031-guidance-detector-lifecycle-event.md` ·
`docs/architecture/adr-024-detection-mechanism-ladder-for-guidance-hooks.md`. An open gap: whether
a retro fires on a confabulation admission is not covered by the trigger corpus yet.
