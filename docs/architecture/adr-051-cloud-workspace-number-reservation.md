# ADR-051 — Reserving workspace numbers during cloud starts

**A cloud start skips a proposed workspace number if another cloud start already holds it. The unique index still enforces uniqueness for every writer.**

## Status

Proposed. This supplements the concurrency section of [ADR-029](adr-029-numeric-short-ids-foundation.md) for cloud reservations only.

## Context

A cloud start must commit a workspace before contacting the provider. Two starts for different tasks can both propose the same next number. If one has inserted its row but has yet to commit, the other insert can wait for that transaction at the unique index. A lock on the task alone cannot prevent this wait because the tasks differ.

## Decision

Keep the existing number format, proposal function, unique index and bounded retries. For a cloud reservation, try to take a transaction-scoped Postgres advisory lock on the proposed number without waiting. Skip a busy number. After taking the lock, recheck the number in a separate read at READ COMMITTED so a concurrent commit since the proposal is visible.

## Consequences

An unrelated cloud start can commit while the first reservation is still pending. If the first transaction rolls back, the sequence can contain a gap. When the attempts run out, the caller gets no reservation and cannot dispatch. Only a top-level commit permits dispatch. Releasing a savepoint is insufficient.

Local starts continue to use the allocation path in ADR-029. The advisory lock coordinates participating cloud writers. A local writer can still race one of them, so all writers keep the unique index and handle insert conflicts.

## Cross-references

- [Task reservation](../../packages/domain/src/session/cloud/task-reservation.ts)
- [Workspace insertion](../../packages/domain/src/session/drizzle-session-repository.ts)
