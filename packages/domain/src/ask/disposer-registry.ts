/**
 * Enrollment in population review, keyed on CONSEQUENCE rather than substrate (mt#5046).
 *
 * ## Why this exists beside the registries that already do this
 *
 * A mechanism in this repo gets a calibration log, a watermark, a review cadence and a
 * coverage-receipt gate because of WHERE IT LIVES. `CALIBRATION_LOG_REGISTRY` and
 * `scripts/check-coverage-receipts.ts` enroll from `GUARD_REGISTRY` /
 * `STANDALONE_GUARD_CANARIES` plus one hand-maintained map
 * (`NON_GUARD_CALIBRATION_PRODUCERS`, sole entry `ask-form-lint`). The shipped
 * evaluation-loop instrumentation — `.minsky/hooks/fire-log.ts`,
 * `src/hooks/pre-commit-fire-log.ts`, `.minsky/hooks/merge-gate-fire-log.ts` — enrolls
 * guards, pre-commit steps and merge gates. Every one of those populations is named by
 * SUBSTRATE.
 *
 * None of them enrolls a mechanism because **a false positive silently removes a human from
 * a decision.** The ask policy-router is a domain function, so it enrolled in nothing: it
 * closed operator-bound asks with `responder: "policy"` and a citation, irreversibly, with no
 * review of the distribution it produced. Measured 2026-09-10: **1,723 policy-closed
 * `authorization.approve` asks, 45 distinct citations, none containing grant vocabulary** —
 * and the population query that exposes it takes thirty seconds. Nobody ran it for two months
 * (mem#1378).
 *
 * The sharpest illustration is one line wide: `ask-form-lint` runs in `createAsk` immediately
 * before `policyFirstRoute`, on the same ask. Form-lint rejects loudly and is calibrated. The
 * router disposes silently and is not.
 *
 * ## Relationship to the accepted evaluation loop — EXTEND, not compete
 *
 * "RFC: The evaluation loop — auditing the regulators" (Accepted 2026-07-08) already holds the
 * governing positions: *"Enforcement needs a budget"* and *"Every enforcement point should
 * write a fire-log."* Its Phase 1 SHIPPED (mt#2597). This module does not restate that loop —
 * it supplies the enrollment path the loop was specified without, because the RFC's own corpus
 * is named by substrate too ("the highest-traffic PreToolUse guards and all pre-commit steps",
 * later "merge gates").
 *
 * **Why a sibling stream rather than reusing the fire-log**, stated mechanically rather than as
 * a preference: `FireLogDecision` is `"allow" | "warn" | "deny"` — a guard evaluating an action
 * and permitting or refusing it. A disposer's outcome is a terminal ask state plus a responder
 * and a citation. Forcing the second into the first would either drop the citation — the field
 * the whole 45-citation finding is about — or widen a union that an ESLint rule
 * (`require-guard-outcome-in-fire-log`) and a shipped DB table already constrain. What IS
 * reused is the RFC's review SHAPE: a population read on a cadence, ending in a disposition.
 *
 * ## The predicate, and why it is deliberately narrow
 *
 * A code path is a **disposer** if it can set a terminal `AskState` — `closed`, `cancelled` or
 * `expired` — on an ask whose routing target is, or would be, `operator`, with a responder that
 * is not `operator`.
 *
 * It is grep-decidable on purpose. mem#1378's own conclusion: *"Do not build a generic 'all
 * heuristics must be calibrated' rule — unenrollable, which is exactly why the disposer registry
 * uses a grep-decidable predicate instead."* A census can enforce a decidable predicate; it
 * cannot enforce a judgement.
 *
 * @see mem#1378 — the structural analysis this implements (its measurements are `verified-1b`;
 *   its design was `inferred` until this module)
 * @see docs/architecture/adr-008-attention-allocation-subsystem.md — the ask subsystem
 * @see mt#4926 — removed the machine-filed commit-authorization emission
 * @see mt#3715 — owns whether `authorization.approve` stays policy-eligible; this registry is
 *   indifferent to how it lands (if the kind is removed, the router remains a registered
 *   disposer with an empty population, which is the correct end state)
 */

import type { AskState } from "./types";

/**
 * The terminal states a disposer can write.
 *
 * Derived from {@link AskState} rather than restated, so a new terminal state added to the ask
 * state machine is a type error here instead of a silently unenrolled disposal class.
 */
export type DisposedState = Extract<AskState, "closed" | "cancelled" | "expired">;

/** Every terminal state, for the census to scan on. */
export const DISPOSED_STATES: readonly DisposedState[] = ["closed", "cancelled", "expired"];

/**
 * SQL predicate identifying a machine-filed commit-authorization ask.
 *
 * Load-bearing for every population query below: the policy-closed population is TWO phenomena,
 * and a query that does not separate them overstates one by ~170x and hides the other. Measured
 * 2026-09-10: 1,714 machine-filed against 10 agent-authored.
 *
 * Historical since mt#4926: `sessionCommit` filed one such ask per commit until then, and
 * files none now. The rows stay in the store, so every query over it still has to separate them.
 *
 * Keyed on `metadata.commitMessage` — the marker `sessionCommit` stamped on each of them,
 * designed for this purpose rather than a title heuristic. The first draft of this module keyed
 * on the `"Commit authorization:"` title prefix, which is precisely that heuristic. Verified
 * equivalent before switching: over all 1,724 policy-closed rows the two agree on 1,714 with
 * **zero disagreements** — so the change is a move to the designed marker, not a change of
 * population.
 */
export const MACHINE_FILED_SQL_PREDICATE = "metadata->>'commitMessage' is not null";

/**
 * Where a disposer's per-disposal record lands.
 *
 * `eventType: null` is a legal, DECLARED state — an enrolled disposer that emits nothing yet.
 * It requires `gap`, so an unemitted stream is a stated finding rather than an omission a
 * reader has to notice. This is the honest encoding of the measured situation: of the paths
 * below, only one emits at all.
 */
export interface DisposerEventStream {
  /** The `system_events.event_type` recording each disposal, or null when none is emitted. */
  readonly eventType: string | null;
  /** Required when `eventType` is null: what is missing, and what owns closing it. */
  readonly gap?: string;
}

/**
 * The query that renders this disposer's population for review.
 *
 * `separates` names the sub-populations the query MUST distinguish. It is not decoration: a
 * disposer whose population mixes machine-filed and agent-authored rows produces a rate that
 * describes neither, which is the reporting half of the defect this registry exists to catch.
 */
export type DisposerPopulationQuery = {
  readonly sql: string;
  readonly separates: readonly string[];
} & (
  | { readonly isolable: true }
  // A diagnostic can describe stored fields even when no field identifies the writer.
  | { readonly isolable: false; readonly reason: string; readonly context: string }
);

/**
 * How often the population is read.
 *
 * `per-calibration-review` rides the existing sweep cadence rather than introducing a timer —
 * the same choice ADR-032 makes for threshold tuning ("the tuner reads the corpus when the
 * corpus is already being read"), and for the same reason.
 */
export type DisposerReviewCadence = "per-calibration-review";

export interface DisposerRegistration {
  /** Stable id; the census and the review panel both address entries by it. */
  readonly id: string;
  /**
   * Repo-relative file containing the DISPOSAL SITE. The census keys on this.
   *
   * "Site" rather than "decider" is load-bearing. The policy path decides in `router.ts` and
   * constructs the terminal ask in `transports/policy-resolver.ts`; only the second is
   * mechanically findable, because `router.ts` writes no terminal state and calls no write
   * primitive. Keying the census on the decider would have made it blind to the one mechanism
   * this registry was built for — a probe that cannot fail (mem#704). {@link decidedIn} carries
   * the decider so the entry still reads back to where the judgement lives.
   */
  readonly file: string;
  /** The exported symbol at that site. */
  readonly symbol: string;
  /** Where the decision is made, when that is a different module from the site. */
  readonly decidedIn?: string;
  /** Which terminal states this path can write. */
  readonly disposes: readonly DisposedState[];
  readonly eventStream: DisposerEventStream;
  readonly populationQuery: DisposerPopulationQuery;
  readonly reviewCadence: DisposerReviewCadence;
}

const POPULATIONS = ["machine-filed commit authorization", "agent-authored decisions"] as const;
const POPULATION_SQL = `case when ${MACHINE_FILED_SQL_PREDICATE} then 'machine' else 'agent' end`;
const DIAGNOSTIC_BASE = `select ${POPULATION_SQL} as population, count(*) as records,
       null::bigint as distinct_citations
  from asks`;

/**
 * The enrolled disposers.
 *
 * Membership was traced against the tree on 2026-09-10 rather than inherited from mem#1378's
 * inventory, which was written a day earlier and carried its own "verify at implementation"
 * caveat. Two corrections came out of that trace and are recorded on the entries themselves.
 */
export const DISPOSER_REGISTRY: readonly DisposerRegistration[] = [
  {
    id: "policy-first-route",
    file: "packages/domain/src/ask/transports/policy-resolver.ts",
    symbol: "closeWithPolicy",
    // Until mt#6154 the decision was made in router.ts (policyFirstRoute). That phase is
    // removed, so nothing calls this site any more; the entry stays for the stored rows its
    // population query reads.
    decidedIn: "nowhere since the router's policy phase was removed; stored rows only",
    disposes: ["closed"],
    eventStream: {
      eventType: "ask.policy_closed",
      gap:
        "The policy routing phase has been retired. Historical events cover only part of " +
        "the stored population. On 2026-09-10 the review found 10 events for 1,723 closes.",
    },
    populationQuery: {
      // Count the distinct quotes without returning their contents. Whether they grant
      // the action remains a review decision.
      isolable: true,
      sql: `select ${POPULATION_SQL} as population, count(*) as records,
       count(distinct response->'payload'->'citation'->>'quote') as distinct_citations
  from asks
 where kind = 'authorization.approve' and routing_target = 'policy'
   and state = 'closed' and response->>'responder' = 'policy'
 group by 1`,
      separates: POPULATIONS,
    },
    reviewCadence: "per-calibration-review",
  },
  {
    id: "advancement-expiry",
    file: "packages/domain/src/ask/advancement.ts",
    symbol: "runAskAdvancementSweep",
    disposes: ["closed", "expired"],
    eventStream: {
      eventType: null,
      gap:
        "The advancement sweep records its outcome with persistRouteOutcome without " +
        "an event identifying the sweep.",
    },
    populationQuery: {
      isolable: false,
      reason:
        "Advancement writes expired without a sweep marker. Historical policy closes share " +
        "the same response as creation-time routing.",
      context: "All expired asks with no recorded responder, regardless of writer",
      sql: `${DIAGNOSTIC_BASE}
 where state = 'expired' and response->>'responder' is null
 group by 1`,
      separates: POPULATIONS,
    },
    reviewCadence: "per-calibration-review",
  },
  {
    // Also the site of the stale-suspended sweep's closes (`stale-suspended-close.ts`), which
    // writes no terminal state of its own since mt#4926 removed its TTL expiry.
    id: "close-as-resolved",
    file: "packages/domain/src/ask/close-as-resolved.ts",
    symbol: "closeAskAsResolved",
    // BOTH, and the split is by the ask's pre-terminal state rather than by the caller's
    // intent: `suspended -> closed` carries an audit-trail response, while
    // `detected|classified|routed -> cancelled` is the only transition reachable from those
    // states. A registry entry naming only `closed` would leave the cancelled population
    // unreviewed, which is the same shape of gap this module exists to close.
    disposes: ["closed", "cancelled"],
    eventStream: {
      eventType: null,
      gap: "No emission traced as of 2026-09-10; enrolled so the gap is declared rather than absent.",
    },
    populationQuery: {
      isolable: false,
      reason:
        "Closures can preserve a prior answer and cancellation metadata is best-effort. " +
        "Historical stale-suspended-close expiries are not isolable: all 2,783 expired asks " +
        "checked on 2026-09-11 had a null responder.",
      context: "Only closed quality reviews tagged stale-suspended-close by the current sweep",
      sql: `${DIAGNOSTIC_BASE}
 where kind = 'quality.review' and state = 'closed'
   and response->>'responder' = 'system:parent-task-terminal'
   and response->'payload'->>'sweep' = 'stale-suspended-close'
 group by 1`,
      separates: POPULATIONS,
    },
    reviewCadence: "per-calibration-review",
  },
];

/**
 * Files that write a terminal ask state and are deliberately NOT disposers, with the reason.
 *
 * The census needs this: a bare "every terminal-state write must be registered" would fail on
 * paths where the OPERATOR is the responder, which is the ask system working rather than a
 * disposal. Each entry is a claim a reader can check against the file.
 */
export const NON_DISPOSER_TERMINAL_WRITERS: Record<string, string> = {
  "packages/domain/src/ask/disposer-registry.ts":
    "This module. It NAMES the terminal states and write primitives it enrolls, so it matches " +
    "its own scan — prose about a matcher tripping that matcher, which is the same shape " +
    "mt#5056 fixed on the deferral detectors. Exempted through the documented mechanism rather " +
    "than special-cased in the walker, so the exemption stays visible to a reader.",
  "packages/domain/src/ask/repository.ts":
    "The persistence primitive every path writes THROUGH. Registering it would enroll the " +
    "storage layer rather than the decisions that reach it, and would make the census " +
    "vacuous — every disposer would match one file.",
  "packages/domain/src/ask/transports/elicitation.ts":
    "Terminal state comes from the OPERATOR's own choice (accept -> closed, decline -> " +
    "cancelled). The responder IS the operator, so the predicate does not hold.",
  "packages/domain/src/ask/transports/subagent.ts":
    "Closes on a subagent's answer to a subagent-routed ask. The ask was never operator-bound, " +
    "so no human is removed from a decision.",
  "packages/domain/src/ask/reconciler.ts":
    "`walkToSuspended` transitions along a bounded map — detected->classified->routed->" +
    "suspended. No terminal state appears in it, so this path cannot dispose of anything. " +
    "Censused because the scan matches any `.transition(` rather than only terminal-argument " +
    "ones: a variable target (as here) defeats a literal-argument check, so the scan is " +
    "deliberately imprecise in the direction that produces an exemption to write rather than a " +
    "disposer to miss.",
  "packages/domain/src/ask/service-window-reaper.ts":
    "Its only transition writes `routed` (:414) — an ESCALATION back into the queue, the " +
    "opposite of a disposal. **This corrects mem#1378's inventory**, which names 'the reaper's " +
    "droppedCount path' among the six disposers: that path does not exist. `:225` reads " +
    "`const droppedCount = 0; // v1: no drop logic`, and the field is reported as a constant " +
    "zero. Re-register if drop logic ever lands.",
  "packages/domain/src/ask/edit.ts":
    "The only match is inside a DOCBLOCK (:166) describing how the cancelled terminal is " +
    "reached elsewhere. The scan reads file text and does not strip comments, so prose about a " +
    "disposal matches like a disposal — the same shape as this module's own self-match above. " +
    "Comment-stripping was not added: it would be a parser's job, and the failure direction " +
    "here is a spurious exemption rather than a missed disposer.",
};

/**
 * The write primitives a disposal actually goes THROUGH.
 *
 * Measured against the tree, and the first draft of this list was WRONG in a way worth keeping
 * as a caution: a `grep -o 'closeAsk'` reported hits in both sweep modules, so `closeAsk(` went
 * in — but every one of those hits was the PREFIX of `closeAskAsResolved`, and the literal
 * `closeAsk(` occurs zero times in the tree. The census then saw neither module. Two of four
 * registered disposers were invisible to the very scan that registers them, and only the
 * both-directions test below caught it.
 *
 * What they actually call: `advancement.ts` → `persistRouteOutcome`; `close-as-resolved.ts` →
 * `respondAndClose` / `close` / `recordCancellation` / `transition`. A census keyed only on the
 * `state: "closed"` literal would miss both, because they hand a state to a repository helper
 * rather than writing the literal.
 */
const DISPOSAL_WRITE_CALLS = [
  "persistRouteOutcome(",
  "respondAndClose(",
  "recordCancellation(",
  ".transition(",
  "repo.close(",
] as const;

/** A file the census reads. Content is passed in so the scan is pure and testable. */
export interface CensusFile {
  readonly file: string;
  readonly content: string;
}

/** True when this file's text shows it can produce or persist a terminal ask state. */
export function isDisposalSite(content: string): boolean {
  if (DISPOSAL_WRITE_CALLS.some((call) => content.includes(call))) return true;
  return DISPOSED_STATES.some(
    (state) => content.includes(`state: "${state}"`) || content.includes(`state:"${state}"`)
  );
}

/**
 * Census: every disposal site must be registered or explicitly exempted.
 *
 * Returns the unregistered sites, so a caller reports WHICH file is missing rather than that
 * some count differs — the difference between a failure a reader can act on and one they have
 * to reproduce. Pure over its input by construction: the real-tree caller reads the filesystem,
 * the acceptance tests pass a synthetic file set, and both exercise this same function.
 */
export function findUnregisteredDisposalSites(files: readonly CensusFile[]): string[] {
  const registered = new Set(DISPOSER_REGISTRY.map((d) => d.file));
  return files
    .filter((f) => isDisposalSite(f.content))
    .map((f) => f.file)
    .filter((file) => !registered.has(file) && !(file in NON_DISPOSER_TERMINAL_WRITERS))
    .sort();
}

/**
 * True when a registration declares all three fields the RFC's loop needs to review it.
 *
 * Kept as a predicate rather than inlined in the test so the review panel can filter on the
 * same rule the census enforces — one definition, two consumers.
 */
export function hasReviewTriple(entry: DisposerRegistration): boolean {
  const streamDeclared =
    entry.eventStream.eventType !== null ||
    (entry.eventStream.gap !== undefined && entry.eventStream.gap.trim().length > 0);
  const query = entry.populationQuery;
  const scopeDeclared =
    query.isolable || (query.reason?.trim().length > 0 && query.context?.trim().length > 0);
  return (
    streamDeclared &&
    scopeDeclared &&
    query.sql.trim().length > 0 &&
    query.separates.length > 0 &&
    entry.reviewCadence === "per-calibration-review"
  );
}
