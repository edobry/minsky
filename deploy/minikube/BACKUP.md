# Back up the local database

The database stays open whatever happens to its backup. A late, stopped, failing or full
backup raises a warning and nothing else. No write waits for it.

[WAL-G](https://github.com/wal-g/wal-g) does the work, in two containers beside Minikube.
`backup` copies every change to a folder on the Mac within about five minutes, takes a full
backup every day, restores that backup once to prove it, and only then removes older ones.
`watch` looks every 30 seconds and writes down any warning. Everything in that folder is
encrypted before it is written. Nothing is installed on the Mac.

**This is not running yet.** Starting it for the live database is part of the move to
Minikube, and so is sending the warnings to a phone.

## What to expect

| For a database of 16 GiB                       |                                                                            | Where it comes from |
| ---------------------------------------------- | -------------------------------------------------------------------------- | ------------------- |
| History kept                                   | 24 to 48 hours                                                             | Setting             |
| Most that can be lost                          | About 5 minutes of writes, or 16 MiB if that fills up sooner               | Setting             |
| Restore                                        | About 2 minutes, plus 1 minute for every 4 GiB of changes since the backup | Calculated          |
| Full backup                                    | About 2 minutes, up to 13 on a busy Mac. 7.5 GiB on disk                   | Calculated          |
| Written to the SSD per day                     | About 28 GiB, plus the changes themselves in compressed form               | Calculated          |
| Most kept in the database for a stopped backup | 8 GB, on top of the usual 1 GB                                             | Setting             |

The calculated values scale up a rehearsal with a 2 GiB database on this Mac. Its full backup
took 14 to 17 seconds and 958 MiB, but up to 100 seconds while the Mac was busy. A restore by hand
took 8 to 11 seconds. Changes were replayed at 75 to 190 MiB a second. Real data may compress
differently, and 16 GiB has not been tried.

The 28 GiB are one full backup (7.5), one restore test on Docker's disk (16) and change files
closed before they are full (at most 4.5, and 2.7 for an idle database).

In random stops under constant writing, a restore missed the last 3 to 35 seconds. A quiet
database fills its files more slowly, so there it can be the full five minutes.

## Set it up

On the database, once, as `postgres` on the local socket:

```sql
CREATE ROLE minsky_backup LOGIN REPLICATION PASSWORD '...';
GRANT pg_read_all_settings TO minsky_backup;
```

This login can read a complete copy of the database, so protect it like one. The ordinary
`prepare` target of [the migration renderer](MIGRATION.md) already lets it in with its
certificate and password. It also sets the two limits the backup relies on:

- `archive_timeout=300` closes a change file every five minutes, so the backup can take it.
- `max_slot_wal_keep_size=8GB` is the most PostgreSQL keeps for a stopped backup.

On the Mac, choose a private folder. The key is 32 random bytes written as 64 hex characters.
Without it no backup can be read, so keep a second copy away from this Mac.

```bash
umask 077
export BACKUP_HOME=/path/to/private/folder BACKUP_KEY=/path/to/private/key
mkdir -p "$BACKUP_HOME"/{archive,state,client}
# Put ca.crt, tls.crt, tls.key and pass for minsky_backup into client. The pass file has one line:
# postgres.local-minsky.svc.cluster.local:51282:*:minsky_backup:PASSWORD
docker build -f backup.Dockerfile -t minsky-backup:local .   # not through Compose, which labels it
docker compose -f backup.compose.yaml up
```

Add `-d` to leave it running. Docker then starts it again after a restart of Docker or the Mac.
The connection uses the [separate Mac route](MIGRATION.md#separate-mac-route), under the name
in the server's certificate.

## Warnings

`state/status.json` holds the current warnings and how much a restore would miss.
`docker compose -f backup.compose.yaml logs watch` shows when each one began and ended. The
`watch` container also turns unhealthy. Every warning clears by itself once its cause is gone.

| Warning                 | After                                                   |
| ----------------------- | ------------------------------------------------------- |
| Stopped                 | 2 minutes                                               |
| Behind, or failing      | 2 minutes, plus up to 5 until a change file is due      |
| Short of disk           | 1 minute                                                |
| Gap                     | 30 seconds. The next full backup starts by itself       |
| Restore test failed     | 30 seconds. It is repeated every six hours              |
| Database not reachable  | 3 minutes                                               |
| Full backup overdue     | 30 minutes, counted while the Mac is awake              |
| No backup passed a test | 48 hours after the last good one, plus 30 minutes awake |
| None ever passed a test | 6 hours after the first backup, plus 30 minutes awake   |

A reader must treat a `status.json` older than two minutes as a warning too, because `watch`
cannot report its own end. `bun /backup.ts health` in the container does that.

Time is counted in looks, not on the clock, so sleep alone raises nothing. After waking, the
backup gets the same time to catch up as after a start.

## What is kept and removed

- The two newest full backups that passed their restore test stay, with every change since the
  older one. Anything older is removed by `wal-g delete before`. While the newest backup has
  not passed, nothing is removed.
- The archive may use 100 GiB, and 42 GiB must stay free on the Mac. At either limit the backup
  stops and warns. No finished backup is removed to make room. Free some space or raise
  `BACKUP_LIMIT_GIB` in `backup.compose.yaml`.
- What an interrupted upload left behind is cleared. WAL-G never does that itself.
- If a full backup does not succeed, the next attempt follows after 10 minutes, then after twice
  as long each time, up to eight hours. Every attempt can write a whole copy.
- A backup stopped for so long that PostgreSQL passes its 8 GB drops out. PostgreSQL then
  deletes the changes it kept, the database carries on, and changes from then on are not
  protected until the backup runs again. It then replaces its slot and takes a full backup
  without help. Older backups still restore up to the gap.
- Each database cluster has its own folder in `archive`, so a new cluster cannot overwrite the
  history of an old one. Folders of old clusters are never removed automatically.
- If another cluster answers at the same address, such as one made with `initdb` and filled from
  a dump, the backup starts itself again and takes a full backup into that cluster's folder. Until
  it has one, the warning says that there is no full backup.
- At the disk limit, or without room for the next backup, what has expired is still removed. The
  change stream does not have to run for that, but the database has to answer.
- A restore test that was running when the backup stopped, for any reason, counts as failed. It
  is repeated six hours later.

## Restore

This needs only the archive, the key and the image. It leaves a complete, stopped database in
the `pgdata` folder of an empty volume. Add a time such as `2026-01-31T14:05:00Z` at the end to
go back to that moment instead of the latest one.

```bash
docker run --rm --network none --cpus 2 --memory 2g \
  -e WALG_LIBSODIUM_KEY_PATH=/key -v "$BACKUP_KEY:/key:ro" \
  -v "$BACKUP_HOME/archive:/archive:ro" -v minsky-restored:/restore \
  minsky-backup:local restore
```

Then follow [the migration steps](MIGRATION.md#provision-and-verify-independently) to put
`pgdata` on a fresh claim, and compare it with what the clients know before letting them in.
Started on the same archive, the backup carries on. It notices the new history, warns of a gap,
takes a full backup and tests it. Until then a restore only reaches the point of the last one.

With more than one folder in `archive`, set `BACKUP_SYSTEM` to the one to restore.

## What this does not cover

- **Loss of the Mac or its disk.** The database, the archive and the key are all on it.
- **The last few minutes.** See the first table.
- **Damage that PostgreSQL copies faithfully,** such as a wrong delete. Go back in time for
  that, within the history kept.
- **Index types the restore test cannot check.** It reads every table and every B-tree index.
  It does not check pgvector's own indexes. They can be rebuilt from the tables.
- **A real sleep of this laptop.** It was rehearsed by pausing the containers.
- **Minikube.** The rehearsal uses the chart's settings, access rules and certificates in a
  plain container, not a cluster or its network rules.

## Rehearse

`backup-rehearsal.ts` runs all of this on generated data in throwaway containers: a client
writes throughout while the backup is stopped, broken, filled up, paused, interrupted at each
step and left behind until PostgreSQL gives up on it. Restores are compared with the client's own
list of acknowledged writes. It never touches another database.

```bash
bun install --frozen-lockfile --ignore-scripts
bun backup-rehearsal.ts
bun backup-rehearsal.ts --execute
```

## The earlier watchdog

`supervise.py` and the chart's `--admission supervised` closed the database when its backup
failed. That is no longer wanted, and neither is part of this setup. The ordinary `prepare`
target contains no watchdog and no commit that waits for a backup. The code and its runbook
sections remain only until they are removed.
