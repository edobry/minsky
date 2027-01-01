// Known-guard-name oracle for the fire-log — mt#3756.
//
// `fire-log.jsonl` is the corpus-level substrate every enforcement metric is
// derived from, and nothing has ever checked that a record's `guardName`
// corresponds to a real enforcement point. It doesn't always: 19 records
// written on 2026-08-03 by five guards that exist nowhere in this repo
// (`first-guard`, `second-guard`, `overridden-guard`, `denier`,
// `mt3612-live-rewrite`) came from hand-rolled live-verification harnesses an
// agent ran against the real dispatcher and the real state dir, because
// ADR-028 Phase 6's contained harness had not been built. This module is the
// read-side half of that fix: it answers "is this `guardName` a real
// enforcement point?" so an unknown one surfaces instead of silently skewing
// override counts and deny-rate distributions.
//
// Dependency-free per `.minsky/hooks/SPEC.md` — no `src/` or
// `packages/domain` imports. It follows `known-override-env-vars.ts`'s
// hand-maintained-snapshot convention, and inherits that module's staleness
// posture with one important difference, stated below.
//
// STALENESS POSTURE. `known-override-env-vars.ts` is soft-failing: a missing
// name only downgrades a classification. This module is NOT — a missing name
// makes a legitimate guard look unknown, i.e. a FALSE POSITIVE in the audit.
// That is the failure mode to design against, because a checker that cries
// wolf gets discounted and then its true positives are discounted too
// (mem#719). Two consequences:
//
//   1. `PRECOMMIT_STEP_NAMES` below is DERIVABLE — `scripts/audit-fire-log.ts`
//      re-derives it from `src/hooks/pre-commit.ts` at run time and prefers the
//      derived set, using this snapshot only as a fallback when that file
//      cannot be read. Prefer fixing the derivation over editing the snapshot.
//   2. `RETIRED_GUARD_NAMES` exists because the fire-log is append-only
//      HISTORY. A step that was legitimate in June and renamed in July still
//      has records under its old name forever. Those are not anomalies and
//      must not be reported as such.
//
// @see mt#3756 — this task
// @see docs/architecture/adr-028-guard-hook-dispatcher-consolidation.md — Phase 6 (the harness half)
// @see .minsky/hooks/known-override-env-vars.ts — the sibling oracle this mirrors in shape
// @see scripts/audit-fire-log.ts — the CLI consumer

/**
 * Pre-commit step names, as passed to `PreCommitValidator.instrumented()` in
 * `src/hooks/pre-commit.ts`. These land in the fire-log under
 * `event: "PreCommit"`.
 *
 * HAND-MAINTAINED FALLBACK ONLY — see the staleness note in the module header.
 * `scripts/precommit-step-names.ts` derives the live set by parsing
 * `src/hooks/pre-commit.ts`, and both readers — `scripts/audit-fire-log.ts`
 * and `scripts/build-interceptor-catalog.ts` — use this snapshot only when
 * that parse fails.
 *
 * Snapshot refreshed 2026-08-13 (25 entries). It was one entry stale for eight
 * days: `interceptor-catalog-regen` shipped with mt#4010 and never reached
 * this list, and because the catalog generator read the snapshot rather than
 * deriving, the step was absent from the interceptor catalog entirely rather
 * than reported as a gap (mt#4071). The generator now derives; this list is
 * the parse-failure fallback it is documented to be, which is why it still has
 * to be correct.
 *
 * MAINTENANCE CONTRACT — stated here rather than left implicit in a test
 * (PR #3002 R1). Adding or removing a `this.instrumented()` step in
 * `src/hooks/pre-commit.ts` means editing this list in the SAME change, and
 * `scripts/precommit-step-names.test.ts` fails in each direction with the
 * one-line fix named:
 *
 *   - a name here that `pre-commit.ts` no longer has is a stale leftover —
 *     delete it, and record it in `RETIRED_GUARD_NAMES` if it has fire-log
 *     history, so a rename does not stay "known" forever;
 *   - a name in `pre-commit.ts` missing from here leaves the FALLBACK
 *     incomplete. That is not cosmetic: `resolvePrecommitStepNames` returns
 *     this list whenever the parse fails — including the partial-parse case —
 *     so a lagging entry reproduces mt#4071 on the fallback path, where the
 *     catalog omits a real enforcement point and nothing reports it.
 *
 * Deriving is what removed the day-to-day dependency on this list; it did not
 * make the list optional, because it is what the derivation falls back TO.
 */
export const PRECOMMIT_STEP_NAMES: readonly string[] = [
  "adr-numbering-collision-check",
  "bun-build-sync-check",
  "claude-hooks-compile-regen",
  "code-formatting",
  "compile-check",
  "completion-manifest-regen",
  "conflict-marker-check",
  "deploy-domain-check",
  "doc-task-id-check",
  "dockerfile-bun-build-regen",
  "dockerfile-workspace-copy-regen",
  "duplicate-generated-content-check",
  "eslint-rule-tests",
  "eslint-validation",
  "fast-related-tests",
  "hook-permission-check",
  "immutable-migration-check",
  "interceptor-catalog-regen",
  "migration-collision-check",
  "migration-guard-check",
  "migration-journal-check",
  "node-shim-check",
  "nul-byte-check",
  "secret-scanning",
  "sql-capability-message-check",
  "temporary-mechanism-check",
  "type-check",
  "variable-naming-check",
];

/**
 * Standalone `.claude/settings.json` hooks that are NOT in `GUARD_REGISTRY` —
 * including the `session_pr_merge` merge-gate family instrumented by mt#3084 —
 * plus the rationalization-review pass.
 *
 * **This list is no longer what defines the standalone population (mt#4129).**
 * It was, and its definition was "guards that FIRE-LOG but are not in
 * `GUARD_REGISTRY`" — which made emitting a fire-log record the qualifying
 * property of an enforcement point. It is not one. Absence from the fire log is
 * a fact about a hook's WRITE PATH; whether something intercepts is decided by
 * its REGISTRATION. Thirty registered hooks wrote no records, so they were in
 * neither source the catalog's divergence check compares and the check reported
 * zero discrepancies while the catalog omitted every one of them.
 *
 * The population is now derived from `.claude/settings.json` itself, by
 * `readSettingsHookNames` in `scripts/interceptor-coordinate-input.ts`. What
 * remains here is a snapshot of the fire-logging subset, still unioned in so a
 * name that fire-logs under a guard name DIFFERENT from its script basename
 * (the two `STANDALONE_SCRIPT_ALIASES` pairs) keeps resolving.
 *
 * ADR-028's retirement path is unchanged: as Phases 3-5 migrate these hooks onto
 * the dispatcher each name moves into `GUARD_REGISTRY` and should be DELETED
 * from this list rather than duplicated. mt#4129 changed only what gets a name
 * INTO the population, not how one leaves. Snapshot taken 2026-08-05 from 20
 * days of live fire-log records.
 */
export const STANDALONE_GUARD_NAMES: readonly string[] = [
  "bare-prohibition",
  "block-git-gh-cli",
  "block-nested-fork-dispatch",
  "block-out-of-band-merge",
  "block-subagent-bypass-merge",
  "block-subagent-merge-without-grant",
  "check-branch-fresh",
  "check-generated-file-edit",
  "check-task-spec-read",
  "dispatch-intent-write-gate",
  "rationalization-review",
  "require-checks-on-bypass-merge",
  "require-deploy-verification-before-merge",
  "require-execution-evidence-before-merge",
  "require-growth-justification-before-merge",
  "require-review-before-merge",
  "require-session-for-main-workspace-edits",
  // The scanner records these health outcomes under their own names. Like
  // standalone-duplicate-matcher, neither has a separate registration.
  "retrospective-trigger-confirm",
  "retrospective-trigger-nomination",
  // mt#4008: present in the fire log since 2026-07 (87 records) but missing
  // from the 2026-08-05 snapshot, so `scripts/audit-fire-log.ts` was reporting
  // a legitimate enforcement point (`parallel-work-guard-standalone.ts`, the
  // mt#2813 advisory duplicate probe) as an actionable unknown — exactly the
  // false-positive failure mode this module's staleness note warns against.
  "standalone-duplicate-matcher",
  "tasks-status-set-guard",
  "unowned-finding-scan",
  "validate-task-spec",
];

/**
 * Names that WERE legitimate enforcement points and no longer exist in source.
 *
 * The fire-log is append-only history, so renaming or removing a step does not
 * remove its past records — they stay under the old name indefinitely. Without
 * this set every rename would register as an anomaly on every audit run, and
 * the audit's true positives would drown in them.
 *
 * Each entry records the last date it appears in the live log, so a name that
 * starts producing NEW records after being retired is still catchable (see
 * `findUnknownGuardNames`'s `retiredButRecent` handling in the CLI).
 */
export const RETIRED_GUARD_NAMES: ReadonlyMap<string, { lastSeen: string; note: string }> = new Map(
  [
    [
      "stop-at-decision-scan",
      {
        lastSeen: "2026-09-04",
        note: "Retired in fbf4c3e95 after repeated false positives from the closing-message phrase check.",
      },
    ],
    [
      "unit-tests",
      {
        lastSeen: "2026-07-20",
        note: "pre-commit step, superseded by fast-related-tests",
      },
    ],
    [
      "migration-guard-and-duplicate-content-check",
      {
        lastSeen: "2026-07-29",
        note: "pre-commit step, split into migration-guard-check + duplicate-generated-content-check",
      },
    ],
    [
      "policy-coverage",
      {
        lastSeen: "2026-08-17",
        note: "`lastSeen` is the last date records APPEAR IN THE LOG, which is one day after the 2026-08-16 retirement decision and is not a contradiction: the detector kept firing from the main workspace's settings.json until this change merged, and the final observed record was 2026-08-17T03:05Z. Read this field as an observation of the log, never as an inactivity watermark or a decision date. Surface 1 policy-coverage detector, retired by mt#4197 (hook + module deleted). 12,135 fire-log records under this name — RETIRED rather than deleted from KNOWN_GUARD_NAMES precisely so that history does not read as an anomaly.",
      },
    ],
    [
      "rules-compile-check",
      {
        lastSeen: "2026-09-11",
        note: "pre-commit Step 9, the legacy `rules compile --check` staleness step. mt#3058 reduced it to a no-op (its targets moved to `compile-check`); mt#2993 deleted the remainder. 4,435 records on the authoring machine's log, the last at 2026-09-11T20:27Z — every one after 2026-07-23 is the no-op shell's unconditional success.",
      },
    ],
  ]
);

/**
 * Fixture guards that wrote to the REAL fire-log from hand-rolled
 * live-verification harnesses (mt#3756). These are the anomaly this module
 * exists to make visible; they are enumerated here so the audit can report
 * them as a KNOWN, bounded incident rather than as fresh unknowns on every
 * run — and so removing them later is a one-line change here plus a data
 * migration, not a hunt.
 *
 * This is deliberately NOT a general-purpose ignore list. A new name appearing
 * here should be a deliberate, reviewed act recording a specific incident,
 * never a way to silence the checker.
 */
export const FIXTURE_GUARD_NAMES: ReadonlyMap<string, { incident: string; window: string }> =
  new Map([
    ["first-guard", { incident: "mt#3756", window: "2026-08-03" }],
    ["second-guard", { incident: "mt#3756", window: "2026-08-03" }],
    ["overridden-guard", { incident: "mt#3756", window: "2026-08-03" }],
    ["denier", { incident: "mt#3756", window: "2026-08-03" }],
    ["mt3612-live-rewrite", { incident: "mt#3756", window: "2026-08-03" }],
  ]);

/** The minimal shape `findUnknownGuardNames` needs from a fire-log record. */
export interface GuardNameBearingEntry {
  guardName: string;
  timestamp: string;
}

/** One unresolved `guardName`, with enough context to triage it without re-reading the log. */
export interface UnknownGuardName {
  guardName: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  /** True when the name is in `RETIRED_GUARD_NAMES` but has produced records AFTER its recorded `lastSeen`. */
  retiredButRecent: boolean;
  /** True when the name is a declared `FIXTURE_GUARD_NAMES` entry — a known incident, not a fresh unknown. */
  knownFixture: boolean;
}

export interface ResolveKnownGuardNamesInput {
  /** `GUARD_REGISTRY.map(r => r.name)` — passed in rather than imported so this module stays a leaf. */
  registryNames: readonly string[];
  /** Derived from `src/hooks/pre-commit.ts` when available; falls back to `PRECOMMIT_STEP_NAMES`. */
  precommitNames?: readonly string[];
}

/**
 * The set of `guardName` values that correspond to a real, current enforcement
 * point. Deliberately EXCLUDES retired and fixture names — those are
 * classified separately by `findUnknownGuardNames` so each gets its own
 * report line rather than being silently folded into "known".
 */
export function resolveKnownGuardNames(input: ResolveKnownGuardNamesInput): ReadonlySet<string> {
  return new Set([
    ...input.registryNames,
    ...(input.precommitNames ?? PRECOMMIT_STEP_NAMES),
    ...STANDALONE_GUARD_NAMES,
  ]);
}

/**
 * Every `guardName` in `entries` that does not resolve to a current
 * enforcement point, aggregated with its record count and time span.
 *
 * Retired and fixture names are RETURNED, not filtered out — with
 * `retiredButRecent` / `knownFixture` set so the caller can render each class
 * differently and decide which ones are actually actionable. Filtering them
 * here would make a retired name that suddenly resumes firing invisible, which
 * is precisely the case worth catching.
 */
export function findUnknownGuardNames(
  entries: readonly GuardNameBearingEntry[],
  known: ReadonlySet<string>
): UnknownGuardName[] {
  const byName = new Map<string, { count: number; first: string; last: string }>();

  for (const entry of entries) {
    if (known.has(entry.guardName)) continue;
    const existing = byName.get(entry.guardName);
    if (!existing) {
      byName.set(entry.guardName, { count: 1, first: entry.timestamp, last: entry.timestamp });
      continue;
    }
    existing.count += 1;
    if (entry.timestamp < existing.first) existing.first = entry.timestamp;
    if (entry.timestamp > existing.last) existing.last = entry.timestamp;
  }

  const results: UnknownGuardName[] = [];
  for (const [guardName, agg] of byName) {
    const retired = RETIRED_GUARD_NAMES.get(guardName);
    results.push({
      guardName,
      count: agg.count,
      firstSeen: agg.first,
      lastSeen: agg.last,
      // Compare DATE prefixes: `lastSeen` in the retired map is a bare date,
      // while a record timestamp is a full ISO instant, so a raw string
      // compare would report every same-day record as "after".
      retiredButRecent: retired !== undefined && agg.last.slice(0, 10) > retired.lastSeen,
      knownFixture: FIXTURE_GUARD_NAMES.has(guardName),
    });
  }

  return results.sort((a, b) => b.count - a.count || a.guardName.localeCompare(b.guardName));
}

/**
 * Whether an audit result should FAIL the check.
 *
 * A declared fixture name is expected until its records are removed, and a
 * retired name firing only within its recorded window is history. Anything
 * else — a genuinely unrecognized name, or a retired name that resumed — is a
 * failure.
 */
export function hasActionableUnknowns(unknowns: readonly UnknownGuardName[]): boolean {
  return unknowns.some((u) => u.retiredButRecent || (!u.knownFixture && !isRetired(u.guardName)));
}

function isRetired(guardName: string): boolean {
  return RETIRED_GUARD_NAMES.has(guardName);
}
