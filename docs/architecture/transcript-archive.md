# Transcript Raw Archive

Architecture reference for the transcript raw-archive foundation — the store, its key layout, its
confirmation contract, and its security posture.

> **Role of the bucket ([ADR-045](./adr-045-transcript-lines-live-landing-zone-object-storage-cold-tier.md)).**
> The live landing zone for raw transcripts is an insert-only `transcript_lines` table in Postgres.
> **This bucket is a one-way cold tier that seals a session after it closes.** It is not the
> system of record and Postgres is not a rebuildable index derived from it; that was
> [ADR-025](./adr-025-transcript-storage-object-store-system-of-record.md)'s decision, which
> ADR-045 supersedes.
>
> **The store described below is not wired up yet** — `putRaw` has no production caller, so no
> object has been written outside the smoke script.

## Components

| Piece                                             | Location                                                                   |
| ------------------------------------------------- | -------------------------------------------------------------------------- |
| Interface + key layout + errors                   | `packages/domain/src/storage/archive/transcript-archive-store.ts`          |
| Real implementation (Supabase Storage)            | `packages/domain/src/storage/archive/supabase-transcript-archive-store.ts` |
| Fake (ADR-018 pair, for tests/DI)                 | `packages/domain/src/storage/archive/memory-transcript-archive-store.ts`   |
| Bucket provisioning (idempotent, dry-run default) | `scripts/transcript-archive/provision.ts`                                  |
| Live smoke / posture verification                 | `scripts/transcript-archive/smoke.ts`                                      |

## Key layout (content-addressed)

```
{harness}/{agentSessionId}/{sha256}.jsonl
```

- The object name is the SHA-256 of the object bytes: keys are deterministic, uploads are
  structurally idempotent (`upsert: false`; an already-exists response is success after
  verification), and any downloaded object is integrity-checked against its own key.
- Objects are **immutable**; nothing is overwritten or deleted, and the store interface
  deliberately exposes **no delete**. That property is the reason the bucket suits a cold tier.
  A session is written **once, at close**, so there is one object per session and no prefix
  accumulation. An incremental model that wrote a new snapshot object per capture would, combined
  with immutability, retain every prefix of every session — at ~69 captures/session, a projected
  ~35x the corpus size. That contradiction between an immutable store and incremental capture is
  why the bucket is a seal-at-close tier.
- With one object per session, a "newest complete version" rule (largest byte count, since
  transcripts are append-only, with `created_at` as tiebreak) has no work to do. It would only
  matter if the backfill ever encountered multi-object sessions.
- The ingest path writes to `transcript_lines` rather than uploading then parsing from the bucket.
- `format` metadata distinguishes `raw-jsonl` originals from `legacy-transcript-message`
  objects (pre-extracted legacy rows archived by the backfill) so a legacy object is
  never mistaken for a raw original.

## Durable-confirmation contract

`putRaw` never reports success on the upload call alone: it re-reads the object (listing
size, or a full download+hash when the listing carries no size) and compares against the
local content, throwing `TranscriptArchiveVerificationError` on any mismatch.

The primitive serves the backfill and, prospectively, the seal-at-close write, where confirming the
object before treating a session as sealed is the same discipline applied at a different moment.
Ingest into `transcript_lines` needs no re-read: the equivalent guarantee there is a database
transaction.

## Configuration

| Config key                 | Env var                            | Meaning                                             |
| -------------------------- | ---------------------------------- | --------------------------------------------------- |
| `supabase.url`             | `MINSKY_SUPABASE_URL`              | Project URL (`https://<ref>.supabase.co`)           |
| `supabase.serviceRoleKey`  | `MINSKY_SUPABASE_SERVICE_ROLE_KEY` | Service-role secret (trusted-server Storage access) |
| `transcriptArchive.bucket` | `MINSKY_TRANSCRIPT_ARCHIVE_BUCKET` | Bucket name (default `agent-transcript-archive`)    |

The service-role key bypasses RLS project-wide: it is masked by `src/utils/redaction.ts`
(`serviceRoleKey` / `service_role_key` are registered sensitive-key patterns), must never be
logged, and never leaves server-side contexts.

## Security posture

- The bucket is **private** — objects are not addressable via public URLs (verified by the
  smoke script's public-URL and unauthenticated-read probes, which require non-200 responses).
- Access is via the service-role key from trusted server contexts, matching Supabase's
  documented pattern for private buckets ([bucket fundamentals](https://supabase.com/docs/guides/storage/buckets/fundamentals),
  [access control](https://supabase.com/docs/guides/storage/security/access-control)).
- Time-limited access for future UI/streaming needs uses server-minted signed URLs
  (`createSignedUrl`) — signed with a dedicated internal key, never by exposing the
  service-role key.

## Backup / disaster-recovery posture (VERIFIED 2026-07-08)

**Finding:** Supabase database backups do **NOT** include Storage object contents. They cover
only the `storage.objects` metadata rows; the object bytes live in Supabase's S3 backend,
which the project backup/restore flow never touches
([Supabase: Database Backups](https://supabase.com/docs/guides/platform/backups)).

This contradicts ADR-025's consequence-section assumption ("Archive objects are covered by
the Supabase project backup"). The stance:

1. **Hardware durability** is provided by the S3-backed storage layer — not the concern.
2. **Logical loss** (accidental bucket deletion, a bad script, credential compromise) is the
   real residual risk, and native backups do not mitigate it. First-line mitigations: the
   store interface exposes no delete; the service-role key is secret-handled.
3. **Second copy:** an off-Supabase mirror of the bucket is not built. Separate disaster-recovery
   work owns the DR question for the corpus in its new home (Postgres) rather than for this
   bucket.

The raw corpus lands in Postgres, so the bucket is a redundant cold copy, not a sole copy — which
lowers the cost of the logical-loss risk in item 2 without eliminating it. That DR work does not
gate dropping the old transcript blob column.

The corpus's own envelope is the database's, and that was measured rather than assumed:
`pitr_enabled: false` with a 7-day daily-backup window on the production project. See ADR-045
`## Consequences → Disaster-recovery posture`; whether 7 days suffices is an open question
tracked as an open ask owned by that DR work.

## Operations

```bash
# Verify/provision the bucket (dry-run by default; --execute to create/fix)
bun scripts/transcript-archive/provision.ts
bun scripts/transcript-archive/provision.ts --execute

# Live smoke: round-trip + idempotency + security probes (SKIPs without credentials)
bun scripts/transcript-archive/smoke.ts
```

## Cross-references

- **ADR-045 (the current decision — `transcript_lines` is the live landing zone; this bucket is a
  cold seal-at-close tier)** · ADR-025 (the superseded decision this store was built under, retained
  as lineage) · ADR-018 (interface + fake DI pattern) · ADR-002 (provider architecture)
