# Verify a stopped synthetic PG17 generation

Use only disposable rehearsal data on an isolated Mac. The verifier starts a
private PostgreSQL instance from a trusted synthetic base. Never run it on a
third-party database or untrusted image. Database objects can execute code.
Leave both application routes closed throughout.

Use the same Bun, Python cryptography environment, Homebrew PG17 binaries
and working directory as the small stopped-generation rehearsal. The
receiver must have exited. Preserve its matching WRITER and REAPED receipts
and private base and wal directories under
`private/generation-SYSTEM-BOOT`. Run as the non-root fixture owner.
Reserve space under /private/tmp for both the ciphertext and extracted
cluster plus replay growth. Check host free space independently before launch.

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
END must be the exact later replay endpoint in the stopped partial segment.

The wrapper creates a disposable key, supplies it on anonymous FD 3 and
passes a separate SHA-256 pin computed during encryption. The Bun reader
authenticates AES-256-GCM before interpreting paths and again during extraction.
It stages only ordinary files and directories privately, verifies the backup
manifest, discards local WAL, replaces configuration, and replays captured WAL
on a private socket. A success report requires exact recovery pins, markers,
journal IDs and row count, server shutdown, a final ciphertext check and
cleanup. Reconcile payload integrity and the latest rollback state separately.
A count alone cannot detect changed values.

The opt-in path caps ciphertext at 32 GiB, header at 1 MiB, entries at 10,000,
manifest at 16 MiB and WAL at eight 16 MiB segments including the last partial.
The capture directory may contain up to 2,048 entries. Earlier complete segments on the same timeline stay in the source and are excluded from replay.
It uses 1 MiB data chunks and reads one WAL segment at a time. Without
--stream the 191 MiB payload and 192 MiB ciphertext limits remain in force.
This is a synthetic round trip, with no durable archive, key escrow, monitoring,
admission control or authority to migrate. On refusal keep the original.
After a crash or forced timeout inspect private minsky-verify-\* directories
and confirm ownership and server exit before removing only this run's copy.

## Observed space

In a disposable Mac rehearsal, 2,097,152 generated rows occupied 16 GiB
before indexes. The streaming round trip started with 463.76 GiB free, reached
a sampled minimum of 432.82 GiB and finished with 465.29 GiB free. The observed
drop was 30.94 GiB across one-second samples. Other processes also affected
free space, so this is neither a precise peak nor a safe reservation. Allow
room for both copies, WAL and replay growth independently. The command took
117.45 seconds and reported 133,644,288 bytes maximum resident memory.
