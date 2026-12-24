# Planted faults: do the selected tests find them?

Two checks run only the tests that they select for a change: the [quick check for a push](push-check.md)
(`scripts/check-push.ts`) and the gate before a push (`scripts/run-tests-gated.ts`).
`scripts/planted-faults.ts` measures both selections. It puts one fault at a time into a scratch copy
of the repository, asks both checks which tests they would run, and runs those until one fails.

```bash
# Every fault, and at the end every test once on those that no test has found.
# Then the comparison with the table below.
bun scripts/planted-faults.ts --full

# The same, and the new table goes into this document
bun scripts/planted-faults.ts --full --write

# Some faults
bun scripts/planted-faults.ts --only domain-ssh-origin,hook-notebook
```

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

All 47 planned faults are measured, in one run of 26 minutes on 2026-12-24, on a Mac with 16 cores.

|                                                 | Quick check | Gate     |
| ----------------------------------------------- | ----------- | -------- |
| Caught, of the 28 faults that some test finds   | 23          | 15       |
| The same, without those in suites it never runs | 23 of 23    | 15 of 17 |

- The quick check has no selection fault here. The 5 that it misses are in the suites for `evals` and
  `deploy/minikube`, which CI runs in jobs of their own.
- The gate misses 13. Of these, 11 are in suites that it never runs: the hooks, the web app, the
  reviewer, `evals` and `deploy/minikube`. The other 2 are faults of its selection.
- 17 faults are found by no test, 1 is not determined, and 1 is no fault.

### Where the selection of the gate is wrong

- **It does not follow an import by the name of a package.** The gate takes its tests from
  `bun test --changed`, and Bun 1.5.0 follows relative imports there, and not an import such as
  `@minsky/domain/ask/blocking-wait`. A repository of two tests showed the same: of one test with a
  relative import and one with the package name, only the first was selected. So for a change in
  `packages/`, the gate runs the tests in `packages/` and next to none of those in `src/`, `scripts/`
  and `tests/`, apart from the tests that look at whole folders. 356 of the 817 test files there
  import a package by name themselves. Shown by `domain-ask-digest`.
- **It does not see a file that a test starts or reads by its path.** Shown by `script-tab-watcher`:
  the test of a shell script names the script in quotes, and no import leads there.

The quick check follows both kinds.

### Faults that no test finds

Each is one missing test, by file and behaviour:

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
- `.minsky/rules/bun_over_node.mdc`: the rule is in every chat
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
- The run stops at the first failing test. The table does not say how many tests would fail, and the
  selection is not judged by whether it has all of them.
- The tests under `tests/integration` and `infra`, the Python tests under `evals`, and the jobs of CI
  that are no test files do not run here. "No test fails" does not speak for them. A changed column
  type, for example, can still be found by the CI job that compares a new database with the
  migrations.
- Tests run in UTC only, and not in the second time zone of the quick check.
- With `--full`, every test runs once on all open faults together. Two of them could hide each other.
- The scratch copy lacks the files of this tool itself. A test that names a file of the list would
  otherwise be selected for it.

## The table

<!-- table: written by scripts/planted-faults.ts -->

| Fault                  | File                                                                                         | What goes wrong                                                             | Source   | Quick check              | Gate                 | Failing test                                                       |
| ---------------------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | -------- | ------------------------ | -------------------- | ------------------------------------------------------------------ |
| domain-ssh-origin      | `packages/domain/src/project/slug.ts`                                                        | an ssh:// origin no longer gives owner and name of the repository           | undone   | caught (765)             | caught (236)         | `packages/domain/src/project/identity.test.ts`                     |
| domain-scrubber-word   | `packages/domain/src/transcripts/credential-scrubber.ts`                                     | words such as task-status-... are masked as keys again                      | undone   | caught (632)             | caught (140)         | `packages/domain/src/transcripts/credential-scrubber.test.ts`      |
| domain-advice-band     | `packages/domain/src/capacity/advice.ts`                                                     | work that takes exactly what is left is called over the limit               | made up  | no test fails (217)      | no test fails (95)   | none                                                               |
| domain-surplus-pool    | `packages/domain/src/capacity/surplus-opportunity.ts`                                        | a pool that does not serve the job's model no longer stops the suggestion   | modelled | caught (95)              | caught (81)          | `packages/domain/src/capacity/surplus-opportunity.test.ts`         |
| domain-codex-reset     | `packages/domain/src/capacity/codex-source.ts`                                               | a reset time of 0 is taken for an instant in 1970                           | modelled | no test fails (246)      | no test fails (125)  | none                                                               |
| domain-push-overlap    | `packages/domain/src/git/push-overlap.ts`                                                    | files that a merge of main brought count as the branch's own work           | undone   | caught (298)             | caught (91)          | `packages/domain/src/session/session-commit-freshness.test.ts`     |
| domain-ask-digest      | `packages/domain/src/ask/blocking-wait.ts`                                                   | an ask that was moved to another task still counts as the one waited for    | modelled | caught (426)             | selection fault (99) | `src/adapters/shared/commands/asks.get-may-act.test.ts`            |
| domain-draft-reason    | `packages/domain/src/session/session-pr-operations.ts`                                       | a draft without a body loses the reason why it is a draft                   | modelled | no fault (323)           | no fault (108)       | none                                                               |
| command-search-dash    | `src/adapters/mcp/session-workspace.ts`                                                      | a search text that begins with a dash is read as an option of ripgrep       | undone   | caught (168)             | caught (91)          | `src/adapters/mcp/session-workspace.grep-search-arguments.test.ts` |
| command-sync-cleanup   | `src/adapters/shared/commands/session/apply-post-merge-state-sync-command.ts`                | workspaces of merged pull requests are no longer cleaned up                 | modelled | no test fails (159)      | no test fails (85)   | none                                                               |
| command-deploy-timeout | `src/adapters/shared/commands/deployment.ts`                                                 | the wait for a deployment gives up after one minute, not ten                | made up  | not determined (161)     | not determined (87)  | none                                                               |
| command-draft-default  | `src/adapters/shared/commands/session/session-parameters.ts`                                 | every new pull request is a draft                                           | made up  | caught (192)             | caught (116)         | `src/adapters/shared/commands/session/pr-create-draft.test.ts`     |
| command-patch-mode     | `src/adapters/shared/commands/memory/index.ts`                                               | an addition to a memory without a mode replaces the section                 | made up  | no test fails (192)      | no test fails (110)  | none                                                               |
| hook-notebook          | `.minsky/hooks/require-session-for-main-workspace-edits.ts`                                  | a notebook in the main checkout can be edited                               | undone   | caught (424)             | suite not run (97)   | `.minsky/hooks/require-session-for-main-workspace-edits.test.ts`   |
| hook-kill-threshold    | `.minsky/hooks/block-bulk-process-kill.ts`                                                   | a command that ends three processes at once is let through                  | made up  | caught (424)             | caught (97)          | `scripts/run-guard-canaries.test.ts`                               |
| hook-kill-redirect     | `.minsky/hooks/block-bulk-process-kill.ts`                                                   | the file behind > counts as one more process to end                         | undone   | caught (424)             | suite not run (97)   | `.minsky/hooks/block-bulk-process-kill.test.ts`                    |
| hook-state-folder      | `.minsky/hooks/session-end-common.ts`                                                        | a blank MINSKY_STATE_DIR makes the hooks write into the current folder      | made up  | no test fails (157)      | no test fails (79)   | none                                                               |
| component-crash-loop   | `src/cockpit/web/widgets/McpServerStatus.tsx`                                                | a server that keeps restarting is shown as healthy                          | modelled | no test fails (168)      | no test fails (79)   | none                                                               |
| component-last-page    | `src/cockpit/web/components/PaginationBar.tsx`                                               | the last page offers a next page                                            | made up  | caught (180)             | suite not run (79)   | `src/cockpit/web/components/PaginationBar.test.tsx`                |
| component-coverage     | `src/cockpit/web/widgets/EmbeddingsHealth.tsx`                                               | half of the tasks indexed is shown as 200%                                  | made up  | no test fails (168)      | no test fails (79)   | none                                                               |
| component-sort-arrow   | `src/cockpit/web/components/SortIndicator.tsx`                                               | the arrow in the head of a sorted column points the wrong way               | made up  | no test fails (180)      | no test fails (79)   | none                                                               |
| route-ask-limit        | `src/cockpit/routes/asks.ts`                                                                 | ?limit= no longer has an upper end                                          | made up  | caught (187)             | caught (103)         | `src/cockpit/routes/asks.test.ts`                                  |
| route-embedding-limit  | `src/cockpit/routes/embeddings.ts`                                                           | the list of embedding errors can be asked for without an upper end          | made up  | no test fails (185)      | no test fails (102)  | none                                                               |
| route-claimant         | `src/cockpit/routes/work-packages.ts`                                                        | a claim is recorded for the operator, whoever made it                       | made up  | no test fails (185)      | no test fails (102)  | none                                                               |
| route-window-start     | `src/cockpit/routes/context-inspector.ts`                                                    | the window before turn 0 is refused                                         | made up  | no test fails (185)      | no test fails (102)  | none                                                               |
| script-npm-age         | `scripts/check-npm-staleness.ts`                                                             | the published package is called stale one day early                         | made up  | caught (94)              | caught (80)          | `scripts/check-npm-staleness.test.ts`                              |
| script-leftovers       | `scripts/lib/temp-leftovers.ts`                                                              | of a folder in a folder, the inner one is reported and the outer one is not | made up  | caught (all 2397)        | caught (90)          | `scripts/lib/temp-leftovers.test.ts`                               |
| script-worker-flags    | `scripts/run-worker-interval.ts`                                                             | a last flag without a value is no longer refused                            | made up  | no test fails (93)       | no test fails (79)   | none                                                               |
| script-tab-watcher     | `scripts/tab-watcher/tab-watcher.sh`                                                         | the job fails whenever no Claude program runs                               | undone   | caught (96)              | selection fault (79) | `scripts/tab-watcher/snapshot-grouping.test.ts`                    |
| rule-lost-folder       | `.minsky/rules/efficient-database-queries.mdc`                                               | whoever edits the reviewer no longer gets the rule about database reads     | made up  | no test fails (156)      | no test fails (79)   | none                                                               |
| rule-not-loaded        | `.minsky/rules/bun_over_node.mdc`                                                            | the rule to use Bun is no longer in every chat                              | made up  | no test fails (188)      | no test fails (79)   | none                                                               |
| rule-copy-differs      | `.minsky/rules/key-workflows.mdc`                                                            | the copy of the list of reserved decisions lacks one                        | made up  | caught (189)             | caught (79)          | `packages/domain/src/rules/corpus.test.ts`                         |
| workflow-not-watched   | `.github/workflows/main-watch.yml`                                                           | nobody is told when that workflow fails on main                             | undone   | caught (157)             | caught (79)          | `scripts/ci/main-watch-workflows.test.ts`                          |
| workflow-cancelled-leg | `.github/workflows/ci.yml`                                                                   | the test check is green although a part of it was cancelled                 | made up  | caught (641)             | caught (79)          | `tests/architecture/ci-gates.test.ts`                              |
| workflow-lost-trigger  | `.github/workflows/deploy-reviewer.yml`                                                      | a change of the shared package no longer deploys the reviewer               | made up  | no test fails (552)      | no test fails (79)   | none                                                               |
| migration-enum-value   | `packages/domain/src/storage/migrations/pg/0063_authorization-policy-covered-event-type.sql` | the database refuses an event that the code writes                          | made up  | caught (all 2397)        | caught (79)          | `packages/domain/src/storage/schemas/enum-drift.test.ts`           |
| migration-check-list   | `packages/domain/src/storage/migrations/pg/0028_add_type_check_to_task_relationships.sql`    | the database refuses a parent of a task                                     | made up  | caught (all 2397)        | caught (79)          | `packages/domain/src/storage/schemas/enum-drift.test.ts`           |
| migration-column-type  | `packages/domain/src/storage/migrations/pg/0126_colorful_stature.sql`                        | a column has another type than the code reads                               | made up  | no test fails (all 2397) | no test fails (79)   | none                                                               |
| reviewer-no-parts      | `services/reviewer/src/bounded-map.ts`                                                       | with a limit of 0 a review ends without having read anything                | undone   | caught (191)             | suite not run (79)   | `services/reviewer/src/chunked-review.test.ts`                     |
| reviewer-stop-limit    | `services/reviewer/src/failed-review.ts`                                                     | at the limit the pull request is not told that the reviewer stopped         | made up  | caught (194)             | suite not run (79)   | `services/reviewer/src/sweeper-gives-up.test.ts`                   |
| reviewer-retry-408     | `services/reviewer/src/submission-failure-tracker.ts`                                        | a timeout at GitHub counts as a refusal that no repeat can heal             | made up  | caught (189)             | suite not run (79)   | `services/reviewer/src/submission-failure-tracker.test.ts`         |
| evals-refusal-missing  | `evals/feasibility/vercel/platform.ts`                                                       | a check that never ran counts as passed                                     | modelled | suite not run (94)       | suite not run (79)   | `evals/feasibility/vercel/unit.test.ts`                            |
| evals-unpriced         | `evals/agent/comparison/cost.ts`                                                             | requests without a known price count as free                                | undone   | suite not run (93)       | suite not run (79)   | `evals/agent/comparison/cost.test.ts`                              |
| evals-false-deny       | `evals/feasibility/vercel_hooks/verdict.ts`                                                  | a refusal that did not protect the file counts as one that did              | modelled | no test fails (93)       | no test fails (79)   | none                                                               |
| deploy-image-owner     | `deploy/minikube/install-steps.ts`                                                           | a removal deletes an image name that another installation made              | undone   | suite not run (95)       | suite not run (79)   | `deploy/minikube/install-moves.test.ts`                            |
| deploy-disk-limit      | `deploy/minikube/disk-alarm.ts`                                                              | the disk alarm comes and goes around its limit                              | made up  | suite not run (94)       | suite not run (79)   | `deploy/minikube/disk-alarm.test.ts`                               |
| deploy-lost-webhook    | `deploy/minikube/deliveries.ts`                                                              | webhooks that a stopping Reviewer refused are not sent again                | made up  | suite not run (93)       | suite not run (79)   | `deploy/minikube/deliveries.test.ts`                               |

<!-- end -->
