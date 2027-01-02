// Per-interceptor descriptions + failure-class assignments — mt#4008.
//
// The catalog (mt#3754) needs to answer two questions about every interceptor
// in the corpus that no machine-readable source could answer before this
// module: "what does this one actually do?" and "what failure does it defend
// against?". Descriptions previously existed only as index-rule one-liners
// (`hook-files.mdc`, `hook-observers.mdc`), ~56 narrative pages under
// `docs/architecture/hooks/`, and source comments. The failure-class axis —
// mt#3754's sixth, and the axis a human actually filters by ("what stops me
// merging something unreviewed?") — existed nowhere at all.
//
// Vocabulary is `docs/architecture/interceptors.md` (the settled ontology,
// ask#7119): interceptor is the genus; guard / detector / injector are
// COMPUTED families over axis 2 (intervention type), not labels stamped here.
// The failure-class list below is documented in that page's
// `## The failure-class taxonomy` section — extend it there, not here.
//
// ---------------------------------------------------------------------------
// WHY A SIDECAR MODULE, AND NOT A REGISTRY FIELD OR A DB TABLE (mt#4008)
// ---------------------------------------------------------------------------
//
// SC1 left the store open ("registry field, sidecar module, or DB table"). The
// decision, and its reasoning, so a later reader does not have to re-derive it:
//
// 1. NOT a DB table. The thin-hooks RFC (mem#960, Accepted 2026-08-11) makes
//    hook processes DB-blind as physics — `resolvePersistenceProvider`
//    measures 3.3-3.7s warm / 4.3-5.5s cold against sub-second hook budgets
//    (mt#3744/mt#3879). That constraint does NOT bind here: nothing reads a
//    description to make an interception decision, so the only consumers are
//    build-time and catalog-read-time (the `/interceptors` route, the
//    `scripts/audit-fire-log.ts` class of CLI), which can afford a connect.
//    The DB is excluded for a different reason. A description is authored
//    content ABOUT SOURCE CODE, and its correctness is a property of a commit:
//    the PR that changes what `block-git-gh-cli` does must be the PR that
//    changes its description, so review sees the drift and the provenance
//    pointer below resolves within one tree. A row in Postgres decouples the
//    two across a boundary nothing checks — which is precisely the shape of
//    mt#2889's recorded desync of the calibration sweep's hand-maintained
//    reverse index. Git, not the DB. This does not contradict ADR-027
//    (Postgres-only persistence): ADR-027 governs runtime STATE, and this is
//    not state.
//
// 2. NOT a `GuardRegistration` field. Two independent reasons. (a) The
//    registry sees 39 of the 91 live fire-log names, so a registry field
//    would require registration entries for the other 52 — a structural
//    change mt#4008's `## Scope` explicitly excludes. (b) `registry.ts` is
//    imported by `dispatcher.ts` on every PreToolUse / UserPromptSubmit /
//    Stop event; ~91 descriptions is ~20KB of prose loaded into the module
//    graph of exactly the processes the thin-hooks direction exists to make
//    thinner, read by none of them.
//
// 3. THEREFORE a sidecar module, following `known-guard-names.ts`'s convention
//    exactly: a dependency-free leaf per `.minsky/hooks/SPEC.md`, keyed by
//    `guardName`, hand-maintained with a declared staleness posture, taking
//    registry metadata as an INPUT rather than importing it. It sits on the
//    non-DB-blind side of the thin-hooks seam because it is not on any hook's
//    invocation path at all.
//
// ---------------------------------------------------------------------------
// STALENESS POSTURE
// ---------------------------------------------------------------------------
//
// Inverse of `known-guard-names.ts`'s. There, a missing name produces a FALSE
// POSITIVE (a real guard reported as unknown). Here, a missing name produces
// an explicit `undescribed: true` entry — visible, never silent. That is the
// mt#4008 AT2 contract: every distinct `guardName` in the live fire log
// resolves to a description or an explicit undescribed marker, zero silent
// drops. `resolveCatalogEntry` therefore NEVER returns undefined and never
// filters.
//
// Coverage gaps are content, not omissions (SC3). An entity with no registry
// entry has no `tuningOwnership`, no `attentionCost` and no `canary`; those are
// COMPUTED into `coverageGaps` by joining against registry metadata at read
// time rather than hand-copied here, because a hand-copied copy would drift
// from the registry on the first edit.
//
// DESCRIPTIONS STATE AXIS-2 TRUTH, NEVER THE FILENAME. Several `*-detector.ts`
// files inject rather than record — `skill-staleness-detector`,
// `mcp-daemon-staleness-detector`, `guard-health-escalation-detector`,
// `calibration-review-cadence-detector`. Each carries a `filenameNote` saying
// so. Verified against each module's `effects` declaration (mt#3981) and its
// source, not against `hook-observers.mdc`.
//
// @see mt#4008 — this task
// @see mt#3754 — the catalog umbrella and the six axes
// @see docs/architecture/interceptors.md — the ontology this vocabulary comes from
// @see .minsky/hooks/known-guard-names.ts — the sibling oracle whose shape this mirrors

// ---------------------------------------------------------------------------
// The failure-class taxonomy (SC2)
// ---------------------------------------------------------------------------

/**
 * The failure an interceptor exists to defend against.
 *
 * AUTHORED, not derived — there is no field in any source that states this, and
 * no mechanical way to infer it. The list is deliberately small: it is a filter
 * a human uses to find the entities relevant to a worry ("what stops me merging
 * something unreviewed?"), not a per-entity restatement. Eleven classes over 91
 * entities averages ~8 entities per class; a taxonomy that approached one class
 * per entity would be a renaming, not a filter.
 *
 * An interceptor carries AT LEAST ONE class and may carry several — the same
 * non-exclusivity the computed families have (ontology §4).
 */
export type FailureClass =
  | "unreviewed-merge"
  | "broken-main"
  | "corrupt-record"
  | "secret-exposure"
  | "unfounded-claim"
  | "wrong-workspace"
  | "duplicate-work"
  | "lost-signal"
  | "stale-context"
  | "unrecorded-learning"
  | "blind-enforcement";

export interface FailureClassDefinition {
  /** One sentence: the failure itself. */
  readonly failure: string;
  /** The question a human asks that should surface this class. */
  readonly question: string;
}

export const FAILURE_CLASSES: Readonly<Record<FailureClass, FailureClassDefinition>> = {
  "unreviewed-merge": {
    failure: "Code reaches main without the review, checks, or evidence its policy requires.",
    question: "What stops me merging something unreviewed?",
  },
  "broken-main": {
    failure:
      "A commit leaves the tree unbuildable, unformatted, untested, or with generated outputs out of sync with their sources.",
    question: "What stops me committing a tree that does not build?",
  },
  "corrupt-record": {
    failure:
      "A durable record is written in a state later readers cannot trust: a spec missing required sections, an illegal status transition, a mutated already-applied migration, a colliding identifier.",
    question: "What keeps the task graph and the migration history trustworthy?",
  },
  "secret-exposure": {
    failure: "A credential reaches a persisted surface — the transcript, the repo, a log.",
    question: "What stops a secret leaking into something permanent?",
  },
  "unfounded-claim": {
    failure:
      "Something is asserted as fact without the evidence it needs: a code mechanism never read, a causal story never checked, a result narrated before it happened.",
    question: "What stops me asserting something I never checked?",
  },
  "wrong-workspace": {
    failure:
      "Work lands in the wrong tree or travels through the wrong channel: main instead of the session, raw git/gh instead of the tools, a fork writing where it declared it would not.",
    question: "What stops my edits landing in the wrong place?",
  },
  "duplicate-work": {
    failure: "Effort is spent on something another task, agent, or PR already owns.",
    question: "What stops me redoing work someone else is already doing?",
  },
  "lost-signal": {
    failure:
      "Something the principal needed does not reach them — the turn dropped it (a decision not routed, an action named but not taken, an incident not escalated) or rendered it unusable (a wall of text, a silent stretch, an unclickable reference).",
    question: "What makes sure I actually see what I need to see?",
  },
  "stale-context": {
    failure:
      "The agent acts on facts that have since changed: the date, git state, production state, a stale skill or daemon, a memory never retrieved.",
    question: "What stops me acting on stale facts?",
  },
  "unrecorded-learning": {
    failure:
      "A failure or a finding evaporates instead of becoming a durable fix in the substrate.",
    question: "What makes sure we learn from a failure instead of repeating it?",
  },
  "blind-enforcement": {
    failure:
      "The interception system itself fails without anyone noticing — a guard erroring in a streak, a calibration log past its review window, a fire-log record with no known source.",
    question: "What tells me the guards themselves are still working?",
  },
};

// ---------------------------------------------------------------------------
// Entity descriptions
// ---------------------------------------------------------------------------

/**
 * Which enumeration an entity belongs to. Mirrors the classes
 * `known-guard-names.ts` already maintains, so the two modules agree on what
 * the population is made of.
 */
export type Stratum = "registry" | "standalone" | "precommit" | "retired" | "fixture";

export interface InterceptorDescription {
  /**
   * One to two sentences: what it catches / what it does. States axis-2 truth
   * (what the entity actually does), never what its filename implies.
   */
  readonly description: string;
  /** At least one. See {@link FAILURE_CLASSES}. */
  readonly failureClasses: readonly [FailureClass, ...FailureClass[]];
  /**
   * Repo-relative paths this description distills, so drift is auditable
   * (SC4). Every path must resolve in the repo — asserted by the test suite.
   *
   * `provenance[0]` MUST be the module that IMPLEMENTS the described
   * behavior, never the entity's registration. A pointer at `registry.ts`
   * says "this entity is registered", which is not where the behavior lives
   * and defeats the whole point: editing a guard's logic would never
   * invalidate a pointer aimed at its registration. For a registry-stratum
   * entity the implementing module is the registry's own `module:` import,
   * and the test suite derives it from there rather than trusting this list.
   * `registry.ts` may appear as a LATER pointer only where the description
   * asserts something the registry itself declares (the mt#3981 `effects`
   * field).
   */
  readonly provenance: readonly [string, ...string[]];
  /**
   * Whether `provenance[0]` points at an implementation or is only a
   * declaration site. `"declaration-only"` is the honest answer for an entity
   * with no source module — a retired step, a test fixture, or a name declared
   * in the oracle whose module cannot be found. Substituting the registry (or
   * any other plausible file) there would be fabricated provenance; naming the
   * gap is what SC3's coverage-gap discipline asks for. Requires a `note`
   * saying why.
   */
  readonly provenanceStatus?: "declaration-only";
  readonly stratum: Stratum;
  /**
   * Ontology amendment (d): this entity classifies OTHER interceptors, not the
   * trajectory. Absent means `trajectory`.
   */
  readonly subject?: "system";
  /** Set when the filename's intervention word disagrees with what it does. */
  readonly filenameNote?: string;
  /** Anything a catalog reader needs that the description cannot carry. */
  readonly note?: string;
}

// The provenance paths live in their own leaf (mt#4198) so the settings-registered
// cohort below can cite the same values without importing them back out of this
// module mid-initialization.
import {
  HOOK_FILES_RULE,
  HOOK_OBSERVERS_RULE,
  KNOWN_NAMES,
  PRECOMMIT,
  REGISTRY,
  hook,
} from "./interceptor-provenance-paths";
import { SETTINGS_REGISTERED_DESCRIPTIONS } from "./interceptor-descriptions-settings";
import { PROMPT_INJECTION_DESCRIPTIONS } from "./interceptor-descriptions-prompt-injection";
import { PRECOMMIT_EXTRA_DESCRIPTIONS } from "./interceptor-descriptions-precommit";
import { TURN_END_DESCRIPTIONS } from "./interceptor-descriptions-turn-end";
import { COMMAND_STRING_DESCRIPTIONS } from "./interceptor-descriptions-command-string";

export const INTERCEPTOR_DESCRIPTIONS: ReadonlyMap<string, InterceptorDescription> = new Map<
  string,
  InterceptorDescription
>([
  // -------------------------------------------------------------------------
  // Registry stratum (39) — GUARD_REGISTRY entries, dispatched by dispatcher.ts
  // -------------------------------------------------------------------------
  [
    "check-guessed-session-path",
    {
      description:
        "Denies a tool call naming a session-workspace path that does not exist on disk — the tell of a path assembled from a plausible-looking pattern instead of read from the call that minted it.",
      failureClasses: ["wrong-workspace", "unfounded-claim"],
      provenance: [hook("check-guessed-session-path")],
      stratum: "registry",
    },
  ],
  [
    "require-duplicate-check-record",
    {
      description:
        "Denies `tasks_create` whose spec carries no `Duplicate check:` line. A presence check on the spec text, deliberately not a similarity judgment — the advisory sibling owns that.",
      failureClasses: ["duplicate-work"],
      provenance: [hook("require-duplicate-check-record"), HOOK_FILES_RULE],
      stratum: "registry",
    },
  ],
  [
    "duplicate-signature-scan",
    {
      description:
        "Records when a new task spec carries signature tokens — routes, source paths, backticked identifiers — that already appear in an active task the duplicate-check record does not concede overlapping. Checks whether the record's verdicts are TRUE, where its deny-tier sibling checks only that the record is PRESENT.",
      failureClasses: ["duplicate-work"],
      provenance: [hook("duplicate-signature-scan"), HOOK_FILES_RULE],
      stratum: "registry",
    },
  ],
  [
    "flakiness-control-detector",
    {
      description:
        "Records when a new task spec claims a test failure's MODE — that it is flaky, or equally that it is NOT load-dependent and fails deterministically — without recording the isolation control that would settle it, or marking the claim UNVERIFIED. The denial is the more dangerous shape: it reads as the already-investigated verdict.",
      failureClasses: ["unfounded-claim"],
      provenance: [hook("flakiness-control-detector"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "spec-criterion-claim-detector",
    {
      description:
        'Records when a task spec\'s success criterion or acceptance test asserts something unchecked: that the repo ALREADY contains something ("remains documented", "is registered") with no verifying command beside it, or that the work is gated on a precondition the task\'s authorizing ask never contained. A criterion is not a claim that drives a decision — it is the claim the work is measured AGAINST — so a wrong one certifies the wrong thing as done, or blocks work that was already authorized.',
      failureClasses: ["unfounded-claim"],
      provenance: [hook("spec-criterion-claim-detector"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "stale-signal-sweep",
    {
      description:
        "Records when a PR stops emitting an operator-facing output label — a counter renamed, a field dropped — while active task specs, live memories, or accepted ADRs still quote the old one. Fixing a signal fixes it going forward and retracts nothing: the conclusions already drawn from the bad label sit in the corpus stated as fact, and keep being planned against.",
      failureClasses: ["stale-context", "unfounded-claim"],
      provenance: [hook("stale-signal-sweep"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "unrendered-result-field-scan",
    {
      description:
        "Records when a PR adds a counter or flag to a `*Result` type that no operator-facing output site renders. A log call does not count: the originating incident (mt#3514) shipped two fields built to report a silent DELETE failure, one of them written only to a log sink, while the command printed an ordinary success line — typecheck, tests and two reviewer rounds all passed, because every one of them measures whether the field is CORRECT rather than whether a human can see it.",
      failureClasses: ["lost-signal"],
      provenance: [hook("unrendered-result-field-scan"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "new-surface-design-pass",
    {
      description:
        "Records when a PR ADDS a user-facing render-path surface and no design skill ran in the conversation that wrote it. The judgment half of mt#2421, whose check asks whether an artifact EXISTS and returns the same answer either way on whether anyone LOOKED: PR #2942 shipped two browser screenshots, a served branch with asserted health identity, and a reproduce recipe, and the pane had no padding. The screenshots were checked against the spec's criteria, and its only aesthetic criterion was conformance-shaped, which is satisfiable by reading class names. Keys on a `Skill` tool_use rather than on self-reported diligence, because the agent authoring the spec is the agent verifying it.",
      failureClasses: ["unfounded-claim"],
      provenance: [hook("new-surface-design-pass"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "enumeration-scope-check",
    {
      description:
        'Records when a PR changes a SERIALIZED contract — a `contract/*.json` fixture, a generated manifest, a `-shape.json` — and the session\'s consumer sweep never reached `docs/`, which gate (h) prescribes for that change type. The strictly stronger sibling of the did-a-search-happen guards: every recorded gate-(h) failure DID sweep and missed a prescribed directory. mt#4252 produced a correct six-row consumer table, ruled the Rust side out by reading `rustConsumedFields` rather than assuming, and grepped `docs/architecture/adr-*.md` — a glob that structurally could not reach `docs/principal-channel.md`, whose own "exhaustive per variant" sentence the change made false. Reviewer-confirmed BLOCKING on PR #3101. Record-only: 14 decided of 1134 PR-creates over 589 transcripts, 5 flagged.',
      failureClasses: ["unfounded-claim"],
      provenance: [hook("enumeration-scope-check"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "spec-scope-execution-check",
    {
      description:
        "Records when the bound task's spec enumerates in-scope file paths that the session never edited — the author's own gate-(h) enumeration, compared against what the PR actually changed. Nothing read that list before: the execution-evidence gate reads `## Acceptance Tests`, `tasks_spec_freshness` compares ref STATES, and the sibling `enumeration-scope-check` joins sweep-call arguments. Originating instance mt#4531 / PR #3310, where the spec named `guard-calibration-stream-inventory.md` explicitly, the implementation added three fields to that record and never touched the doc, and the reviewer caught it BLOCKING one round late by re-deriving the impact rather than reading the enumeration. Parses STRICTLY — the shared extractor's `## Context` / whole-document fallback would collect every path a spec merely mentions, which for this join is a false positive by construction. A spec with no parseable in-scope paths records `skipped` (\"nothing to compare\"), never `clean`. Resolves a `path.ts:83` line reference and a directory glob against the file they actually name (mt#4591 — 12 of 32 flagged entries were this, and every one of the checked files HAD been changed). Suppresses an entry the author marked UNCONDITIONALLY exempt (`READ-ONLY`, `only insofar as`, `only to the extent of`, `no behavior change`), reading the whole bullet including its continuation lines because half of them wrap, and RECORDS the suppressed count as `qualified` rather than dropping it silently (mt#4582). Record-only; the dominant REMAINING false positive is a CONDITIONAL enumeration entry whose condition did not fire — deliberately NOT suppressed, because whether it fired is exactly what a path comparison cannot evaluate, and both entries on the founding incident are conditionals.",
      failureClasses: ["unfounded-claim"],
      provenance: [hook("spec-scope-execution-check"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "claim-provenance-scan",
    {
      description:
        'Records when a task spec makes a claim ABOUT OTHER WORK that no call in the session could have established. Four classes, each with its own discharge: a file-level COLLISION with named other work (a `pull_request_read` for the cited PR, or a path-filtered `git_log`); a NEGATIVE OWNERSHIP claim — "unowned", "no task covers this" (a preceding `tasks_search`); a REMAINING-WORK assertion about a named task, mt#4299 (a STATUS read of that task); and a CAUSAL ATTRIBUTION to a named task — "consistent with mt#X", "because mt#X" — mt#4876, whose discharge is deliberately narrower than the third\'s: a CONTENT read (`tasks_spec_get`, or `tasks_get` with `includeSpec`) or authorship, never a status read, because a status says where a task sits in the lifecycle and only its body says what it claims. Every join is per-paragraph (per-sentence for the fourth) and per-subject, so reading one cited task never discharges a claim about another. Fires at the spec-WRITE seam, where the originating incidents wrote and where no PreToolUse guard existed before. Record-only: measured at one true positive in 16 fires (mt#4190 tunes it).',
      failureClasses: ["unfounded-claim"],
      provenance: [hook("claim-provenance-scan"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "criterion-reconciliation-scan",
    {
      description:
        'Records when a spec write EXPLAINS that a Success Criterion or Acceptance Test is unmet — "is not satisfied", "cannot be satisfied", "unsatisfiable" — names that criterion, and leaves the criterion\'s own normative text untouched in the same revision. Fires at the spec-WRITE seam, one round earlier than the reviewer that caught this four times in eight days (mt#4038, mt#4162, mt#4320; mt#4076 wrote only to the PR body and never reaches this seam). Both halves of the join are sections of the SAME document, so it needs no database and no transcript. Unlike its seam siblings it IS on ADR-024\'s ladder and says so: the discharging action is structural but cannot be the trigger, so the nominating half is a phrase set by necessity — Rung 1 only, and a recall bound is answered by a rung climb rather than a widened list. Record-only at ship; the evaluation stream carries the miss denominator.',
      failureClasses: ["unfounded-claim"],
      provenance: [hook("criterion-reconciliation-scan"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "warn-unwired-task-relationship",
    {
      description:
        'Records when a task spec STATES a relationship to another task in prose — "hard prerequisite for mt#N", "feeds mt#N", "is part of mt#N" — while the matching structural edge is absent. Fires across the whole spec-authoring seam: at `tasks_create` the discharge is exact from the payload (`dependsOn` / `parent`), at the three edit seams it reads the live `task_relationships` graph. Distinguishes the two axes mem#530 keeps apart — dependency (data-flow / blocking) vs parent/child (decomposition) — because conflating them is half the family. The failure is not that the graph goes quiet: `tasks_orchestrate` derives `blockedBy` from edges alone, so an unwired prerequisite renders as `ready: true, blockedBy: []`, and the agent this targets is the one consulting the graph instead of reading specs. Record-only at ship; graduation gated on a replay measuring the recognition half.',
      failureClasses: ["unfounded-claim"],
      provenance: [hook("warn-unwired-task-relationship"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "duplicate-check-search-provenance",
    {
      description:
        "Records whether the search a `Duplicate check:` line claims to have run was actually run in the turn, and injects when it was not. When the record NAMES its query, that query is compared against the session's actual search arguments (mt#4975); when it only claims a search without quoting one, any search discharges it.",
      failureClasses: ["duplicate-work", "unfounded-claim"],
      provenance: [hook("duplicate-check-search-provenance")],
      stratum: "registry",
    },
  ],
  [
    "duplicate-check-candidate-read",
    {
      description:
        "Records whether the candidate tasks a `Duplicate check:` line names were actually opened in the turn, and injects when a reconciliation was written without reading the task it distinguishes.",
      failureClasses: ["duplicate-work", "unfounded-claim"],
      provenance: [hook("duplicate-check-candidate-read")],
      stratum: "registry",
    },
  ],
  [
    "evidence-record-provenance",
    {
      description:
        "Records whether the run a `Negative control:` or `Execution evidence:` record claims — written into a commit message or a PR body — actually happened in this session. A negative control needs a FAILING run that either quotes back into the record or names its subject; 'did a test run?' is discharged many times over in any real session. Record-only: a pre-ship replay over 40 transcripts measured the fire rate as mostly false positives, so the stream is armed and nothing injects (tune: mt#4067).",
      failureClasses: ["unfounded-claim"],
      provenance: [hook("evidence-record-provenance"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "chained-verification-commands",
    {
      description:
        "Records a Bash or `session_exec` command string chaining two or more verification commands with `;`/`&&`/`||`, which makes a non-zero exit unattributable to any one check. Deliberately narrow: a single verification command wrapped in labels or a `cd` prefix does not fire.",
      failureClasses: ["unfounded-claim"],
      provenance: [hook("chained-verification-commands-detector"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "truncated-outcome-read",
    {
      description:
        "Records a Bash or `session_exec` command string that pipes an outcome-bearing command (`session commit|update|pr create|pr merge`, `git push`) into `tail`/`head`, discarding the `pushed`/`pushUnconfirmed` fields a later claim rests on. Positional truncation only: `grep`/`jq` never fire, because a targeted field read is the remedy rather than the defect.",
      failureClasses: ["unfounded-claim"],
      provenance: [hook("truncated-outcome-read-detector"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "nonexistent-search-path",
    {
      description:
        "Records a Bash or `session_exec` search (`grep`/`rg`/`find`) whose PATH ARGUMENT does not exist. Such a search prints nothing, exactly like one that legitimately found nothing, and `2>/dev/null` deletes the stderr line separating them — so the empty result reads as an answer and the next claim asserts a false absence. The exit code does distinguish the two, but no hook can read it: Claude Code's `Bash` response carries only stdout, stderr, interrupted and isImage. Hence a pre-run stat. Stays silent whenever a path is not statically resolvable — a glob, a variable, a relative path under `session_exec` or behind a `cd` — because guessing is the very error this guard exists to prevent.",
      failureClasses: ["unfounded-claim"],
      provenance: [hook("nonexistent-search-path-detector"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "cli-mcp-substitution",
    {
      description:
        "Records a Bash or `session_exec` command that invokes the Minsky CLI for a command carrying a registered `mcp__minsky__*` equivalent, in a session where no MCP call has succeeded — the act path's non-destructive half, which rebuilds an absent tool surface instead of surfacing the gap to the operator. Equivalence comes from the `commandId` the completion-manifest generator stamps on each CLI leaf, so coverage tracks the registry rather than a hand-list. Suppressed once MCP is in use; the suppression is still recorded.",
      failureClasses: ["lost-signal"],
      provenance: [hook("detect-cli-mcp-substitution"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "record-agent-dispatch",
    {
      description:
        "On a raw `Agent` spawn, writes the pending `subagent_invocations` row under the harness `(session_id, tool_use_id)`, before the worker exists. Records only: it never denies and never changes the call, because auto mode voids its review of a call a hook rewrites.",
      failureClasses: ["blind-enforcement"],
      provenance: [hook("record-agent-dispatch"), REGISTRY],
      stratum: "registry",
    },
  ],
  [
    "block-concurrent-bulk-mutation",
    {
      description:
        "Denies invoking a `scripts/*.ts` with an execute-class flag (`--execute`/`--apply`) while another process is already running that same script. Keys on the concurrency rather than on a curated list of dangerous scripts. First execution-surface member of the duplication-gate family — every sibling binds to a task-graph surface.",
      failureClasses: ["duplicate-work"],
      provenance: [hook("block-concurrent-bulk-mutation"), HOOK_FILES_RULE],
      stratum: "registry",
    },
  ],
  [
    "block-bulk-process-kill",
    {
      description:
        "Denies a command that kills many processes at once — `kill` with 3+ PIDs, or `pkill`/`killall` naming an interactive process class. The denial names the move-vs-recreate alternative: a capability ruled out on ONE probed channel is not a capability that does not exist. Act-path half of the operator-deferral family, whose detector reads only deferral prose.",
      // `unfounded-claim`, not a destruction-specific class: what this guard
      // actually interrupts is acting irreversibly on a capability claim that
      // one probe of one channel cannot support. The kill is the symptom.
      failureClasses: ["unfounded-claim"],
      provenance: [hook("block-bulk-process-kill"), HOOK_FILES_RULE],
      stratum: "registry",
    },
  ],
  [
    "block-secret-file-read",
    {
      description:
        "Denies five command shapes that would print a credential into the transcript: a known-secret-bearing file (`config.yaml`, `.env*`, `*.pem`) read through an emitting reader, the `Read` or `Grep` tool, or Minsky's own file readers and searchers (reader and path together deny; naming the path alone is fine); a direct invocation of a secret-EMITTING script; a process listing requesting the argv column; a vendor CLI that dumps env-var values (`railway variable list`); and a dump of the shell's own environment (`env`, `printenv`). The last three are pipeline-scoped — a counting sink or a key-projecting `jq` stage is permitted, because that is the safe form the rule teaches.",
      failureClasses: ["secret-exposure"],
      provenance: [hook("block-secret-file-read"), HOOK_FILES_RULE],
      stratum: "registry",
    },
  ],
  [
    "auto-session-title",
    {
      description:
        "Emits a derived title for the conversation, at most once per conversation and only from a turn that started a single workspace. Outputs a scalar rather than a decision about the trajectory.",
      failureClasses: ["lost-signal"],
      provenance: [hook("auto-session-title")],
      stratum: "registry",
      note: "The ontology (§3c) records this as the entity the genus definition fits worst: it is in the corpus because it occupies an interception point and fires on the same machinery, not because it decides anything.",
    },
  ],
  [
    "inject-current-time",
    {
      description:
        "Injects the current wall-clock time into every turn, unconditionally, so a date is never asserted from memory.",
      failureClasses: ["stale-context"],
      provenance: [hook("inject-current-time")],
      stratum: "registry",
    },
  ],
  [
    "inject-git-state",
    {
      description:
        "Injects the current branch, ahead/behind counts against the last-fetched origin, a working-tree summary, and recent commits into every turn.",
      failureClasses: ["stale-context"],
      provenance: [hook("inject-git-state")],
      stratum: "registry",
    },
  ],
  [
    "inject-prod-state",
    {
      description: "Injects current production/deployment state into every turn.",
      failureClasses: ["stale-context"],
      provenance: [hook("inject-prod-state")],
      stratum: "registry",
    },
  ],
  [
    "inject-memory-capture",
    {
      description: "Injects a memory-capture prompt surface into the turn.",
      failureClasses: ["stale-context", "unrecorded-learning"],
      provenance: [hook("inject-memory-capture")],
      stratum: "registry",
    },
  ],
  [
    "inject-turn-starter",
    {
      description:
        "Tells the agent that its turn was not started by the principal, or that the principal is back, once at least three closing messages are waiting unread.",
      failureClasses: ["stale-context"],
      provenance: [hook("inject-turn-starter")],
      stratum: "registry",
    },
  ],
  [
    "inject-dispatch-watchdog",
    {
      description:
        "Injects the state of in-flight subagent dispatches, so a subagent that has gone silent or stalled surfaces to the orchestrating agent rather than being discovered later.",
      failureClasses: ["stale-context", "lost-signal"],
      provenance: [hook("inject-dispatch-watchdog")],
      stratum: "registry",
    },
  ],
  [
    "inject-ask-responses",
    {
      description:
        "Tells the agent that an ask THIS conversation filed has been answered or otherwise settled, so it stops reporting the ask as open from memory of having filed it. Fires once per response.",
      failureClasses: ["stale-context", "lost-signal"],
      provenance: [hook("inject-ask-responses")],
      stratum: "registry",
    },
  ],
  [
    "memory-search",
    {
      description:
        "Auto-injects top-K memory-search results for non-trivial prompts, restoring preamble-parity for Claude Code without the agent having to remember to search.",
      failureClasses: ["stale-context"],
      provenance: [hook("memory-search")],
      stratum: "registry",
    },
  ],
  [
    "skill-staleness-detector",
    {
      description:
        "Injects a warning when a skill, agent, or rule has drifted from its compiled baseline.",
      failureClasses: ["stale-context"],
      provenance: [hook("skill-staleness-detector"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
      filenameNote:
        "Named `*-detector` but its declared effect is `additionalContext` (injector) — it injects, it does not record. Axis 2 is inject, not record.",
    },
  ],
  [
    "mcp-daemon-staleness-detector",
    {
      description:
        "Injects a warning when the running MCP daemon is older than the built source, so a tool result that reflects stale server code is attributable rather than mysterious.",
      failureClasses: ["stale-context"],
      provenance: [hook("mcp-daemon-staleness-detector"), REGISTRY],
      stratum: "registry",
      filenameNote:
        "Named `*-detector` but its declared effect is `additionalContext` (injector) — it injects, it does not record.",
    },
  ],
  [
    "substrate-bypass-detector",
    {
      description:
        "Injects when a turn makes a commitment, writes retrospective prose, or reaches around the substrate instead of encoding the result in it; the post-merge-instruction leg is log-only.",
      failureClasses: ["unrecorded-learning", "lost-signal"],
      provenance: [hook("substrate-bypass-detector"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "retrospective-completeness-detector",
    {
      description:
        "Tells the agent once when a retrospective that FIRED lacks the parts its triage level requires, counting a file, task or memory the closing message links; records unread fix-task ids without sending them.",
      failureClasses: ["unrecorded-learning"],
      provenance: [hook("retrospective-completeness-detector"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "retrospective-trigger-scanner",
    {
      description:
        "Scans the just-completed turn for user-correction and self-recognized-failure phrases and injects a reminder to run `/retrospective`, recording every evaluation.",
      failureClasses: ["unrecorded-learning"],
      provenance: [hook("retrospective-trigger-scanner"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "pre-narration-detector",
    {
      description:
        "Records a turn that states a tool outcome — created, merged, tests pass — before that result is in hand. Log-only.",
      failureClasses: ["unfounded-claim"],
      provenance: [hook("pre-narration-detector"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "causal-premise-detector",
    {
      description:
        "Records a causal explanation offered without checking its cheapest falsifier. Log-only.",
      failureClasses: ["unfounded-claim"],
      provenance: [hook("causal-premise-detector"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "negative-existence-claim-detector",
    {
      description:
        "Records a claim that something does not exist — zero call sites, nothing implements X — when the search behind it was thin (at most one hit) OR narrow (scoped to a proper subtree of the repo) and the prose cites a task that already shipped the thing. A claim that carries the searched subtree as a qualifier is correct authoring and is suppressed. Log-only.",
      failureClasses: ["unfounded-claim"],
      provenance: [hook("negative-existence-claim-detector"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "cross-turn-hedge-detector",
    {
      description:
        "Records a claim the agent HEDGED in an earlier turn and then restated as fact in a later one, with no tool call naming that subject in between. Gives claim-confidence.mdc's warrant vocabulary a falsifier — until now nothing matched on it. Subjects are decidable entity refs only; the hedge turn's OWN lookup is deliberately not counted as resolving, since it is usually what produced the hedge. Log-only.",
      failureClasses: ["unfounded-claim"],
      provenance: [hook("cross-turn-hedge-detector"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "secret-request-in-chat-detector",
    {
      description:
        "Records the assistant asking the principal to hand over a secret through the conversation — 'paste your bot token here'. The transcript is persisted and ingested, so the value becomes durable searchable data; the correct surface is credentials.request. Suppresses the agent REFUSING, and prose describing the antipattern rather than committing it. Log-only.",
      failureClasses: ["secret-exposure"],
      provenance: [hook("secret-request-in-chat-detector"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "code-mechanism-assertion-detector",
    {
      description:
        "Injects when the turn asserts how a code symbol behaves without having read it. Live in chat; the added-comment and durable-artifact surfaces are log-only. Relayed claims — a subagent report, a search synthesis — SURFACE rather than suppress.",
      failureClasses: ["unfounded-claim"],
      provenance: [hook("code-mechanism-assertion-detector"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "ask-routing-deferral-detector",
    {
      description:
        "Injects when a decision is deferred to the principal in chat prose instead of being routed through the Asks subsystem, where it would get attention accounting.",
      failureClasses: ["lost-signal"],
      provenance: [hook("ask-routing-deferral-detector"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "constructed-identifier-batch-detector",
    {
      description:
        "Records an identifier minted and consumed in the same parallel batch, and consume-before-mint across a turn. A written `mt#` id that already exists is not a construction — checked by one bounded lookup per turn.",
      failureClasses: ["unfounded-claim"],
      provenance: [hook("constructed-identifier-batch-detector"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "operator-deferral-detector",
    {
      description:
        "Records an ACTION deferred to the principal without a same-turn capability probe, across three surfaces: capability-deferral prose, AskUserQuestion option labels, and permission-deferral prose. Writes every evaluation, fired or not, so the miss RATE is measurable.",
      failureClasses: ["lost-signal"],
      provenance: [hook("operator-deferral-detector"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "operator-deferral-ask-surface",
    {
      description:
        "The `AskUserQuestion` half of the operator-deferral evaluation: records option labels that defer an action the agent could have probed for itself.",
      failureClasses: ["lost-signal"],
      provenance: [hook("operator-deferral-detector")],
      stratum: "registry",
    },
  ],
  [
    "operator-deferral-artifact-surface-pr",
    {
      description:
        "The PR-body half of the operator-deferral evaluation: records a deferral written into a PR body at create or edit time — the surface `user-preferences.mdc §Probe before deferring` names FIRST, and the one the detector's chat-prose and AskUserQuestion surfaces structurally could not read.",
      failureClasses: ["lost-signal"],
      provenance: [hook("operator-deferral-detector")],
      stratum: "registry",
    },
  ],
  [
    "operator-deferral-artifact-surface-spec",
    {
      description:
        "The task-spec half of the same evaluation: records a deferral written into a spec via `tasks_spec_patch`. Split from its PR-body twin only because a guard's matcher tokens must be filed under the registry family that owns them.",
      failureClasses: ["lost-signal"],
      provenance: [hook("operator-deferral-detector")],
      stratum: "registry",
    },
  ],
  [
    "guard-health-escalation-detector",
    {
      description:
        "Injects a banner while any interceptor is in a critical error streak, so a guard failing repeatedly surfaces instead of failing silently.",
      failureClasses: ["blind-enforcement"],
      provenance: [hook("guard-health-escalation-detector"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
      subject: "system",
      filenameNote:
        "Named `*-detector` but its declared effect is `additionalContext` (injector) — it injects, it does not record.",
    },
  ],
  [
    "silent-stretch-detector",
    {
      description:
        "Injects when a tool-only run crosses the heartbeat cadence — 10 minutes wall-clock or 15 consecutive tool calls — with no interstitial prose.",
      failureClasses: ["lost-signal"],
      provenance: [hook("silent-stretch-detector"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "wall-of-text-detector",
    {
      description:
        "Records a turn-end report that violates the Tier-1 shape — over the word budget, or leading with a process-internal label instead of plain language.",
      failureClasses: ["lost-signal"],
      provenance: [hook("wall-of-text-detector"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "context-fill-gauge",
    {
      description:
        "Records the session's own context fill against the model's window, every turn, alongside the turn count. The model has no introspective access to its token count, so this is the only channel that can supply one. Display-only: it reports and acts on nothing.",
      failureClasses: ["lost-signal"],
      provenance: [hook("context-fill-gauge"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "handoff-at-work-boundary",
    {
      description:
        "Records context fill at a WORK BOUNDARY — a merge, a PR landing, a status_set to DONE — and whether a trigger at the pre-registered 650K threshold would have fired. Auto-compaction is resource-triggered, so it fires at the point of maximum re-upload and lands mid-narrative; a boundary is where a handoff would be cheap. Adds the boundary conjunction to context-fill-gauge's reading, which forces a LOWER threshold because boundaries are sparse. Log-only: it records and acts on nothing.",
      failureClasses: ["lost-signal"],
      provenance: [hook("handoff-at-work-boundary"), HOOK_OBSERVERS_RULE],
      stratum: "standalone",
    },
  ],
  [
    "build-claim-injection-detector",
    {
      description:
        "Records a claim that a build, bundle, or install succeeded without the evidence that would establish it. Log-only.",
      failureClasses: ["unfounded-claim"],
      provenance: [hook("build-claim-injection-detector")],
      stratum: "registry",
    },
  ],
  [
    "record-turn-anchor",
    {
      description:
        "Writes the turn-anchor store at Stop. Always returns null; its only observable effect is a file write that OTHER interceptors read — framework state, not evidence for review.",
      failureClasses: ["blind-enforcement"],
      provenance: [hook("record-turn-anchor")],
      stratum: "registry",
      note: "Ontology §3c calls this the `record(framework)` case, distinct from `record(review)`: nothing in `/calibration-review` consumes it.",
    },
  ],
  [
    "turn-end-bare-ref-scan",
    {
      description:
        "Injects when a closing message carries an entity reference the reader cannot click. Posture is per finding class: bare short ids the display map cannot resolve, malformed targets and raw-uuid labels are live; bare `mt#`/`PR #` is record-only because the display linkifier repairs those.",
      failureClasses: ["lost-signal"],
      provenance: [
        hook("turn-end-bare-ref-scan"),
        hook("bare-entity-ref-scan"),
        HOOK_OBSERVERS_RULE,
      ],
      stratum: "registry",
    },
  ],
  [
    "turn-end-retro-scan",
    {
      description:
        "The Stop-event sibling of the retrospective trigger scanner: injects a `/retrospective` reminder when the just-completed turn carries a failure signal.",
      failureClasses: ["unrecorded-learning"],
      provenance: [hook("turn-end-retro-scan"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "turn-end-untaken-action-scan",
    {
      description:
        "Injects when the final message names a next action without taking it. Suppressed — with the suppression recorded — when the message names a principal-reserved category. Also sends a turn back once when it ends on a permission question with no real downside.",
      failureClasses: ["lost-signal"],
      provenance: [hook("turn-end-untaken-action-scan"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "turn-end-unwalked-task-scan",
    {
      description:
        "Injects when a turn minted a task id and ended with no status-set, session-start, dispatch, or ask naming it. Keyed on tool-call state, so it sees the SILENT stop.",
      failureClasses: ["lost-signal"],
      provenance: [hook("turn-end-unwalked-task-scan"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "turn-end-unescalated-incident-scan",
    {
      description:
        'Injects when the final message reports an incident and names the remediation as the principal\'s, with no ask carrying `severity: "incident"`.',
      failureClasses: ["lost-signal"],
      provenance: [hook("turn-end-unescalated-incident-scan"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "turn-end-stale-state-assertion-scan",
    {
      description:
        "Records a closing message that tells the principal an ask or task is awaiting them when the substrate says it is already terminal. Log-only.",
      failureClasses: ["lost-signal"],
      provenance: [hook("turn-end-stale-state-assertion-scan"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "knowledge-acquisition-detector",
    {
      description:
        "Records a turn that acquired durable, reusable knowledge without routing it to an artifact that outlives the task. Log-only.",
      failureClasses: ["unrecorded-learning"],
      provenance: [hook("knowledge-acquisition-detector"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "calibration-review-cadence-detector",
    {
      description:
        "Injects a warning naming calibration logs past their review threshold, so the deferred decision loop the recorders feed actually gets run.",
      failureClasses: ["blind-enforcement"],
      provenance: [hook("calibration-review-cadence-detector"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
      subject: "system",
      filenameNote:
        "Named `*-detector` but its declared effect is `additionalContext` (injector) — it injects, it does not record.",
    },
  ],

  // -------------------------------------------------------------------------
  // Standalone stratum (49) — `.claude/settings.json` hooks, no registry entry
  //
  // The 28 authored by mt#4198 sit in their own block at the end of this
  // section. They are the population mt#4129 admitted: registered in
  // `.claude/settings.json`, but absent from the fire log, so the pre-mt#4129
  // oracle could not see them at all. Their provenance is the source module
  // ALONE for all but three — `hook-files.mdc` and `hook-observers.mdc`
  // describe most of them under prose labels rather than by module name, so a
  // rule pointer would be a claim the grep does not support.
  // -------------------------------------------------------------------------
  [
    "block-git-gh-cli",
    {
      description:
        "Denies git and gh CLI invocations for which a purpose-built MCP tool exists, so operations go through the audited tool surface. Carves out the recommended escape hatches (`git stash`/`reset`/`restore`/`status`) inside a session.",
      failureClasses: ["wrong-workspace"],
      provenance: [hook("block-git-gh-cli"), HOOK_FILES_RULE],
      stratum: "standalone",
    },
  ],
  [
    "gate-walk-provenance",
    {
      description:
        'Records, at the merge seam, whether the bound task was ever gated at all — a `task.status_changed` row with `newStatus: "READY"`, which only `/plan-task`\'s `tasks.status.set` call produces. The existence half of the gate-(h) pair; `enumeration-scope-check` asks the scope question at `pr` and presupposes the gate was walked, whereas this presupposes nothing and so is the only one that fires on a task that skipped PLANNING (mem#416 enumerates four such paths). Keeps `skipped` strictly apart from `ungated`: emission began ~2026-06 and the emitter swallows its own failures, so a missing row is bounded evidence about the stream, not about the gate. Record-only — never denies, never injects.',
      failureClasses: ["unreviewed-merge"],
      provenance: [hook("gate-walk-provenance"), HOOK_OBSERVERS_RULE],
      stratum: "standalone",
    },
  ],
  [
    "coverage-claim-path-detector",
    {
      description:
        "Records, at write time, a comment that CLAIMS coverage (or a convention, or a precedent) at a path which does not resolve — the class three tasks fixed one instance at a time (mt#4202, mt#3994, mt#4413). The cost is not the broken artifact: a confident pointer stops the next reader from looking. Two conjuncts, each removing a measured false-positive class and neither redundant — comment-scoping (removes fixture paths in test string literals) and a governing claim phrase within 160 chars (removes the illustrative names that live in comments, which is three of five sampled). The path pattern's leading lookbehind removes the largest class: `transcripts/` contains `scripts/`. Resolves against the CITING file's package root before the repo root, so a service-local `scripts/` is not a manufactured miss. Deliberately does NOT elide inline code spans, unlike ADR-024 Rung 1's prose-oriented prefilter: in a source comment a backticked path is the normal way to cite a real one, and one of the two known true positives is backticked. Measured corpus-wide: 22 fires, 21 real (95.5%), against ~1.8% for the naive path-existence form. Record-only — never denies, never injects.",
      failureClasses: ["unfounded-claim"],
      provenance: [hook("coverage-claim-path-detector"), HOOK_OBSERVERS_RULE],
      stratum: "standalone",
    },
  ],
  [
    "block-out-of-band-merge",
    {
      description:
        "Denies a PR merge when the PR body documents a coupled out-of-band coordination step that may not have been completed.",
      failureClasses: ["unreviewed-merge"],
      provenance: [hook("block-out-of-band-merge"), HOOK_FILES_RULE],
      stratum: "standalone",
    },
  ],
  [
    "block-subagent-bypass-merge",
    {
      description:
        "Denies every raw `gh api PUT /repos/.../pulls/.../merge` invocation, forcing the bypass through the audited in-band path that records a reason.",
      failureClasses: ["unreviewed-merge"],
      provenance: [hook("block-subagent-bypass-merge"), HOOK_FILES_RULE],
      stratum: "standalone",
    },
  ],
  [
    "block-subagent-merge-without-grant",
    {
      description:
        "Denies `session_pr_merge` from a subagent unless a valid, unexpired capability grant covers the task. Default-deny: a missing store or no match is the guard working.",
      failureClasses: ["unreviewed-merge"],
      provenance: [hook("block-subagent-merge-without-grant"), HOOK_FILES_RULE],
      stratum: "standalone",
    },
  ],
  [
    "block-nested-fork-dispatch",
    {
      description:
        'Denies an UNDECLARED nested `fork` dispatch — a subagent calling the Agent tool with `subagent_type: "fork"` while no live dispatch-intent declaration covers its session. A top-level fork from the main agent is unaffected.',
      failureClasses: ["wrong-workspace"],
      provenance: [hook("block-nested-fork-dispatch"), HOOK_FILES_RULE],
      stratum: "standalone",
    },
  ],
  [
    "check-branch-fresh",
    {
      description:
        "Blocks a commit or PR whose diff OVERLAPS commits that landed on main since the branch was cut. Ahead-count alone no longer blocks; a failed overlap probe fails closed.",
      failureClasses: ["broken-main"],
      provenance: [hook("check-branch-fresh"), HOOK_FILES_RULE],
      stratum: "standalone",
    },
  ],
  [
    "check-generated-file-edit",
    {
      description:
        "Blocks edits to generated files, identified by their banner markers, so a change lands in the source that produces them rather than in the output.",
      failureClasses: ["broken-main"],
      provenance: [hook("check-generated-file-edit"), HOOK_FILES_RULE],
      stratum: "standalone",
    },
  ],
  [
    "check-task-spec-read",
    {
      description:
        "Blocks advancing a task to READY, binding a session to it, or one-call-dispatching an existing task when that task's spec was never surfaced in-session — the task-hijack case. On `asks_create` / `asks_edit` the same check ADVISES rather than blocks: an ask recommends a task to the principal, and a status field says where a task sits in the lifecycle while only its body says whether it is still worth doing.",
      failureClasses: ["unfounded-claim", "duplicate-work"],
      provenance: [hook("check-task-spec-read"), HOOK_FILES_RULE],
      stratum: "standalone",
    },
  ],
  [
    "dispatch-intent-write-gate",
    {
      description:
        "Denies session-mutating and PR-mutating tool calls from a subagent whose dispatched session carries a live `read-only` dispatch-intent declaration, regardless of which agent id makes the call. Contains a fork's WRITES; it cannot stop a fork from thinking like an implementer.",
      failureClasses: ["wrong-workspace"],
      provenance: [hook("dispatch-intent-write-gate"), HOOK_FILES_RULE],
      stratum: "standalone",
    },
  ],
  [
    "require-session-for-main-workspace-edits",
    {
      description:
        "Blocks Edit/Write/NotebookEdit on main-workspace files, so code changes happen in an isolated session workspace.",
      failureClasses: ["wrong-workspace"],
      provenance: [hook("require-session-for-main-workspace-edits"), HOOK_FILES_RULE],
      stratum: "standalone",
    },
  ],
  [
    "tasks-status-set-guard",
    {
      description:
        "Validates a `tasks_status_set` transition against the canonical task state machine, denying transitions the machine does not permit.",
      failureClasses: ["corrupt-record"],
      provenance: [hook("tasks-status-set-guard"), HOOK_FILES_RULE],
      stratum: "standalone",
    },
  ],
  [
    "warn-main-workspace-mutation",
    {
      description:
        "After every `Bash` call, reads the MAIN workspace's `git status` and injects an advisory naming tracked files that became modified DURING that call — the mutation style is irrelevant, because it observes git STATE rather than the command string. That is the point: the recurrence it was built for used `sed -i`, `cat >>` and a `python3` heredoc, none of which any destructive-verb list contains, and a heredoc that writes is not statically distinguishable from one that prints. The channel is uncovered because `require-session-for-main-workspace-edits` matches only Edit/Write/NotebookEdit while the harness's auto mode routes file changes to Bash. Fires at most once per file: the reported set is a diff against the last observation, so the tree's pre-existing modifications never flag. Untracked files are exempt — legitimate main-workspace scratch writes exist. Advisory and log-only; a deliberate main-workspace edit is the residual false-positive class and the advisory text says so.",
      failureClasses: ["wrong-workspace"],
      provenance: [hook("warn-main-workspace-mutation"), HOOK_OBSERVERS_RULE],
      stratum: "standalone",
    },
  ],
  [
    "warn-peer-task-activity",
    {
      description:
        "Reads the TASK EVENT LEDGER on `tasks_status_set` / `tasks_spec_patch` and injects an advisory naming any `session.started` (minus the caller's own) or recent `task.status_changed` — the one peer-presence signal keyed to the task rather than to an actor, so it does not inherit the attribution defect every probe in `user-preferences.mdc §Probe before claiming a shared resource` reads through. Never denies: prevention is a principal-owned question (substrate RFC Open question 4).",
      failureClasses: ["duplicate-work"],
      provenance: [hook("warn-peer-task-activity"), HOOK_OBSERVERS_RULE],
      stratum: "standalone",
    },
  ],
  [
    "warn-stale-forward-reference",
    {
      description:
        "On a `tasks_status_set` transition to DONE, scans the ADR corpus and `.minsky/rules` for paragraphs that describe THIS task's deliverable as still-pending — a forward-looking marker plus either the task id or two distinct tokens from the task's title — and injects them as reconciliation candidates with file, line and excerpt. The title-token path exists because the originating instance (ADR-006's \"upgrade path if that bites\", left stale by mt#3900) names no task id at all, so an id-only index would have missed exactly the class that matters. Advisory and log-only: the heuristic half's false-positive rate is unmeasured.",
      failureClasses: ["stale-context"],
      provenance: [hook("warn-stale-forward-reference"), HOOK_OBSERVERS_RULE],
      stratum: "standalone",
    },
  ],
  [
    "validate-task-spec",
    {
      description:
        "Denies `tasks_create` when the spec is missing the sections a task spec is required to carry.",
      failureClasses: ["corrupt-record"],
      provenance: [hook("validate-task-spec"), HOOK_FILES_RULE],
      stratum: "standalone",
    },
  ],
  [
    "require-review-before-merge",
    {
      description:
        "Denies a merge without a passing reviewer-bot review on the current HEAD. The REQUEST_CHANGES override is an operator-approved grant, not an env skip.",
      failureClasses: ["unreviewed-merge"],
      provenance: [hook("require-review-before-merge"), HOOK_FILES_RULE],
      stratum: "standalone",
    },
  ],
  [
    "require-checks-on-bypass-merge",
    {
      description: "Denies a bypass merge whose required status checks have not passed.",
      failureClasses: ["unreviewed-merge"],
      provenance: [hook("require-checks-on-bypass-merge"), HOOK_FILES_RULE],
      stratum: "standalone",
    },
  ],
  [
    "require-execution-evidence-before-merge",
    {
      description:
        "Denies a merge of a PR adding new test or script files without an `Execution evidence:` block. Four log-only calibration surfaces ride along on the same trigger: per-AT coverage, per-criterion coverage, test-first negative control, and render-path evidence.",
      failureClasses: ["unreviewed-merge", "unfounded-claim"],
      provenance: [hook("require-execution-evidence-before-merge"), HOOK_FILES_RULE],
      stratum: "standalone",
    },
  ],
  [
    "require-deploy-verification-before-merge",
    {
      description:
        "Denies a merge of a deploy-surface PR whose body carries no `Deploy verification:` commitment, and covers the tray usability-claim case.",
      failureClasses: ["unreviewed-merge"],
      provenance: [hook("require-deploy-verification-before-merge"), HOOK_FILES_RULE],
      stratum: "standalone",
    },
  ],
  [
    "require-growth-justification-before-merge",
    {
      description:
        "Denies a merge that grows the always-loaded rule corpus without a justification, or that pushes a single rule past its size ceiling.",
      failureClasses: ["unreviewed-merge", "lost-signal"],
      provenance: [hook("require-growth-justification-before-merge"), HOOK_FILES_RULE],
      stratum: "standalone",
    },
  ],
  [
    "bare-prohibition",
    {
      description:
        "Records a dispatch prompt telling a subagent NOT to do something without stating the basis, which strips the recipient of standing to correct a wrong premise. A missing licence-to-falsify no longer fires on its own.",
      failureClasses: ["lost-signal", "unfounded-claim"],
      provenance: [hook("warn-bare-prohibition-dispatch"), HOOK_OBSERVERS_RULE],
      stratum: "standalone",
      filenameNote:
        "The fire-log key is `bare-prohibition`; the module is `warn-bare-prohibition-dispatch.ts`. Name and file diverge, so a filename-derived lookup misses it.",
    },
  ],
  [
    "standalone-duplicate-matcher",
    {
      description:
        "The advisory standalone-creation duplicate probe: warns when a task being created resembles one that already exists. Split out of the parallel-work guard; embedding-based, and provably unable to discriminate at the distances real duplicates sit at — which is why the deny-tier sibling is a presence check instead.",
      failureClasses: ["duplicate-work"],
      provenance: [hook("parallel-work-guard-standalone"), HOOK_FILES_RULE],
      stratum: "standalone",
      note: "Live in the fire log (87 records) but ABSENT from `known-guard-names.ts`'s `STANDALONE_GUARD_NAMES` snapshot until mt#4008 added it — so `scripts/audit-fire-log.ts` was reporting a legitimate enforcement point as an actionable unknown, exactly the false-positive failure mode that module's staleness note warns about.",
    },
  ],
  [
    "rationalization-review",
    {
      description:
        "Declared as a standalone enforcement point and present in the fire log, but no source module for it exists in this repo — so what it does cannot be stated from source.",
      failureClasses: ["blind-enforcement"],
      provenance: [KNOWN_NAMES],
      provenanceStatus: "declaration-only",
      stratum: "standalone",
      note: "No source module exists. UNVERIFIED — description deliberately withheld rather than inferred. `rationalization-review` appears only in `known-guard-names.ts`'s STANDALONE_GUARD_NAMES and in one fire-log record; a repo-wide grep finds no implementing module. Either it is a retired name that belongs in RETIRED_GUARD_NAMES, or its module is named something this search did not reach. Resolve before the catalog renders it as a live interceptor.",
    },
  ],

  // -------------------------------------------------------------------------
  // Pre-commit stratum (24) — husky steps; bind ANY committer, not just agents
  // -------------------------------------------------------------------------
  [
    "hook-permission-check",
    {
      description:
        "Verifies every generated hook file is executable, since a hook without the execute bit silently never runs.",
      failureClasses: ["broken-main", "blind-enforcement"],
      provenance: [PRECOMMIT, "src/hooks/hook-permission-check.test.ts"],
      stratum: "precommit",
    },
  ],
  [
    "code-formatting",
    {
      description:
        "Runs the formatter over staged files and re-stages the result — auto-fix-and-restage, not detect-and-block.",
      failureClasses: ["broken-main"],
      provenance: [PRECOMMIT],
      stratum: "precommit",
    },
  ],
  [
    "completion-manifest-regen",
    {
      description:
        "Regenerates the shell-completion manifest and re-stages it. Auto-fixes rather than blocking, because the manifest is a mechanically-derived artifact with zero editorial content.",
      failureClasses: ["broken-main"],
      provenance: [PRECOMMIT, "src/hooks/completion-manifest-regen.test.ts"],
      stratum: "precommit",
    },
  ],
  [
    "variable-naming-check",
    {
      description:
        "Blocks a commit carrying the variable-naming mistakes this repo has hit before.",
      failureClasses: ["broken-main"],
      provenance: [PRECOMMIT],
      stratum: "precommit",
    },
  ],
  [
    "sql-capability-message-check",
    {
      description:
        "Blocks a commit whose persistence-gated error says only that the database is unavailable, without naming which of the two opposite causes it is — never configured, or configured and failed at boot (ADR-035 rule 3). The check itself predates this registration by a long way and had no caller at all until mt#4398, so it sat exiting non-zero against three real sites that nothing surfaced.",
      failureClasses: ["broken-main"],
      provenance: [PRECOMMIT, "scripts/check-sql-capability-messages.ts"],
      stratum: "precommit",
    },
  ],
  [
    "node-shim-check",
    {
      description:
        "Blocks a commit that adds a Node shim (a node shebang, npm run, npx) where the project's Bun-native path is required. Reads only the lines a commit adds, against both parents in a merge, so a line main already carries does not block a merge of main; a line whose subject is the command itself carries a 'node-shim-allow: <reason>' marker.",
      failureClasses: ["broken-main"],
      provenance: [PRECOMMIT, "src/hooks/node-shim-detector.ts"],
      stratum: "precommit",
    },
  ],
  [
    "nul-byte-check",
    {
      description:
        "Blocks a commit whose staged content contains NUL bytes, which corrupt the file for every downstream text tool.",
      failureClasses: ["broken-main"],
      provenance: [PRECOMMIT, "src/hooks/nul-byte-detector.ts"],
      stratum: "precommit",
    },
  ],
  [
    "conflict-marker-check",
    {
      description:
        "Blocks a commit whose staged content carries git conflict markers. Unlike several siblings it does not skip `src/generated/**`, which is where a failed stash pop's corruption went unnoticed until an unrelated test failed to parse the file.",
      failureClasses: ["broken-main"],
      provenance: [PRECOMMIT, "src/hooks/conflict-marker-detector.ts"],
      stratum: "precommit",
    },
  ],
  [
    "dockerfile-workspace-copy-regen",
    {
      description:
        "Keeps the Dockerfile's workspace COPY directives in sync with the actual workspace layout, so the image does not silently omit a package.",
      failureClasses: ["broken-main"],
      provenance: [PRECOMMIT, "src/hooks/workspace-copy-detector.ts"],
      stratum: "precommit",
    },
  ],
  [
    "dockerfile-bun-build-regen",
    {
      description:
        "Keeps the Dockerfile's bun-build invocation in sync with the build configuration.",
      failureClasses: ["broken-main"],
      provenance: [PRECOMMIT, "src/hooks/dockerfile-bun-build-detector.ts"],
      stratum: "precommit",
    },
  ],
  [
    "bun-build-sync-check",
    {
      description:
        "Blocks a commit where the bun-build configuration and its generated consumers have diverged.",
      failureClasses: ["broken-main"],
      provenance: [PRECOMMIT, "src/hooks/bun-build-sync-regen.ts"],
      stratum: "precommit",
    },
  ],
  [
    "claude-hooks-compile-regen",
    {
      description:
        "Recompiles `.claude/hooks/*` (and `.codex/hooks/*`, when the repo has a `.codex/` directory) from their `.minsky/hooks/*` sources and re-stages only the files the compile wrote, so the hooks that actually run are never older than the sources under review. The Codex copy is scripts only: nothing registers it with Codex yet.",
      failureClasses: ["broken-main", "blind-enforcement"],
      provenance: [PRECOMMIT, "src/hooks/claude-hooks-compile-regen.ts"],
      stratum: "precommit",
    },
  ],
  [
    "interceptor-catalog-regen",
    {
      description:
        "Regenerates the interceptor catalog the `/interceptors` route reads and re-stages it, so the corpus's own read surface never describes an older set of interceptors than the one being committed. Auto-fixes rather than blocking, because the catalog is mechanically derived from the authored data with zero editorial content.",
      failureClasses: ["broken-main", "blind-enforcement"],
      provenance: [PRECOMMIT, "src/hooks/interceptor-catalog-regen.ts"],
      stratum: "precommit",
    },
  ],
  [
    "type-check",
    {
      description:
        "Blocks a commit that does not typecheck. Checks the root and Cockpit web projects, and `scripts`, the hook trees or a package when the commit stages a file of theirs. A change elsewhere that breaks one of those, and `services/`, `infra` and `deploy`, are left to CI.",
      failureClasses: ["broken-main"],
      provenance: [PRECOMMIT],
      stratum: "precommit",
    },
  ],
  [
    "eslint-validation",
    {
      description:
        "Blocks a commit with lint errors or warnings — the repo runs a zero-tolerance warning gate.",
      failureClasses: ["broken-main"],
      provenance: [PRECOMMIT],
      stratum: "precommit",
    },
  ],
  [
    "secret-scanning",
    {
      description: "Blocks a commit whose staged content matches a known credential shape.",
      failureClasses: ["secret-exposure"],
      provenance: [PRECOMMIT],
      stratum: "precommit",
    },
  ],
  [
    "eslint-rule-tests",
    {
      description:
        "Runs the custom ESLint rules' own test suite, so a change to an architectural rule cannot land without its tests passing.",
      failureClasses: ["broken-main"],
      provenance: [PRECOMMIT],
      stratum: "precommit",
    },
  ],
  [
    "migration-journal-check",
    {
      description:
        "Blocks a commit whose migration journal disagrees with the migration files on disk.",
      failureClasses: ["corrupt-record"],
      provenance: [PRECOMMIT, "src/hooks/migration-journal-check.ts"],
      stratum: "precommit",
    },
  ],
  [
    "immutable-migration-check",
    {
      description:
        "Blocks edits to a migration that has already been applied — the change would silently diverge from what ran against every existing database.",
      failureClasses: ["corrupt-record"],
      provenance: [PRECOMMIT, "src/hooks/immutable-migration-detector.ts"],
      stratum: "precommit",
    },
  ],
  [
    "migration-collision-check",
    {
      description:
        "Blocks two migrations claiming the same sequence number, which two branches produce independently and neither notices.",
      failureClasses: ["corrupt-record", "duplicate-work"],
      provenance: [PRECOMMIT, "src/hooks/migration-collision-detector.ts"],
      stratum: "precommit",
    },
  ],
  [
    "migration-guard-check",
    {
      description: "Blocks a migration whose shape violates the repo's migration-safety rules.",
      failureClasses: ["corrupt-record"],
      provenance: [PRECOMMIT, "src/hooks/migration-guard-detector.ts"],
      stratum: "precommit",
    },
  ],
  [
    "duplicate-generated-content-check",
    {
      description:
        "Blocks a commit where a generated artifact contains duplicated content — the signature of a generator run twice or a merge that concatenated two outputs.",
      failureClasses: ["broken-main"],
      provenance: [PRECOMMIT, "src/hooks/duplicate-generated-content-detector.ts"],
      stratum: "precommit",
    },
  ],
  [
    "adr-numbering-collision-check",
    {
      description:
        "Blocks two ADRs claiming the same number, which parallel branches produce independently.",
      failureClasses: ["corrupt-record", "duplicate-work"],
      provenance: [PRECOMMIT, "src/hooks/adr-numbering-collision-detector.ts"],
      stratum: "precommit",
    },
  ],
  [
    "doc-task-id-check",
    {
      description:
        "Blocks a commit that adds a task-ID citation to a README, DEPLOY.md or docs/ file, which should describe current behavior rather than point at the task that produced it.",
      failureClasses: ["corrupt-record"],
      provenance: [PRECOMMIT, "src/hooks/doc-task-id-detector.ts"],
      stratum: "precommit",
    },
  ],
  [
    "deploy-domain-check",
    {
      description:
        "Verifies every domain asserted as a deployment target in deploy or site config is one we actually control, per the verified allowlist in `infra/controlled-domains.json`.",
      failureClasses: ["broken-main"],
      provenance: [PRECOMMIT, "src/hooks/deploy-domain-detector.ts"],
      stratum: "precommit",
    },
  ],
  [
    "fast-related-tests",
    {
      description:
        "Runs the tests related to the staged files, so a commit that breaks its own neighbourhood is caught before push.",
      failureClasses: ["broken-main"],
      provenance: [PRECOMMIT, "src/hooks/related-tests-check.ts"],
      stratum: "precommit",
    },
  ],
  [
    "compile-check",
    {
      description:
        "Blocks a commit where any compile target's generated output is out of sync with its source — including a `.minsky/rules/*.mdc` edit whose CLAUDE.md / AGENTS.md / .claude/rules outputs did not follow, the gap the retired `rules-compile-check` step guarded until mt#3058 moved those targets here (mt#2993 deleted its no-op remainder). Skipped when the commit stages no source, no output and no compiler code.",
      failureClasses: ["broken-main"],
      provenance: [
        PRECOMMIT,
        "src/hooks/compile-check-targets.test.ts",
        "src/hooks/compile-check.test.ts",
        "src/hooks/compile-check-scope.test.ts",
      ],
      stratum: "precommit",
    },
  ],

  // -------------------------------------------------------------------------
  // Retired stratum (2) — no longer exist in source; their records are history
  // -------------------------------------------------------------------------
  [
    "policy-coverage",
    {
      description:
        "Retired PreToolUse detector (Surface 1 of the System 3* detector) that ran before every Edit/Write and decided whether existing policy prose already authorized a preference-bound choice — a new file, dependency, config default, user-facing string, or top-level export.",
      failureClasses: ["lost-signal"],
      provenance: [KNOWN_NAMES],
      provenanceStatus: "declaration-only",
      stratum: "retired",
      note: "Retired 2026-08-16 by mt#4197 (ask#8752). Ran log-only for its entire life and blocked nothing; measured over its 1,760-record log it classified 97.7% of actions 'covered' on incidental keyword matches, and its target problem was postulated from LLM training dynamics rather than observed (mt#1035 cites zero incidents). No source module exists — the oracle's declaration is the only honest pointer. The fire log is append-only history, so its 12,135 records persist under this name permanently.",
    },
  ],
  [
    "unit-tests",
    {
      description:
        "Retired pre-commit step that ran the unit suite on every commit; superseded by `fast-related-tests`, which scopes the run to the staged files.",
      failureClasses: ["broken-main"],
      provenance: [KNOWN_NAMES],
      provenanceStatus: "declaration-only",
      stratum: "retired",
      note: "Last seen 2026-07-20. No source module exists — a retired step's implementation is gone by definition, so the oracle's declaration is the only honest pointer. The fire log is append-only history, so its records persist under this name permanently.",
    },
  ],
  [
    "migration-guard-and-duplicate-content-check",
    {
      description:
        "Retired pre-commit step that combined the migration-safety and duplicate-generated-content checks; split into `migration-guard-check` and `duplicate-generated-content-check`.",
      failureClasses: ["corrupt-record", "broken-main"],
      provenance: [KNOWN_NAMES],
      provenanceStatus: "declaration-only",
      stratum: "retired",
      note: "Last seen 2026-07-29. No source module exists — the step was split into its two successors, so the oracle's declaration is the only honest pointer.",
    },
  ],
  [
    "rules-compile-check",
    {
      description:
        "Retired pre-commit step (Step 9) that ran the legacy `rules compile --check` over CLAUDE.md / AGENTS.md / .claude/rules; those targets moved to `compile-check` at the mt#3058 cutover, which left this a no-op, and mt#2993 deleted the remainder.",
      failureClasses: ["broken-main"],
      provenance: [KNOWN_NAMES],
      provenanceStatus: "declaration-only",
      stratum: "retired",
      note: "Last seen 2026-09-11. Every record after the 2026-07-23 cutover is the no-op shell's unconditional success. No source module exists — the oracle's declaration is the only honest pointer; the fire log is append-only history, so its records persist under this name permanently.",
    },
  ],

  // -------------------------------------------------------------------------
  // Fixture stratum (5) — NOT interceptors; records from a contained incident
  // -------------------------------------------------------------------------
  ...(
    [
      ["first-guard", "a two-guard ordering scenario"],
      ["second-guard", "a two-guard ordering scenario"],
      ["overridden-guard", "an override-path scenario"],
      ["denier", "a deny-path scenario"],
      ["mt3612-live-rewrite", "a prompt-rewrite scenario"],
    ] as const
  ).map(([name, scenario]): [string, InterceptorDescription] => [
    name,
    {
      description: `Not an interceptor. A synthetic name from ${scenario} in a hand-rolled live-verification harness that wrote into the REAL fire log; it corresponds to no enforcement point in this repo.`,
      failureClasses: ["blind-enforcement"],
      provenance: [KNOWN_NAMES],
      provenanceStatus: "declaration-only",
      stratum: "fixture",
      note: "No source module exists — a fixture name corresponds to no enforcement point, so the oracle's declaration is the only honest pointer. mt#3756 incident, 2026-08-03. The contained replacement is `scripts/run-dispatcher-scenario.ts`, which runs the real dispatcher against synthetic registrations inside an isolated state dir. These records skew override counts and deny-rate distributions until they are purged.",
    },
  ]),

  // The settings-registered cohort, authored in mt#4198 and held in a sibling
  // module so this file stays under the `max-lines` ceiling. Spread here so
  // there is still ONE map: every consumer keeps a single lookup.
  ...SETTINGS_REGISTERED_DESCRIPTIONS,
  ...TURN_END_DESCRIPTIONS,
  ...PROMPT_INJECTION_DESCRIPTIONS,
  ...COMMAND_STRING_DESCRIPTIONS,
  ...PRECOMMIT_EXTRA_DESCRIPTIONS,
]);

// ---------------------------------------------------------------------------
// Read side — the join that produces a catalog entry (SC3)
// ---------------------------------------------------------------------------

/**
 * The registry metadata a catalog entry needs, passed IN rather than imported
 * so this module stays a dependency-free leaf (`known-guard-names.ts`'s
 * convention). Build it from `GUARD_REGISTRY` at the call site.
 */
export interface RegistryFacts {
  readonly tuningOwnership?: string | undefined;
  readonly hasAttentionCost: boolean;
  readonly hasCanary: boolean;
}

export interface ResolveCatalogInput {
  /** `guardName` -> facts, for names that HAVE a `GuardRegistration`. */
  readonly registryFacts: ReadonlyMap<string, RegistryFacts>;
  /**
   * Guards whose canary is declared OUTSIDE `GUARD_REGISTRY` (mt#5072).
   *
   * A canary has two declaration surfaces. A registry-declared guard carries
   * `canary` on its `GuardRegistration`; a STANDALONE guard has no registration
   * at all and declares its canary in `STANDALONE_GUARD_CANARIES`
   * (`scripts/lib/standalone-guard-canaries.ts`). `registryFacts` can only ever
   * describe the first, so before this existed `hasCanary` was false for every
   * standalone guard BY CONSTRUCTION — the catalog reported a `canary` gap for
   * 12 guards with working, passing canaries.
   *
   * Passed as DATA rather than imported, deliberately: `.minsky/hooks/**` must
   * not import `scripts/**` (mt#4010 §Data-access decision), so the builder —
   * which already lives in `scripts/` — reads the module and hands the names in,
   * exactly as it does for `registryFacts`.
   *
   * Optional so every existing caller and test keeps compiling; absent means
   * "no standalone canaries known", which is the pre-mt#5072 behaviour.
   */
  readonly standaloneCanaryNames?: ReadonlySet<string>;
  /**
   * Authored canary rulings for entities that have no canary (mt#5079).
   *
   * Passed as DATA for the same reason as `standaloneCanaryNames` above: the
   * records live in `.minsky/hooks/canary-dispositions.ts`, and this module is
   * a dependency-free leaf that may not import it. The builder in `scripts/`
   * reads both and hands them in.
   *
   * Optional so every existing caller and test keeps compiling; absent means
   * "no rulings known", which resolves every gapped entity to `null` — the
   * pre-mt#5079 behaviour.
   */
  readonly canaryDispositions?: CanaryDispositionInput;
}

/** The per-registry-field metadata a catalog entry can be missing. */
export type CoverageGap = "tuningOwnership" | "attentionCost" | "canary";

/**
 * The three verdicts an entity's canary coverage can carry (mt#5079, mt#4606 SC2).
 *
 * `canary-declared` is DERIVED, never authored — see {@link resolveCanaryDisposition}.
 * The other two are recorded in `.minsky/hooks/canary-dispositions.ts`.
 */
export type CanaryDispositionKind = "canary-declared" | "canary-infeasible" | "canary-pending";

/**
 * An entity ruled out of canary coverage — the reason is REQUIRED.
 *
 * `owner?: never` is deliberate: an infeasible ruling has nothing to own, and
 * setting one would read as pending work that nobody is actually tracking.
 */
export interface CanaryInfeasibleRecord {
  readonly disposition: "canary-infeasible";
  /** Why a synthetic invocation cannot exercise this entity. */
  readonly reason: string;
  readonly owner?: never;
}

/** An entity that should have a canary and does not — the owner is REQUIRED. */
export interface CanaryPendingRecord {
  readonly disposition: "canary-pending";
  /** The task that owns declaring the canary. */
  readonly owner: string;
  /** Optional note on what the declaration needs, or why it is not trivial. */
  readonly reason?: string;
}

/**
 * An AUTHORED ruling about an entity with no canary.
 *
 * A DISCRIMINATED UNION rather than one interface with two optional fields
 * (PR #3712 R1). The obligations differ by verdict — infeasible carries WHY,
 * pending carries WHO — and with both optional the compiler accepted a ruling
 * that carried neither, leaving the contract enforced only by a test. Making
 * the type carry it moves the failure from a suite run to the edit.
 *
 * `canary-declared` is absent from the union by construction: that value is
 * computed from an actual declaration, and allowing it to be authored would
 * create a second source of truth that goes stale the moment a canary is
 * removed.
 */
export type CanaryDispositionRecord = CanaryInfeasibleRecord | CanaryPendingRecord;

/** A ruling as it appears on a catalog entry, carrying where it came from. */
export interface ResolvedCanaryDisposition {
  readonly disposition: CanaryDispositionKind;
  readonly reason?: string;
  readonly owner?: string;
  /**
   * `"derived"` — computed from a real canary declaration.
   * `"entity"` — this entity's own authored ruling.
   * `"stratum"` — inherited from its stratum's ruling (mt#4606 SC4).
   */
  readonly source: "derived" | "entity" | "stratum";
}

/** The authored disposition data, passed in as DATA — see `canary-dispositions.ts`. */
export interface CanaryDispositionInput {
  readonly byGuard: ReadonlyMap<string, CanaryDispositionRecord>;
  readonly byStratum: ReadonlyMap<Stratum, CanaryDispositionRecord>;
}

/**
 * Rule on one entity's canary coverage.
 *
 * Exported and pure so the precedence order is testable without building a
 * catalog: a canary in hand beats every authored ruling, an entity's own ruling
 * beats its stratum's, and `null` — the census-gate failure — means nobody has
 * ruled at all.
 */
export function resolveCanaryDisposition(
  guardName: string,
  stratum: Stratum | null,
  hasCanary: boolean,
  dispositions: CanaryDispositionInput | undefined
): ResolvedCanaryDisposition | null {
  if (hasCanary) return { disposition: "canary-declared", source: "derived" };

  const own = dispositions?.byGuard.get(guardName);
  if (own !== undefined) return withSource(own, "entity");

  const byStratum = stratum === null ? undefined : dispositions?.byStratum.get(stratum);
  if (byStratum !== undefined) return withSource(byStratum, "stratum");

  return null;
}

/**
 * Widen an authored record into a resolved one.
 *
 * Spreads conditionally rather than `{ ...record, source }` so an absent
 * `reason`/`owner` stays absent instead of becoming an explicit `undefined`
 * property — the difference matters to `exactOptionalPropertyTypes` and to the
 * generated JSON, where an explicit `undefined` would serialize as a missing
 * key on some paths and a `null` on others.
 */
function withSource(
  record: CanaryDispositionRecord,
  source: "entity" | "stratum"
): ResolvedCanaryDisposition {
  return {
    disposition: record.disposition,
    ...(record.reason === undefined ? {} : { reason: record.reason }),
    ...(record.disposition === "canary-pending" ? { owner: record.owner } : {}),
    source,
  };
}

export interface CatalogEntry {
  readonly guardName: string;
  /** Null exactly when `undescribed` is true. */
  readonly description: string | null;
  readonly failureClasses: readonly FailureClass[];
  readonly provenance: readonly string[];
  readonly stratum: Stratum | null;
  readonly subject: "trajectory" | "system";
  readonly filenameNote?: string | undefined;
  readonly note?: string | undefined;
  /**
   * `"implementation"` when `provenance[0]` points at the module implementing
   * the described behavior; `"declaration-only"` when no such module exists and
   * the pointer is a declaration site (see {@link InterceptorDescription}).
   * `"none"` for an undescribed name, which has no provenance at all.
   */
  readonly provenanceStatus: "implementation" | "declaration-only" | "none";
  /**
   * Registry metadata this entity does not have, ALWAYS enumerated rather than
   * defaulted (SC3). For an entity with no `GuardRegistration` at all this is
   * every field, and `registered` is false.
   */
  readonly coverageGaps: readonly CoverageGap[];
  /**
   * The recorded verdict on this entity's canary coverage (mt#5079, mt#4606 SC2).
   *
   * `null` means NOBODY HAS RULED — the state mt#4606 exists to eliminate, and
   * the one the census test fails on. It is distinct from `canary-infeasible`,
   * which is a ruling that happens to close the gap permanently.
   */
  readonly canaryDisposition: ResolvedCanaryDisposition | null;
  readonly registered: boolean;
  /** True when no authored description exists — the explicit AT2 marker. */
  readonly undescribed: boolean;
}

const ALL_GAPS: readonly CoverageGap[] = ["tuningOwnership", "attentionCost", "canary"];

/**
 * Resolve one `guardName` into a catalog entry.
 *
 * NEVER returns undefined. An unknown name yields `undescribed: true` with a
 * null description and every coverage gap enumerated, so a name that appears in
 * the fire log and nowhere else is rendered as a gap rather than dropped.
 */
export function resolveCatalogEntry(guardName: string, input: ResolveCatalogInput): CatalogEntry {
  const described = INTERCEPTOR_DESCRIPTIONS.get(guardName);
  const facts = input.registryFacts.get(guardName);

  // mt#5072: a canary counts from EITHER declaration surface. Registry-declared
  // guards carry it on `GuardRegistration`; standalone guards have no
  // registration and declare it in `STANDALONE_GUARD_CANARIES`.
  //
  // Note this deliberately does NOT inject standalone guards into
  // `registryFacts`. That would clear the canary gap and ALSO flip `registered`
  // to true below, which is false for a guard with no `GuardRegistration` — a
  // silent corruption of a different axis, since nothing compares that field.
  const hasStandaloneCanary = input.standaloneCanaryNames?.has(guardName) ?? false;

  const coverageGaps: CoverageGap[] = facts
    ? [
        ...(facts.tuningOwnership ? [] : (["tuningOwnership"] as const)),
        ...(facts.hasAttentionCost ? [] : (["attentionCost"] as const)),
        ...(facts.hasCanary || hasStandaloneCanary ? [] : (["canary"] as const)),
      ]
    : // Unregistered: every registry field is genuinely missing, EXCEPT that a
      // standalone canary is real coverage even with no registration at all.
      // Filtered from `ALL_GAPS` rather than rebuilt, so gap ORDER stays stable
      // and a future gap kind is picked up here automatically.
      ALL_GAPS.filter((gap) => !(gap === "canary" && hasStandaloneCanary));

  const stratum = described?.stratum ?? null;

  // mt#5079: rule on the canary gap rather than merely reporting it. The
  // has-a-canary input is read back off `coverageGaps` instead of recomputing
  // `facts?.hasCanary || hasStandaloneCanary`, so the disposition can never
  // disagree with the gap it is about — one derivation, not two.
  const canaryDisposition = resolveCanaryDisposition(
    guardName,
    stratum,
    !coverageGaps.includes("canary"),
    input.canaryDispositions
  );

  return {
    guardName,
    description: described?.description ?? null,
    failureClasses: described?.failureClasses ?? [],
    provenance: described?.provenance ?? [],
    stratum,
    subject: described?.subject === "system" ? "system" : "trajectory",
    filenameNote: described?.filenameNote,
    note: described?.note,
    provenanceStatus:
      described === undefined ? "none" : (described.provenanceStatus ?? "implementation"),
    coverageGaps,
    canaryDisposition,
    registered: facts !== undefined,
    undescribed: described === undefined,
  };
}

/** Resolve a whole population. Order is preserved; nothing is filtered. */
export function resolveCatalog(
  guardNames: readonly string[],
  input: ResolveCatalogInput
): CatalogEntry[] {
  return guardNames.map((name) => resolveCatalogEntry(name, input));
}

/**
 * Every `<guardName> -> <path>` whose provenance pointer does not resolve (SC4 / AT3).
 *
 * Takes the existence predicate as a PARAMETER rather than calling `existsSync`
 * itself, so the decision is a pure function testable without touching a disk.
 * `scripts/audit-interceptor-descriptions.ts` supplies the real one; the test
 * suite supplies a fake. Empty result means every pointer resolves.
 */
export function findMissingProvenance(exists: (repoRelativePath: string) => boolean): string[] {
  const missing: string[] = [];
  for (const [guardName, desc] of INTERCEPTOR_DESCRIPTIONS) {
    for (const path of desc.provenance) {
      if (!exists(path)) missing.push(`${guardName} -> ${path}`);
    }
  }
  return missing;
}

/**
 * Failure classes in the `FailureClass` union that the ontology page's table
 * does not document (SC2). The page is the taxonomy's single home, so a class
 * present here and absent there is the start of a second vocabulary.
 */
export function findUndocumentedFailureClasses(ontologyPageBody: string): FailureClass[] {
  return (Object.keys(FAILURE_CLASSES) as FailureClass[]).filter(
    (fc) => !ontologyPageBody.includes(`**\`${fc}\`**`)
  );
}

/** Every entity carrying a given failure class — the filter the taxonomy exists for. */
export function interceptorsByFailureClass(failureClass: FailureClass): string[] {
  const names: string[] = [];
  for (const [name, desc] of INTERCEPTOR_DESCRIPTIONS) {
    if (desc.failureClasses.includes(failureClass)) names.push(name);
  }
  return names.sort();
}
