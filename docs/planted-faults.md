# Planted faults: do the selected tests find them?

Two checks run only the tests that they select for a change: the [quick check for a push](push-check.md)
(`scripts/check-push.ts`) and the gate before a push (`scripts/run-tests-gated.ts`).
`scripts/planted-faults.ts` measures both selections. It puts one fault at a time into a scratch copy
of the repository, asks both checks which tests they would run, and runs each selection until a test
catches the fault or the selection is exhausted.

```bash
# Test every fault. When either check misses one, run the suite on that fault alone.
# Compare the verdicts with the table below.
bun scripts/planted-faults.ts --full

# The same, and the new table goes into this document
bun scripts/planted-faults.ts --full --write

# Save progress in a new folder. Resume only on the same clean commit.
bun scripts/planted-faults.ts --full --copies 1 --work /tmp/my-measurement
bun scripts/planted-faults.ts --full --copies 1 --work /tmp/my-measurement --resume

# Check selected tests for some faults without replacing the published table
bun scripts/planted-faults.ts --only domain-ssh-origin,hook-notebook
```

Only a full run without `--only` can replace the table. A test process that does not report
a result stops the run. Its absence cannot establish a catch or a gap.

The faults are in `scripts/planted-faults.list.ts`. Each is a small change of behaviour. None is a
type error, because the type check finds those whatever tests run.

## The verdicts

| Verdict         | Meaning                                                                                      |
| --------------- | -------------------------------------------------------------------------------------------- |
| caught          | A selected test fails, again when it runs alone, and passes without the fault                |
| selection fault | A test fails that the check runs for other changes, and it did not select it for this one    |
| suite not run   | The failing test is in a suite that the check never runs                                     |
| no test fails   | Every test ran, and none failed because of the fault: a gap in the tests                     |
| no fault        | It turned out that nobody can notice the change                                              |
| not determined  | The tests that name the file pass, and the others did not run, or fail without the fault too |

The number behind a verdict is how many test files the check selects. "all" means that it does not
trust its selection for this change and runs every test.

## What the results say

On December 25, 2026, the quick check caught 24 of the 29 faults that a test found. The gate
caught 17. The first run covered 45 faults on commit `241db0b17`. Its 29 independent full passes
each ran 2,442 test files. Two targets had changed since the list was written. We updated only
their fault definitions and ran those two on the same application code. Both checks caught both.

|                                               | Quick check | Gate     |
| --------------------------------------------- | ----------- | -------- |
| Caught, of the 29 faults that some test finds | 24          | 17       |
| Caught, excluding suites the check never runs | 24 of 24    | 17 of 18 |

- The quick check missed five faults in `evals` and `deploy/minikube`, which have separate CI jobs.
- The gate missed 12. Eleven are in suites it never runs. The other is a selection fault.
- No test found 16 faults. One case remains inconclusive and one change had no observable effect.

### Where the gate missed a test

For `script-tab-watcher`, the test starts a shell script by path. Bun 1.5.0's
`bun test --changed` did not select it. The quick check followed the path and found the test.

In the previous run, the gate missed `domain-ask-digest` when a test depended on a workspace
package import. The digest now lives in `receipt-digest.ts`, and the gate selected
`edit.receipt.test.ts`. This result says nothing about whether Bun follows workspace package
imports in general. Both checks also caught `rule-not-loaded` through `short-text-drift.test.ts`.

### Faults that no test finds

These are leads for new tests. Each describes a change that passed the measured suite.

- `packages/domain/src/capacity/advice.ts`: work that takes exactly what is left is not over the limit
- `packages/domain/src/capacity/codex-source.ts`: a reset time of 0 is refused
- `src/adapters/shared/commands/session/apply-post-merge-state-sync-command.ts`: the workspace is
  cleaned up when nobody says otherwise
- `src/adapters/shared/commands/memory/index.ts`: without a mode, a text is appended and does not
  replace the section
- `.minsky/hooks/session-end-common.ts`: a blank `MINSKY_STATE_DIR` counts as none
- `src/cockpit/web/widgets/McpServerStatus.tsx`: a server that keeps restarting is shown as down
- `src/cockpit/web/widgets/EmbeddingsHealth.tsx`: the share that is indexed
- `src/cockpit/web/components/SortIndicator.tsx`: which way the arrow points
- `src/cockpit/routes/embeddings.ts`: the upper end of `?limit=`
- `src/cockpit/routes/work-packages.ts`: a claim is recorded for the one who made it
- `src/cockpit/routes/context-inspector.ts`: a window before turn 0 is allowed
- `scripts/run-worker-interval.ts`: a last flag without a value is refused
- `.minsky/rules/efficient-database-queries.mdc`: for which folders the rule is given
- `.github/workflows/deploy-reviewer.yml`: a change of the shared package deploys the reviewer
- `packages/domain/src/storage/migrations/pg/0126_colorful_stature.sql`: the column has the type that
  the code reads
- `evals/feasibility/vercel_hooks/verdict.ts`: a refusal that did not protect the file does not count

Not determined is the time limit of the wait for a deployment (`deployment.ts`): a test that names
the file, `reviewer-watch.config.test.ts`, fails in the scratch copy without any fault. Why is not
known yet.

## What this cannot see

- One fault says something about one place in one file. The list is no sample of all changes, so the
  rates are no estimate of how often a push goes wrong. Half of the faults are made up.
- A repair that is undone had a test written for it, so such a fault is easier to find than others.
- Each selection stops when one test confirms the fault. The table does not say how many tests would
  fail, and the selection is not judged by whether it has all of them.
- The tests under `tests/integration` and `infra`, the Python tests under `evals`, and the jobs of CI
  that are no test files do not run here. "No test fails" does not speak for them. A changed column
  type, for example, can still be found by the CI job that compares a new database with the
  migrations.
- Tests run in UTC only, and not in the second time zone of the quick check.
- With `--full`, the runner tests one fault at a time. A failing test has to fail again alone
  and pass on unchanged code before it counts. The runner treats failures near the changed file
  that also occur on unchanged code as inconclusive when no test catches the fault.
- The scratch copy lacks the files of this tool itself. A test that names a file of the list would
  otherwise be selected for it.

## The table

<!-- table: written by scripts/planted-faults.ts -->

| Fault                  | File                                                                                         | What goes wrong                                                             | Source   | Quick check              | Gate                 | Failing test                                                       |
| ---------------------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | -------- | ------------------------ | -------------------- | ------------------------------------------------------------------ |
| domain-ssh-origin      | `packages/domain/src/project/slug.ts`                                                        | an ssh:// origin no longer gives owner and name of the repository           | undone   | caught (770)             | caught (239)         | `packages/domain/src/project/identity.test.ts`                     |
| domain-scrubber-word   | `packages/domain/src/transcripts/credential-scrubber.ts`                                     | words such as task-status-... are masked as keys again                      | undone   | caught (637)             | caught (142)         | `packages/domain/src/transcripts/credential-scrubber.test.ts`      |
| domain-advice-band     | `packages/domain/src/capacity/advice.ts`                                                     | work that takes exactly what is left is called over the limit               | made up  | no test fails (221)      | no test fails (98)   | none                                                               |
| domain-surplus-pool    | `packages/domain/src/capacity/surplus-opportunity.ts`                                        | a pool that does not serve the job's model no longer stops the suggestion   | modelled | caught (97)              | caught (83)          | `packages/domain/src/capacity/surplus-opportunity.test.ts`         |
| domain-codex-reset     | `packages/domain/src/capacity/codex-source.ts`                                               | a reset time of 0 is taken for an instant in 1970                           | modelled | no test fails (250)      | no test fails (128)  | none                                                               |
| domain-push-overlap    | `packages/domain/src/git/push-overlap.ts`                                                    | files that a merge of main brought count as the branch's own work           | undone   | caught (302)             | caught (93)          | `packages/domain/src/session/session-commit-freshness.test.ts`     |
| domain-ask-digest      | `packages/domain/src/ask/receipt-digest.ts`                                                  | an ask that was moved to another task still counts as the one waited for    | modelled | caught (578)             | caught (130)         | `packages/domain/src/ask/edit.receipt.test.ts`                     |
| domain-draft-reason    | `packages/domain/src/session/session-pr-operations.ts`                                       | a draft without a body loses the reason why it is a draft                   | modelled | no fault (326)           | no fault (110)       | none                                                               |
| command-search-dash    | `src/adapters/mcp/session-workspace.ts`                                                      | a search text that begins with a dash is read as an option of ripgrep       | undone   | caught (171)             | caught (93)          | `src/adapters/mcp/session-workspace.grep-search-arguments.test.ts` |
| command-sync-cleanup   | `src/adapters/shared/commands/session/apply-post-merge-state-sync-command.ts`                | workspaces of merged pull requests are no longer cleaned up                 | modelled | no test fails (162)      | no test fails (87)   | none                                                               |
| command-deploy-timeout | `src/adapters/shared/commands/deployment.ts`                                                 | the wait for a deployment gives up after one minute, not ten                | made up  | not determined (164)     | not determined (89)  | none                                                               |
| command-draft-default  | `src/adapters/shared/commands/session/session-parameters.ts`                                 | every new pull request is a draft                                           | made up  | caught (195)             | caught (118)         | `src/adapters/shared/commands/session/pr-create-draft.test.ts`     |
| command-patch-mode     | `src/adapters/shared/commands/memory/index.ts`                                               | an addition to a memory without a mode replaces the section                 | made up  | no test fails (195)      | no test fails (112)  | none                                                               |
| hook-notebook          | `.minsky/hooks/require-session-for-main-workspace-edits.ts`                                  | a notebook in the main checkout can be edited                               | undone   | caught (427)             | suite not run (99)   | `.minsky/hooks/require-session-for-main-workspace-edits.test.ts`   |
| hook-kill-threshold    | `.minsky/hooks/block-bulk-process-kill.ts`                                                   | a command that ends three processes at once is let through                  | made up  | caught (427)             | caught (99)          | `scripts/run-guard-canaries.test.ts`                               |
| hook-kill-redirect     | `.minsky/hooks/block-bulk-process-kill.ts`                                                   | the file behind > counts as one more process to end                         | undone   | caught (427)             | suite not run (99)   | `.minsky/hooks/block-bulk-process-kill.test.ts`                    |
| hook-state-folder      | `.minsky/hooks/session-end-common.ts`                                                        | a blank MINSKY_STATE_DIR makes the hooks write into the current folder      | made up  | no test fails (160)      | no test fails (81)   | none                                                               |
| component-crash-loop   | `src/cockpit/web/widgets/McpServerStatus.tsx`                                                | a server that keeps restarting is shown as healthy                          | modelled | no test fails (171)      | no test fails (81)   | none                                                               |
| component-last-page    | `src/cockpit/web/components/PaginationBar.tsx`                                               | the last page offers a next page                                            | made up  | caught (183)             | suite not run (81)   | `src/cockpit/web/components/PaginationBar.test.tsx`                |
| component-coverage     | `src/cockpit/web/widgets/EmbeddingsHealth.tsx`                                               | half of the tasks indexed is shown as 200%                                  | made up  | no test fails (171)      | no test fails (81)   | none                                                               |
| component-sort-arrow   | `src/cockpit/web/components/SortIndicator.tsx`                                               | the arrow in the head of a sorted column points the wrong way               | made up  | no test fails (183)      | no test fails (81)   | none                                                               |
| route-ask-limit        | `src/cockpit/routes/asks.ts`                                                                 | ?limit= no longer has an upper end                                          | made up  | caught (190)             | caught (105)         | `src/cockpit/routes/asks.test.ts`                                  |
| route-embedding-limit  | `src/cockpit/routes/embeddings.ts`                                                           | the list of embedding errors can be asked for without an upper end          | made up  | no test fails (188)      | no test fails (104)  | none                                                               |
| route-claimant         | `src/cockpit/routes/work-packages.ts`                                                        | a claim is recorded for the operator, whoever made it                       | made up  | no test fails (188)      | no test fails (104)  | none                                                               |
| route-window-start     | `src/cockpit/routes/context-inspector.ts`                                                    | the window before turn 0 is refused                                         | made up  | no test fails (188)      | no test fails (104)  | none                                                               |
| script-npm-age         | `scripts/check-npm-staleness.ts`                                                             | the published package is called stale one day early                         | made up  | caught (96)              | caught (82)          | `scripts/check-npm-staleness.test.ts`                              |
| script-leftovers       | `scripts/lib/temp-leftovers.ts`                                                              | of a folder in a folder, the inner one is reported and the outer one is not | made up  | caught (all 2411)        | caught (92)          | `scripts/lib/temp-leftovers.test.ts`                               |
| script-worker-flags    | `scripts/run-worker-interval.ts`                                                             | a last flag without a value is no longer refused                            | made up  | no test fails (95)       | no test fails (81)   | none                                                               |
| script-tab-watcher     | `scripts/tab-watcher/tab-watcher.sh`                                                         | the job fails whenever no Claude program runs                               | undone   | caught (98)              | selection fault (81) | `scripts/tab-watcher/snapshot-grouping.test.ts`                    |
| rule-lost-folder       | `.minsky/rules/efficient-database-queries.mdc`                                               | whoever edits the reviewer no longer gets the rule about database reads     | made up  | no test fails (159)      | no test fails (81)   | none                                                               |
| rule-not-loaded        | `.minsky/rules/bun_over_node.mdc`                                                            | the rule to use Bun is no longer in every chat                              | made up  | caught (191)             | caught (81)          | `packages/domain/src/compile/short-text-drift.test.ts`             |
| rule-copy-differs      | `.minsky/rules/key-workflows.mdc`                                                            | the copy of the list of reserved decisions lacks one                        | made up  | caught (192)             | caught (81)          | `packages/domain/src/rules/corpus.test.ts`                         |
| workflow-not-watched   | `.github/workflows/main-watch.yml`                                                           | nobody is told when that workflow fails on main                             | undone   | caught (160)             | caught (81)          | `scripts/ci/main-watch-workflows.test.ts`                          |
| workflow-cancelled-leg | `.github/workflows/ci.yml`                                                                   | the test check is green although a part of it was cancelled                 | made up  | caught (647)             | caught (81)          | `tests/architecture/ci-gates.test.ts`                              |
| workflow-lost-trigger  | `.github/workflows/deploy-reviewer.yml`                                                      | a change of the shared package no longer deploys the reviewer               | made up  | no test fails (555)      | no test fails (81)   | none                                                               |
| migration-enum-value   | `packages/domain/src/storage/migrations/pg/0063_authorization-policy-covered-event-type.sql` | the database refuses an event that the code writes                          | made up  | caught (all 2411)        | caught (81)          | `packages/domain/src/storage/schemas/enum-drift.test.ts`           |
| migration-check-list   | `packages/domain/src/storage/migrations/pg/0028_add_type_check_to_task_relationships.sql`    | the database refuses a parent of a task                                     | made up  | caught (all 2411)        | caught (81)          | `packages/domain/src/storage/schemas/enum-drift.test.ts`           |
| migration-column-type  | `packages/domain/src/storage/migrations/pg/0126_colorful_stature.sql`                        | a column has another type than the code reads                               | made up  | no test fails (all 2411) | no test fails (81)   | none                                                               |
| reviewer-no-parts      | `services/reviewer/src/bounded-map.ts`                                                       | with a limit of 0 a review ends without having read anything                | undone   | caught (194)             | suite not run (81)   | `services/reviewer/src/chunked-review.test.ts`                     |
| reviewer-stop-limit    | `services/reviewer/src/failed-review.ts`                                                     | at the limit the pull request is not told that the reviewer stopped         | made up  | caught (197)             | suite not run (81)   | `services/reviewer/src/sweeper-gives-up.test.ts`                   |
| reviewer-retry-408     | `services/reviewer/src/submission-failure-tracker.ts`                                        | a timeout at GitHub counts as a refusal that no repeat can heal             | made up  | caught (192)             | suite not run (81)   | `services/reviewer/src/submission-failure-tracker.test.ts`         |
| evals-refusal-missing  | `evals/feasibility/vercel/platform.ts`                                                       | a check that never ran counts as passed                                     | modelled | suite not run (96)       | suite not run (81)   | `evals/feasibility/vercel/unit.test.ts`                            |
| evals-unpriced         | `evals/agent/comparison/cost.ts`                                                             | requests without a known price count as free                                | undone   | suite not run (95)       | suite not run (81)   | `evals/agent/comparison/cost.test.ts`                              |
| evals-false-deny       | `evals/feasibility/vercel_hooks/verdict.ts`                                                  | a refusal that did not protect the file counts as one that did              | modelled | no test fails (95)       | no test fails (81)   | none                                                               |
| deploy-image-owner     | `deploy/minikube/install-steps.ts`                                                           | a removal deletes an image name that another installation made              | undone   | suite not run (97)       | suite not run (81)   | `deploy/minikube/install-moves.test.ts`                            |
| deploy-disk-limit      | `deploy/minikube/disk-alarm.ts`                                                              | the disk alarm comes and goes around its limit                              | made up  | suite not run (96)       | suite not run (81)   | `deploy/minikube/disk-alarm.test.ts`                               |
| deploy-lost-webhook    | `deploy/minikube/deliveries.ts`                                                              | webhooks that a stopping Reviewer refused are not sent again                | made up  | suite not run (95)       | suite not run (81)   | `deploy/minikube/deliveries.test.ts`                               |

<!-- end -->
