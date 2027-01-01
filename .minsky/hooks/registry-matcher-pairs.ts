/**
 * Declared guard co-registrations (extracted from `registry.ts` by mt#4055).
 *
 * Lives in its own module because `registry.ts` reached the 1500-code-line ceiling when mt#4055
 * added the fourth guard to the `Bash|mcp__minsky__session_exec` matcher. This block is the
 * cleanest seam in that file — a self-contained declarative list plus its one lookup, imported by
 * nothing but `registry.ts` (which re-exports both names, so every existing importer is
 * unaffected). Splitting the guard registrations themselves would be a far larger change and is
 * not this task's business.
 */

import type { GuardRegistration, LifecycleEvent } from "./registry";

/**
 * Guard pairs that INTENTIONALLY share an event + matcher (mt#3282).
 *
 * The overlap heuristic in `registry.test.ts` is deliberately false-positive-tolerant, and two
 * tool-scoped guards on the same matcher is a shape it cannot distinguish from an accidental
 * double-registration. The dispatcher supports it: on a matched event `getGuardsForEvent` returns
 * EVERY matching registration and `runGuards` executes them in registry order, short-circuiting on
 * the first `deny` (D1 first-deny-wins). Neither guard shadows the other — a guard only pre-empts a
 * later one by denying, which blocks the call either way.
 *
 * An entry here is a DECLARATION, not a silencer: each pair must be listed explicitly with a
 * rationale, so a genuinely accidental duplicate (the shape ADR-028 D7(2) exists to catch) still
 * fails the check.
 *
 * Keys are the two guard names, order-insensitive.
 */
export const INTENTIONAL_MATCHER_PAIRS: ReadonlyArray<readonly [string, string]> = [
  // Both inspect a Bash/session_exec command string for an unrelated defect:
  // one for a constructed session path, one for a secret-bearing file read.
  // Independent checks, independent overrides; running both is the point.
  ["check-guessed-session-path", "block-secret-file-read"],
  // Both inspect a `tasks_create` spec, at DIFFERENT tiers of the same concern
  // (mt#3722). The first asks whether a duplicate check was RECORDED and denies
  // when it was not — a literal-form presence test with no false-positive
  // surface, which is why it can deny. The second asks whether that record's
  // verdicts are TRUE, using heuristic token selection, and only ever warns.
  // Deliberately NOT folded into one guard: a single registration would put the
  // denying check and the calibration-first one behind one `denyCapable` flag,
  // one attentionCost budget and one canary, making the deny path's
  // zero-false-positive character depend on the scan's unmeasured one.
  ["require-duplicate-check-record", "duplicate-signature-scan"],
  // Third tier on the same `tasks_create` spec (mt#4004), and the reason all
  // three are separate registrations rather than one: they ask three different
  // questions about the same paragraph. Is the record PRESENT (deny), are its
  // verdicts TRUE (warn), and did the search it claims actually RUN (warn).
  // The third is the only one that reads SESSION state rather than the spec
  // alone, so its false-positive surface is unrelated to the second's token
  // heuristic and needs its own calibration log to be sized.
  ["require-duplicate-check-record", "duplicate-check-search-provenance"],
  ["duplicate-signature-scan", "duplicate-check-search-provenance"],
  // Same Bash/session_exec command string, third unrelated defect (mt#3910):
  // whether the call chains two or more VERIFICATION commands, which makes a
  // non-zero exit unattributable. Orthogonal to both siblings on this matcher —
  // a constructed session path and a secret-bearing read are properties of WHAT
  // the command touches; this is a property of HOW MANY result-bearing commands
  // share one invocation. Independent overrides; running all three is the point.
  ["check-guessed-session-path", "chained-verification-commands"],
  ["block-secret-file-read", "chained-verification-commands"],
  // Fourth question about the same `tasks_create` spec (mt#3658), and unrelated
  // to the other three: they all ask about the DUPLICATE CHECK — is the record
  // present, are its verdicts true, did its search run — while this asks whether
  // a claim about a test failure's MODE carries the control that would settle
  // it. Different paragraph, different evidence, different override. Folding it
  // into any of them would put a prose-vocabulary matcher, which has a real
  // false-positive surface, behind a `denyCapable` flag or a token-selection
  // canary sized for a different question.
  ["flakiness-control-detector", "require-duplicate-check-record"],
  ["flakiness-control-detector", "duplicate-signature-scan"],
  ["flakiness-control-detector", "duplicate-check-search-provenance"],
  // Fourth tier on the duplicate-check record (mt#4167), asking the one question
  // the other three leave open: were the candidates the record NAMES actually
  // read? Present / true / searched are each satisfiable while the reconciliation
  // itself is invented, which is how mt#4158 distinguished mt#3053 on a property
  // mt#3053's own spec contradicts and passed all three.
  //
  // Not folded into the search-provenance sibling despite both reading session
  // state: that one asks whether ANY search ran, a single membership test over
  // tool NAMES, while this asks whether a SPECIFIC id was surfaced, which needs
  // tool ARGUMENTS and an id-extraction heuristic with its own false-positive
  // surface. One calibration log cannot size two different heuristics, and
  // merging them would put this one's id-parsing behind the other's canary.
  ["require-duplicate-check-record", "duplicate-check-candidate-read"],
  ["duplicate-signature-scan", "duplicate-check-candidate-read"],
  ["duplicate-check-search-provenance", "duplicate-check-candidate-read"],
  ["flakiness-control-detector", "duplicate-check-candidate-read"],
  // FIFTH question about the same `tasks_create` spec (mt#4168), and the first
  // whose matcher is WIDER than that one tool: it also fires on
  // `tasks_spec_patch` / `tasks_edit` / `tasks_spec_search_replace`, where none
  // of the four above reach. The shared token is `tasks_create` alone, and the
  // question is a third kind again — not the duplicate check (tiers 1-3) and not
  // a flakiness claim (tier 4), but whether the spec's file-COLLISION and
  // negative-OWNERSHIP claims each have a discharging call behind them.
  //
  // Not foldable into `duplicate-check-search-provenance` despite the shared
  // "did the call run?" shape: that guard reads ONE bounded paragraph (the
  // duplicate-check record) and joins against one tool list, while this reads the
  // whole authored body and joins a PR NUMBER against a specific
  // `pull_request_read`. Same family of question, different extractor, different
  // join, different false-positive surface — so they need separate calibration
  // logs to be sized at all.
  ["claim-provenance-scan", "require-duplicate-check-record"],
  ["claim-provenance-scan", "duplicate-signature-scan"],
  ["claim-provenance-scan", "duplicate-check-search-provenance"],
  ["claim-provenance-scan", "flakiness-control-detector"],
  // Seventh question about the same spec text (mt#4153), and the first to read
  // `## Success Criteria` as a CLAIM. Every sibling reads a different section or a
  // different claim class: whether the duplicate-check record is present, whether
  // its verdicts are true, whether its search ran, whether a failure-MODE claim
  // carries its control, whether a collision or ownership claim carries provenance.
  // None reads the criteria — which is the gap this exists for, because a criterion
  // is not a claim that drives a decision but the claim the work is measured
  // AGAINST, so a wrong one certifies the wrong thing as done or blocks work that
  // was already authorized. Not foldable into any of them: its Class B half
  // resolves the authorizing ask, which no sibling touches, and its Class A half is
  // silenced by evidence — an inline verifying command — that means nothing to the
  // others. It also spans two more matchers than they do, since Class B is only
  // reachable on an edit. Independent overrides; running all seven is the point.
  //
  // The sixth pair below was added while resolving a merge, not authored with the
  // other five: `duplicate-check-candidate-read` (mt#4167) landed on this same
  // matcher after they were written, so the list was complete against the siblings
  // it could see and silent about that one — the identical shape mt#4167's own note
  // describes one hunk down, now hit a third time. It is orthogonal for the reason
  // the whole comment gives: that guard asks whether a named candidate's spec was
  // opened, which is a question about the duplicate-check record, not about whether
  // a criterion asserts something unverified.
  ["spec-criterion-claim-detector", "require-duplicate-check-record"],
  ["spec-criterion-claim-detector", "duplicate-signature-scan"],
  ["spec-criterion-claim-detector", "duplicate-check-search-provenance"],
  ["spec-criterion-claim-detector", "flakiness-control-detector"],
  ["spec-criterion-claim-detector", "claim-provenance-scan"],
  ["spec-criterion-claim-detector", "duplicate-check-candidate-read"],

  // The pair NEITHER side could declare alone: mt#4167 and mt#4168 landed within
  // an hour of each other, each adding a `tasks_create` guard while the other was
  // in review, so each one's own list is complete against the four it could see
  // and silent about the other. Both read session tool-call state, and they are
  // still orthogonal — this one asks whether a NAMED CANDIDATE's spec was
  // surfaced (an id join against `tasks_spec_get`/`tasks_get`), that one whether
  // a file-COLLISION or negative-OWNERSHIP claim has a discharging call (a PR
  // number joined against `pull_request_read`, over the whole authored body
  // rather than one paragraph). Different extractor, different join, separate
  // calibration logs.
  ["claim-provenance-scan", "duplicate-check-candidate-read"],
  // Fourth guard on the Bash/session_exec command string (mt#4055), and the
  // first that asks about the WORLD rather than the string: its three siblings
  // decide entirely from the text (a constructed path, a secret-bearing read,
  // a chained verification), while this one reads the text only to know WHICH
  // process to look for, and takes its decision from the process table. That is
  // why it cannot be folded into any of them — a probe-bearing guard behind a
  // sibling's canary would make that canary depend on the host's running
  // processes. Independent overrides; running all four is the point.
  ["check-guessed-session-path", "block-concurrent-bulk-mutation"],
  ["block-secret-file-read", "block-concurrent-bulk-mutation"],
  ["chained-verification-commands", "block-concurrent-bulk-mutation"],
  // Fifth guard on the Bash/session_exec command string (mt#4081), and back to
  // deciding purely from the text — but about a different property than any
  // sibling: not what the command TOUCHES (a constructed path, a secret) nor
  // how many results it CONFLATES (chained verification) nor whether a twin is
  // already running (concurrent bulk-mutation), but how much live state a
  // single call DESTROYS. Independent overrides; running all five is the point.
  ["check-guessed-session-path", "block-bulk-process-kill"],
  ["block-secret-file-read", "block-bulk-process-kill"],
  ["chained-verification-commands", "block-bulk-process-kill"],
  ["block-concurrent-bulk-mutation", "block-bulk-process-kill"],
  // Sixth guard on the Bash/session_exec command string (mt#4096). Every sibling
  // asks about the command's EFFECT — what it touches, how many results it
  // conflates, whether a twin is running, how much it destroys. This one asks
  // about the command's OUTPUT: whether the pipeline discards the outcome fields
  // a later claim will rest on. It is the only one whose subject is the pipe
  // TAIL rather than the leading command, and the only one that fires on a
  // command that is otherwise entirely correct to run. Independent overrides;
  // running all six is the point.
  ["check-guessed-session-path", "truncated-outcome-read"],
  ["block-secret-file-read", "truncated-outcome-read"],
  ["chained-verification-commands", "truncated-outcome-read"],
  ["block-concurrent-bulk-mutation", "truncated-outcome-read"],
  ["block-bulk-process-kill", "truncated-outcome-read"],
  // Sixth question about the same Bash/session_exec command string (mt#4144),
  // and the first that is not about the command alone: every sibling above asks
  // a property of WHAT the command does — a constructed path, a secret read, an
  // unattributable exit, a truncated outcome field, a concurrent bulk mutation,
  // a mass kill. This one asks what the command SUBSTITUTES FOR: it pairs the
  // command against a generated CLI->MCP equivalence oracle and against session
  // state (has any `mcp__minsky__*` call succeeded). Folding it into any sibling
  // would put that session-state leg, whose false-positive surface is entirely
  // unrelated to theirs, behind one calibration log and one override.
  ["check-guessed-session-path", "cli-mcp-substitution"],
  ["block-secret-file-read", "cli-mcp-substitution"],
  ["chained-verification-commands", "cli-mcp-substitution"],
  ["block-concurrent-bulk-mutation", "cli-mcp-substitution"],
  ["block-bulk-process-kill", "cli-mcp-substitution"],
  ["truncated-outcome-read", "cli-mcp-substitution"],
  // Seventh question about the same command string (mt#4215), and the first
  // asked about the command's INPUT. Every sibling reads the command alone or
  // pairs it with session state; this one pairs it with the FILESYSTEM, asking
  // whether the paths it names are there to be searched. That is a different
  // false-positive surface from all six — it lives in an argument-grammar
  // parser and in the resolution of a relative path against a cwd, neither of
  // which any sibling touches — so it needs its own calibration log and its own
  // override. Note the near-miss with `check-guessed-session-path`, which also
  // stats a path: that one fires on a CONSTRUCTED session path anywhere in the
  // command and denies; this one fires on a path in ARGUMENT POSITION of a
  // search binary and only records. Independent overrides; running all seven is
  // the point.
  ["check-guessed-session-path", "nonexistent-search-path"],
  ["block-secret-file-read", "nonexistent-search-path"],
  ["chained-verification-commands", "nonexistent-search-path"],
  ["block-concurrent-bulk-mutation", "nonexistent-search-path"],
  ["block-bulk-process-kill", "nonexistent-search-path"],
  ["truncated-outcome-read", "nonexistent-search-path"],
  ["cli-mcp-substitution", "nonexistent-search-path"],
  // Two guards on `session_pr_create`, both reading the SAME branch diff and
  // both asking about operator-facing output — but about opposite failures, and
  // neither subsumes the other. `stale-signal-sweep` (mt#3959) fires on a label
  // the diff STOPPED emitting and looks OUTWARD, at durable artifacts still
  // quoting the old meaning. `unrendered-result-field-scan` (mt#3913) fires on a
  // field the diff ADDED and looks INWARD, at whether anything in the diff
  // prints it at all. One is rendered-under-a-wrong-name, the other is
  // rendered-nowhere; a diff can trip either, both, or neither. Independent
  // overrides; running both is the point.
  ["stale-signal-sweep", "unrendered-result-field-scan"],
  // mt#4044's `evidence-record-provenance` shares `session_pr_create` with both
  // guards above, and shares nothing else with either: it reads the COMMIT
  // MESSAGE / PR BODY for an evidence record that claims a run, and joins that
  // claim against the session transcript. The two above read the branch DIFF and
  // never look at a transcript. Same seam, disjoint inputs, disjoint failures —
  // so all three should run, and none subsumes another.
  //
  // Declared here on 2026-08-16 rather than at authoring time: this branch was
  // approved on 2026-08-12, when its `session_pr_create` co-registration did not
  // yet exist on main. mt#3913 landed the second guard afterwards, which is what
  // turned a single registration into a pair needing a declaration.
  ["stale-signal-sweep", "evidence-record-provenance"],
  ["unrendered-result-field-scan", "evidence-record-provenance"],
  // mt#4124's `new-surface-design-pass` is the fourth guard on this seam, and it
  // reads a THIRD thing: the branch's added-file STATUS plus the session's skill
  // invocations. The two diff guards above read the diff's CONTENT and never its
  // status; `evidence-record-provenance` reads the transcript but for a prose
  // record's discharge, not for which skills ran.
  //
  // Non-subsumption is easiest to see from the failure each admits. A PR can add
  // a new pane with no design pass while emitting every label it used to
  // (`stale-signal-sweep` quiet), rendering every field it added
  // (`unrendered-result-field-scan` quiet), and claiming no evidence record at
  // all (`evidence-record-provenance` quiet) — which is PR #2942, the incident
  // this guard exists for. Same seam, disjoint inputs, disjoint failures.
  ["stale-signal-sweep", "new-surface-design-pass"],
  ["unrendered-result-field-scan", "new-surface-design-pass"],
  ["evidence-record-provenance", "new-surface-design-pass"],
  // mt#4171's `enumeration-scope-check` is the fifth guard on this seam, and it
  // asks a question none of the other four can reach: given that this branch
  // changed a SERIALIZED contract, did the session's consumer sweep reach the
  // directories gate (h) prescribes for that change type?
  //
  // Every sibling is quiet on it by construction. `stale-signal-sweep` compares
  // operator-facing labels the branch stopped emitting; `unrendered-result-field-scan`
  // asks whether a field the branch ADDED has a render site; `new-surface-design-pass`
  // asks whether anyone looked at an ADDED render path; `evidence-record-provenance`
  // asks whether a claimed run happened. A change can satisfy all four — mt#4252
  // did, and shipped a documentation file whose own "exhaustive per variant"
  // sentence it had just made false. That gap is only visible by joining the
  // change against the SWEEP, which is this guard alone.
  ["stale-signal-sweep", "enumeration-scope-check"],
  ["unrendered-result-field-scan", "enumeration-scope-check"],
  ["evidence-record-provenance", "enumeration-scope-check"],
  ["new-surface-design-pass", "enumeration-scope-check"],

  // mt#2264 — `warn-unwired-task-relationship` beside the spec-authoring family.
  //
  // Every guard already on this seam interrogates what a spec CLAIMS. This one
  // interrogates what a spec ENCODED, and that is a different question about a
  // different substrate: not "is this assertion backed by evidence?" but "does
  // the task GRAPH agree with this sentence?". No sibling can reach it, because
  // none of them reads `task_relationships` or the call's `dependsOn`/`parent`
  // at all.
  //
  // Stated per sibling, since a blanket "it's different" is what this allowlist
  // exists to prevent:
  //
  //   - `require-duplicate-check-record` — is a duplicate-check line PRESENT?
  //     A presence check on one paragraph; says nothing about edges.
  //   - `duplicate-signature-scan` — do this spec's signature tokens already
  //     appear in an active task? Finds RELATED tasks; never asks whether a
  //     relationship the author already NAMED was encoded.
  //   - `duplicate-check-search-provenance` — did the claimed search run?
  //     Joins against the session transcript, not the graph.
  //   - `duplicate-check-candidate-read` — were the named candidates READ?
  //     Also transcript-keyed, and scoped to the duplicate-check record.
  //   - `claim-provenance-scan` — is a COLLISION / OWNERSHIP / REMAINING-WORK
  //     claim backed by a call? Closest sibling, and still disjoint: its
  //     subject is a claim about the world that a tool call could verify, while
  //     this one's subject is a structural edge the author simply did not
  //     write. A spec can pass it completely and still leave the graph
  //     asserting that blocked work is dispatchable.
  //   - `spec-criterion-claim-detector` — does a criterion assert corpus state
  //     or gate on an ask? Reads `## Success Criteria`; this reads the whole
  //     body for relationship phrases.
  //
  // The overlap is therefore the TOOL, not the question — which is precisely
  // the intentional-co-registration shape this list is for.
  ["require-duplicate-check-record", "warn-unwired-task-relationship"],
  ["duplicate-signature-scan", "warn-unwired-task-relationship"],
  ["duplicate-check-search-provenance", "warn-unwired-task-relationship"],
  ["duplicate-check-candidate-read", "warn-unwired-task-relationship"],
  ["flakiness-control-detector", "warn-unwired-task-relationship"],
  ["claim-provenance-scan", "warn-unwired-task-relationship"],
  ["spec-criterion-claim-detector", "warn-unwired-task-relationship"],

  // mt#4213's `criterion-reconciliation-scan` is the eighth guard on this seam,
  // and the first whose subject is the spec's INTERNAL consistency rather than
  // its claims about the world or about the graph. Stated per overlapping
  // sibling, since a blanket "it's different" is what this allowlist exists to
  // prevent:
  //
  //   - `claim-provenance-scan` — is a collision / ownership / remaining-work
  //     claim backed by a tool call? Its join is claim-to-CALL. This one never
  //     looks outside the spec: both halves of its join are sections of the same
  //     document, so a spec can satisfy that guard completely and still
  //     contradict itself.
  //   - `spec-criterion-claim-detector` — does a criterion ASSERT an unverified
  //     corpus fact or invent a precondition? It reads what a criterion SAYS.
  //     This reads whether a criterion CHANGED when another section said it was
  //     unmet — a question about the revision, not about the assertion. The two
  //     share `extractCriteria` precisely because they read the same section for
  //     different reasons.
  //   - `warn-unwired-task-relationship` — was a relationship the prose NAMED
  //     encoded as an edge? Its second half is the task graph; this one's is the
  //     spec's own normative text.
  //
  // The overlap is the TOOL, not the question — the intentional-co-registration
  // shape this list is for.
  ["claim-provenance-scan", "criterion-reconciliation-scan"],
  ["spec-criterion-claim-detector", "criterion-reconciliation-scan"],
  ["warn-unwired-task-relationship", "criterion-reconciliation-scan"],
  // mt#4544's `spec-scope-execution-check` is the sixth guard on this seam.
  // Deliberately co-resident with all five: each asks a DIFFERENT question of
  // the same PR-create moment, and this one's is the only join that reads the
  // spec's own in-scope list against the diff. Its nearest neighbour is
  // `enumeration-scope-check` — same family, same seam — and the pair is
  // intentional rather than accidental precisely because the two joins are
  // complementary: sweep-call arguments vs. the enumeration itself.
  ["stale-signal-sweep", "spec-scope-execution-check"],
  ["unrendered-result-field-scan", "spec-scope-execution-check"],
  ["evidence-record-provenance", "spec-scope-execution-check"],
  ["new-surface-design-pass", "spec-scope-execution-check"],
  ["enumeration-scope-check", "spec-scope-execution-check"],
  // mt#4769 — `operator-deferral-artifact-surface-{pr,spec}`. Two registrations
  // of ONE surface, split only because this file's sibling invariant requires a
  // guard's matcher tokens to be filed under the family that owns them; their
  // own token sets are disjoint, so they never pair with each other.
  //
  // Why its QUESTION differs from every guard it sits beside, per this list's
  // standard — a blanket "it's different" is what the allowlist exists to stop.
  // Every co-resident guard below joins the artifact's CONTENT against something
  // external to the agent: a diff, the task graph, a tool call, another section
  // of the same document. This one joins the artifact's prose against the
  // AGENT'S CONDUCT IN THE TURN — did it probe before writing that it could not
  // do something. The subject is the author, not the artifact, which is why no
  // amount of the others passing implies anything about this one:
  //
  //   - `stale-signal-sweep`, `unrendered-result-field-scan`,
  //     `evidence-record-provenance` — do the PR body's claims match what the
  //     run actually produced? Their join is claim-to-EVIDENCE.
  //   - `new-surface-design-pass`, `enumeration-scope-check`,
  //     `spec-scope-execution-check` — does the body's scope/enumeration match
  //     the diff? Their join is claim-to-DIFF.
  //   - `claim-provenance-scan` — is a claim backed by a tool call? The closest
  //     neighbour, and still a different join: it asks whether a POSITIVE claim
  //     has backing, this asks whether a NEGATIVE capability claim was probed.
  //     A body can satisfy it completely while deferring an action it never
  //     tried — which is exactly the incident that produced mt#4769.
  //   - `spec-criterion-claim-detector`, `criterion-reconciliation-scan`,
  //     `warn-unwired-task-relationship` — all read the spec's criteria or the
  //     task graph. This reads neither; a deferral can sit in any section.
  ["stale-signal-sweep", "operator-deferral-artifact-surface-pr"],
  ["unrendered-result-field-scan", "operator-deferral-artifact-surface-pr"],
  ["evidence-record-provenance", "operator-deferral-artifact-surface-pr"],
  ["new-surface-design-pass", "operator-deferral-artifact-surface-pr"],
  ["enumeration-scope-check", "operator-deferral-artifact-surface-pr"],
  ["spec-scope-execution-check", "operator-deferral-artifact-surface-pr"],
  ["claim-provenance-scan", "operator-deferral-artifact-surface-spec"],
  ["spec-criterion-claim-detector", "operator-deferral-artifact-surface-spec"],
  ["warn-unwired-task-relationship", "operator-deferral-artifact-surface-spec"],
  ["criterion-reconciliation-scan", "operator-deferral-artifact-surface-spec"],
  // mt#6354 — the same shell command string, one question of its own: would it
  // delete the live cluster? No sibling reads for that.
  ["check-guessed-session-path", "block-live-cluster-deletion"],
  ["block-secret-file-read", "block-live-cluster-deletion"],
  ["chained-verification-commands", "block-live-cluster-deletion"],
  ["block-concurrent-bulk-mutation", "block-live-cluster-deletion"],
  ["block-bulk-process-kill", "block-live-cluster-deletion"],
  ["truncated-outcome-read", "block-live-cluster-deletion"],
  ["cli-mcp-substitution", "block-live-cluster-deletion"],
  ["nonexistent-search-path", "block-live-cluster-deletion"],
  // mt#7068 — the same shell command string, one question of its own: would it
  // raise the ChatGPT app? No sibling reads for that.
  ["check-guessed-session-path", "block-codex-app-open"],
  ["block-secret-file-read", "block-codex-app-open"],
  ["chained-verification-commands", "block-codex-app-open"],
  ["block-concurrent-bulk-mutation", "block-codex-app-open"],
  ["block-bulk-process-kill", "block-codex-app-open"],
  ["truncated-outcome-read", "block-codex-app-open"],
  ["cli-mcp-substitution", "block-codex-app-open"],
  ["nonexistent-search-path", "block-codex-app-open"],
  ["block-live-cluster-deletion", "block-codex-app-open"],
];

/** Is this pair declared as an intentional co-registration? */
export function isIntentionalPair(a: string, b: string): boolean {
  return INTENTIONAL_MATCHER_PAIRS.some(([x, y]) => (x === a && y === b) || (x === b && y === a));
}

// ---------------------------------------------------------------------------
// D7(2) — duplicate-registration check (registry-completeness lint)
// ---------------------------------------------------------------------------

export interface DuplicateRegistration {
  a: string;
  b: string;
  event: LifecycleEvent;
  /** The matcher token(s) shared by both registrations. */
  sharedTokens: string[];
}

/**
 * Lifecycle events with NO tool-name concept — `matcher` is meaningless for
 * these (mirrors `getGuardsForEvent`'s "a matcher-less registration always
 * matches once its event matches" comment). Used by
 * {@link findDuplicateRegistrations} to scope the matcher-less-pair
 * exemption (R1 fix, mt#2652): the exemption is ONLY valid on these events.
 * `PreToolUse` and `PostToolUse` are tool-scoped — two matcher-less
 * registrations there genuinely both match every tool call, which IS a real
 * overlap risk and must still be flagged.
 */
export const NON_TOOL_SCOPED_EVENTS: ReadonlySet<LifecycleEvent> = new Set([
  "UserPromptSubmit",
  "SessionStart",
  "Stop",
  "SubagentStop",
  "SessionEnd",
]);

/**
 * Detect two registrations with the same event and an overlapping matcher —
 * ADR-028 D7(2)'s "duplicate-registration check". Two matchers "overlap"
 * when they share at least one literal `|`-delimited alternative token (a
 * conservative, false-positive-tolerant heuristic — exact regex
 * intersection is undecidable in general, and today's matcher strings are
 * always simple `|`-joined tool-name alternatives, never true regex
 * features).
 *
 * A registration with no matcher is treated as "matches everything." When
 * matched against a registration THAT HAS a matcher, this is a genuine
 * overlap risk (the matcher-less guard fires on every tool the matchered
 * guard's tokens name too) and is still flagged — on EVERY event, tool-scoped
 * or not. When BOTH registrations in a pair lack a matcher, the exemption is
 * narrower: it applies ONLY on {@link NON_TOOL_SCOPED_EVENTS} (Phase 2a,
 * mt#2652; scope-corrected R1) — there, a matcher-less registration is the
 * NORMAL, by-design shape (there is no tool name to match against), and
 * multiple independent guards legitimately share it — e.g. the six
 * UserPromptSubmit guidance detectors migrated in this phase. On a
 * TOOL-SCOPED event (`PreToolUse`/`PostToolUse`), two matcher-less
 * registrations genuinely BOTH match every tool call — that is exactly the
 * accidental-duplicate shape D7(2) exists to catch, so it is still flagged
 * there.
 */

export function findDuplicateRegistrations(
  registrations: GuardRegistration[]
): DuplicateRegistration[] {
  const dupes: DuplicateRegistration[] = [];
  const tokensOf = (matcher: string | undefined): Set<string> | null =>
    matcher === undefined
      ? null
      : new Set(
          matcher
            .split("|")
            .map((t) => t.trim())
            .filter(Boolean)
        );

  for (let i = 0; i < registrations.length; i++) {
    for (let j = i + 1; j < registrations.length; j++) {
      const a = registrations[i];
      const b = registrations[j];
      if (!a || !b) continue;
      if (a.event !== b.event) continue;
      if (a.name === b.name) continue;
      if (isIntentionalPair(a.name, b.name)) continue;

      const aTokens = tokensOf(a.matcher);
      const bTokens = tokensOf(b.matcher);
      if (aTokens === null && bTokens === null && NON_TOOL_SCOPED_EVENTS.has(a.event)) {
        // Both matcher-less on a non-tool-scoped event: the normal shape
        // for a family of independent guards — not a duplicate registration.
        continue;
      }
      if (aTokens === null || bTokens === null) {
        // Either exactly one side is matcher-less (genuine overlap risk on
        // any event), OR both sides are matcher-less on a TOOL-SCOPED event
        // (both genuinely match every tool call — still a real duplicate).
        dupes.push({
          a: a.name,
          b: b.name,
          event: a.event,
          sharedTokens: ["<matches everything>"],
        });
        continue;
      }
      const shared = [...aTokens].filter((t) => bTokens.has(t));
      if (shared.length > 0) {
        dupes.push({ a: a.name, b: b.name, event: a.event, sharedTokens: shared });
      }
    }
  }
  return dupes;
}
