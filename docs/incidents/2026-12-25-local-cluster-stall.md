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

The host had about 193 GiB free during the incident. The 71 GiB free inside Docker was
measured after recovery. The retained samples did not establish a memory kill, disk
exhaustion or kernel panic. The node journal retained only the new boot. Those gaps
leave the original failure mechanism unresolved.

About 73 minutes elapsed between the failed recovery check and the Desktop restart. The
responder treated a change of technique as requiring another decision even though recovery
was already authorized. The owner now keeps the applicable instructions offline. The
elapsed time does not establish how quickly an earlier restart would have restored service.

The original node, database identity and volume survived. The old database remained
stopped. Docker removed 19 disposable containers on shutdown. Their private contents may
have been lost. Four other services needed a separate start. The checks confirmed renewed
archiving and working services. They did not test a restore, establish the outcome of
every interrupted write or verify every client reconnection.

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
