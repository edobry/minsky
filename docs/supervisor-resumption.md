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
4. For service restoration, follow the separate procedure below. For work,
   send the narrow release directly, staggered within current capacity limits.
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

## When a shared service comes back

Keep two questions separate. Did the service all-clear reach this holder? May
they do any work? A quota limit, a queued check or a user pause can still
apply after the service returns. A work result cannot prove receipt either.

At the start of a service hold, record `serviceRecipients` in the ledger.
List the affected **areas** once each, including the coordinator and additions
if affected. Keep the wider roster intact. An exhausted assignment outside the
outage can still appear in `expected`. Independently reconstruct
`serviceRecipients` in the observations from the original outage notices and
any transfers. The two lists must be nonempty and agree, regardless of order.

Omit both lists for an ordinary release. The checker cannot tell an old ledger
with no service information from an ordinary hold. Before checking an older
outage, reconcile both lists from source. Never infer scope from an ID or from
the recipients who already answered.

For each affected area, verify the current appointment and inspect existing
deliveries first. Conductor alone can issue a notice, subject to the original
contact limits. Include the hold, release and unique attempt ID and name the
restrictions still in force. For a service-only message, explicitly state that
it requests no work or reply. Leave a protected user pause untouched. If a
notice would wake it, leave the gap visible until authorized contact is possible.

For a direct appointment outside the register, keep `since` null. For a
service release, verify its actual start in the appointment record and put the
epoch milliseconds in `directSince` on the affected member of `parked` or
`added`. Check the current appointment independently for the observation.
Include that start in the outgoing message and in the attempt's `service`
object. Read it back from the received message into `notice`. All four
values must agree and the send must come after the start. If the start is
unknown or ambiguous, keep the release open. Never guess from the first
message or reuse a former appointment. Omit `directSince` for registered
appointments and ordinary releases.

1. Before sending, record the usual attempt with `service.since` copied from
   the intended appointment and `service.mode` set to `notice`. Use `combined`
   only when the same message also carries an independently authorized work
   release. Leave `returned` absent until the sender actually receives a result.
2. Save the returned target thread and turn on that attempt. Reconcile any
   uncertainty against the original send. Keep all attempts in order, including
   service-only attempts, in the ledger and the observation's `contacts`.
3. Independently inspect the receiving conversation. Match the actual
   restoration message, its attempt ID, hold and release in the intended
   holder's thread and returned turn. In `notice`, copy `hold`, `release` and
   `attempt` from that message, along with the observed turn, receiving item
   ID and time. Never fill these IDs from the ledger. Several messages can
   share one turn. Never use the turn ID, an acknowledgment or a work result
   as the item ID.

For example, both documents can name `"serviceRecipients": ["lead"]` in the
example below. Add `"directSince": 1767225600000` to the parked member for
this service example. For a holder still under a quota hold, the recorded
attempt after the return would be

```json
{
  "area": "lead",
  "holder": "00000000-0000-4000-8000-000000000002",
  "release": "lab-release",
  "id": "send-a",
  "at": 1767225602000,
  "service": {
    "since": null,
    "directSince": 1767225600000,
    "mode": "notice",
    "returned": { "target": "00000000-0000-4000-8000-000000000002", "turn": "turn-a" }
  }
}
```

Use this observation in place of the example's missed work

```json
{
  "area": "lead",
  "holder": "00000000-0000-4000-8000-000000000002",
  "since": null,
  "directSince": 1767225600000,
  "step": "verify",
  "release": "lab-release",
  "checkedAt": 1767225603000,
  "fresh": true,
  "proof": "checked-quota",
  "contacts": ["send-a"],
  "state": "held",
  "otherHold": "weekly-limit",
  "notice": {
    "directSince": 1767225600000,
    "hold": "lab-hold",
    "release": "lab-release",
    "attempt": "send-a",
    "turn": "turn-a",
    "item": "message-a",
    "at": 1767225602500
  }
}
```

The result for this area is `decision: held` and `notice: verified`. Removing
the receiving item evidence leaves the release incomplete. A verified notice
does not count as resumed work, restore reminders or invalidate prior work
when sent alone. A combined release needs separate work evidence after receipt.

An affected area with missing or conflicting evidence stays open. `unverified`,
`verify` and `review` call for inspection only. Do not send again, start work
or wake a conversation on that basis. Keep the original evidence if more than
one service send exists and resolve the ambiguity at source. The checker cannot
authenticate a message or detect a recipient omitted from both lists.

### After a transfer during a service release

Keep the ledger attempts and the observation's `contacts` intact. Verify the
new holder independently and update the roster and observation. For earlier
appointments, add `previous` to that observation. List one entry for each
earlier contact, in order from the beginning of `contacts`. For example,
after transferring the example above, the first entry would be

```json
{
  "attempt": "send-a",
  "holder": "00000000-0000-4000-8000-000000000002",
  "since": null,
  "directSince": 1767225600000,
  "endedAt": 1767225604000,
  "outcome": "delivered",
  "proof": "checked-handoff-and-delivery",
  "notice": {
    "directSince": 1767225600000,
    "hold": "lab-hold",
    "release": "lab-release",
    "attempt": "send-a",
    "turn": "turn-a",
    "item": "message-a",
    "at": 1767225602500
  }
}
```

Verify each former assignment's exact `holder`, `since`, `directSince` where
applicable and end time. Its end must be at or before the next start. Always
use a distinct `proof` of that transfer and the final contact outcome. Keep
the original receipt on a delivered service send. Omit it for ordinary work
and for confirmed non-delivery (`not-delivered`). A missing return alone proves
nothing. A pending, conflicting or uncertain earlier delivery stays open.

The same conversation can return in a new appointment. Earlier contacts
cannot satisfy its new obligation. Reconcile the successor's own send and
receipt separately. Never use this process to exclude a current attempt or
to grant a new contact.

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
and all contact IDs in order. Verify work against the latest work-bearing
contact in this appointment. Ignore service-only notices for that comparison.
For a combined release, use the verified receipt time and any later work
contact, whichever comes last.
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

For a service recipient, the checker returns `verify` in place of `notify`
or `recover`. Inspect the service evidence and check any work release separately.

Use the existing queue comparison for independent eligibility checks. Missing,
conflicting or stale observations require review. Leave an unknown case open.
