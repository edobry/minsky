# Local cluster stall on December 25, 2026

The local cluster stopped serving PostgreSQL, the Kubernetes API and the review endpoint
around 19:48 UTC. Service checks passed about 89 minutes later. Backup progress and a
successful task read allowed work to resume at 21:21 UTC. The initiating fault is unknown.
The [response procedure](#response-procedure) works while the database is unavailable.

## What happened

All times are UTC on December 25. The start is approximate because the first reports came
from callers. Queries and merge locks were interrupted. A listening port and two healthy
Mac services gave no assurance that the database could answer.

| Time           | Evidence and action                                                                                                                                   |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| 19:46:27       | The last ten minutes of the previous database log contained a completed checkpoint.                                                                   |
| 19:47:04       | The last protected time reported during the outage stopped advancing.                                                                                 |
| 19:47:14–55    | Five advisory lock requests timed out. The previous database log ended at 19:47:55.                                                                   |
| 19:48:03       | The VM recorded a timeout posting a container runtime event.                                                                                          |
| 19:48:28       | Docker timed out trying to start a health check for the backup watcher.                                                                               |
| 19:50–53       | The response owner coordinated a write hold. The database, API and review endpoint did not answer. The local tool server could not open its database. |
| 19:57:47       | Docker accepted a request to restart the original node. Its uptime did not change. No corresponding stop or start appeared in the sampled events.     |
| 20:02:47       | The five-minute recovery check expired. The responder sought further approval through a service that depended on the failed database.                 |
| About 21:15:40 | The responder restarted Docker Desktop once. The outstanding node request returned HTTP 502 at 21:15:52 during shutdown. Nobody replayed it.          |
| 21:16:06       | The original node and backup containers returned. Kubernetes initially showed old readiness information.                                              |
| 21:17:04–29    | The workloads started. PostgreSQL replayed its recovery log, the three pods became ready and a task read succeeded.                                   |
| 21:21:18       | The same database was protected through 21:20:48. The watcher had no warnings or problems. The response owner lifted the hold.                        |
| 21:26:49       | A second clean sample showed protection through 21:25:48. A later write and readback also succeeded.                                                  |

## Evidence and limits

Docker answered list and ping requests and could inspect the other 26 containers. Inspection
of the cluster node stalled while the list still showed it running. The runtime and health
check timeouts show that problems extended beyond SQL. The watcher continued writing
status while reporting failed database reads. It carried forward an earlier protected point
and gap estimate. That gap cannot bound lost work.

The retained previous database log had 28 advisory lock statements, each immediately after
a lock timeout. The last five had the same query shape as the 23 earlier ones. Four occurred
on December 24. On December 25 there were four at 14:35, five at 17:58–59 and ten at
18:37–38 before the last group at 19:47. The larger earlier burst and subsequent service
show why this sequence alone cannot identify the trigger. The samples do not establish a
lock holder or explain the stalled Docker inspection.

The Docker VM's rotated initialization log adds a clue. At 19:48:30 the engine logged
a deadline error deleting the original node's runtime task. The installed engine
[handles a container exit here](https://github.com/moby/moby/blob/d47b4722349508a1cdad9fe684a649feedec33de/daemon/monitor.go#L35-L81).
It holds the container lock while calling task deletion with a 30-second timeout.
That puts the start of exit handling near 19:48:00 if the full timeout elapsed.
It explains how a container could still appear running during cleanup. This warning
does not establish a user deletion, the original exit code, or what kept cleanup
from finishing. The sampled Docker monitor contained no incoming POST or DELETE
between 19:44 and 19:50. Requests outside that channel could be missing.

The backup watcher's own process start timed out at 19:49:13. The Docker VM had
already reported delayed event delivery, so investigate the runtime alongside the
node. All three Kubernetes workload histories reported unknown termination at
21:16:07, during recovery. Those times cannot date the original fault. On recurrence,
preserve the VM initialization log's node-specific exit and task errors, the previous
boot journal if available, kernel memory events and the last workload termination
states before evidence rotates. Avoid delaying repair for missing evidence.

The host had about 193 GiB free during the incident. The 71 GiB free inside Docker was
measured after recovery. The retained samples did not establish a memory kill, disk
exhaustion or kernel panic. The node journal retained only the new boot. Those gaps
leave the original failure mechanism unresolved.

A later check found a distinct capacity risk. Kubernetes advertised 28,689,608 KiB
of allocatable memory, about 27.4 GiB. Docker and the node's own `memory.max`
both limited the entire node to 8 GiB, with no swap. The PostgreSQL pod had no
memory request or limit. Budget the database, other workloads and system services
together against the smaller limit.

At 02:33 UTC on December 26 the new boot's memory controller had recorded 20,597
contacts with the limit, zero out-of-memory events and zero kills. A subsequent
sample showed 6.0 billion bytes of inactive file cache. The [kernel counters](https://docs.kernel.org/admin-guide/cgroup-v2.html#memory)
distinguish reclaim at the limit from a kill. These measurements describe the
new boot only. Neither the advertised capacity nor the post-recovery counters
establish the node's memory use at the time of failure.

About 73 minutes elapsed between the failed recovery check and the Desktop restart. The
responder treated a change of technique as requiring another decision even though recovery
was already authorized. The owner now keeps the applicable instructions offline. The
elapsed time does not establish how quickly an earlier restart would have restored service.

The original node, database identity and volume survived. The old database remained
stopped. Docker removed 19 disposable containers on shutdown. Their private contents may
have been lost. Four other services needed a separate start. The checks confirmed renewed
archiving and working services. They did not test a restore, establish the outcome of
every interrupted write or verify every client reconnection.

## Check a proposed memory increase offline

The [budget check](../../deploy/minikube/memory-budget.ts) reads one JSON document
from standard input (64 KiB maximum). It makes no live calls. Run it from the
repository root, outside the repair path. This invented example leaves 414 MiB
in the model. Increasing the proposal by that amount would use the entire budget.

```sh
bun --no-env-file deploy/minikube/memory-budget.ts <<'JSON'
{
  "allocatableKiB": 28689608,
  "dockerBytes": 8589934592,
  "maxBytes": 8589934592,
  "systemBytes": 1073741824,
  "increaseBytes": 0,
  "complete": true,
  "workloads": [
    {"requestBytes": 1073741824, "limitBytes": 3936354304},
    {"requestBytes": 1073741824, "limitBytes": 3145728000}
  ]
}
JSON
```

Use scheduler allocatable memory, Docker's node memory limit and the outer
controller's `memory.max` from the same configuration. The smallest of the three
bounds the whole node. Enter positive integer bytes except for the scheduler
value in KiB and the proposed increase, which can be zero. Leave missing or
unlimited values unknown. The check reports known subtotals and missing counts.
Requests describe scheduling demand. The calculation subtracts limits once,
plus the system allowance and proposed increase.

Set `complete` only for a complete inventory across namespaces. Include init
peaks, pod overhead, node services and a measured reserve in the allowance
where they are outside workload limits. Count shared file cache only once.
Measure concurrent peaks and pressure on an isolated profile. Account for
PostgreSQL connections, per-query memory and shared buffers within its pod
budget. Coordinate sizing with the database owner. Withdraw a proposal if
measurements or limits are incomplete. Lowering a running database limit can
itself cause a kill.

Exit 0 means the model leaves positive space. It grants no rollout authority.
Exit 1 means unknown, exactly full or over capacity. Exit 2 means unreadable,
oversized or malformed JSON. The original inventory fails the check because
ten containers had no bound.

### Preserve evidence across recovery

Never wait for these optional inputs before repairing service. Keep the ordinary
incident capture separately from the recovery observations. If samples already
exist, retain each sanitized sample privately before restarting and add a later
sample separately. Supply them as optional `before` and `after` objects alongside
the budget. Omit unavailable fields. Do not paste raw logs or environment data.

- Use UTC epoch milliseconds for `atMs`. Use consistent 32 or 64 lowercase hex
  identifiers for `node`, kernel `boot` and `controller` (one controller lifetime).
  Omit uncertain identities. A container name or reused path cannot establish
  continuity. The report fingerprints these inputs.
- Record `current` and `inactiveFile` in bytes, cumulative memory pressure
  `some total` in microseconds as `pressureUs`, and `memory.events` counters
  `max`, `oom` and `oomKill` (kernel `oom_kill`). Keep the observed node
  `exitCode` separately. Neither exit 137 nor a limit contact proves a kill.
- Only compare ordered samples with matching identities and nondecreasing
  counters. A null delta leaves the interval unknown. A new boot's zero cannot
  explain the previous one. The check cannot recover a missing sample.

#### Worked example with invented readings

Skip this step if it would delay repair. The ordinary capture supplies neither
controller counters nor boot identity. From an existing trusted sample, match
the full Docker node ID to the outer node process's cgroup v2 membership in
the Linux VM. Use that controller, above the pod subgroups. Copy only the
following fields to unused files in the private incident directory.

1. Use `memory.current`, `memory.stat` row `inactive_file`, `memory.pressure`
   row `some` field `total`, and `memory.events` rows `max`, `oom`, `oom_kill`.
   Record the observation time and a termination code only for an observed exit.
2. Remove hyphens and lowercase the VM's kernel boot UUID from
   `/proc/sys/kernel/random/boot_id`. For example,
   `AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE` becomes
   `aaaaaaaabbbbccccddddeeeeeeeeeeee`. Use a controller token only if the
   source tracked that exact cgroup continuously from creation with a unique
   lifetime ID. Omit it on any gap or possible recreation, as below.
3. Save the first allowlisted object before recovery, then the second only
   after a later observation. Use distinct names beside the ordinary capture.
   The example shows a changed boot. Never fill missing values from this example.

```sh
umask 077
set -C
cat > memory-before.json <<'JSON'
{"atMs":1798228080000,"node":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","boot":"aaaaaaaabbbbccccddddeeeeeeeeeeee","current":8424538112,"inactiveFile":6017003520,"pressureUs":17,"max":20597,"oom":0,"oomKill":0}
JSON
```

```sh
umask 077
set -C
cat > memory-after.json <<'JSON'
{"atMs":1798233480000,"node":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","boot":"bbbbbbbbbbbbccccddddeeeeeeeeeeee","current":1048576,"inactiveFile":0,"pressureUs":0,"max":0,"oom":0,"oomKill":0}
JSON
```

From the checkout, set `DIR` to that private directory. For evidence alone,
expect exit 1 and a null delta here. Keep the private inputs for comparison,
since feeding hashed report values back in would fingerprint them again.

```sh
jq -n --slurpfile a "$DIR/memory-before.json" --slurpfile b "$DIR/memory-after.json" \
  '{before:$a[0],after:$b[0]}' | bun --no-env-file deploy/minikube/memory-budget.ts
```

## Replay a missing final sample offline

The [history replay](../../deploy/minikube/incident-history.ts) reads an invented
JSON array from stdin. It prints a bounded summary and measurements to stdout.
It never starts a collector, writes a history file or calls Docker. Supply only
synthetic fields. Keep output private. An invalid document, more than 358 attempts
or more than 358 KiB of input gives exit 2 and a fixed error. Exit 0 means the
replay succeeded, including when observations are missing.

```sh
bun --no-env-file deploy/minikube/incident-history.ts <<'JSON'
[
  {"atMs":1798228020000,"node":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","boot":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","maxBytes":8589934592,"current":8400000000,"inactiveFile":6000000000,"pressureUs":17,"max":8,"oom":0,"oomKill":0,"hostPressure":"warning","runtime":"running"},
  {"atMs":1798228080000,"node":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","runtime":"exited"},
  {"atMs":1798233420000,"node":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","boot":"cccccccccccccccccccccccccccccccc","maxBytes":8589934592,"current":1048576,"inactiveFile":0,"pressureUs":0,"max":0,"oom":0,"oomKill":0,"hostPressure":"normal","runtime":"running"}
]
JSON
```

The three attempts cover 19:47 to 21:17 UTC. The second reports an exit with
unknown status. The last follows an 89-minute gap and a new boot. The old count
of eight contacts survives in `previousLifetime`. The new zero belongs to the
new boot. All three deltas are null. No controller lifetime was supplied.

- Each row uses the [memory fields](#preserve-evidence-across-recovery) plus
  `maxBytes` from the outer controller, optional Mac `hostPressure` (normal,
  warning or critical) and optional `runtime` (running or exited). Use an
  attempt with only `atMs` for a missed read. Time is the Mac observation time.
  Match UTC intervals against the [incident clock](../../deploy/minikube/incident.ts).
  The last observed exit can predate detection. A runtime default zero while
  running cannot count as an exit. An explicit zero on an observed exit still
  cannot identify its cause.
- `coverage` gives first and last ordered times within the retained attempts,
  the retained and discarded counts, complete controller readings and gaps
  longer than 60 seconds. Check each row's `elapsedMs` and `reason`. Late ticks,
  including scheduling jitter, suppress comparison. A missing source, clock
  reversal, reset or lifetime change can also break continuity. Host pressure
  and runtime may be unknown even on a complete controller reading.
- `lastMeasured` preserves numeric readings with node and boot identity.
  `lastGood` also requires a controller lifetime. Without it, preserve
  measurements but leave deltas unknown. After a change of lifetime,
  `previousLifetime` keeps the latest previous measurement. `previousGood`
  keeps the prior complete reading even if a later measurement lacked a
  controller identity. A change of boot between two such measurements
  cannot establish that they share a controller. Match node fingerprints
  and times before associating the separately retained exit with an incident.
  Never use a limit contact alone to infer a kill.

### What an optional Mac capture would require

No scheduled capture is enabled by this change. On December 25 the Mac disk
log supplied 19 free-space readings between 19:49:56 and 21:20:07 UTC.
It recorded no node counters. The surviving node journal starts at 21:16:06.
The prior exit status and controller readings remain unknown.

By December 26 at 23:03 UTC the December 25 warnings had already rotated
out of Docker Desktop's VM `init.log` files. The earliest timestamp in the
current set was December 26 at 04:59:42 UTC. Two later archives of about
1 MiB each covered just 18:40:03–18:48:26 UTC together. Rotation can erase
evidence quickly even with free space. Preserve the times and error
categories promptly when available. Never hold up recovery for a sample.

1. The existing [job list](../../deploy/minikube/jobs.ts) registers
   `diskAlarmJob`. [lookJob](../../deploy/minikube/backup-alarm.ts) schedules
   [disk-alarm.ts look](../../deploy/minikube/disk-alarm.ts) every 60 seconds.
   Disk logging runs when the five-minute temporary-file scan is due or an
   error changes. A separately enabled observer would start only after the
   ordinary state save and alarm delivery return, independently of disk logging.
   Leave the alarm result, retry handling and exit intact. A failed send
   normally returns a retry state. The replay requires an explicit outcome
   from the caller. Only a confirmed send or no send due allows capture.
   A rejected delivery, unsuccessful send or failed state save must skip it.
   No database or Kubernetes dependency.

   The alarm already records each disk reading before it tries to send.
   Supply only the last two timestamps from `before.readings`, the state
   saved before this attempt. Use the current disk reading's `at` as the
   capture time. On a fresh invocation the latest prior alarm time must be
   unambiguous and match the last recorded attempt. Otherwise keep the new
   reading without a delta. This catches a failed send between two samples,
   even within one minute, without running the observer on failure. If both
   the alarm save and capture fail, a new process can miss that interruption.
   No comparison can rule out work that left no trace.

2. Test isolation before enabling anything. The replay models an injectable
   reader and atomic replacement. A real worker would need a single-owner lock,
   bounded output and cancellation of the whole read within the manual capture's
   ten seconds. Never wait for it to deliver an alarm or repair service. The
   job owns its process group, so a detached child might die on job exit.
   Keep the observer off unless its lifetime and alarm independence are proven.
   Skip overlaps. Report busy, timeout, unavailable and write failure separately
   using fixed categories in the private job log. Treat a stale file as a gap.
3. An ordinary Mac shell with existing Docker access could read the node ID,
   state and hard limit, and obtain the outer memory counters when the node
   responded. Mac pressure is independent of Docker. The job has a restricted
   search path and no explicit Docker discovery. Verify its access and endpoint
   separately. Do not grant additional rights or guess identities. An unreachable
   engine can hide the exit. A one-minute interval can miss the final change,
   even on a healthy Mac. Sleep, a blocked job and a failed save can extend it.
4. Use a private Mac directory outside Docker (0700). Validate prior schema,
   ownership, size and type. Refuse symlinks. Project fields before writing,
   fingerprint identities once and exclude raw output, commands and errors.
   Write a new exclusive 0600 sibling, flush it and atomically rename on the
   same filesystem. Preserve the old file on interruption and reconcile a
   leftover candidate before another write. A corrupt file needs separate
   handling. Never replace it with an empty history.
   The rehearsal opens the last committed document on each call. Only an
   explicitly absent file starts a new history. `beforeWindow` holds the
   measurements, exit, clock and continuity at the start of the retained
   rows. The reader validates those fields and replays the rows. A mismatch
   with the exact saved encoding returns `checkpoint-failed` and leaves the
   saved document alone. Validation cannot authenticate the writer. The real
   worker would have to enforce ownership and hold the lock through replacement.
5. Keep 179 attempts for 178 one-minute intervals, twice the observed outage.
   The projected document is capped at 188 KiB including both sets of measurements.
   Two files need at most 376 KiB of contents against the 193 GiB of free space
   observed during the incident. Replacing a full document every minute would
   write up to 264.375 MiB daily before filesystem overhead. Measure CPU, launch
   time and actual write volume in isolation before activation. To roll back,
   disable the optional call, verify the ordinary alarm still runs and retain
   the last private file for the owner. No new job or settings change is needed
   for this replay.

## Response procedure

1. Identify the response owner, coordinate a write hold and preserve the original database
   and volume. Record interrupted operations for later reconciliation. Keep the old
   database offline. Before escalating, use the incident authority already granted to the
   owner and the offline instructions. Escalate decisions outside that authority through
   a channel that works while the database is down.
2. Before escalation, run the [manual capture](../../deploy/minikube/incident.ts) once
   from the checkout root on the Mac, alongside recovery work. Retain its JSON with the
   incident record. Skip it if collecting it would delay recovery.

   ```sh
   bun --no-env-file deploy/minikube/incident.ts
   ```

3. Use the owner's offline recovery instructions. A responsive list plus
   `node-inspect-timeout` indicates a partial failure. If both probes fail, `unavailable`
   means the Docker client could reach neither result. Check the client and socket too.
   A fresh watcher with `database: failed` reports a failed database read. Restarting the
   watcher alone cannot repair that failure. See the [backup checks](../../deploy/minikube/BACKUP.md#warnings)
   and [alarm coverage](../../deploy/minikube/BACKUP-ALARM.md).
4. Reconcile any outstanding request against actual state before acting again. At the
   five-minute check, if the narrower action stalled, use the standing recovery authority
   and inform affected owners. Account for other workloads, disposable containers and
   services that may need a separate start. The [move guide](../../deploy/minikube/MOVE.md)
   describes shared interruption in step 7 and checks in part C. It grants no incident
   authority. The capture never restarts, prunes, deletes or restores anything.
5. Verify the original node and database identity, new workload readiness, service
   responses and an actual task read. A recent start alone proves none of these. Require a
   fresh clean backup reading with the protected point advancing on the same database.
   Tell peers when the hold is lifted. Reconcile each interrupted operation before retrying.

### Keep the original recovery deadline offline

From the checkout root, use a fresh private incident directory for each attempt.
Set `OWNER` to the verified holder's UUID and `START` to the original node restart
request time in UTC with milliseconds, for example `2026-12-25T19:57:47.000Z`.
Record that time when sending the request, even if Docker never replies.
Set `FIRST` and `LATER` to distinct unused file paths there. Use a new later
file for each check. Keep the ordinary diagnostic above for full context.

```sh
umask 077
set -C
bun --no-env-file deploy/minikube/incident.ts --observe "$OWNER" "$START" > "$FIRST"
```

At the five-minute check or handoff, recheck the current owner independently,
update `OWNER` and take another observation without a start time.

```sh
bun --no-env-file deploy/minikube/incident.ts --observe "$OWNER" > "$LATER"
```

Compare the two saved files in one offline step. This only reads those files
and the current clock. It requires no Docker access, Postgres, Asks or MCP.

```sh
bun --no-env-file deploy/minikube/incident.ts --compare "$FIRST" "$LATER" "$OWNER"
```

The original time comes from the responder. Check it against the incident record.
The tool cannot authenticate a file, detect an incorrect clock or validate authority.
Keep the files private. They contain comparable fingerprints of the holder, node
and database when available. Missing identifiers require independent confirmation.
The monitor and VM initialization windows describe sampled records. The optional
`nodeExitCleanupErrorAt` time requires the Docker command component, the exact
exit cleanup warning and a full match to the listed node ID. A missing ID or
rotated line leaves that time unknown. Gaps and replies, including
HTTP 502, cannot settle the original operation. Never replay a request on this basis.

- `check-progress` retains the original deadline. No timer or wakeup is installed.
- `reconcile-now` means verify actual state and decide immediately. Use existing
  recovery authority without asking again within scope. Record a concrete safety
  exception, its owner and next check if necessary.
- `verify-recovery` means a recent observation suggests recovery. Complete step 5.
  Use a fresh observation if the saved evidence is stale.
- `resolve-conflict` stops advice on changed ownership, identifiers or ambiguous
  requests. Reconcile with the current holder. Keep the original clock.

If a file is unreadable or invalid, use the original record and manual procedure.
No result grants authority, releases writes or triggers an operation.

### Reading the capture

The command uses the local Desktop socket, host logs and the watcher file. All reads share
one ten-second budget, equal to one watcher health check. A failed, unreadable or timed-out
source leaves the other observations available. The command needs no database connection,
creates no background job and sends no notification. Its output contains fixed labels,
UTC times, counts and the last reported backup position.

- `requests` samples the last MiB of the current monitor log and each of at most two recent
  rotations. It orders requests and replies by timestamp, including fractions smaller than
  the displayed millisecond. A reply can match one strictly earlier request for the same
  operation and exact target. A reply addressed by name cannot settle a request addressed
  by container ID. When listing fails, only requests addressing the node by name can match.
- Concurrent requests for the same operation and target cannot be individually identified
  from these records. `unmatched` counts requests left after matching within the sample.
  It cannot establish which requests are still running. A reply can report failure, and
  this capture's own inspection may appear in the sample.
- Check `requests.current` separately. A current file with no readable entries is
  `invalid`. Some unreadable lines, including a record split at the sample boundary,
  yield `partial`. Older evidence remains in the totals even if the current file is
  unreadable. A gap can hide either end of a request.
- `vm` samples the last MiB each of the current console and initialization logs. Its counts
  cover timestamped lines with recognized fault markers across the VM. Check each source's
  status and first and last times before interpreting zeros.
- `backup` reports sample freshness separately from database access. The watcher counts
  failed reads before it raises a warning. After two minutes a stale sample leaves current
  access unknown. A successful read requires a database identity and a valid sample.
  A failure can precede the first identified database. The protected time and position
  can be older than the latest sample.
