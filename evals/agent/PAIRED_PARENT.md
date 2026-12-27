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
