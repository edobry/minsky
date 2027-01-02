# Hook module inventory: already-domain / movable / immovable

Classifies every non-test module under `.minsky/hooks/` for the effort that moves guard decision
logic into `packages/domain` so a hook module becomes a thin binding. The extraction waves are
scoped from the `movable` table below.

**Living document.** `.minsky/hooks/hook-module-inventory.test.ts` re-derives every mechanical
column on each run and fails when this file drifts from the tree, so a merged hook cannot age the
census silently.

## Reproduce the totals

```bash
# denominator — top-level non-test modules (excludes __fixtures__/, fixtures/, test-support/)
find .minsky/hooks -maxdepth 1 -name '*.ts' ! -name '*.test.ts' | wc -l

# the pinned second figure — a TEXT grep, see the correction below
grep -lE 'packages/domain|@minsky/domain' \
  $(find .minsky/hooks -maxdepth 1 -name '*.ts' ! -name '*.test.ts') | wc -l

# modules that reach persistence, and so land in ADR-026 tier 1
grep -l ensureHookDomainBootstrap \
  $(find .minsky/hooks -maxdepth 1 -name '*.ts' ! -name '*.test.ts') | wc -l
```

Re-run before quoting any of them — the population drifts with every merged
hook, and ADR-028's own amendment says to re-measure the persistence figure rather than quote it
(the amendment recorded 20; ADR-041 §Question 4 recorded 14).

## The correction this inventory exists to make

The parent task reads its pinned `60` as _already-domain_ and the `107` remainder as _movable_. Both are
artifacts of how the figure is produced, and the real picture is different in both directions.

**`grep` matches prose, not imports.** When this census was taken, the pinned command returned 64
modules, and **29 of them contained no
`packages/domain` import at all** — the match is a comment, an `@see` pointer, or fixture data.
Several of them say the _opposite_ of what the count records:

<!-- prettier-ignore -->
| Module                                    | What the grep matched                                                     |
| ----------------------------------------- | ------------------------------------------------------------------------- |
| `dispatcher.ts:19`                        | "does not need `packages/domain`, so it does not import it"               |
| `coverage-receipt.ts:19`                  | "no `packages/domain` imports"                                            |
| `known-override-env-vars.ts:18`           | "`.minsky/hooks/` is dependency-free per `SPEC.md` (no `packages/domain`" |
| `ask-verification.ts:10`                  | "rather than importing `packages/domain`"                                 |
| `nonexistent-search-path-detector.ts:581` | a synthetic path inside a **test fixture string**                         |

The real import count at census was **35**, measured with Bun's transpiler (`scanImports`) rather than a regex,
so dynamic `await import(...)` is included and comments are not.

**Importing domain is not the same as having your decision there.** Of those 35 real importers, only
**10** imported the function that _is_ the verdict. The rest import an effect, a type, a constant, or a
sub-capability. The clearest case is `check-branch-fresh.ts:70`, which imports `writeFreshnessMarker`
— a write effect — while its decision runs real `git merge` in the working tree.

**So the umbrella's baseline should read 6, not 60** — and the movable population is correspondingly
larger than a subtraction from 60 suggests.

## Totals

This page keeps no counts. A total changes with every new module, so two pull requests that each
add one would conflict on the same line. The census test prints them from the tables below:

```bash
bun test --preload ./tests/setup.ts --timeout=15000 ./.minsky/hooks/hook-module-inventory.test.ts
```

Movable modules split in two tiers. Tier 1 reaches persistence, so the `ensureHookDomainBootstrap`
requirement attaches. Tier 2 does not: leaf functions with an explicit required `deps` parameter, no
container, no import-time side effect. The first extraction wave should avoid tier 1.

Immovable modules split by reason class: `no-decision: library`, `no-decision: store`,
`no-decision: registry`, `host-lifecycle`, `product-baseline closure`, and a named exclusion or
local context. `no-decision:*` is not a claim that those modules are unmovable code — it says they
carry **no guard decision** for the extraction effort to relocate. A registry is declarative wiring,
a store's content is an effect rather than a verdict, and a library is already a callable function.
Several of the libraries are pure logic and would lift cleanly; they are simply not what this
umbrella moves.

## How each column was produced

Two provenance classes, kept apart on purpose.

**Mechanical** — re-derived by the test on every run, so they cannot drift: `role`, `domain import`,
`persistence`, `effects` (for registered guards), `tuning`, `plane`.

- `plane` is the product-baseline closure walked from `BASELINE_ROOTS`
  (`.minsky/hooks/test-support/baseline-roots.ts`), the same roots that `self-containment.test.ts`
  walks. It resolves to exactly three modules; everything else is plant.
- `effects` for a dispatcher-registered guard is its **declared** `verdictShape` read live from
  `GUARD_REGISTRY` — `recorder`/`mutator` are side-effecting, `validator`/`injector` decide only. For
  an unregistered module the column is derived from fs-write/spawn presence and is marked `derived:`.
- `tuning` is the registry's own `tuningOwnership` (invariant / preference / advisory). It is carried
  here as existing data, not re-judged — changing those defaults is outside this census.

**Judged** — a person read the module: `bucket`, the immovable `reason`, and the `extraction unit`.
The bucket rule, applied in order:

1. In the product-baseline closure → **immovable** (module resolution, not convention).
2. A named RFC exclusion, or untransportable local context → **immovable**.
3. Host-lifecycle entity (dispatcher, its entrypoints, the session/merge/typecheck hooks) →
   **immovable**: it _is_ the harness binding, so there is no decision to relocate.
4. Registry, store, or library → **immovable**, reason `no-decision`.
5. Imports the function that IS its verdict → **already-domain**.
6. Otherwise → **movable**.

**Precedence.** The buckets mix two orthogonal axes — where a module's decision lives, and whether it
_can_ be lifted — so a module can satisfy more than one. Immovable outranks already-domain:
`check-branch-fresh.ts` imports domain and is still immovable.

Rule 5's test is the imported SYMBOL, not the path. Importing `nominate` from
`detectors/embedding-nomination` is a sub-capability (an ADR-024 Rung-2 nominator) and leaves the
decision inline — `code-mechanism-assertion-detector.ts` does exactly that across 2719 lines.

### The one partial case

`operator-deferral-detector.ts` imports `detectCapabilityAbsenceEscalation` — a real verdict function
— and is still classified **movable**. It runs 1711 lines with 14 local predicate functions, and the
domain call covers one of its surfaces rather than its decision. Recording it as already-domain would
overstate the baseline in exactly the way this document exists to correct.

## already-domain

The hook module parses, calls, and relays; the verdict is a domain function. This is the shape
the extraction waves target — `flakiness-control-detector.ts` calls itself "the thin adapter".

<!-- prettier-ignore -->
| Module                                 | Role             | Decision function in domain                                          | Effects                                       | Plane |
| -------------------------------------- | ---------------- | -------------------------------------------------------------------- | --------------------------------------------- | ----- |
| `block-github-mcp-pr-writes.ts`        | standalone-hook  | `checkToolDenial (detectors/github-mcp-pr-write-denial)`             | decides-only (derived: no fs write, no spawn) | plant |
| `standing-goal.ts`                     | standalone-hook  | `handleGoalCall (watch/standing-goals-call)`                         | side-effecting (recorder)                     | plant |
| `cloud-join-message.ts`                | library          | `readCloudMessage (session/cloud/join-message)`                      | side-effecting (derived: writes fs / spawns)  | plant |
| `block-nested-fork-dispatch.ts`        | standalone-hook  | `decideNestedForkDispatchGate (detectors/nested-fork-dispatch-gate)` | decides-only (derived: no fs write, no spawn) | plant |
| `criterion-reconciliation-scan.ts`     | dispatcher-guard | `detectCriterionReconciliation (detectors/criterion-reconciliation)` | side-effecting (recorder)                     | plant |
| `cross-turn-hedge-detector.ts`         | dispatcher-guard | `detectCrossTurnHedgeDecay (detectors/cross-turn-hedge)`             | side-effecting (recorder)                     | plant |
| `dispatch-intent-write-gate.ts`        | standalone-hook  | `decideDispatchIntentGate (detectors/dispatch-intent-gate)`          | decides-only (derived: no fs write, no spawn) | plant |
| `drive-pr-to-convergence.ts`           | standalone-hook  | `decidePrConvergenceReminder (detectors/pr-convergence-reminder)`    | decides-only (derived: no fs write, no spawn) | plant |
| `flakiness-control-detector.ts`        | dispatcher-guard | `detectFlakinessAttribution (detectors/flakiness-attribution)`       | side-effecting (injector+recorder)            | plant |
| `negative-existence-claim-detector.ts` | dispatcher-guard | `detectNegativeExistenceClaim (detectors/negative-existence-claim)`  | side-effecting (recorder)                     | plant |
| `post-merge-unasked-direction-scan.ts` | standalone-hook  | `UnaskedDirectionAnalyzer (detectors/unasked-direction-analyzer)`    | decides-only (derived: no fs write, no spawn) | plant |
| `secret-request-in-chat-detector.ts`   | dispatcher-guard | `detectSecretRequestInProse (detectors/secret-request-in-chat)`      | side-effecting (recorder)                     | plant |
| `spec-criterion-claim-detector.ts`     | dispatcher-guard | `detectSpecCriterionClaims (detectors/spec-criterion-claim)`         | side-effecting (recorder)                     | plant |
| `tasks-status-set-guard.ts`            | standalone-hook  | `validateStatusTransition (tasks/status-transitions)`                | decides-only (derived: no fs write, no spawn) | plant |
| `warn-bare-prohibition-dispatch.ts`    | standalone-hook  | `analyzeNegativeConstraints (validation/negative-constraint)`        | side-effecting (derived: writes fs / spawns)  | plant |

## movable

Decision is inline in the hook module. `Extraction unit` names the function a wave lifts; where no
`detect*`/`scan*`/`decide*` export exists the cell says so rather than guessing, and that module
needs a read before it is waved.

### ADR-026 tier 2 — no persistence reach

The preferred first extraction wave. No `ensureHookDomainBootstrap`, so no import-time side effect and no
bootstrap requirement.

<!-- prettier-ignore -->
| Module                                          | Role             | Extraction unit                                                                                 | Effects                                                       | Plane | Tuning     |
| ----------------------------------------------- | ---------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ----- | ---------- |
| `ask-permission-bridge.ts`                      | standalone-hook  | (no detect*/scan*/decide\* export — extraction unit needs a read)                               | decides-only (derived: no fs write, no spawn)                 | plant | —          |
| `cloud-key-tool.ts` | standalone-hook | `cloudKeyTool` | side-effecting (joins through `cloud-join-message.ts`) | plant | — |
| `cloud-reconnect.ts` | dispatcher-guard | `reconnectContext` | side-effecting (injector+recorder) | plant | advisory |
| `auto-session-title.ts`                         | dispatcher-guard | (no detect*/scan*/decide\* export — extraction unit needs a read)                               | decides-only (injector)                                       | plant | advisory   |
| `block-bulk-process-kill.ts`                    | dispatcher-guard | findKillInvocation, findKillVerb                                                                | side-effecting (recorder+validator)                           | plant | invariant  |
| `block-codex-app-open.ts`                       | dispatcher-guard | findCodexAppOpen                                                                                | decides-only (validator)                                      | plant | invariant  |
| `block-concurrent-bulk-mutation.ts`             | dispatcher-guard | findBulkMutationInvocation                                                                      | side-effecting (recorder+validator)                           | plant | invariant  |
| `block-git-gh-cli.ts`                           | standalone-hook  | classifyAgentTypeObservation, classifyRepoScope                                                 | side-effecting (derived: writes fs / spawns)                  | plant | —          |
| `block-live-cluster-deletion.ts`                | dispatcher-guard | findLiveClusterDeletion                                                                         | decides-only (validator)                                      | plant | invariant  |
| `block-out-of-band-merge.ts`                    | standalone-hook  | scanForTriggerPhrases                                                                           | decides-only (derived: no fs write, no spawn)                 | plant | —          |
| `block-secret-file-read.ts`                     | dispatcher-guard | findSecretReads, findSecretScriptInvocation, findProcessListingReads, findSecretDumpingCliReads | decides-only (validator)                                      | plant | invariant  |
| `block-subagent-bypass-merge.ts`                | standalone-hook  | findGhApiMethod, findPrMergeEndpointToken                                                       | decides-only (derived: no fs write, no spawn)                 | plant | —          |
| `block-subagent-merge-without-grant.ts`         | standalone-hook  | decideMergeGrant                                                                                | decides-only (derived: no fs write, no spawn)                 | plant | —          |
| `bridge-memory-retirement.ts`                   | standalone-hook  | (no detect*/scan*/decide\* export — extraction unit needs a read)                               | decides-only (derived: no fs write, no spawn)                 | plant | —          |
| `build-claim-injection-detector.ts`             | dispatcher-guard | findDeploySurfaceEditPaths, findMergeDeploySurfaceFiles                                         | side-effecting (recorder)                                     | plant | advisory   |
| `causal-premise-detector.ts`                    | dispatcher-guard | detectCausalPremise                                                                             | side-effecting (recorder)                                     | plant | advisory   |
| `chained-verification-commands-detector.ts`     | dispatcher-guard | scanCommand                                                                                     | side-effecting (recorder)                                     | plant | advisory   |
| `check-generated-file-edit.ts`                  | standalone-hook  | scanFileForBanner                                                                               | decides-only (derived: no fs write, no spawn)                 | plant | —          |
| `check-guessed-session-path.ts`                 | dispatcher-guard | findMissingSessionPaths, findMissingInToolInput                                                 | decides-only (validator)                                      | plant | invariant  |
| `check-prompt-watermark.ts`                     | standalone-hook  | (no detect*/scan*/decide\* export — extraction unit needs a read)                               | decides-only (derived: no fs write, no spawn)                 | plant | —          |
| `check-task-spec-read.ts`                       | standalone-hook  | (no detect*/scan*/decide\* export — extraction unit needs a read)                               | decides-only (derived: no fs write, no spawn)                 | plant | —          |
| `claim-provenance-scan.ts`                      | dispatcher-guard | (no detect*/scan*/decide\* export — extraction unit needs a read)                               | side-effecting (recorder)                                     | plant | advisory   |
| `context-fill-gauge.ts`                         | dispatcher-guard | findLastUsage, measureFill                                                                      | side-effecting (injector+recorder)                            | plant | preference |
| `handed-back-work-check.ts`                     | dispatcher-guard | judgeMessage, decide                                                                            | side-effecting (injector+recorder)                            | plant | preference |
| `handed-over-step.ts`                           | library          | findHandedOverSteps                                                                             | decides-only (pure)                                           | plant | preference |
| `open-answer.ts`                                | library          | asksAQuestion, findOpenAnswer                                                                   | decides-only (pure)                                           | plant | preference |
| `handoff-at-work-boundary.ts`                   | standalone-hook  | classifyBoundary, decideBoundaryReading                                                         | decides-only (derived: no fs write, no spawn)                 | plant | preference |
| `pr-wait-by-timer.ts`                           | standalone-hook  | longestSleepSeconds, run                                                                        | side-effecting (injector+recorder)                            | plant | advisory   |
| `coverage-claim-path.ts`                        | library          | findUnresolvedCoverageClaims                                                                    | decides-only (pure; existence check is an injected parameter) | plant | preference |
| `deploy-verification-after-merge.ts`            | standalone-hook  | decideDeployReminder                                                                            | decides-only (derived: no fs write, no spawn)                 | plant | —          |
| `drive-ready-to-implementation.ts`              | standalone-hook  | decideReminder                                                                                  | decides-only (derived: no fs write, no spawn)                 | plant | —          |
| `duplicate-check-candidate-read.ts`             | dispatcher-guard | (no detect*/scan*/decide\* export — extraction unit needs a read)                               | side-effecting (injector+recorder)                            | plant | advisory   |
| `duplicate-check-search-provenance.ts`          | dispatcher-guard | (no detect*/scan*/decide\* export — extraction unit needs a read)                               | side-effecting (injector+recorder)                            | plant | advisory   |
| `enumeration-scope-check.ts`                    | dispatcher-guard | (no detect*/scan*/decide\* export — extraction unit needs a read)                               | side-effecting (recorder)                                     | plant | advisory   |
| `compose-step.ts`                               | standalone-hook  | (no detect*/scan*/decide\* export — extraction unit needs a read)                               | side-effecting (derived: writes fs / spawns)                  | plant | —          |
| `duplicate-check-result.ts`                     | standalone-hook  | `duplicateSkipPostOutput` | side-effecting (consumes a local record) | plant | — |
| `record-connector-call.ts`                      | standalone-hook  | `connectorCallFromPayload` | side-effecting (writes fs) | plant | — |
| `record-agent-launch.ts`                        | standalone-hook  | (no detect*/scan*/decide\* export — extraction unit needs a read)                               | side-effecting (derived: writes fs / spawns)                  | plant | —          |
| `spec-scope-execution-check.ts`                 | dispatcher-guard | `untouchedEnumeratedPaths`, `isQualifiedEntry`                                                  | side-effecting (recorder)                                     | plant | advisory   |
| `evidence-record-provenance.ts`                 | dispatcher-guard | (no detect*/scan*/decide\* export — extraction unit needs a read)                               | side-effecting (recorder)                                     | plant | advisory   |
| `guard-health-escalation-detector.ts`           | dispatcher-guard | (no detect*/scan*/decide\* export — extraction unit needs a read)                               | decides-only (injector)                                       | plant | advisory   |
| `inject-current-time.ts`                        | dispatcher-guard | (no detect*/scan*/decide\* export — extraction unit needs a read)                               | decides-only (injector)                                       | plant | advisory   |
| `inject-ask-responses.ts`                       | dispatcher-guard | (no detect*/scan*/decide\* export — extraction unit needs a read)                               | side-effecting (derived: writes fs / spawns)                  | plant | advisory   |
| `inject-dispatch-watchdog.ts`                   | dispatcher-guard | (no detect*/scan*/decide\* export — extraction unit needs a read)                               | decides-only (injector)                                       | plant | advisory   |
| `inject-git-state.ts`                           | dispatcher-guard | detectDefaultBranch                                                                             | decides-only (injector)                                       | plant | advisory   |
| `inject-memory-capture.ts`                      | dispatcher-guard | (no detect*/scan*/decide\* export — extraction unit needs a read)                               | decides-only (injector)                                       | plant | advisory   |
| `inject-prod-state.ts`                          | dispatcher-guard | (no detect*/scan*/decide\* export — extraction unit needs a read)                               | decides-only (injector)                                       | plant | advisory   |
| `inject-turn-starter.ts`                        | dispatcher-guard | (no detect*/scan*/decide\* export — extraction unit needs a read)                               | side-effecting (injector+recorder)                            | plant | advisory   |
| `inject-success-criteria.ts`                    | standalone-hook  | (no detect*/scan*/decide\* export — extraction unit needs a read)                               | decides-only (derived: no fs write, no spawn)                 | plant | —          |
| `loop-preflight-pr-merge-check.ts`              | standalone-hook  | checkPrState, checkTaskState                                                                    | decides-only (derived: no fs write, no spawn)                 | plant | —          |
| `mcp-daemon-staleness-detector.ts`              | dispatcher-guard | decideAndUpdate                                                                                 | decides-only (injector)                                       | plant | advisory   |
| `memory-search.ts`                              | dispatcher-guard | (no detect*/scan*/decide\* export — extraction unit needs a read)                               | decides-only (injector)                                       | plant | advisory   |
| `new-repository-branch-protection.ts` | standalone-hook | createdRepositories, advisory, run | side-effecting (injector) | plant | advisory |
| `new-surface-design-pass.ts`                    | dispatcher-guard | findDesignSkillsInvoked, decideOutcome                                                          | side-effecting (recorder)                                     | plant | advisory   |
| `nonexistent-search-path-detector.ts`           | dispatcher-guard | findPathOperands, scanCommand                                                                   | side-effecting (recorder)                                     | plant | advisory   |
| `operator-deferral-detector.ts`                 | dispatcher-guard | detectCapabilityDeferral, detectDenialAnchoredDeferral                                          | side-effecting (recorder)                                     | plant | advisory   |
| `parallel-work-guard.ts`                        | standalone-hook  | findOverlappingFiles, checkOpenPrs                                                              | decides-only (derived: no fs write, no spawn)                 | plant | —          |
| `pre-narration-detector.ts`                     | dispatcher-guard | detectPreNarration, detectPreNarrationWithSuppression                                           | side-effecting (recorder)                                     | plant | advisory   |
| `record-turn-anchor.ts`                         | dispatcher-guard | (no detect*/scan*/decide\* export — extraction unit needs a read)                               | side-effecting (recorder)                                     | plant | invariant  |
| `release-work-package-claims-on-session-end.ts` | standalone-hook  | runReleaseClaimsOnSessionEnd, releaseCommandFor                                                 | side-effecting (derived: writes fs / spawns)                  | plant | —          |
| `require-checks-on-bypass-merge.ts`             | standalone-hook  | (no detect*/scan*/decide\* export — extraction unit needs a read)                               | side-effecting (derived: writes fs / spawns)                  | plant | —          |
| `require-deploy-verification-before-merge.ts`   | standalone-hook  | checkDeployVerification, checkUsabilityClaim                                                    | decides-only (derived: no fs write, no spawn)                 | plant | —          |
| `require-duplicate-check-record.ts`             | dispatcher-guard | (no detect*/scan*/decide\* export — extraction unit needs a read)                               | decides-only (validator)                                      | plant | invariant  |
| `require-execution-evidence-before-merge.ts`    | standalone-hook  | findNewTestFiles, findNewOperationalScripts                                                     | side-effecting (derived: writes fs / spawns)                  | plant | —          |
| `require-growth-justification-before-merge.ts`  | standalone-hook  | findTouchedCeilingBreaches, findRulesDirFiles                                                   | side-effecting (derived: writes fs / spawns)                  | plant | —          |
| `require-review-before-merge.ts`                | standalone-hook  | classifyZeroCheckRuns, evaluateCheckRunsPresence                                                | decides-only (derived: no fs write, no spawn)                 | plant | —          |
| `require-session-for-main-workspace-edits.ts`   | standalone-hook  | checkEditDenial                                                                                 | decides-only (derived: no fs write, no spawn)                 | plant | —          |
| `retrospective-artifacts.ts`                    | library          | collectWrittenArtifacts, extractHeredocWrites, isLinked                                         | decides-only (derived: no fs write, no spawn)                 | plant | preference |
| `retrospective-completeness-detector.ts`        | dispatcher-guard | assess, buildNote                                                                               | side-effecting (injector+recorder)                            | plant | preference |
| `retrospective-discharge.ts`                    | library          | analyzeDischarge, hasDurableArtifact, hasDeclineMarker                                          | decides-only (derived: no fs write, no spawn)                 | plant | preference |
| `silent-stretch-detector.ts`                    | dispatcher-guard | measureSilentStretch, findTurnBoundaryTimestamps                                                | side-effecting (injector+recorder)                            | plant | preference |
| `skill-staleness-detector.ts`                   | dispatcher-guard | detectStaleness, decideAndUpdate                                                                | decides-only (injector)                                       | plant | advisory   |
| `stamp-ask-conversation.ts`                     | standalone-hook  | (no detect*/scan*/decide\* export — extraction unit needs a read)                               | side-effecting (derived: writes fs / spawns)                  | plant | —          |
| `substrate-bypass-detector.ts`                  | dispatcher-guard | detectVerbalCommitment, detectSkillBypass                                                       | side-effecting (injector+recorder)                            | plant | preference |
| `truncated-outcome-read-detector.ts`            | dispatcher-guard | scanCommand                                                                                     | side-effecting (recorder)                                     | plant | advisory   |
| `turn-end-retro-scan.ts`                        | dispatcher-guard | (no detect*/scan*/decide\* export — extraction unit needs a read)                               | side-effecting (injector+recorder)                            | plant | preference |
| `turn-end-unescalated-incident-scan.ts`         | dispatcher-guard | detectUnescalatedIncident                                                                       | side-effecting (injector+recorder)                            | plant | preference |
| `turn-end-untaken-action-scan.ts`               | dispatcher-guard | detectReservedCategoryHalt, detectDestructiveNamedAction                                        | side-effecting (injector+recorder)                            | plant | preference |
| `turn-end-unwalked-task-scan.ts`                | dispatcher-guard | detectCliMintedIds, detectUnwalkedTasks                                                         | side-effecting (injector+recorder)                            | plant | preference |
| `two-strikes-record.ts`                         | standalone-hook  | detectOutcome                                                                                   | side-effecting (derived: writes fs / spawns)                  | plant | —          |
| `unowned-finding-scan.ts`                       | standalone-hook  | detectUnownedFindings, decideFindings                                                           | decides-only (derived: no fs write, no spawn)                 | plant | —          |
| `unrendered-result-field-scan.ts`               | dispatcher-guard | (no detect*/scan*/decide\* export — extraction unit needs a read)                               | side-effecting (recorder)                                     | plant | advisory   |
| `validate-task-spec.ts`                         | standalone-hook  | (no detect*/scan*/decide\* export — extraction unit needs a read)                               | decides-only (derived: no fs write, no spawn)                 | plant | —          |
| `verify-subagent-model.ts`                      | standalone-hook  | decideModelCheck                                                                                | side-effecting (derived: writes fs / spawns)                  | plant | —          |
| `wall-of-text-detector.ts`                      | dispatcher-guard | measureWallOfText, findOpeningPromptIndex                                                       | side-effecting (recorder)                                     | plant | preference |
| `warn-main-workspace-mutation.ts`               | standalone-hook  | parseModifiedTracked, decideMutation, buildAdvisory                                             | side-effecting (injector+recorder)                            | plant | advisory   |

### ADR-026 tier 1 — reaches persistence

These call `ensureHookDomainBootstrap`. Per the extraction effort's direction decision, a guard here must go through
that bootstrap and its acceptance evidence must show the guard **decided**, not merely ran.

`turn-end-bare-ref-scan.ts` calls the bootstrap to read configuration only; it opens no database.

<!-- prettier-ignore -->
| Module                                     | Role             | Extraction unit                                                   | Effects                                       | Plane | Tuning     |
| ------------------------------------------ | ---------------- | ----------------------------------------------------------------- | --------------------------------------------- | ----- | ---------- |
| `ask-routing-deferral-detector.ts`         | dispatcher-guard | findOfferShape, detectDeferralPhrases                             | side-effecting (injector+recorder)            | plant | preference |
| `calibration-review-cadence-detector.ts`   | dispatcher-guard | (no detect*/scan*/decide\* export — extraction unit needs a read) | decides-only (injector)                       | plant | advisory   |
| `code-mechanism-assertion-detector.ts`     | dispatcher-guard | detectRelayContext, detectCodeMechanismAssertion                  | side-effecting (injector+recorder)            | plant | advisory   |
| `constructed-identifier-batch-detector.ts` | dispatcher-guard | findConsumeSpec, detectBatchedMintAndConsume                      | side-effecting (recorder)                     | plant | advisory   |
| `detect-cli-mcp-substitution.ts`           | dispatcher-guard | scanCommand                                                       | side-effecting (recorder)                     | plant | advisory   |
| `duplicate-signature-scan.ts`              | dispatcher-guard | scanForSignatureMatches                                           | side-effecting (recorder)                     | plant | advisory   |
| `gate-walk-provenance.ts`                  | standalone-hook  | classifyGateWalk, classifyMerge                                   | side-effecting (derived: writes fs / spawns)  | plant | —          |
| `knowledge-acquisition-detector.ts`        | dispatcher-guard | findKeywordOverlap, findAllKeywordOverlaps                        | side-effecting (recorder)                     | plant | advisory   |
| `record-agent-dispatch.ts`                 | dispatcher-guard | (no detect*/scan*/decide\* export — extraction unit needs a read) | side-effecting (recorder)                     | plant | invariant  |
| `record-subagent-invocation.ts`            | standalone-hook  | decideRecordingAction, classifyAndRecord                          | side-effecting (derived: writes fs / spawns)  | plant | —          |
| `retrospective-trigger-scanner.ts`         | dispatcher-guard | detectTriggerPhrases, detectTriggerPhrasesWithNomination          | side-effecting (injector+recorder)            | plant | preference |
| `retrospective-user-correction.ts`         | library          | detectUserCorrectionByMeaning, firingUserPrompt                   | decides-only (derived: no fs write, no spawn) | plant | preference |
| `stale-signal-sweep.ts`                    | dispatcher-guard | (no detect*/scan*/decide\* export — extraction unit needs a read) | side-effecting (recorder)                     | plant | advisory   |
| `stamp-pr-author-link.ts`                  | standalone-hook  | (no detect*/scan*/decide\* export — extraction unit needs a read) | decides-only (derived: no fs write, no spawn) | plant | —          |
| `stamp-session-creator-link.ts`            | standalone-hook  | (no detect*/scan*/decide\* export — extraction unit needs a read) | side-effecting (derived: writes fs / spawns)  | plant | —          |
| `turn-end-bare-ref-scan.ts`                | dispatcher-guard | (no detect*/scan*/decide\* export — extraction unit needs a read) | side-effecting (injector+recorder)            | plant | advisory   |
| `turn-end-own-work-check.ts`               | dispatcher-guard | decideOwnWork, findClosingQuestion                                | side-effecting (recorder)                     | plant | preference |
| `turn-end-stale-state-assertion-scan.ts`   | dispatcher-guard | findPendingClaims, classifyResolved                               | side-effecting (recorder)                     | plant | advisory   |
| `turn-end-unwaited-ask-check.ts`           | dispatcher-guard | decideUnwaitedAsks                                                | side-effecting (injector+recorder)            | plant | preference |
| `warn-peer-task-activity.ts`               | standalone-hook  | decidePeerActivity, callerSessionIdFromCwd                        | side-effecting (injector+recorder)            | plant | advisory   |
| `warn-stale-forward-reference.ts`          | standalone-hook  | findForwardReferences, decideStaleForwardReference                | side-effecting (injector+recorder)            | plant | advisory   |
| `warn-unwired-task-relationship.ts`        | dispatcher-guard | findRelationshipAssertions, isDischarged                          | side-effecting (recorder)                     | plant | advisory   |

## immovable

<!-- prettier-ignore -->
| Module                                    | Role                | Reason                                                                                                                                                                                                                                                                                             | Effects                                       | Plane   |
| ----------------------------------------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- | ------- |
| `actionables-block.ts`                    | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `agent-dispatch-stamp.ts`                 | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `agent-launch-join.ts`                    | store               | no decision to lift — local state store; its content is an effect, not a verdict.                                                                                                                                                                                                                  | side-effecting (derived: writes fs / spawns)  | plant   |
| `always-loaded-size.ts`                   | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | side-effecting (derived: writes fs / spawns)  | plant   |
| `antigravity-bridge.ts`                   | library             | host-lifecycle entity — RFC §What never migrates: these keep the relay forever. It IS the harness binding, so there is no decision to relocate.                                                                                                                                                    | side-effecting (derived: writes fs / spawns)  | plant   |
| `antigravity-file-rules.ts`               | standalone-hook     | no decision to lift — hands a file to `createScopedRuleDelivery` in domain, which chooses the rules, and remembers in the chat's scratch folder what it showed.                                                                                                                                    | side-effecting (derived: writes fs / spawns)  | plant   |
| `antigravity-memory.ts`                   | standalone-hook     | no decision to lift — starts the lookup of `memory-search.ts` with a shorter limit.                                                                                                                                                                                                                | decides-only (derived: no fs write, no spawn) | plant   |
| `antigravity-new-message.ts`              | library             | no decision to lift — local state: the last message a chat's hooks have handled. Built-in imports only, for `antigravity-bridge.ts`.                                                                                                                                                               | side-effecting (derived: writes fs / spawns)  | plant   |
| `antigravity-transcript.ts`               | library             | no decision to lift — it turns Antigravity's record of a chat into Claude Code's lines, for the checks that read the chat. Same binding as `antigravity-bridge.ts`.                                                                                                                                | side-effecting (derived: writes fs / spawns)  | plant   |
| `armed-watcher.ts`                        | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `ask-conversation-map.ts`                 | store               | no decision to lift — local state store; its content is an effect, not a verdict.                                                                                                                                                                                                                  | side-effecting (derived: writes fs / spawns)  | plant   |
| `ask-grant-store.ts`                      | store               | no decision to lift — local state store; its content is an effect, not a verdict.                                                                                                                                                                                                                  | side-effecting (derived: writes fs / spawns)  | plant   |
| `ask-verification.ts`                     | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `authored-spec-text.ts`                   | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | side-effecting (derived: writes fs / spawns)  | plant   |
| `bare-entity-ref-scan.ts`                 | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `branch-freshness-context.ts`             | library             | Resolves the workspace named by a tool and formats the branch freshness result.                                                                                                                                                                                                                    | decides-only (derived: no fs write, no spawn) | plant   |
| `branch-freshness-integration.ts`         | library             | Verifies local history against the live Git destination for the branch freshness guard.                                                                                                                                                                                                            | decides-only (derived: no fs write, no spawn) | plant   |
| `canary-dispositions.ts`                  | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `canary-runner.ts`                        | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | side-effecting (derived: writes fs / spawns)  | plant   |
| `canary-transcript.ts`                    | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `check-branch-fresh.ts`                   | standalone-hook     | Untransportable local context: runs real `git merge`/`git merge --abort` in the working tree. RFC §What's still open lists this guard as 'likely stays fat' — an OPEN question, not the exclusion list; classified immovable here on the observed git-in-worktree behaviour, not on RFC authority. | decides-only (derived: no fs write, no spawn) | plant   |
| `claim-provenance-corpus-fixtures.ts`     | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `code-mechanism-assertion-dedup-store.ts` | store               | no decision to lift — local state store; its content is an effect, not a verdict.                                                                                                                                                                                                                  | side-effecting (derived: writes fs / spawns)  | plant   |
| `command-shape.ts`                        | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `sed-awk-script.ts`                       | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `compaction-note-context.ts`              | library             | no decision to lift — library consumed by `session-start.ts`; the text it hands a chat after a compaction is put together by `afterCompactionText` in domain.                                                                                                                                      | side-effecting (derived: writes fs / spawns)  | plant   |
| `consumer-account-evidence.ts`            | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `coverage-claim-path-detector.ts`         | standalone-guard    | no decision to lift — the decision is `coverage-claim-path.ts`, already movable; this is its entry point (reads stdin, writes the calibration log).                                                                                                                                                | side-effecting (derived: writes fs)           | plant   |
| `coverage-receipt.ts`                     | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `deploy-surface-detector.ts`              | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `dispatch-intent-store.ts`                | store               | no decision to lift — local state store; its content is an effect, not a verdict.                                                                                                                                                                                                                  | side-effecting (derived: writes fs / spawns)  | plant   |
| `dispatch-pretooluse.ts`                  | dispatch-entrypoint | host-lifecycle entity — RFC §What never migrates: these keep the relay forever. It IS the harness binding, so there is no decision to relocate.                                                                                                                                                    | decides-only (derived: no fs write, no spawn) | plant   |
| `dispatch-stop.ts`                        | dispatch-entrypoint | host-lifecycle entity — RFC §What never migrates: these keep the relay forever. It IS the harness binding, so there is no decision to relocate.                                                                                                                                                    | decides-only (derived: no fs write, no spawn) | plant   |
| `dispatch-timeout-budget.ts`              | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `dispatch-userpromptsubmit.ts`            | dispatch-entrypoint | host-lifecycle entity — RFC §What never migrates: these keep the relay forever. It IS the harness binding, so there is no decision to relocate.                                                                                                                                                    | decides-only (derived: no fs write, no spawn) | plant   |
| `dispatcher.ts`                           | dispatcher          | host-lifecycle entity — RFC §What never migrates: these keep the relay forever. It IS the harness binding, so there is no decision to relocate.                                                                                                                                                    | side-effecting (derived: writes fs / spawns)  | plant   |
| `domain-bootstrap.ts`                     | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `duplicate-signature-tokens.ts`           | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `edited-file-paths.ts`                    | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `elision.ts`                              | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `entity-linkify.ts`                       | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `evidence-provenance-table.ts`            | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `fire-log.ts`                             | store               | no decision to lift — local state store; its content is an effect, not a verdict.                                                                                                                                                                                                                  | side-effecting (derived: writes fs / spawns)  | plant   |
| `grok-conversation-identity.ts`           | library             | product-baseline closure — SPEC.md's observability-baseline rule: transitive imports must stay node-stdlib + same-directory, because the baseline runs from an arbitrary install path.                                                                                                             | side-effecting (derived: writes fs / spawns)  | product |
| `guard-events-ingest-on-session-end.ts`   | standalone-hook     | host-lifecycle entity — RFC §What never migrates: these keep the relay forever. It IS the harness binding, so there is no decision to relocate.                                                                                                                                                    | side-effecting (derived: writes fs / spawns)  | plant   |
| `guard-feedback-format.ts`                | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `guard-grant-store.ts`                    | store               | no decision to lift — local state store; its content is an effect, not a verdict.                                                                                                                                                                                                                  | side-effecting (derived: writes fs / spawns)  | plant   |
| `guard-health-escalation-notify-store.ts` | store               | no decision to lift — local state store; its content is an effect, not a verdict.                                                                                                                                                                                                                  | side-effecting (derived: writes fs / spawns)  | plant   |
| `guard-health.ts`                         | store               | no decision to lift — local state store; its content is an effect, not a verdict.                                                                                                                                                                                                                  | side-effecting (derived: writes fs / spawns)  | plant   |
| `guard-tuning-store.ts`                   | store               | no decision to lift — local state store; its content is an effect, not a verdict.                                                                                                                                                                                                                  | side-effecting (derived: writes fs / spawns)  | plant   |
| `hook-child-env.ts`                       | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `interceptor-coordinates.ts`              | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `interceptor-descriptions-command-string.ts` | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `interceptor-descriptions-settings.ts`    | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `interceptor-descriptions-prompt-injection.ts`| library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `interceptor-descriptions-precommit.ts`   | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `interceptor-descriptions-turn-end.ts`    | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `interceptor-descriptions.ts`             | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `interceptor-provenance-paths.ts`         | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `judged-input-capture.ts`                 | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `known-guard-names.ts`                    | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `known-override-env-vars.ts`              | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `linkify-liveness.ts`                     | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `linkify-message-display.ts`              | standalone-hook     | RFC §What never migrates — MessageDisplay (the streaming linkifier) is named on the exclusion list.                                                                                                                                                                                                | side-effecting (derived: writes fs / spawns)  | plant   |
| `markdown-sections.ts`                    | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `merge-gate-fire-log.ts`                  | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `merge-gate-task-resolution.ts`           | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | side-effecting (derived: writes fs / spawns)  | plant   |
| `merge-grant-store.ts`                    | store               | no decision to lift — local state store; its content is an effect, not a verdict.                                                                                                                                                                                                                  | side-effecting (derived: writes fs / spawns)  | plant   |
| `operator-deferral-fixtures.ts`           | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `output-label-tokens.ts`                  | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `parallel-work-guard-overrides.ts`        | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `parallel-work-guard-standalone.ts`       | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `permission-question.ts`                  | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `post-merge-pull.ts`                      | standalone-hook     | host-lifecycle entity — RFC §What never migrates: these keep the relay forever. It IS the harness binding, so there is no decision to relocate.                                                                                                                                                    | side-effecting (derived: writes fs / spawns)  | plant   |
| `post-session-start.ts`                   | standalone-hook     | host-lifecycle entity — RFC §What never migrates: these keep the relay forever. It IS the harness binding, so there is no decision to relocate.                                                                                                                                                    | side-effecting (derived: writes fs / spawns)  | plant   |
| `pr-context.ts`                           | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `pr-file-predicates.ts`                   | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `record-conversation-run-state.ts`        | standalone-hook     | product-baseline closure — SPEC.md's observability-baseline rule: transitive imports must stay node-stdlib + same-directory, because the baseline runs from an arbitrary install path.                                                                                                             | side-effecting (derived: writes fs / spawns)  | product |
| `registry-command-string-guards.ts`       | registry            | no decision to lift — declarative wiring (ADR-028 D2's single source of truth for guard name/matcher/budget).                                                                                                                                                                                      | decides-only (derived: no fs write, no spawn) | plant   |
| `registry-delegation-guards.ts`           | registry            | no decision to lift — declarative wiring (ADR-028 D2's single source of truth for guard name/matcher/budget).                                                                                                                                                                                      | decides-only (derived: no fs write, no spawn) | plant   |
| `registry-effects.ts`                     | registry            | no decision to lift — declarative wiring (ADR-028 D2's single source of truth for guard name/matcher/budget).                                                                                                                                                                                      | decides-only (derived: no fs write, no spawn) | plant   |
| `registry-matcher-pairs.ts`               | registry            | no decision to lift — declarative wiring (ADR-028 D2's single source of truth for guard name/matcher/budget).                                                                                                                                                                                      | decides-only (derived: no fs write, no spawn) | plant   |
| `registry-pr-create-guards.ts`            | registry            | no decision to lift — declarative wiring (ADR-028 D2's single source of truth for guard name/matcher/budget).                                                                                                                                                                                      | decides-only (derived: no fs write, no spawn) | plant   |
| `registry-prompt-injection-guards.ts`     | registry            | no decision to lift — declarative wiring (ADR-028 D2's single source of truth for guard name/matcher/budget).                                                                                                                                                                                      | side-effecting (derived: writes fs / spawns)  | plant   |
| `registry-prompt-scan-guards.ts`          | registry            | no decision to lift — declarative wiring (ADR-028 D2's single source of truth for guard name/matcher/budget).                                                                                                                                                                                      | side-effecting (derived: writes fs / spawns)  | plant   |
| `registry-task-create-guards.ts`          | registry            | no decision to lift — declarative wiring (ADR-028 D2's single source of truth for guard name/matcher/budget).                                                                                                                                                                                      | decides-only (derived: no fs write, no spawn) | plant   |
| `registry-turn-end-guards.ts`             | registry            | no decision to lift — declarative wiring (ADR-028 D2's single source of truth for guard name/matcher/budget).                                                                                                                                                                                      | decides-only (derived: no fs write, no spawn) | plant   |
| `registry.ts`                             | registry            | no decision to lift — declarative wiring (ADR-028 D2's single source of truth for guard name/matcher/budget).                                                                                                                                                                                      | side-effecting (derived: writes fs / spawns)  | plant   |
| `render-path-evidence.ts`                 | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `session-end-common.ts`                   | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `session-start.ts`                        | standalone-hook     | host-lifecycle entity — RFC §What never migrates: these keep the relay forever. It IS the harness binding, so there is no decision to relocate.                                                                                                                                                    | side-effecting (derived: writes fs / spawns)  | plant   |
| `standalone-dup-probe.ts`                 | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `success-criteria-coverage.ts`            | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `task-statuses.ts`                        | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `test-first-evidence.ts`                  | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `transcript-ingest-on-session-end.ts`     | standalone-hook     | product-baseline closure — SPEC.md's observability-baseline rule: transitive imports must stay node-stdlib + same-directory, because the baseline runs from an arbitrary install path.                                                                                                             | side-effecting (derived: writes fs / spawns)  | product |
| `transcript-reader.ts`                    | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `transcript.ts`                           | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `turn-anchor-store.ts`                    | store               | no decision to lift — local state store; its content is an effect, not a verdict.                                                                                                                                                                                                                  | side-effecting (derived: writes fs / spawns)  | plant   |
| `turn-end-scan-store.ts`                  | store               | no decision to lift — local state store; its content is an effect, not a verdict.                                                                                                                                                                                                                  | side-effecting (derived: writes fs / spawns)  | plant   |
| `typecheck-on-edit.ts`                    | standalone-hook     | host-lifecycle entity — RFC §What never migrates: these keep the relay forever. It IS the harness binding, so there is no decision to relocate.                                                                                                                                                    | side-effecting (derived: writes fs / spawns)  | plant   |
| `typecheck-on-stop.ts`                    | standalone-hook     | host-lifecycle entity — RFC §What never migrates: these keep the relay forever. It IS the harness binding, so there is no decision to relocate.                                                                                                                                                    | side-effecting (derived: writes fs / spawns)  | plant   |
| `typecheck-proof.ts`                      | store               | no decision to lift — local state store; its content is an effect, not a verdict.                                                                                                                                                                                                                  | side-effecting (derived: writes fs / spawns)  | plant   |
| `types.ts`                                | library             | product-baseline closure — SPEC.md's observability-baseline rule: transitive imports must stay node-stdlib + same-directory, because the baseline runs from an arbitrary install path.                                                                                                             | side-effecting (derived: writes fs / spawns)  | product |
| `unchecked-unknown.ts`                    | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |
| `unrendered-result-fields.ts`             | library             | no decision to lift — shared library consumed by guards.                                                                                                                                                                                                                                           | decides-only (derived: no fs write, no spawn) | plant   |

## Divergence: matched by the pinned grep, no import

Every module below is inside the pinned `60` and reaches no domain code. Listed because the grep
figure is carried as a cross-check with its divergences named.

**Scope: the `.minsky/hooks/` source-of-truth twin only**. Every module name in
this document — this table and the three bucket tables alike — refers to `.minsky/hooks/<name>`,
which is what the parent task defines as the unit ("`.claude/hooks/**` generated output — the source tree
`.minsky/hooks/**` is the unit"). The census test agrees structurally rather than by convention: it
enumerates `HOOKS_DIR`, which resolves to `.minsky/hooks`, so a generated twin is never counted and
a change to the generator's naming cannot silently add or drop rows here.

<!-- prettier-ignore -->
| Module                                         | Bucket    |
| ---------------------------------------------- | --------- |
| `agent-dispatch-stamp.ts`                      | movable   |
| `ask-conversation-map.ts`                      | immovable |
| `ask-grant-store.ts`                           | immovable |
| `ask-verification.ts`                          | immovable |
| `block-secret-file-read.ts`                    | movable   |
| `claim-provenance-corpus-fixtures.ts`          | immovable |
| `code-mechanism-assertion-dedup-store.ts`      | immovable |
| `context-fill-gauge.ts`                        | movable   |
| `coverage-claim-path-detector.ts`              | immovable |
| `coverage-claim-path.ts`                       | movable   |
| `coverage-receipt.ts`                          | immovable |
| `dispatch-pretooluse.ts`                       | immovable |
| `dispatcher.ts`                                | immovable |
| `drive-ready-to-implementation.ts`             | movable   |
| `duplicate-signature-tokens.ts`                | immovable |
| `enumeration-scope-check.ts`                   | movable   |
| `fire-log.ts`                                  | immovable |
| `guard-grant-store.ts`                         | immovable |
| `hook-child-env.ts`                            | immovable |
| `inject-memory-capture.ts`                     | movable   |
| `inject-success-criteria.ts`                   | movable   |
| `known-guard-names.ts`                         | immovable |
| `known-override-env-vars.ts`                   | immovable |
| `merge-gate-task-resolution.ts`                | immovable |
| `merge-grant-store.ts`                         | immovable |
| `nonexistent-search-path-detector.ts`          | movable   |
| `parallel-work-guard-standalone.ts`            | immovable |
| `parallel-work-guard.ts`                       | movable   |
| `record-conversation-run-state.ts`             | immovable |
| `registry-prompt-scan-guards.ts`               | immovable |
| `registry-task-create-guards.ts`               | immovable |
| `registry.ts`                                  | immovable |
| `require-execution-evidence-before-merge.ts`   | movable   |
| `require-growth-justification-before-merge.ts` | movable   |
| `require-review-before-merge.ts`               | movable   |
| `unrendered-result-fields.ts`                  | immovable |
| `verify-subagent-model.ts`                     | movable   |

## Real domain importers

<!-- prettier-ignore -->
| Module                                        | Bucket         | Persistence |
| --------------------------------------------- | -------------- | ----------- |
| `block-github-mcp-pr-writes.ts`               | already-domain | —           |
| `standing-goal.ts`                            | already-domain | —           |
| `block-nested-fork-dispatch.ts`               | already-domain | —           |
| `cloud-join-message.ts`                       | already-domain | —           |
| `build-claim-injection-detector.ts`           | movable        | no          |
| `antigravity-file-rules.ts`                   | immovable      | —           |
| `antigravity-memory.ts`                       | immovable      | —           |
| `check-branch-fresh.ts`                       | immovable      | —           |
| `dispatch-intent-store.ts`                    | immovable      | —           |
| `dispatch-intent-write-gate.ts`               | already-domain | —           |
| `drive-pr-to-convergence.ts`                  | already-domain | —           |
| `check-generated-file-edit.ts`                | movable        | no          |
| `check-task-spec-read.ts`                     | movable        | no          |
| `code-mechanism-assertion-detector.ts`        | movable        | yes         |
| `compaction-note-context.ts`                  | immovable      | —           |
| `constructed-identifier-batch-detector.ts`    | movable        | yes         |
| `cross-turn-hedge-detector.ts`                | already-domain | —           |
| `deploy-surface-detector.ts`                  | immovable      | —           |
| `deploy-verification-after-merge.ts`          | movable        | no          |
| `domain-bootstrap.ts`                         | immovable      | —           |
| `duplicate-signature-scan.ts`                 | movable        | yes         |
| `flakiness-control-detector.ts`               | already-domain | —           |
| `gate-walk-provenance.ts`                     | movable        | yes         |
| `handed-back-work-check.ts`                   | movable        | no          |
| `handed-over-step.ts`                         | movable        | no          |
| `knowledge-acquisition-detector.ts`           | movable        | yes         |
| `memory-search.ts`                            | movable        | no          |
| `negative-existence-claim-detector.ts`        | already-domain | —           |
| `operator-deferral-detector.ts`               | movable        | no          |
| `post-merge-unasked-direction-scan.ts`        | already-domain | —           |
| `record-agent-dispatch.ts`                    | movable        | yes         |
| `record-subagent-invocation.ts`               | movable        | yes         |
| `require-deploy-verification-before-merge.ts` | movable        | no          |
| `retrospective-trigger-scanner.ts`            | movable        | yes         |
| `retrospective-user-correction.ts`            | movable        | yes         |
| `secret-request-in-chat-detector.ts`          | already-domain | —           |
| `session-end-common.ts`                       | immovable      | —           |
| `spec-criterion-claim-detector.ts`            | already-domain | —           |
| `stale-signal-sweep.ts`                       | movable        | yes         |
| `stamp-pr-author-link.ts`                     | movable        | yes         |
| `stamp-session-creator-link.ts`               | movable        | yes         |
| `standalone-dup-probe.ts`                     | immovable      | —           |
| `task-statuses.ts`                            | immovable      | —           |
| `tasks-status-set-guard.ts`                   | already-domain | —           |
| `turn-end-own-work-check.ts`                  | movable        | yes         |
| `turn-end-stale-state-assertion-scan.ts`      | movable        | yes         |
| `turn-end-unwaited-ask-check.ts`              | movable        | yes         |
| `two-strikes-record.ts`                       | movable        | no          |
| `unchecked-unknown.ts`                        | immovable      | —           |
| `warn-bare-prohibition-dispatch.ts`           | already-domain | —           |

## Cross-checks against the two required sources

The immovable set is checked against both, with agreements and divergences
recorded.

**Thin-hooks RFC §What never migrates** (Notion `3b9937f0-3cb4-81a1-8604-c32c862a0329`, Accepted
2026-08-11, rev. 3) names three things. Agreement on all three:

- _Host-lifecycle entities keep the relay forever_ — the dispatcher, its three entrypoints, and the
  session/merge/typecheck hooks are immovable here.
- _Pre-commit/husky is excluded outright_ — out of this census's population; `.minsky/hooks/` holds
  no husky module, so there is nothing to classify.
- _MessageDisplay (the streaming linkifier)_ — `linkify-message-display.ts`, immovable, RFC cited.

**Divergence, recorded rather than resolved.** The branch-freshness guard is commonly cited as being
on that exclusion list. It is not: the RFC puts it under **§What's still open** — "guards needing
untransportable local context (the branch-freshness guard runs real git merges in the working tree;
likely stays fat)" — an open question carrying a hedge. `check-branch-fresh.ts` is classified
immovable here on its observed behaviour, and the reason cell says so instead of citing RFC authority
the source does not give. The parent task's success criteria carry the same conflation and are annotated.

**`.minsky/hooks/SPEC.md`'s observability-baseline rule** — the product tier `minsky init` provisions
for other Minsky-managed projects. Agreement: the closure members
(`record-conversation-run-state.ts`, `grok-conversation-identity.ts`, `transcript-ingest-on-session-end.ts`, `types.ts`) are immovable.
This is the source the RFC could not supply — it is a module-resolution fact, not a convention, and it
survives the retirement of the self-containment invariant because the baseline runs from an
arbitrary install path where no `packages/domain` resolves.

## Sources

- The parent hook-extraction task — its §Direction decision (principal-authorized) is the authorization.
- `docs/architecture/adr-026-dependency-injection-convention.md` — the tier-1/tier-2 split.
- `docs/architecture/adr-028-guard-hook-dispatcher-consolidation.md` — D2 (the registry as source of
  truth) and the 2026-08-20 amendment retiring self-containment.
- `.minsky/hooks/SPEC.md` §System Overview item 2 — the observability-baseline rule.
- `.minsky/hooks/test-support/baseline-roots.ts` — `BASELINE_ROOTS`, used by this inventory's test and by
  `self-containment.test.ts`.
- Thin-hooks RFC (Notion `3b9937f0-3cb4-81a1-8604-c32c862a0329`, Accepted 2026-08-11, rev. 3).
