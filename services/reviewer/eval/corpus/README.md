# Reviewer benchmark corpus

Committed inputs for the reviewer benchmark.

| File                     | What it is                                                                                                                                      |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `ground-truth-v1.jsonl`  | 374 mined rows across 174 PRs. Each carries a reviewer finding, its ±80-line code-context window, and a deterministic outcome label.            |
| `history-2026-12/`       | A record of one measurement of merged pull requests (second reviews and checks of their findings), with its own README.                         |
| `judge-verdicts-v1.json` | A **verbatim record of what a judge panel said** about the candidate rows, plus which rows were selected into the disagreement-weighted subset. |
| `missed-faults-v1.jsonl` | 100 faults the first review of a merged pull request let through, each with a checked verdict. See [below](#missed-faults-v1jsonl).             |

## `judge-verdicts-v1.json` is a measurement record, not a reference document

This is the point most likely to be misread, and it is easy to misread, so it is stated here rather than left implicit.

Every `rationale` string in this file is **raw model output, stored verbatim**. It is evidence
about what a specific model said on a specific date — not a claim the repository is making, and
not a document that is supposed to be internally consistent.

**Disagreement between judges is the signal this file exists to capture.** `agreement: false`
records it, and `findDisagreementWeightedSubset` (`../../src/judge.ts`) SELECTS on it: the
whole 76-row subset pushed for human labeling is the set of rows the panel could not settle.
Two judges giving contradictory accounts of the same code — including contradictory claims about
deterministic things like SQL `NULL` semantics, where one of them is simply wrong — is a row
doing exactly its job. `pr-1942-r1-f0` and `pr-1942-r3-f0` disagree about whether PostgreSQL's
`GREATEST()` propagates `NULL`; that disagreement is the datum.

**So do not edit, reconcile, or "neutralize" rationale text.** Rewriting model output to be
mutually consistent does not clean the corpus — it fabricates it, and it destroys the only
record of how the panel actually behaved. If a rationale is wrong, that is a measurement of the
model, which is what a benchmark is for.

**The rationales are never shown to human labelers.** `../../scripts/push-braintrust-gold-set.ts`
builds its payload field-by-field from an allowlist (`buildBlindDatasetRow`: `rowId`, `file`,
`severity`, `line`, `lineEnd`, `findingText`, `codeContext`) and never spreads a row; the key
sets are pinned by `push-braintrust-gold-set.test.ts`. No verdict and no rationale reaches the
labeling UI, deliberately — showing a labeler what the panel concluded would anchor the human
reference and inflate the very kappa the gold set exists to measure.

## `selectedIds` is load-bearing and must not be re-derived

The 76 ids in `selectedIds` are already pushed to Braintrust as dataset `reviewer-gold-set-v1`
and are what the human labeling pass labels. `findDisagreementWeightedSubset` derives
that subset FROM the verdicts, so **re-running the ordinary judge pass would select a different
76** and desync the repo from the labeling UI. Any operation on this file must leave
`selectedIds`, `disagreementCount`, `candidateCount`, `judgedCount` and `corpusVersion`
untouched.

## `contaminatedIds`

Rows where at least one judge call FAILED. This exists because a failed call is not visibly
failed: `judgeFinding`'s catch returns `verdict: "VALID"` — a legitimate `FindingVerdict` — with
the real cause in `parseError`, so a dead judge is indistinguishable from one that judged
`VALID` unless you look at that field.

The bias is **directional, not random**: on the 2-member panel the fallback `VALID` pulls the
aggregate toward `VALID` through `aggregateVerdicts`' plurality rule. Repairing a contaminated
row can therefore only move its aggregate away from `VALID`, never toward it.

Repair (needs judge-provider credentials; env-first, Minsky-config fallback):

```
bun services/reviewer/scripts/repair-judge-verdicts.ts --dry-run   # plan only, no network calls
bun services/reviewer/scripts/repair-judge-verdicts.ts             # re-run only the failed slots
```

It re-runs **only** the per-judge entries carrying a `parseError`, leaves every successful
verdict byte-identical, recomputes `aggregate`/`agreement` through the same `aggregateVerdicts`,
and rewrites `contaminatedIds` to whatever still fails. It is idempotent: with nothing
contaminated it makes zero calls and writes nothing.

## Consumers

- `../../scripts/run-judge-pass.ts` — produces the verdicts.
- `../../scripts/extract-judge-verdicts.ts` — projects a run artifact into the committed form.
- `../../scripts/repair-judge-verdicts.ts` — repairs contaminated rows.
- `../../scripts/score-human-labels.ts` — joins human labels by id and computes kappa; holds
  contaminated rows OUT of the statistic.
- `../../scripts/push-braintrust-gold-set.ts` — pushes the BLIND labeling set.
- `../../scripts/paired-eval-runner.ts` — replays challenger models over `ground-truth-v1.jsonl`.
- `../../scripts/replay-missed-faults.ts` — reviews the changes of `missed-faults-v1.jsonl` again
  and scores the result; `../../scripts/compare-missed-faults.ts` compares two runs.

## `missed-faults-v1.jsonl`

`ground-truth-v1.jsonl` holds findings the reviewer did report. This file holds faults that
the first review of a pull request did not stop: they were in the merged code.

### What a row is

One finding that a later, fresh review reported as blocking on an already merged change, and
the check of that finding against the code at the merge commit.

| Field                           | What it holds                                                                                |
| ------------------------------- | -------------------------------------------------------------------------------------------- |
| `id`                            | `pr-<number>-mf<number of the case in the drawn sample>`                                     |
| `prNumber`, `mergeCommit`       | The merged change                                                                            |
| `firstReviewModel`              | The model that gave the pull request its first review                                        |
| `finding`                       | `file`, `line`, `lineEnd` (or null), `summary`, `details`, as the fresh review wrote them    |
| `check.verdict`                 | `REAL-SERIOUS`, `REAL-MINOR`, `FALSE`, `UNDECIDED` or `PRE-EXISTING` (older than the change) |
| `check.kind`, `check.checkedAt` | The kind of fault and when it was checked                                                    |
| `check.claimOnlyVerdict`        | For 30 cases, the verdict of a second check that saw the claim alone; otherwise null         |
| `codeContextWindow`             | The file at the merge commit, 80 lines each way around `line`                                |

The type, the validation and the loader are in `../../src/missed-faults-corpus.ts`. The loader
refuses the whole file for one bad row and names it.

The `summary` and `details` texts are model output kept as written. A row with the verdict
`FALSE` holds a claim that is wrong; that is its purpose.

### How the cases were drawn and checked

- The pull requests were ones whose first review was given by `gpt-6.2-sol` or
  `gpt-6.1-terra`. Each got one fresh review of the merged change by Claude Opus 5.6, without
  the task spec and without lock and snapshot files in the diff.
- From the blocking findings of those reviews, 100 were drawn once with a fixed seed: 50 from
  each of the two first-review models.
- Claude Opus 5.6 then checked each finding in a separate call, reading the code at the merge
  commit. It was not told which model had reviewed the change first.
- The counts: 30 real and serious, 63 real but minor, 3 false, 2 undecided, 2 older than the
  change. **The split between serious and minor is the checking model's judgment**, not a
  measurement.
- 30 cases were checked a second time with the one-sentence claim alone. 29 of the 30 second
  checks gave the same verdict.

### What it cannot show

- No model of another company has reviewed these changes yet: the fresh review and both checks
  are by the same model, so a fault that model cannot see is not here, and a mistake it makes
  twice passes the second check.
- The 100 cases come only from pull requests first reviewed by two models. They say nothing
  about changes first reviewed by another model.
- It is not a list of all faults in these changes. A change with no row may still have faults.

### How to measure a reviewer with it

`replay-missed-faults.ts` reviews the 83 merged changes again with one configuration and
posts nothing. The report counts corpus rows with a finding near the recorded location or
anywhere in the same file. It does not check whether the finding describes the same issue.

```
# Calls no model: the reviews it would run, their size, what it would leave out
bun services/reviewer/scripts/replay-missed-faults.ts

# Runs the reviews. This spends usage of the Claude subscription.
bun services/reviewer/scripts/replay-missed-faults.ts --label <name> --model <id> --execute

# Scores a run again, or compares two row by row
bun services/reviewer/scripts/compare-missed-faults.ts <name>
bun services/reviewer/scripts/compare-missed-faults.ts <name> <other name>
```

`--limit <n>` runs at most n reviews that are not finished, and `--only <pull request>` one
change. The script saves completed reviews in `../results/missed-faults-replay/<name>/`,
which git ignores. Stopping the process can interrupt a review before it is saved. A
subscription refusal stops the run after the script records the failure. Running the same
command again reuses only saved, completed reviews with matching inputs and retries failed
reviews. A label belongs to one configuration. The script asks for a new
label when the model, the effort, the corpus, the output schema or the file tools changed, and
when a finished review would get other prompts today, for example because large changes are
split another way. The comparison names what sets the two runs apart.

The first run and its figures are in `missed-faults-baseline.md` beside this file.

The script reviews only on the Claude subscription and refuses any other provider. An API key
is never used.

The report uses two widths for location matches.

- **Narrow** requires the same file and at most 5 lines between the nearest ends of the two line
  ranges. Ranges that overlap are 0 apart. A finding with no line, or with a line of the file
  before the change, is never narrow.
- **Wide** requires only the same file.

A finding of any severity can match a row. The summary also counts rows that match at least
one blocking finding. It lists omitted changes and failed reviews separately, outside the
denominators. It counts blocking findings that match no row without judging their accuracy.

The counts have several limitations.

- The corpus came from fresh reviews by Claude Opus 5.6. That model repeats its own procedure
  here and is favoured.
- The comparison covers only rows scored in both runs. It cannot estimate the share of all
  faults that a reviewer catches.
- Even a finding on the exact line can describe an unrelated issue, so both widths can
  overcount. A finding about the same issue more than five lines away can miss the narrow
  match. If it points to another file, both widths miss it. Neither count sets a lower or
  upper bound on how often the reviewer detected the issue.
- Each run reviews a change once. The same configuration can produce different findings
  on the next run.
- The corpus's fresh reviews were made in nearly the same way, not exactly: they left out only
  `*.lock` and `*_snapshot.json` files, where the replay also leaves out other lock files and
  test snapshots, and they were told an authorship tier, which is "unknown" in the replay. A
  row in a left-out file would be listed as not reviewable and be in no figure; there is none.
- A review here has no task spec, and it reads the pull request's title and body as they are
  today, which may have been edited after the first review.

### How to rebuild

```
bun services/reviewer/scripts/build-missed-faults-corpus.ts <analysis-folder>
bun services/reviewer/scripts/build-missed-faults-corpus.ts <analysis-folder> --out <file>
```

The folder holds the analysis data (`findings-sample.json` and `checks/`). The script runs no
model and draws no sample: the same input gives the same bytes. It needs a clone that has the
merge commits, and it fails with the case named when a case has no check, has a verdict it does
not know, or names a file or line that is not at the merge commit.
