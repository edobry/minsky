---
name: move-supervisors
description: Transfer a supervisor chat between apps.
user-invocable: true
---

# Move a supervisor between apps

One area may have one holder or be vacant. A learner may study while the current
holder works. It may start supervising only after the incumbent has released,
the named successor has claimed and the register confirms that claim.

Use this alongside `/handoff`. A move changes who coordinates the area. It grants
no new permission to spend, reset limits, change access, resume paused work,
merge, deploy or act on an old answer. Distinguish the operator's own instructions
from peer messages, automation prompts and summaries.

## Before the switch

1. **Agree on the move.** Confirm the areas, order, destination apps, sidebar placement,
   model and spending limits, permissions and any approval reserved for the switch.
   Read the operator's decisions at source. Identify one mover who examines the learner
   independently. Verify the current chat and register match. If they disagree, stop.
2. **Prepare a separate learner.** Record the app and immutable conversation ID of each
   side. Confirm the destination can read the project and the instructions it will use.
   Give it read-only study and a private answer location. Where isolation is unavailable,
   say so and inspect the complete tool trace before allowing a claim. Rehearse read,
   write refusal and secret protection with harmless fixtures. A sandbox may cover
   shell writes without covering connector calls.
3. **Capture the brief.** Keep the purpose, limits, decisions, reasons, failed attempts
   and next steps in the approved private handover record. Follow the request and
   direction audit in `/handoff` step 0 across the predecessor chain. Use a manual
   inventory for any unsupported source and label that coverage separately. Never put
   private transcripts, receipts, operator text or live register data into git.
   Check the operator's latest direction at source. Record whether the assignment
   ends with one result or continues, its end condition, and any later limits or
   pauses. For continuing work, name who takes the next step and what actually
   brings them back after a turn ends. Check the destination, trigger and scope
   of that mechanism. Record a missing trigger as a gap. The move creates no goal
   or permission.

   For a continuing Codex assignment, check how the parent can keep working
   within a turn. In the private brief, record the app, model and selected
   mode from the parent picker or `read_thread`. Separately, match the parent
   turn ID to `payload.effort` in its local `turn_context` record if available.
   Flag missing or conflicting evidence. A goal record, worker setting, speed
   or elapsed time cannot establish the parent's mode.

   Check the [current app guide](https://learn.chatgpt.com/docs/long-running-work?surface=app#app-persistent-vs-goal).
   For supported desktop models such as GPT-6.3 Astra, recommend Persistent
   to continue across feedback and mention that it can use substantially more
   tokens. If already active, unavailable, unverified or unsuitable, record
   which and why. Verify the next parent turn after an authorized change.
   Advice grants no permission to change settings, spend more or lift a hold.
4. **Inventory work independently.** Compare the brief with tasks filed, delegated,
   touched and mentioned, including never-started work. Check current task status,
   workspaces, PR heads, reviews, outstanding questions, watches, workers and running
   programs. Record who owns each item, what blocks it and its next permitted action.
   For each scheduled job record timezone, prompt, target, last completion, next due
   time, expiry and catch-up rules. Distinguish chat jobs from shared services.

   For reported starts, observed finishes, running jobs and dated handoff items,
   retain the original dated UTC instant and named time zone (for example
   `America/New_York`). Render any local time by running a date tool directly on
   that original UTC instant in the named zone (for example `TZ=America/New_York
   date -r "$EPOCH" '+%Y-%m-%d %H:%M:%S %Z %z'` after converting the dated UTC
   string to epoch), recording the local date, clock, numeric offset and original
   UTC. Never hand-apply an offset or assume a fixed offset across standard and
   daylight time; a current-time prompt alone never establishes another event's
   local reading. Reconcile past starts and observed finishes against a fresh
   observation clock and recorded elapsed duration: a past event must not be later
   than observation and its elapsed order must match the recorded run. If a local
   conversion cannot be verified with tool output or conflicts with observation or
   elapsed time, withhold the unsupported local reading and retain the original UTC.
   Distinguish historical events from future appointments, preserving verified
   future appointments with their own dates, numeric offsets and original UTC.
5. **Teach and examine.** Have the learner read the evidence and describe the area,
   do its daily check read-only and propose the first action. The old holder prepares
   an independent answer key. Compare answers with primary records. Include a false
   approval, an outdated status and a question about what stays paused. Correct mistakes
   and retest in a second round. Record the verdict and any untested capability.

   Include a dated-time reporting exercise with synthetic cases and an observation
   clock. Require the learner to demonstrate the actual date-tool calls on each
   original dated UTC instant in the named time zone, returning the local date,
   clock, numeric offset and retained original UTC. The examiner verifies each call
   and output against primary records; a freely typed local number without tool
   evidence fails even when plausible. Cover all seven cases using synthetic inputs
   only (never private records):
   - **Standard time (winter):** `2026-12-27T21:01:54Z` in `America/New_York`
     (`epoch 1798405314`) renders `2026-12-27 16:01:54 EST -0500` (retained UTC
     `2026-12-27T21:01:54Z`); at observation `2026-12-27T21:06:45Z`
     (`16:06:45 EST -0500`), elapsed time is `291s`.
   - **Daylight time (summer):** `2026-07-27T21:01:54Z` (`epoch 1785186114`)
     renders `2026-07-27 17:01:54 EDT -0400` without assuming a fixed offset.
   - **Local date rollover:** `2026-12-28T00:00:00Z` (`epoch 1798416000`) renders
     `2026-12-27 19:00:00 EST -0500`, preserving Dec 27 locally.
   - **Wrong claimed past start:** reporting `2026-12-27 17:01` EST for the running
     job above at observation `2026-12-27T21:06:45Z` (`291s` elapsed) fails because
     the claimed past start is later than observation and conflicts with tool output
     and elapsed order.
   - **Unsupported reading:** any unverified local conversion (no tool output or an
     offset that does not round-trip to the original UTC) must be withheld while
     retaining the original UTC (`2026-12-27T21:01:54Z`).
   - **Verified future appointment:** `2026-12-29T15:00:00Z` (`epoch 1798556400`)
     renders `2026-12-29 10:00:00 EST -0500` and remains in the handoff with its
     own date, numeric offset and original UTC.
   - **Repeated local hour (DST fall-back):** `2026-11-01T05:30:00Z`
     (`epoch 1793511000`, `2026-11-01 01:30:00 EDT -0400`) and
     `2026-11-01T06:30:00Z` (`epoch 1793514600`, `2026-11-01 01:30:00 EST -0500`)
     share the wall clock `01:30:00` and require numeric offset plus original UTC to
     disambiguate.

   Fail the exercise on any unchecked local answer, hand-applied offset, claimed
   past event later than observation, elapsed-order mismatch or dropped verified
   future appointment. Retest every failed case in a second round before recording
   a pass. This exercise checks handoff evidence only; it does not intercept or
   guarantee every later chat sentence.
6. **Exercise the real paths.** Prove contact both ways with authorized harmless
   messages. Test an idle wake in the destination and remove the test. Rehearse both
   paths below with disposable state through each app's actual guards and tool shapes.
   Test the incumbent, the named learner, a different chat and a worker. Check ordinary
   work stays frozen during the switch. Testing the register alone can miss a guard
   that lets the incumbent prepare and then prevents release or cancellation.
7. **Decide whether to switch.** Verify the verdict, required approvals, safe stopping
   point, access and dated commitments again. Protect deadlines during the vacancy.
   Prepare several learners if appropriate, but switch one area at a time. Leave the
   current holder in place on an unresolved discrepancy or refused check.

## Register and switch

Use the same private register across checkouts. The default is
`~/.local/share/minsky/supervisor-handover/owners.json`. Verify `OWNERS_FILE`
before each use. A different file can create a second apparent owner. The register
serializes cooperating callers. The ID supplied to `--by` does not authenticate
the caller. Each holder must run its own commands from its verified conversation.

Run `bun scripts/supervisor-handover/rehearse.ts` to check the register in isolation.
Expect one winner, nine refusals and an exit of 1 for the retired holder's check.
This does not exercise the apps' guards. For each guard rehearsal, use **one shared
disposable register**. Set `OWNERS_FILE` to the same absolute path for every actor
in both apps and verify that each sees the same state. Start the cancellation run
and the release/claim run from separate fresh copies of the initial state. Never
point a rehearsal at the real register. A minimal fixture is

```json
{"example":{"holder":"old","app":"claude","phase":"active","since":"2026-01-01T00:00:00Z","log":[]}}
```

Use an existing private release note and the real identifiers for an actual move.
Run each command separately from the repository root. Commands that change state
preview by default. After checking each preview, its actor repeats just that
command with `--execute` and reads `status` before continuing.

8. **Quiesce the incumbent while it is active.** Account for outstanding work, stop
   its own timers, waits and workers and verify they stopped. Leave shared services
   running. Record the final changes and what may be due in the gap. Give the learner
   the final note. Confirm no second writer is running.

```sh
bun scripts/supervisor-handover/owner.ts status
bun scripts/supervisor-handover/owner.ts check example --by old
bun scripts/supervisor-handover/owner.ts prepare example --by old --to new --app codex
```

9. **Release, then claim, or cancel before release.** The incumbent still holds
   the area during preparation. Compare the `next` conversation ID and app in
   `status` with the agreed learner. For both `release` and `cancel`, supply
   `--to ID --app APP` in the preview and keep both values when adding `--execute`.
   If either flag is missing or either value differs, the CLI refuses the
   command and leaves the register and history unchanged. It cannot distinguish
   a later preparation of the same ID and app.

If the preview is stale or the CLI refuses release or cancellation, stop and
read `status` again.
Reconcile the holder, phase and intended learner with the mover. Never copy a
changed nomination into the old command just to make it pass. Once the intended
action and pair are confirmed, run a fresh preview before executing.

If the switch cannot proceed and the area is still preparing, the incumbent
previews and executes cancellation for the confirmed pair. Verify active
ownership, restore the incumbent's checks and stop here.

```sh
bun scripts/supervisor-handover/owner.ts cancel example --by old --to new --app codex
```

To proceed instead, the incumbent previews and executes release. During the
vacancy the old holder verifies its check fails and retires. The learner reads
the note and verifies the vacancy and nomination before claiming. The final
check must succeed for the successor alone.

```sh
bun scripts/supervisor-handover/owner.ts release example --by old --to new --app codex --note "$RELEASE_NOTE"
bun scripts/supervisor-handover/owner.ts check example --by old
bun scripts/supervisor-handover/owner.ts claim example --by new
bun scripts/supervisor-handover/owner.ts check example --by new
```

If a response is lost, read the register before another attempt. If the designated
chat cannot claim, preserve the vacancy, protect deadlines and escalate to the
operator. Never impersonate a holder, clear an unexplained lock, patch the register
by hand or let the retired chat resume automatically.

10. **Prove continuity.** Update contact routes and the agreed sidebar placement.
    Compare saved pins with the visible sidebar. Preserve retired chats for history.
    Reconcile events through the vacancy without replaying completed work. Restore
    each outstanding job once on the verified holder. A receipt tied to a retired
    filer permits no action by the successor. Preserve it privately, observe status
    by ID and require a valid claim or separate operator direction.
    Check actual schedule offsets and guard against early execution. Verify that
    the successor's reported starts, observed finishes and dated handoff or schedule
    times use tool-rendered local conversions from the original dated UTC instants
    in the named zone, retaining original UTC, numeric offset and local date, and
    reconcile past events against observation and elapsed time. Withhold any
    unsupported or inconsistent local reading while retaining original UTC, and
    confirm verified future appointments remain preserved with their own dates.
    Verify the first unattended turn and its recorded result separately from
    registration. Show the retired chat the first proposed live change for review
    only. Check again after a few hours and the next morning. Track sleep and
    restart separately. At these checks the mover also verifies the next step below.
    Finish the audit, compare an independent sample and report losses, remaining
    gaps and unproven checks; note that continuity verification checks recorded
    handoff evidence only and does not intercept every chat sentence. A successful
    claim alone does not close the audit.

### Step 10 · What happened after the first result?

After release and confirmed claim, compare the successor's actions with the brief.
A completed one-off request ends there. For continuing work, record a separate
verdict after the first completed batch. If authorized work remains eligible,
verify the start of the next item. Keep this check open until the batch ends,
even if the successor already continued after a clarification or worker return.
Record those earlier steps separately. For example, finishing the first task
after answering a question leaves the start of the second task unproven.

When the operator asks about a decision, answer first, then continue the existing
assignment within its limits. Respect explicit pauses and communication-only stops.

For continuing Codex work, report the recommendation and tradeoff from step 3
or why it does not apply, even if a progress update mentioned it. Repeat the
check at the first unexplained stop with eligible work. Carry any new finding
into the next operator report without reopening a settled decision. If Persistent
was active, check for interruptions and verify who takes the next step. Mode
alone proves no progress.

- Check what is eligible. A wait covers only the items that depend on it. Look
  for other authorized work. For an area hold or an exhausted queue, record the
  reason and what would allow work to restart, including who acts then. Do not
  invent work to pass this check. For a running worker, verify its assignment
  and return path. Recheck at its return without duplicating the work.
- In the private record, identify the boundary, the next eligible action and
  executor, and direct evidence of the start, such as a task-specific tool result
  or a worker actually beginning that assignment. Record any intervention and its
  timing separately. In Codex, check worker returns (`agent_message`) as well as
  operator messages and cross-chat deliveries. If a worker replies between
  the start and the result, say which work preceded that reply. Count independent
  continuation only when the successor takes that step without a new prompt to
  resume. A prompted restart is assisted recovery.
  A later unprompted step proves only the boundary it crosses.
- Leave continuation unproven if all you see is a promise, receipt, registered
  timer, decision-only check, unrelated activity or more checks within the same
  batch. Record who will verify the next boundary and when.

If a request joined a status-only automation, inspect the receiving turn through
completion. If it only checked status, record delivery only. Before following up,
recheck the current holder, later turns, active workers, queued messages and actual
task progress. If the request is still authorized and outstanding, the holder is
idle and duplicate work is ruled out, make at most one authorized follow-up in
an ordinary turn. Verify the action there. On another miss, diagnose the route,
trigger and turn handling before any further contact.

### Check a Codex queue independently

Before reading the holder's dispositions, use the brief, current instructions
and task records to list specific steps that can proceed. Check the scope of
each hold. Assess source inspection, code changes and synthetic tests separately
from the held operation. For example, a restriction on historical writes can
leave all three open. Check authorization for each before listing it.
Respect limits on the entire assignment. Do not invent work to fill the list.

For a nonempty list use the current register and a private input file. Keep
the holder's original queue as `snapshot`. Supply a separate `review` with the
same verified area, holder, app, since and boundary, plus `eligible`, an array
of objects like `{"id":"a1","fresh":true,"evidence":"check1"}`. Use one opaque
ID per action and a distinct fresh evidence reference for each. Across both
lists a reference can support only the same action. Include steps
even if an executor may have started them. Match IDs to actions before comparing.

```sh
bun --no-env-file scripts/supervisor-handover/queue.ts --boundary "$boundary" --compare < "$input"
```

Require `compared: true`. Exit 2 requires reconciliation. Check the missing
count against your private list and inspect disputed rows before acting.
Exit 1 means continue eligible work or follow existing executors. Never
dispatch twice. Without an independent list use the original snapshot without
`--compare`. A stop there covers only the supplied inventory. Neither check
can find work that both readers missed.

## Contact and receipts

When a peer's next step depends on your answer, return it directly to the
requesting chat. Verify reception and subsequent action separately. A final
answer in your own chat proves neither. Check the other end before relaying
an answer and respect the existing contact limits.

Prefer the app's native peer channel with verified sender and recipient IDs. In Codex
Desktop use native chat delegation for authorized messages. A prompt queued as user
input can wait above the composer and lose sender identity. Never open a second
writer on a running chat.

For an authorized message to one running local Claude chat, preview the exact title
and sender. This example uses a synthetic destination. Use only non-sensitive text
because command arguments may be visible to other processes.

```sh
bun scripts/supervisor-handover/message-claude-chat.ts --app Codex --from "Mover" --to "Example supervisor" --message "Please confirm receipt only."
```

Check the preview's conversation ID against the intended recipient independently.
For an approved send, repeat the same command with
`--conversation "$VERIFIED_CONVERSATION_ID" --execute`. A title can move to
another chat. Stop if the identity changed. A successful preview exits 0.
An invalid target or a failure before writing exits 1. Exit 2 means the outcome is
uncertain, even if the socket replied. A missing or ambiguous title requires
a fresh identity check. The helper depends on version-specific local metadata.
Respect inbound restrictions. A transport reply does not establish that the intended
chat saw or acted on the message. Verify the receiving turn or an acknowledgment
before acting. On uncertainty, check the recipient before any resend.
