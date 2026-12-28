# Supervising one offline exercise

The driver holds both study locks. The parent decides each step independently.
A successful check permits only the requested step. No example in this guide
starts an exercise, grants a slot, accesses a model or changes Docker.

## Before a rehearsal

Prepare the following on the trusted side, outside the candidate and grader.
Keep both ends of a fresh local socket pair private. Only the driver receives
its end. Use the same host and monotonic clock. Leave the driver's image,
workloads, timing, limits and [wire protocol](paired_supervisor.py) unchanged.

- Build a `paired_parent.Binding` from the verified owner, fresh run ID,
  case, commit, evals tree, input digest, exact overlap in bytes and approved
  scope. Use the [driver's digest rules](BLIND_GRADER.md#supervising-a-paired-exercise).
  Controls alone set `clients=False`. With clients, this specific driver has
  four scripted arms. The separate three-client comparison has no launch here.
- Capture the protected image inventory and engine ID independently. Retain
  the reviewed config ID, manifest digest, full repository reference and
  ordered layer IDs. Supply these to `paired_ownership.Ownership`. Set
  `asset=None` in the binding for the real loader. It creates its random
  tag after the capacity check. At load, the parent verifies that tag is new
  and checks the entire bound plan against the retained inputs before
  comparing its digest with the challenge. Never adopt a digest from the child.
  A preselected digest adds a comparison. Both configurations require the
  observer's independent result at every step, including recovery. A plain
  dictionary of resource readings is never sufficient.
- Obtain separate evidence for the host slot, exclusion of other jobs, a
  bound on engine demand, and loader approval. The four references in
  `paired_observations.Approval` identify those records. Possession of an
  identifier proves nothing. A trusted source must check each record and
  continuing coverage for the proposed operation, including recovery.
- Pin the backup system, minimum protected position, production node ID
  and paging counters. Set growth and overhead to at least 1.5 GiB each.
  Reserve 8 GiB for the node, 2.25 GiB for the backups, 0.5 GiB for helpers
  and a separate 16 MiB for the audit holder. Add any uncovered helper
  growth and a positive, independently supported budget for the engine.
  An idle snapshot, a streaming transfer or an overall VM ceiling cannot
  bound future demand. Leave the exercise stopped if a bound is missing.

## Connecting the sources

`Files` takes the absolute backup state directory and the exact private
ownership journal path. It reads status and report as single regular files.
The first challenge requires the output directory and no journal. Later
challenges require complete journal lines. A missing observation is a refusal.

The following is the composition of the trusted library. The coordinator
supplies the verified inputs, the local reader, the cancellation signal and
the private socket. There is no automatic production reader or default grant.

```python
from agent.paired_observations import Files, Observer
from agent.paired_ownership import Ownership
from agent.paired_parent import Parent

ledger = Ownership(binding, protected_inventory, image_pin, layer_ids)
observe = Observer(ledger, approval, read=read_local,
                   files=Files(backup_state, journal_path))
supervisor = Parent(binding, observe, cancelled=cancelled.is_set)
```

The coordinator waits for readability between calls under its own operation
and reservation limits. It calls `supervisor.serve_one(connection)` once per
challenge, serially. A lengthy load is outside the next reply window. Once a
challenge arrives, the parent must complete both samples, record reads and
the reply within 30 seconds of the driver's request. Never reset that clock
while reading a partial frame. Close the channel on a protocol refusal or
transport failure. A blocked reader may still be unwinding. Retain the
reservation until it ends. Never launch a replacement alongside it.

## Local reader contract

The trusted `read_local(phase, deadline_ns)` runs twice around the record
reads. It must enforce the absolute deadline on every read. It receives
only a phase selected by the verified state machine and a local deadline.
It must independently acquire the following fields for each call.

| Field | Evidence |
| --- | --- |
| `at_ns`, `phase` | Monotonic time acquired inside this call and the approved step. |
| `binding`, `approval` | Reverified identities and current authority matching the separately held records. A cached copy alone fails the contract. |
| `held` | The verified driver's two held locks in acquisition order, architecture probes then tools. File existence does not show ownership. |
| `caps` | Verified backup, watcher and audit-holder caps in bytes. |
| `guest` | The exact fields in [paired_host_budget.py](paired_host_budget.py). Match the pinned node and its root cgroup v2, memory limits, usage, anonymous charge, swap and events. Read guest available KiB, swap bytes and actual free bytes on the Docker filesystem. |
| `checks` | Exactly the booleans in [CHECKS](paired_observations.py). Check services, backup and restore activity, independent permissions, identities, exclusions, known bounds and importer quiescence. Unverified means false. |
| `inventory`, `resources` | Complete protected inventory and independent per-trial status. Use `active` only for the verified current native launch and `removed` only after both containers and volumes are gone. Account separately for the exact active trial references. Never filter out an unknown reference. |

The parent takes the minimum free disk, guest availability and verified
anonymous node charge across both samples. Credit at most 1,432,375,296
bytes of current node charge, with no credit for cache. Require stable
events and paging, normal host pressure and zero swap in the guest and node.
Recompute the reserve from the newest successful restore on every call.
All admission thresholds from the driver still apply.

## Recovery and verification

The first refusal stays recorded. After a failed import, the unchanged
inventory may permit handback. Only the exact newly owned image with a
quiescent importer and all trial resources retired may proceed to cleanup.
Handback after cleanup additionally requires the original inventory and
the retirement record. A lost channel, incomplete journal or uncertain
import requires independent reconciliation while the host stays reserved.
`finished` records handback. Check `stopped` and the driver's actual exit
and evidence separately before reporting any success.

Run the offline tests from the workspace root. They use synthetic records,
a local socket pair, the real receiving gate and simulated image state.

```sh
PYTHONPATH=evals python3.13 -B -m unittest -v agent.test_paired_parent agent.test_paired_ownership agent.test_paired_host_budget agent.test_paired_observations
```

Before an exercise, independently review the actual local source and verify
it in an approved read-only rehearsal under both locks. Verify failure cases
and the deadline on the intended host. A rehearsal supplies no authority
for a load, client, grade, model request or service change.

## One measured Seaborn exercise

The ordinary command still requires bounded demand. The separate
[measured policy](paired_monitored.py) is for one offline F1 grader check
on known inputs. It cannot start a client. A past import reached a peak
observed disk increase of 28,374,061,056 bytes. Neither that sample nor
a quiet engine establishes a memory ceiling. The evidence must record
that the importer and background helpers remain unbounded.

Only the trusted owner can choose this mode. Preparing or reviewing the
code does not grant execution. Before connecting either end, the owner
must independently verify all of the following.

- The reviewed revision includes the submission protection fix. The driver
  uses F1 controls only. Bind the exact commit, evals tree, input digest,
  single fresh run, owner, engine, pre-load inventory and original two locks.
  Check the pinned manifest and configuration, including the 19 ordered
  layer identities. Keep the generated tag out of the initial binding.
- Use `subject` with the ownership ledger and independent digests for the
  lock holder and driver relationship, private journal and original container
  and volume inventories. Recheck them on both readings of every step.
- Supply a new `Grant` with distinct execution and host references. The
  trusted `claim(grant, deadline_ns)` must verify both against their issuers,
  require explicit acceptance of this measured risk, and durably consume
  the single execution grant for its exact subject before returning true.
  A new process must refuse a previously consumed grant. Never derive a
  receipt from a decision to prepare, a supplied digest or the study data.
- Use `MonitoredObserver` with those same independent identities and
  `MonitoredParent` on the trusted side. Supply the required independent
  `paging(deadline_ns)` reader explicitly. There is no host probe by default.
  Inject `MonitoredGate` with the same nonsecret `grant` through the
  exercise's supervisor dependency.
  Both peers derive the ticket independently. The driver checks the exact
  subject, original expiry, paging counters and margins even when the
  challenge echo matches. The ticket alone cannot authorize a run.

### Readings and recovery

The independent reader supplies the ordinary fields plus `monitor`.
Report false for `engine_bounded`, `auxiliary_bounded` and `demand_covered`.
Keep every other check in effect. The reader retains the complete original
series, including refused readings and the separate Mac compression and
Docker footprint observations. Both readings bracket the backup and journal
checks within the same 30-second challenge. Each read must obtain a new
monitor point after the read begins and before the read returns. The second
read starts after the first point. Both peers check both bodies, including
interval extremes, the frozen start and ages of both points. The observer
captures the time immediately before and after each reader call. Validation
time cannot extend either interval. Both read windows must start at or after
the parent's reported collection start (`observed_ns`). The 30-second limit
still starts at the original challenge (`requested_ns`). The monitor must
already be running at that challenge. The response retains both `windows` with
those times, the reader timestamp and the instantaneous memory and disk
values. Both peers reject a lifetime minimum above the corresponding reading
even if all the values exceed today's floor. A low reading remains relevant
when a later restore raises the floor. The first monitor is in `early` and
the last is at the top level. Both share the same verified `recheck` or both supply null.
Use the host monotonic clock for all nanosecond fields. Sample every two
seconds from a fixed start. Reject
a gap or age of five seconds, a failed reading, a lost witness or a reset
of the series. Keep full production, audit, contingency and one grader
allowance with no resident-memory credit.

The reader records the worst values since the fixed `since_ns` in each
projection. Both endpoints retain the longest gap (`max_gap_ns`) across the
two reads and every subsequent challenge. A later report cannot reduce it.
When a pageout recheck supplies three consecutive readings, that maximum
must cover both gaps between their actual timestamps, including any delay
relative to the scheduled times.
`max_pressure` must be 1 and `max_swapouts` must equal the
grant baseline. `max_guest_swap` and `max_node_swap` must both be zero.
`event_changes` counts changes across all production memory event counters
since the start, including resets, and must be zero. Discontinuity of
the source, loss of the evidence or an unobserved interval invalidates the
series even if both later snapshots are healthy.

| Check | Required margin |
| --- | --- |
| Guest memory throughout | More than 24,471,801,856 bytes available and zero swap |
| Disk on both load readings | At least 79,753,908,736 bytes and the tested restore plus 25 GiB plus 28,374,061,056 bytes |
| Disk throughout | At least 50 GiB and the tested restore plus 25 GiB |

Stronger existing margins still apply. Permit a single transfer within its
1,800-second limit. Observe it to exit and verify no delayed writes or
unrelated work before starting the serial checks. Run the reference twice,
then grade five controls one at a time with the existing 8 GiB limit.

A pageout increase pauses new work. The observer can report a transition
only after three fresh flat samples over the retained interval and separate
owner and Local Production receipts bound to the subject and counter change.
Retain the last three consecutive `samples` in the signed-off interval,
including each `scheduled_ns` on the two-second grid from `since_ns`,
the actual `at_ns` within that slot, `pageouts`, `swapouts`, `pressure`
and `compressions`. A changed counter or pressure reading invalidates
the triple. The last reading must still be under five seconds old at use.
On each endpoint inject a trusted `verify_pageouts(grant, review, deadline_ns)`.
It must match both approvals against independent issuer records for that grant,
subject, prior and current counters, interval and exact three readings. Verify
stable responsiveness and service health. Return true only before the supplied
absolute deadline and leave the review unchanged. Never issue a decision from
this callback. The receipt identifiers alone convey no authority.
Do not reset the original counters. Any missing evidence or other deterioration
stops new work. An active transfer still needs observation through settlement.

The monitor's recovery flag marks the phase only. For each cleanup or
handback the observer calls the trusted owner’s
`recover(grant, phase, asset, deadline_ns)` after the inventory checks.
It must return independent clearance with the exact `subject`, `asset`,
`phase`, a fresh 64-hex `receipt` and its own monotonic `expires_ns`.
The driver's `verify_recovery(grant, clearance, deadline_ns)` must match
that decision against the independent issuer, including a current host
reservation. Both callbacks must enforce the supplied absolute deadline.
This allows a separately authorized cleanup after execution expires
without reviving work. Missing custody or a lost channel requires
independent manual reconciliation.

Hold both locks. Verify the owned tag, image, layers, zero users and
quiescence. Retire that tag once
without force or pruning. Verify three matching original inventories and
independent post-cleanup health before releasing ownership. If the holder
is lost, retain the external reservation for independent reconciliation.
Recovery cannot clear a failed verdict or authorize another grade.
