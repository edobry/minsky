# retrospective-completeness-detector

**Event:** `UserPromptSubmit` · **Mode:** sends one note per retrospective; never blocks ·
**Calibration log:** `<state dir>/projects/<key>/retrospective-completeness-calibration.jsonl` ·
**Override:** `MINSKY_SKIP_RETRO_COMPLETENESS`

## What it does

When the just-completed turn produced retrospective-shaped work, it checks two things the
`/retrospective` skill requires and nothing else verifies. The first is sent to the agent as a
note; the second is only recorded. A turn that calls the skill several times holds several
retrospectives; each is judged by itself, from its `Skill` call to the next.

1. **Section completeness against the DECLARED triage level.**
   - Every level: a stated triage level.
   - `Process failure` / `Repeated failure`: the full set — `Incident`, `Agent error`,
     `Failure mode`, `Root cause`, `Recurrence check`, `Fixes`, `Verification`.
   - `Repeated failure`, **or** any stated family recurrence count ≥ 3: `Escalation`.
2. **The Step 5 liveness check actually ran.** Every `mt#` id the output cites must have had its
   status read in-turn by a `tasks_status_get` / `tasks_get` call. This is keyed on tool-call
   STATE, not on prose claiming the check was performed.

## The note

When required parts are missing, the agent gets one note with its next prompt. It names the parts,
or, when the retrospective stands in a file the closing message does not link, it names the file
and says to tell the user where the full version is. When Fixes is among the parts, the note adds
that a memory or an entry on a task is not Fixes by itself. Nothing is blocked.

- **Once per retrospective.** A retrospective is identified by its `Skill` call, or by its turn
  when there is none. The same retrospective judged again at a later prompt, or amended in a
  following turn, gets no second note. The marks live in a per-session file of their own beside the
  trigger-scan store.
- **Several in one turn: one note.** Each incomplete retrospective not yet noted is named by its
  number in the turn; the first two with their parts, the rest by count. An incomplete first one is
  named even when the last is complete, and each is marked by its own call.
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
- The skill's own wording for a part counts: "structural gap" or "why nothing caught it" for
  Failure mode, "would this have prevented it" for Verification, "what went wrong" for Incident.
  "Verification Error" is an error type, not the Verification part.
- An Escalation part shows that the recurrence check ran.
- **The triage level is the one declared.** It is the first level named after a triage label (a
  heading, a bold lead-in, or "triage:" inline) that is not ruled out: "Minor correction — a
  one-off, not a process failure" is minor. A label is asked before a mention of the word in a
  sentence, and every occurrence is tried. The compressed form
  (`**Correction noted** … **Fix** … **Memory saved**`) is the minor level unless a higher level is
  stated. Limit: a line that names a level it rejects without a "not" before it ("this looked like
  a minor correction but is a process failure") is read as the first one.
- **Fixes needs a Fixes label, or a task filed for it.** Something the retrospective wrote stands
  for the Fixes part in two cases only, both of them named in the closing message: a task the
  retrospective **created**, or a written text (file, task or memory) that carries a Fixes label of
  its own. An addition to an existing task or memory never counts because of a heading such as
  "Success Criteria", which a spec patch repeats to say where it goes. The skill has every
  retrospective save a memory, and this family's record names a retrospective with "only a memory
  and a criterion on one task" as one without Fixes. A retrospective that decides on no new fix
  passes by saying so under the label ("**Fix — deliberately none.**").

## A retrospective in a file, a task or a memory

A retrospective written in the same turn to a file, a task or a memory counts, if the closing
message links it: a file by its path or file name, a task by its id, a memory by its short number
or its uuid, whichever the write call used. **The closing message is the assistant text after the
turn's last tool call.** A path mentioned earlier, while the file was being written, is not a link:
the reader of the closing message is not told by it. The text is read from the write call itself,
so nothing is read from disk or the database (`.minsky/hooks/retrospective-artifacts.ts`).

**Only a write that was carried out is read.** The call's result has to say so: a refused or failed
call, a dry run, a `tasks_edit` without `execute`, a command still running in the background, a call
with no result and a result that cannot be read all count as nothing written. A shell
here-document counts when its command ended without an error.

Only a text that holds at least three of the parts is taken for the retrospective. A new fix-task's
spec or a recurrence entry on a memory is something the retrospective produced, and lends it no
parts.

Seen: `Write`, `Edit`, the session file tools, a shell here-document (`cat > path <<EOF`, with a
variable assigned in the same command), `tasks_create`, `tasks_spec_patch`,
`tasks_spec_search_replace`, `tasks_edit`, `memory_create`, `memory_patch`, `memory_update`.

Not seen: a file written by a subagent or a script, a file copied or moved into place, and any
other shell write. A retrospective that exists only there is judged by the chat alone. A memory
patched by its uuid is linked by its short number only when the call's result carries a `shortId`
field.

## How it was measured

The check logged only from 2026-08-03. Before it was allowed to speak, the 50 recorded findings
(2026-08-30 to 2026-12-22) were replayed from their chats and sorted by hand. A finding is right
when the turn closes a retrospective not recorded before and every part it names is really absent,
in the chat under its label or an obvious equivalent and in anything the closing message links.

|                                          | Notes | Right | Wrong    |
| ---------------------------------------- | ----- | ----- | -------- |
| As it logged                             | 46    | 6     | 40 (87%) |
| First version of the note, first replay  | 25    | 18    | 7 (28%)  |
| First version of the note, second replay | 24    | 23    | 1 (4%)   |
| After review, first replay               | 25    | 23    | 2 (8%)   |
| After review, second replay              | 25    | 23    | 2 (8%)   |
| After the second review, one replay      | 25    | 23    | 2 (8%)   |

Why the 40 were wrong: 12 repeated a retrospective already recorded, 11 had the parts as bold
lead-ins, 7 had a part under a combined or equivalent heading, 6 were the compressed minor form, 3
stated the triage level outside a heading, 1 stood complete in an unlinked file. Four records
named no part at all.

**The 4% of the first version did not hold.** Six of its seven wrong first-replay notes named Fixes
for a retrospective that had written to a task or memory, and the second replay removed them by
letting any such write stand for Fixes. Review showed that this silenced the failure the family's
record names (a retrospective with only a memory and a criterion on one task), and that a file
named anywhere in the turn counted as linked. Both were changed, with the triage reading, and the
cases were replayed again. All 50: 25 notes, 12 silent because nothing is missing, 9 with no
finding in the replayed turn, 2 held back because the turn was still running, 2 already sent.

The last change (the second replay after review) accepted "why nothing caught it" as a Failure mode
label; it changed which parts four notes name, not which notes are sent.

The second review showed that one criterion added to an existing task still stood for Fixes, when
the patch repeated the "Success Criteria" heading, and that refused and previewed writes were read
as written. The Fixes rule was narrowed to the two cases above and only carried-out writes are read.
One replay, nothing tuned after it: the same notes are sent, and one of them now also names Fixes.

The two wrong notes: a skill call for triage only that produced no text, and a retrospective whose
recurrence check stands in a linked entry on a task that the check does not take for the
retrospective (fewer than three parts).

Five more are disputable, and are counted right above:

- Two name Recurrence check where the recurrence finding is stated inside the Triage line, with no
  label of its own. Each also names parts that are plainly absent.
- Two name Fixes where the retrospective wrote only a memory and an entry on an existing task and
  reported that under a label of its own. They are right by the rule above, which this family's
  record sets. In the same cases, three retrospectives with the same decision ("no new fix") wrote
  it under a Fix label and get no note.
- One, changed by the second review, names Fixes where the retrospective recorded the occurrence on
  an existing task and said in running text which task's work is the fix. It also names parts that
  are plainly absent.

Counted as wrong, the first two give 4 of 25 (16%); all five give 7 of 25 (28%), which is over the
bar. So the note is live on the reading that the Fixes rule is right, and a reader who rejects that
rule should turn it off.

The bar for speaking is at most one wrong note in five. **Every replay uses the same 50 cases the
changes were made from, so these numbers are a fit, not a forecast.** They also count only notes
that were sent: a finding wrongly kept silent does not show in them. No more than two rounds of
changes were made per version. `NOTE_LIVE` in the hook is the switch: if a later review of the log
finds more than one in five wrong, turn it off rather than widen a matcher. Each record carries a
`note` field (`sent`, `already-sent`, `withheld-in-progress`, `no-session`, `off`, `none`) for that
review.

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

**Where it stands on ADR-024's ladder.** This is a Rung-1 lexical check, and it has a recall axis.
A part counts under a label from a closed set: a heading or a bold lead-in whose text starts with
the part's name, or with one of a few wordings the skill itself uses for it. A retrospective that
words a part differently is told the part is missing. That was the largest single cause of wrong
findings in the log (18 of the 40), before bold lead-ins and combined headings were accepted, and
the disputable notes above are what is left of it. It stays at Rung 1 because the replay is within
the bar and `NOTE_LIVE` turns the note off; the answer to a worse later reading is that switch, and
then Rung 2 (embedding), not a longer label list. Two of the ADR's cross-cutting invariants are
honored: a scan that throws records a `degraded` marker rather than silently passing, and records
carry `source: "live"` for the coverage-receipt done-gate.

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
  "retrospectives": 2,         // only when the turn holds several: how many,
  "incomplete": 1,             // and how many of them miss parts
  "linked_artifacts": 1,       // only when a linked text was read
  "unlinked_artifacts": 1,     // only when the retrospective stands unlinked
  "missing_if_linked": []      // with the line above
}
```

With several retrospectives in the turn, the fields above describe the first incomplete one (the
last one when none is incomplete).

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
