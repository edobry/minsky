# Operational Safety: Dry-Run First — extended rationale

> Extracted from `.minsky/rules/operational-safety-dry-run-first.mdc` (corpus trim). The
> compiled rule corpus carries the requirements, the >10-record threshold, and the dry-run
> scope-match STOP rule verbatim; this file holds the motivating failure and the fuller primitive
> mechanics. Nothing here changes agent behavior — the directive text in the rule is
> the complete behavioral contract.

## Dry-run scope-match check — originating incident

**The failure this prevents:** a kind backfill (`scripts/migrate-task-kinds.ts --execute`) run
inline with no task wrapper, so no gate fired; the governing RFC (Task classification axes) had
explicitly rejected the heuristic approach, recorded in both Notion and memory, but that record
was never consulted; and the dry-run's 136 proposed changes against an approved "~15" was not
treated as a stop signal. The cost: 5 wrong demotions hand-reverted, a 116-task remediation
cycle, and an operator authorization round-trip.

## Sanctioned primitives — full mechanics

- **`tasks_bulk-edit`** (CLI: `minsky tasks bulk-edit`) — bulk kind/tag edits over an explicit id
  list. The default call is a dry-run returning the full per-record change set plus a **token**
  (sha256 over the canonical change set, persisted in the `task.bulk_edit.dry_run` audit event).
  Execute requires that token and ABORTS when any target's state drifted since the dry-run — the
  scope-match check enforced in code: a diverged change set structurally invalidates the
  approval. Re-execution of a consumed token is an idempotent no-op (`task.bulk_edit.executed`
  event). Raw-SQL bulk updates remain explicitly unsanctioned — this primitive exists so they are
  never necessary.
- **`refs_status`** (CLI: `minsky refs status`) — id-set cross-reference: mixed refs resolve to
  their current status in ONE call, not-found explicit per ref. Use this for "which of these are
  still active" set-diffs instead of `jq`/`comm` text pipelines (the 2026-07-13/14 sweeps'
  hand-rolled versions contained real bugs: numeric-vs-lexical `comm` sort, a jq context-binding
  error).

  Accepted ref forms: task ids (`mt#NNNN`, and any other backend prefix — the task-backend registry
  is open-ended); PR numbers (`NNNN`, `#NNNN`, `PR #NNNN`); and the three ADR-029 uuid-keyed entities
  — asks, memories, and workspaces — by **either** their `ask#N` / `mem#N` / `ws#N` short id **or**
  their uuid. A bare uuid is not attributable by shape (all three families use uuids), so it is
  looked up in each store in turn and reported as the kind that actually held it; one that no store
  holds is reported as `kind: "uuid"` rather than being misattributed. A ref whose form is
  unparseable is reported as `kind: "unknown"` **with an explicit `error`** — deliberately
  distinguishable from a well-formed ref that simply does not exist, which carries no error.

  The short-id forms are parsed as their own ref kinds. A parser that treated `ask#NNNN` /
  `mem#NNNN` / `ws#N` as backend-qualified task ids would look them up in the task id-space and
  return a bare `found: false` — the same value an absent ref produces — so a mixed ref list would
  read "does not exist" where the truth was "cannot parse". Prose that routes asks or memories
  AROUND this tool by hand is stale.

The approved-Ask bridge binds its grants to the same dry-run token, so an operator-approved
bulk mutation authorizes exactly the approved change set and nothing else.

## Cross-references

The bulk-mutation task wrapper and dry-run scope-match check · the sanctioned primitives · the
approved-Ask ↔ harness-permission bridge · `decision-defaults.mdc §Thresholds`.
