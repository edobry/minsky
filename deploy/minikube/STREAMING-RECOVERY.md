# Verify a stopped synthetic PG17 generation

This checks what the [earlier watchdog](BACKUP.md#the-earlier-watchdog) captured. It is not
needed for [the backup](BACKUP.md), which restores and tests itself.

Use only disposable rehearsal data on an isolated Mac. The verifier replays a
trusted synthetic base in a disposable container without a network. No PostgreSQL
server runs on the Mac itself. Never run it on a
third-party database or untrusted image. Database objects can execute code.
Leave both application routes closed throughout.

Use the same Bun, Python cryptography environment, Homebrew PG17 client tools,
Docker Desktop with its local `pgvector/pgvector:pg17` image, and working directory
as the small stopped-generation rehearsal. The generation must come from an arm64
PostgreSQL 17 with the C locale, because the container has no Mac locales. The
receiver must have exited. Preserve its matching WRITER and REAPED receipts
and private base and wal directories under
`private/generation-SYSTEM-BOOT`. Run as the non-root fixture owner.
Reserve space for three copies plus replay growth: the ciphertext and the extracted
cluster under /private/tmp, and the replayed cluster in a Docker volume. All three
use the Mac's disk. The last one also uses the free space inside Docker's virtual
machine, which other containers share. Check both before launch.

Before checking a generation of 4 GiB or more, get the go-ahead of the Local
production supervisor and hold the exclusive lab lock. This command does not take
that lock itself.

```sh
python3 -B "$CHART/verify-generation.py"
python3 -B "$CHART/verify-generation.py" --execute --stream \
  "$SYSTEM" "$BOOT" "$POINT" "$FLUSH" "$END" "$MARKERS_CSV" \
  postgres 126 12 2097152
```

Replace the sample numbers with the independently recorded core journal ID,
Reviewer journal ID and row count. The database may be postgres or minsky.
The local postgres role must be able to read the marker relation
public.minsky_recovery_probe, public.bulk and the two single-row synthetic
journals drizzle.**drizzle_migrations and drizzle.**drizzle_migrations_reviewer.
Pass markers sorted in C order. POINT is the named restore point before FLUSH.
END must be the exact later replay endpoint of everything captured, and not only
of the last renewal. It normally lies in the stopped partial segment. The receiver
opens a new segment only when more WAL arrives, so a capture can also end with a
closed segment. END is then the last record in it or, after a segment switch, the
position where the next segment would begin. WAL after END is refused.

The wrapper creates a disposable key, supplies it on anonymous FD 3 and
passes a separate SHA-256 pin computed during encryption. The Bun reader
authenticates AES-256-GCM before interpreting paths and again during extraction.
It stages only ordinary files and directories privately, verifies the backup
manifest, discards local WAL, replaces configuration, copies the result into the
container's volume, verifies that copy against the manifest again, and replays the
captured WAL there. The container has no network and is limited to 2 CPUs and 1 GiB
of memory. Queries use its private socket through `docker exec`. A success report
requires exact recovery pins, markers, journal IDs and row count, server shutdown,
a final ciphertext check and cleanup. Reconcile payload integrity and the latest rollback state separately.
A count alone cannot detect changed values.

The opt-in path caps ciphertext at 32 GiB, header at 1 MiB, entries at 10,000,
manifest at 16 MiB and WAL at eight 16 MiB segments including the last one.
The capture directory may contain up to 2,048 entries. Earlier complete segments on the same timeline stay in the source and are excluded from replay.
It uses 1 MiB data chunks and reads one WAL segment at a time. Without
--stream the 191 MiB payload and 192 MiB ciphertext limits remain in force.
This is a synthetic round trip, with no durable archive, key escrow, monitoring,
admission control or authority to migrate. On refusal keep the original.
After a crash or forced timeout inspect private minsky-verify-\* directories. The
container and the volume of a run carry its directory's name. Confirm the container
has stopped, then remove only that run's container, volume and directory by name.

## Why a Docker volume

The replay data lives in a named volume and not in a bind mount of the private
directory. On Docker Desktop for Mac a bind mount reports every file as owned by
whichever user asks, so PostgreSQL cannot check the ownership of its own data
directory. It was also slower. With a 512 MiB generated table and 2 CPUs:

|                        | Bind mount     | Named volume |
| ---------------------- | -------------- | ------------ |
| First crash recovery   | 23.3 s         | 0.14 s       |
| Full table scan        | 1.1 s to 4.2 s | 0.34 s       |
| Small update and flush | 0.7 s to 2.0 s | 0.08 s       |

The cost is one more copy. Copying 1 GiB in took 10 s.

## Measured at full size

Three round trips on one Mac, with generated data and the replay in a container:

| Generation                               |          Base backup |    Time |
| ---------------------------------------- | -------------------: | ------: |
| Made earlier by Homebrew PostgreSQL 17   | 17,272,063,094 bytes |   189 s |
| Made in a container, open last segment   | 17,280,080,334 bytes | 190.1 s |
| Made in a container, closed last segment |         not recorded | 187.7 s |

The first shows that a generation made by PostgreSQL on this Mac, with the C
locale, also replays in the Linux container. Its capture held 22 WAL files, 19 of
them from before the base.

During that first round trip free space fell from 445.0 to 396.3 GiB, by 48.7 GiB.
That is about the size of the three copies. It was sampled every 10 seconds, and
other work on the Mac affects it, so it is neither a precise peak nor a safe
reservation. The largest single process on the Mac used 125 MiB of memory. The
container is not included in that.
