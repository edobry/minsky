# Local Minikube migration

**[INSTALL.md](INSTALL.md) has one command for these steps.** This page explains the parts.

This renderer prepares a separate target. It does not migrate data, issue credentials,
install clients, start a receiver or change service owners. Use only from a clean
tracked export with an independently verified profile, cluster CA and operator.
Do not apply the rehearsal or external handoff manifests here.

## Render offline

From deploy/minikube in Bash, set DB_IMAGE, REVIEWER_IMAGE and OPS_IMAGE to distinct
reviewed local image tags and record their immutable IDs. Require the matching
PostgreSQL 17 pgvector image, both application ownership gates and the TLS client
and verify-only journal support described below. Older images may silently ignore
settings. Keep the authentication path for Reviewer separate from database bootstrap.

```bash
set -euo pipefail
umask 077
out=$(mktemp -d)
scope=(--profile local-minsky --namespace local-minsky)
bun install --frozen-lockfile --ignore-scripts
bun migration.ts "${scope[@]}" --mode prepare --db-image "$DB_IMAGE" \
  --reviewer-image "$REVIEWER_IMAGE" --ops-image "$OPS_IMAGE" >"$out/prepare.json"
shasum -a 256 "$out/prepare.json"
```

Only create in a fresh local-minsky profile and namespace with a private kubeconfig,
no host mounts and enforced Cilium DNS and SNI policies. Refuse an existing namespace.
Check available node space for the dataset, retained WAL, restore and growth. The
standard 64 GiB RWO claim is node-local. Verify actual free space and storage class
behavior independently. Set up alerts for low space, stalled streaming and slot lag.
Do not routinely reapply preparation. It sets all replicas to zero.

## Provision and verify independently

- Create a fresh, offline copy from a verified full backup under a dedicated
  operator. Include public, drizzle, extensions, owners, sequences and grants.
  Reconcile tablespaces and server settings. Never copy an active data directory.
  For physical restores require the same platform, major version, compatible
  extension binaries, and a matching WAL timeline. Place the PG17 data directory
  at pgdata within postgres-data, owned by UID 999 with mode 0700. Direct postgres
  startup must fail on an empty claim. No entrypoint creates a replacement DB.
- Supply db-tls with ca.crt, tls.crt and tls.key. Require server DNS SANs
  postgres.local-minsky.svc.cluster.local and localhost. Only postgres gets the
  server key. A non-root init container reads the projected Secret at /input,
  mounted only there. It stages the three files as UID 999 with mode 0600 in a
  memory volume. The server mounts that volume read-only. Replace the pod to
  reload changed certificate files. The DB pod has no fsGroup. Keep automatic
  group changes off the claim. Verify the pgdata child is 999:999 mode 0700
  before and after the first start and a replacement with the same PVC UID.
  Require a different pod UID and confirm a persisted marker before proceeding.
  Give each Mac and pod client a separate certificate whose CN equals
  its login, matching CA and a distinct SCRAM password. Keep CA signing keys off
  the node. Protect and rotate client files. Run [logins.sql](logins.sql) as postgres
  on the local socket to create the logins with only the rights each program needs,
  then set the passwords. Run it again after a change to that file. Only
  minsky_migrate can change tables. No app superuser or automatic migration.
  minsky_backup can replicate and read the server's settings, and nothing else, as
  [the backup](BACKUP.md) needs it. Restrict its credential
  like a complete database copy. Audit the actual HBA parse and privileges.
- For reviewer and ops supply separate reviewer-db-tls and ops-db-tls Secrets
  with the same three filenames. Check read access as 10001 and effective key
  mode 0440. The apps use MINSKY_PERSISTENCE_POSTGRES_TLS_DIR=/run/db-tls with
  the verify-full URL in each app's own environment Secret per [handoff](HANDOFF.md).
  Reviewer requires MINSKY_REVIEWER_MIGRATIONS=verify. Its init container `migrate`
  alone uses minsky_migrate, from migrate-env and migrate-db-tls, and applies the
  Reviewer's pending migrations at every start. Verify both journals under
  the intended roles. Require the PVC driver to preserve private state modes across
  mounts. Pre-provision volume roots for OnRootMismatch or use a compatible driver.
  Check 0700 state children and 0600 grant before and after restart. Stop on drift.
- Bring up only one DB writer behind denied ingress before publishing. Check
  identity, recovery completion and HBA from its local socket. Independently verify
  schema and row totals, sequence positions, vector queries, index validity and
  migration status. Readiness alone cannot prove the migration succeeded.

## Protected admission

Add `--admission protected` only to the prepare command. Both inactive
application deployments require MINSKY_PERSISTENCE_POSTGRES_REQUIRE_SYNC_COMMIT=true.
Use client revisions that enforce that option. The ordinary prepare, route,
subscription and external modes keep their current behavior.

1. On a fenced PostgreSQL 17 target provision the restricted roles first.
   Run [protected.sql](protected.sql) once as postgres on the minsky socket
   before expecting readiness. It creates a restricted schema and an
   always-enabled login trigger. A client in minsky_clients must have
   synchronous_commit set to on at login. The local postgres operator remains
   independent. An admitted client can still change its own setting later.
2. Each protected start invokes `/bin/sh /config/gate.sh start`. It rebuilds
   `/gate/private/pg_hba.conf` in volatile storage outside the database,
   even on restart in the same pod. It permits only local postgres peer
   authentication and SCRAM replication with a verified minsky_backup
   certificate. It refuses unsafe paths, missing TLS files, empty or
   wrong-version data, and recovery signals. Complete recovery offline first.
   Only use trusted database files. These checks cannot sanitize hostile
   PostgreSQL configuration or extensions.
3. From the database container run `/bin/sh /config/gate.sh ready` to check
   the server, HBA parsing, trigger identity and owner, function hash, restricted
   permissions and stored defaults. Readiness allows backup tests only. The
   chart supplies no command to admit application clients. Before any later
   release verify the actual refusal on both routes, synchronous receiver,
   recovery point and independent watchdog. A parsed file alone cannot prove
   the active authentication rules.
4. If minsky disallows connections, use the postgres database on the local
   socket for maintenance. Keep clients fenced. For a broken login trigger,
   a superuser can connect locally using `PGOPTIONS='-c event_triggers=off'`.
   Inspect discrepancies before repairing objects. The provisioning script
   refuses an existing schema to avoid silently taking ownership. Recheck
   after a clean restart. Existing connections require an independent drain.

## Independent subscription gate

Only after the registration and identity path is approved, use a separate local
template. The external handoff's namespace is incompatible with this profile.
For example, to inspect an inert enrollment template offline:

```bash
bun migration.ts "${scope[@]}" --mode subscription --operation enroll \
  --reviewer-image "$REVIEWER_IMAGE" >"$out/enroll.json"
```

Use the same arguments with `link`, `reconnect`, `verify` or `revoke` for
their respective templates. Follow the [Reviewer identity procedure](../../services/reviewer/README.md#one-private-local-minikube-enrollment)
for operator confirmation on first link or reuse of a pinned registration.
Keep the latest Reviewer claim separate from database backup and restore.
No operation starts a pod. Verify that Reviewer is stopped and cannot restart,
the correct reviewer-state PVC is idle and the exact app image is pinned.
Supply the independently confirmed Reviewer subject in reviewer-enrollment
ConfigMap key REVIEWER_EXPECTED_SUBJECT for enroll only. Do not substitute an
identity from another registration. Create the corresponding policy first,
verify DNS and SNI restrictions, then instantiate one Pod from the PodTemplate
with its exact label, namespace and service account. Follow the [operator
procedure](HANDOFF.md) for private login, teardown and verification using
local-minsky throughout. No DB, GitHub or app credentials belong in this Pod.
Remove the Pod before the next operation and recheck exclusive ownership.
If confirmation is unavailable, leave Reviewer at zero.

## Separate Mac route

At profile creation map two free IPv4 loopback ports to node ports:

| On the Mac                              | Node port | Leads to                   |
| --------------------------------------- | --------- | -------------------------- |
| 127.0.0.1:51282, or another except 6543 | 31497     | PostgreSQL, `mac-route`    |
| 127.0.0.1:51284                         | 31498     | Reviewer, `reviewer-route` |

The Reviewer's port is fixed, because
[the commands that switch its public address](../../docs/reviewer-address.md) and
Cockpit expect it there.

Pin the endpoints across replacement. Verify the driver bindings and the actual private
IPv4 gateway against the selected network on each boot. Only after database
authentication is enforced and the gateway is confirmed, render and inspect the four
route objects, a network rule and a Service for each port. Never accept an arbitrary
address just because it passes syntax validation.

```bash
bun migration.ts "${scope[@]}" --mode route --gateway "$VERIFIED_GATEWAY" >"$out/route.json"
shasum -a 256 "$out/route.json"
```

Docker peers can reach a loopback publish. Require mutual TLS and SCRAM even with
the gateway /32. Test wrong client and server identities, missing certificate,
invalid CA, bad password, plaintext and unauthorized pods. Probe libpq and Bun
using localhost identity at 127.0.0.1 and a bounded authenticated read. Require
overlapping sessions and reconnect after replacement. Never retry uncertain writes.

## Release and rollback

1. Keep candidate writes fenced. Start [the backup](BACKUP.md) and wait until its
   first full backup has passed its restore test and no warning is left. Restore
   once by hand from the archive alone and compare. The database never waits for
   this backup, and a fault in it never closes the database.
2. Verify the compatible tray, authenticated webhook route, independent Reviewer
   grant, per-client TLS, restore integrity and rollback controls outside the
   services being moved. Check the [handoff ownership rules](HANDOFF.md). Move
   only package-lifecycle from a settled snapshot. Keep other loops native.
3. Agree a freeze among operators. Drain ingress, jobs and clients. Prevent
   reconnects. Verify zero other writers. Take the final protected backup and
   record a recoverable source position. Validate the final copy and archive
   coverage before enabling any writes. Verify exactly one owner per service.
4. Before target writes, rollback by fencing the target and reopening only the
   original owner. After target writes, quiesce again, transfer the latest state
   back and verify coverage through the final write before restoring routing.
   Merge only the latest settled portable loop state. Keep both sides fenced on
   ambiguous ownership, outstanding transactions or missing recovery evidence.

## Verify a disposable recovery generation offline

Use only a trusted synthetic PostgreSQL 17 cluster built for arm64 with the C
locale. A physical database can contain executable code.
This test never mounts the serving volume, uploads data or grants clients access.
It cannot verify a production-sized backup. It limits the sealed input to 192 MiB,
eight 16 MiB segments and 10,000 entries. The existing protected startup and
independent admission checks still apply to any serving candidate.

Run from this package with Bun, Docker Desktop, the PostgreSQL 17 client tools in
`/opt/homebrew/opt/postgresql@17/bin` and Python 3 with `cryptography` for the
disposable producer. No PostgreSQL server runs on the Mac itself. Every server
runs in a disposable container from the local `pgvector/pgvector:pg17` image,
without a network, limited to 2 CPUs and 1 GiB of memory. The image is never
pulled. Preview first. Execution creates a primary, a physical backup and a
synchronous receiver in one container, writes two markers, crashes that primary,
waits for the receiver to exit, copies the stopped files out and checks recovery
in a second container. It generates a fresh in-memory key and removes its
containers, volumes and disposable files.

```bash
python3 recovery-smoke.py
python3 recovery-smoke.py --execute
bun verify-recovery.ts
```

The verifier needs a separate trusted receipt for the latest settled generation.
The launcher supplies the canonical absolute archive path and these nonsecret
fields, in order. The launcher's anonymous pipe on descriptor 3 carries 32 random
bytes encoded as 64 lowercase hex characters followed by one LF and EOF.
Never pass key material as an argument, environment variable or regular file.

```text
bun verify-recovery.ts --execute ARCHIVE SHA256 SOURCE GENERATION SYSTEM TIMELINE POINT FLUSH END MARKERS_CSV
```

Take the SHA256 of the sealed generation at creation and retain it independently,
along with the source and generation labels, system ID, timeline, named point,
confirmed minimum flush position, last complete confirmed WAL position and
sorted synthetic marker IDs. Refuse uncertain outcomes before sealing. A receipt
rolled back together with the archive cannot prove freshness. A receiver must
have stopped and released its files before copying. The smoke test contains the
reference encoding. AES-256-GCM uses a fresh random 12-byte nonce followed by
ciphertext and the 16-byte tag. The plaintext starts with a four-byte big-endian
header length and UTF-8 JSON containing the ledger and ordered path/length pairs
(null length for directories), then ordinary file contents in that order.

The verifier authenticates before extraction. It checks the manifest, control data,
WAL headers, continuity and named point, then replays the copied stream including
the final partial in a container that has no network. Only local postgres on that
container's private socket can query the copy. A zero exit and matching JSON receipt attest
to that copy's exact end position and marker set. No receipt authorizes admission.
If recovery fails, preserve the last good archive and original partial, keep
both routes closed and reconcile uncertain writes independently. After an
interruption look for a surviving verifier container before removing its private
directory. The container and its volume carry the directory's name:

```bash
docker ps -a --filter label=minsky.run=minsky-verify-XXXXXX
docker volume ls --filter name=minsky-verify-XXXXXX
```

Remove only those, by exact name. Never reuse this replay directory for serving.

## Disposable supervision rehearsal

**Not part of the installed setup.** This watchdog closes the database when its backup
fails. That is no longer wanted. Install the ordinary `prepare` target, without
`--admission`, together with [the backup](BACKUP.md). The sections from here on describe
the earlier rehearsal only.

Only use `--admission supervised` in a new private rehearsal. This separate
prepare mode retains the protected login guard. It adds a PID 1 watchdog in
the database pod and pins synchronous_standby_names to minsky_receiver.
Keep the app Deployments at zero. Do not install a service, change native
routing or reuse a source, grant, credential or earlier database. The
ordinary protected profile still has no admission command.

Use the isolated Docker Desktop procedure with the exclusive lab and setup
locks. Give Minikube a fresh profile named lease- followed by 8–24 lower-case
letters or digits, its own home, and its own kubeconfig under private/config.
The chart's logical profile and namespace remain local-minsky. Require
loopback only on every published port. Map 127.0.0.1:51282 to the private
node port 31497, after confirming availability. Apply the gateway policy
only for that profile. Check the namespace UID, PG image digest and claim.
This command assumes a trusted single operator, private Mac storage with
FileVault and an authenticated local kubectl context. The operator can
always defeat these checks via arbitrary exec or changes to the database.

On a fresh empty database provision protected.sql as above, a physical
replication login minsky_backup and a dedicated minsky_receiver physical
slot with immediate reservation. Use a clean timeline 1 source. Create a
synthetic minsky table public.minsky_recovery_probe(marker text primary key).
Issue only the fixture clients' intended permissions. Keep maintenance on
the postgres peer socket. The replication certificate must have only
CN=minsky_backup and the server must cover localhost. In the rehearsal
directory use mode 0700 for private and private/clients/minsky_backup,
0600 for config and the client's ca.crt, tls.crt, tls.key and pass.
Use a libpq passfile matching localhost, 51282 and the replication user.
Do not put credentials on a command line. Use the Homebrew PG17 tools,
Python 3.13+ and /usr/local/bin/kubectl.

Check readiness and prove actual HBA rejection with a synthetic Mac client
and an isolated app-labelled pod. Obtain the immutable launch arguments
over the independently verified operator socket on that pod.

```sql
SELECT system_identifier, timeline_id,
       (extract(epoch FROM pg_postmaster_start_time()) * 1000000)::bigint
FROM pg_control_system(), pg_control_checkpoint();
```

Use absolute paths to the scripts from the rehearsal directory. Preview
first. The foreground process is the independent Mac watchdog. It directly owns both pg_receivewal (without reconnect) and the
controller. The controller obtains a fresh base and checks the physical archive. Do not configure automatic restart.

```sh
python3 -B "$scripts/supervise.py"
python3 -B "$scripts/supervise.py" --execute "$profile" "$system" 1 "$boot"
```

Without further options this is the small profile. Every cycle verifies the base,
reads a fresh restore point from the local
WAL including the partial file, checks the primary, TLS, slot, flush,
configuration and both capacity floors, and requires an acknowledgement
from the watchdog. Private generation directories are never reused. Only
the bounded synthetic archive is supported, up to eight received 16 MiB
segments including any leading closed segments. Preserve older generations.
The 42 GiB Mac and 20 GiB Docker free-space floors come from the local
rehearsal. They do not reserve space. Keep the receiver on the encrypted
Mac volume outside Docker. The raw base and WAL contain all fixture data.

The pod grants up to 12 seconds from challenge creation on its own uptime
clock, rounded down. Local checks took up to 3.42 seconds in the trials.
A two-second pause plus that observed work fits inside the eight-second
Mac acknowledgement window. A grant must reach the pod within seven seconds
of challenge creation and before any previous lease expires. The watchdog
starts its eight-second timeout after sending its approval, so the pod's
grant window ends first. An accepted lease remains bounded by its original
12-second deadline.
Treat these as rehearsal parameters. Expiry depends on a scheduled PID 1.
A suspended node, arbitrary post-login SET, malicious administrators and
whole-Mac loss are outside this proof. Do not infer universal durability.

To disarm, create STOP in private/generation-SYSTEM-BOOT or stop renewal.
Expect a nonzero exit, a local stderr alert and an ALARM file. Supervision
has no dependency on MCP, the tray or Cockpit. Loss of both Mac processes
can prevent local notification. The pod expires independently, stops the
server with immediate shutdown and restarts closed. This also interrupts
maintenance. Repeated failures cause Kubernetes backoff. Require a new boot,
both negative logins and fresh inspection of any prior receiver before
re-arming. Failed acknowledgement does not imply rollback. Compare business
identifiers against the fenced primary and full recovery before any retry.
Never restart automatically with an old grant.

A concurrent launch marks the held lock and fails. The owner refuses renewed
permission on its next check. Restart only after the cutoff. The watchdog
stops and reaps the exact receiver before writing REAPED. If the watchdog
itself dies, a missing receipt disqualifies that generation from automatic
verification. Preserve the files for independent inspection. Never fabricate
a stop record or reattach to an old receiver.

For independent retrieval, stop the receiver and prove no remaining writer.
Record the named point, minimum flush, exact recovered end and sorted marker
set separately. Run the following on a trusted, stopped, synthetic generation
with Python cryptography and Bun available. This packages and checks an
encrypted disposable copy through FD 3 and removes it. The key is discarded.
The original files are the retained fixture. This is not key escrow.

```sh
python3 -B "$scripts/verify-generation.py"
python3 -B "$scripts/verify-generation.py" --execute "$system" "$boot" "$point" "$flush" "$end" "$markers"
```

The verifier's optional final argument minsky selects the fixture database
instead of postgres. Exercise both cases with recovery-smoke.py --execute
and recovery-smoke.py --execute minsky. Keep real clients off until a
separate release decision, monitored backup retention and independent key
retrieval have been verified on the intended target.

### Full-scale mode

The small profile reads the entire base again on every renewal, which cannot
finish in eight seconds for a large database. `--full GIB` selects a separate
mode and sets the storage budget for that generation. Preview it first.

**Not enough for a busy live database yet.** One protected stretch holds less than
128 MiB of database changes. Then the supervisor closes access, and clients can
return only after a cold boot with a new base backup. An idle or lightly used
database fits. One that writes steadily, or runs a single large vacuum, does not.
[The backup](BACKUP.md) has no such limit.

```sh
python3 -B "$scripts/supervise.py" --full 90
python3 -B "$scripts/supervise.py" --execute --full 90 "$profile" "$system" 1 "$boot"
```

Startup takes the base backup, runs `pg_verifybackup` over all of it once, prints
the storage plan and only then asks the pod for a first challenge. It is cut off
after 30 minutes. Clients stay refused throughout. The eight-second renewal window,
the pod's own expiry, the ownership lock, the alarm and the exit receipts are the
same as in the small profile. A refusal also prints its reason before the alarm.

Each renewal then does a limited amount of work:

- **Base.** Compare the device, inode, size, modification time and change time of
  every file and directory with the values recorded around the full verification.
  No contents are read. The cost follows the number of entries, at most 10,000,
  and not the number of bytes.
- **WAL.** Require an unbroken run of segments from the base's start through the
  current position. Read again only from the last restore point in a segment that
  was already closed and proven, which normally means one or two segments. Closed
  segments must keep the identity they had, including those before the base.
- **Evidence age.** The full verification counts for one hour from its start.
  `--evidence SECONDS` can shorten that and nothing can extend it. A renewal is
  refused once the access it grants could outlast the evidence. Continue with a
  new generation from a cold boot.
- **Space and pace.** See the storage plan and the retention limits below.

The base check detects a replaced file or directory, even with identical contents,
any added, removed or renamed entry, and any write, truncation or permission
change, even if size and modification time are put back. It cannot detect storage
corruption after the verification, writes that bypass the filesystem, or an
administrator who forges change times, for example by moving the system clock.
Contents are proven only as of the full verification. The offline replay checks
them again. A harmless metadata change to a base file also ends the generation.

#### Measured at full size

One run of `supervision-docker.py` on one Mac, with generated data in a container
limited to 4 CPUs and 4 GiB of memory:

| Measured                                     |                                   Value |
| -------------------------------------------- | --------------------------------------: |
| Table, base backup                           | 17,184,653,312 and 17,280,080,334 bytes |
| Full verification of the base, 1,331 entries |                                   9.1 s |
| 200 renewals over about 9 minutes            |           median 0.67 s, longest 0.98 s |
| Running query lost after a stop or fault     |                         8.6 s to 11.2 s |
| Restores of the stopped files                |                     190.1 s and 187.7 s |

The renewal limit is 8 seconds. All ten rehearsed cases closed access, and both
restores reached the exact captured end.

These values were chosen, not measured:

- the 30-minute startup bound,
- the one-hour life of a base verification,
- the burst rate of 1 GiB/s in the storage plan.

The run shows that the work fits the limits at this size. It does not show days of
operation, a busy database, Kubernetes or the pod network. The database was almost
idle during the renewals.

#### Storage plan

```text
growth   = 8 segments of 16 MiB              = 0.125 GiB
offline  = 3 x (base + growth)                 ciphertext, extracted copy, container volume
burst    = 1 GiB/s for 13 s                  = 13 GiB
needed   = base + WAL held + growth + offline + growth (working copy) + burst
Docker   = base + growth + 20 GiB floor        free on Docker's own disk
```

The plan that the full-size run printed, with 3 WAL files held:

| Part                                        |    GiB |
| ------------------------------------------- | -----: |
| Base                                        |  16.09 |
| WAL held                                    |   0.05 |
| WAL growth                                  |   0.12 |
| Three offline copies                        |  48.66 |
| Working copy                                |   0.12 |
| Burst reserve                               |  13.00 |
| Needed, and the smallest budget             |  78.05 |
| With the 42 GiB floor, free space at launch | 120.05 |
| Free on Docker's own disk                   |  36.22 |

A capture that starts long before the base holds more WAL. An earlier one had 22
files, 0.34 GiB. The rehearsal also keeps the source database on the same Mac.
Its free space fell from 444.7 to 362.0 GiB at the lowest of the samples taken
every 10 seconds. Other work on the Mac affects that figure.

Launch is refused if the budget exceeds the free space above the floor, or if the
plan exceeds the budget. A renewal is refused when the smaller of the unspent
budget and the free space above the floor no longer covers the offline copies,
the working copy and the burst reserve. The 13 seconds are the pod's 12-second
lease and its shutdown second. The rate of 1 GiB/s is an assumption. In case it is
ever wrong, the watchdog checks the floor ten times a second. Below it, the
watchdog stops the receiver at once, without waiting for the next renewal. The
plan reserves nothing on disk.

The container volume of the offline check also needs room on Docker's own disk,
however much space the Mac has. The supervisor reads that through the pod's data
volume before admission and on every renewal, and refuses if one replay copy
would take it below its 20 GiB floor. This assumes the pod's volume and the
verifier's volume share one Docker disk, as they do in this rehearsal.

#### Retention and restore limits

- One generation can hold eight replayable segments from the base's start, less
  than 128 MiB of WAL in total. The offline verifier replays no more than that, so
  the supervisor does not claim more. Renewal stops at the limit, or earlier if
  one more lease as busy as the worst one seen would pass it.
- The first vacuum of a loaded table, an index build or a bulk load passes it
  within seconds. Vacuum and settle the database before launch, and expect a new
  generation after any such work.
- The capture directory may hold 2,048 files, 32 GiB, including segments from
  before the base.
- The supervisor never deletes, renames or truncates a base or captured WAL. If a
  burst passes the limit within the last lease, the capture is still complete but
  the bundled verifier refuses it. Recover it by hand with ordinary PostgreSQL
  tools. Remove an old generation only after a newer one has been restored.
- The verifier also refuses a capture that ends in the middle of a record in an
  open segment. A receiver that dies while the database is writing can leave one.
  The complete records before it are intact and recoverable by hand.
- The pod accepts a first challenge only while the receiver is streaming. If the
  slot holds much old WAL the receiver may still be catching up when the backup
  ends, and the launch is refused. This was seen on the small profile, where the
  backup takes under a second. Launch again from a cold boot.

#### Rehearse without Minikube

`supervision-docker.py` generates a database in one container without a network,
runs the chart's own supervised gate in it as process 1 and supervises it from
the Mac with the real client tools. They reach the container over `docker exec`
standard streams, through a relay on 127.0.0.1:51282 that exists only during the
run.

It admits a client, renews, stops and restores the stopped files with
`verify-generation.py --stream`. It then repeats that check with the same files
and pins but no exit receipt, and with another writer's receipt, and requires a
refusal. Each failure follows from its own cold boot: expired evidence, a changed
base, missing WAL, low space (simulated), a stalled grant, receiver loss, a
competing owner, loss of the watchdog, and a receiver lost while no segment is
open, whose capture is restored too. Each of these first confirms that the server
is running the session it expects to end. The last case leaves the supervisor out
and shows the pod's own cutoff: with the same receiver, it renews on a grant that
is up to 5 seconds old and refuses one that is 8 seconds old.

```sh
bun install --frozen-lockfile --ignore-scripts
python3 -B supervision-docker.py
python3 -B supervision-docker.py --execute
```

The default is 0.5 GiB. **Get the go-ahead of the Local production supervisor
before any run of 4 GiB or more with `--execute`.** It shares disk and load with
the live database's container. The command takes the exclusive lab lock from that
size, and stops at once if the lock is held, but it cannot check the go-ahead.
Every container stays limited: the command accepts up to 4 CPUs and 512m to 4g of
memory, and refuses 0, which Docker reads as no limit.

This does not exercise Kubernetes, Cilium or the pod network.

### Fault checks on the discarded profile

From the rehearsal directory, after boot with the supervised chart above,
store the namespace UID without a newline in private/uid. Provide minsky_cli
material alongside the backup directory in the same layout with its own
passfile. Use an ephemeral pod named probe-ops with the Ops label, PostgreSQL
17 client tools, its own synthetic client certificate and passfile. Its
`sh /tmp/connect SQL` command must run psql with ON_ERROR_STOP as minsky_ops
against postgres.local-minsky.svc.cluster.local with verify-full, preserving
stderr and exit status. Keep the probe alive across the database restart.
Do not run the actual applications. No production access is appropriate.

```sh
python3 -B "$scripts/supervision-smoke.py" "$profile" conflict
python3 -B "$scripts/supervision-smoke.py" --execute "$profile" conflict
```

Repeat from a cold database boot with a fresh generation for controller
(kill the controller with its receiver suspended), maintenance (remove and
restore only the private kubeconfig), terminate (send SIGTERM to the watchdog
with its receiver suspended), and watchdog (send SIGKILL to the watchdog).
These tests intentionally interrupt both connections and the fixture
database. Each run requires real HBA refusal before and after, two concurrent
sleeping clients, a successful renewal, eviction, a new boot, no remaining
replication sender and a local alarm. Controller loss and catchable termination require a
matching receiver exit receipt. Inspect failed runs before repeating.
