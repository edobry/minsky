# Resuming supervisors after a hold

Conductor owns each release until it can account for the affected conversations.
A parked supervisor may have both a blocked goal and a suspended reminder.
The release must reach it from outside that conversation.

## When work stops

In Conductor's private ledger, give the hold an ID. Save the scope, release
condition and affected assignments. Keep the original recipients, late additions,
direct exceptions and anyone who parked under an earlier version. Record the
next authorized step, the owner and which continuation mechanisms this hold
suspended. Include the coordinating supervisor by its own stable area name.
Keep the record across conversation changes. Never reconstruct the list from
currently active chats alone.

## When Conductor lifts this hold

1. Confirm the decision at its source. Record its ID, time and current issuing
   owner against this hold. Check for a newer restriction. A timed checkpoint,
   a quota refill alone or permission to run a local check cannot lift another hold.
2. Independently reconstruct the expected areas from issued notices, handoffs and
   exceptions. Check the register and direct appointments against current chats.
   Keep one entry per area across the parked list and additions. A repeat, even
   with identical fields, requires review. Preserve the original notices. Verify
   whether both refer to the same assignment and owner before preparing a
   reconciled copy. Keep every contact attempt in order in that copy.
   Retain any legitimate loss of scope with evidence. Reconcile transfers before
   contacting the new holder. Keep the former record for audit. Never resend to
   a previous holder or infer identity from a similar name.
3. Run the check below. Conductor is the single sender. Recheck the current owner,
   eligible step, pending deliveries, execution and remaining restrictions just
   before acting. Save a unique attempt ID in the ledger **before** each native
   `send_message_to_thread`. Recheck after an interrupted send. If delivery is
   uncertain keep it pending until verified. A second sender must never replay
   the same plan. Regenerate observations after each change.
4. Send the narrow release directly, staggered within current capacity limits.
   Name the hold, release, attempt and assigned step. Include the restrictions
   that remain, the previously suspended continuation to check and the evidence
   to return. The recipient checks ownership and existing work, resumes the
   authorized step, verifies its result and continues to the next eligible step.
   Restore only previously authorized continuation affected by this hold. Keep
   a blocked goal visible. Verify an independent continuation path if the host
   cannot restore it. Leave user-controlled pauses alone.
5. Check the receiving conversation with `read_thread` and the underlying work
   record. A message can join an active turn. A completed item and a tool output
   with the same item ID are one receipt. A turn ID may cover multiple sends.
   Keep the actual result and later action distinct from acknowledgment, a new
   turn, status text and tool starts.
6. The coordinating supervisor checks follow-through. If it never responds,
   Conductor carries out the same verification for **every** other affected
   area immediately and keeps the coordinator in the list. It owns remaining
   gaps through the next result or explicit handoff. Recheck on a result or
   existing control checkpoint. Escalate unresolved cases with the failed
   attempt and evidence, without waking the entire group again. Stop checking
   this release when accounted. Leave other holds and their own rosters intact.

## Run the release check

Run from the checkout. Use the private hold file as the ledger and a separate
fresh observation document on standard input. `OWNERS_FILE` selects the ownership
register. The command reads files and prints decisions. It cannot send messages,
claim a task, lift a restriction or change an account.

This example uses a disposable register and one synthetic direct recipient.
It deliberately leaves one recovery outstanding.

```sh
d=$(mktemp -d)
cat > "$d/owners.json" <<'JSON'
{"conductor":{"holder":"00000000-0000-4000-8000-000000000001","app":"codex","phase":"active","since":"2026-01-01T00:00:00.000Z","log":[]}}
JSON
cat > "$d/hold.json" <<'JSON'
{
  "hold":"lab-hold","coordinator":"lead",
  "parked":[{"area":"lead","holder":"00000000-0000-4000-8000-000000000002","since":null,"step":"verify","suspended":true}],
  "added":[],
  "release":{"hold":"lab-hold","id":"lab-release","by":"00000000-0000-4000-8000-000000000001","since":"2026-01-01T00:00:00.000Z","at":1767225601000},
  "attempts":[{"area":"lead","holder":"00000000-0000-4000-8000-000000000002","release":"lab-release","id":"send-a","at":1767225602000}]
}
JSON
OWNERS_FILE="$d/owners.json" bun --no-env-file scripts/supervisor-handover/resume.ts --ledger "$d/hold.json" <<'JSON'
{
  "hold":"lab-hold","release":"lab-release","expected":["lead"],
  "observations":[{
    "area":"lead","holder":"00000000-0000-4000-8000-000000000002","since":null,"step":"verify",
    "release":"lab-release","checkedAt":1767225603000,"fresh":true,"proof":"verified-ended-turn",
    "contacts":["send-a"],"state":"missed","idle":true,"noExecutor":true,"noPending":true
  }]
}
JSON
```

Expect `recover` for `lead`. Exit 2 means outstanding work. Exit 0 accounts
for every area, including verified exclusions. Exit 1 means invalid input.
Check the source of an error before acting. No exit code grants permission.

## Reading and refreshing evidence

Keep identifiers opaque. Use the exact registered holder UUID and `since`
value. Only use null for a separately verified current direct appointment
outside the register. A missing or unreadable register needs investigation.
Use epoch milliseconds for the release, attempts, work and observation times.
Keep `release` null until the hold is lifted.

For every area give the observed binding, fresh proof reference, release ID
and all contact IDs in order. Verify the work against the latest contact.
Use a new proof reference for each distinct observation and work result.
`fresh` attests to an independent recheck now. The command validates consistency.
It cannot authenticate the private source, prove the absence of later changes
or detect a recipient omitted from **both** records.

| Observed state      | Required evidence and next step                                                                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `eligible`          | Verify idle, no executor and no pending contact. `notify` permits considering the first send. A recorded attempt requires verification.                                   |
| `pending`, `active` | `verify` the existing delivery or executor. Never duplicate it.                                                                                                           |
| `missed`            | Verify the attempt ended without progress and check all three availability facts again. `recover` calls for one targeted follow-up. A second miss requires investigation. |
| `worked`            | Supply `first` with `at` and `proof`. Follow up on what happened after this result.                                                                                       |
| `continued`         | Supply `first` and a distinct later `next`, both with `at` and `proof`. If `suspended` is true, include `restored` with the checked continuation reference.               |
| `held`              | Supply `otherHold` and verify it covers all remaining eligible actions. Carry the area into that hold's record.                                                           |
| `exhausted`         | Verify completion and the absence of other authorized steps in this assignment.                                                                                           |

Use the existing queue comparison for independent eligibility checks. Missing,
conflicting or stale observations require review. Leave an unknown case open.
