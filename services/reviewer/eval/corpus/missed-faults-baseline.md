# First run over the missed-faults corpus

This is the record of one run of `scripts/replay-missed-faults.ts` over
`missed-faults-v1.jsonl`. It is the figure a later reviewer configuration is compared with.
How the corpus was made and how the script scores are in `README.md` beside this file.

## The run

|                             |                                                                    |
| --------------------------- | ------------------------------------------------------------------ |
| Date                        | 2026-12-24                                                         |
| Label                       | `baseline-opus-5-6-2026-12-24`                                     |
| Model                       | `claude-opus-5-6` through the Claude subscription, effort `medium` |
| Corpus                      | 100 rows in 83 merged pull requests, hash `0185108cc608…`          |
| Settings hash in `run.json` | `e97790f783e0…`                                                    |
| Reviews                     | 83 of 83 finished; none failed, none left out                      |
| Model calls                 | 95 (12 pull requests were reviewed in two parts each)              |

It was run with:

```bash
bun services/reviewer/scripts/replay-missed-faults.ts --label baseline-opus-5-6-2026-12-24 --model claude-opus-5-6 --execute
```

and scored with:

```bash
bun services/reviewer/scripts/compare-missed-faults.ts baseline-opus-5-6-2026-12-24
```

The result files are not in the repository: the results folder is ignored by git.

## What it found

The script matches by place, not by content. "Narrow" counts a row as found when a finding
names the same file within 5 lines of the fault. "Wide" counts it when a finding names the
same file at all.

| Rows                                           | Narrow                           | Wide                     |
| ---------------------------------------------- | -------------------------------- | ------------------------ |
| Serious faults (30)                            | 19 found, 17 of them as blocking | 25 found, 25 as blocking |
| Minor faults (63)                              | 43 found, 34 as blocking         | 54 found, 42 as blocking |
| False claims (3), a finding at their place     | 3, 2 as blocking                 | 3, 2 as blocking         |
| Undecided claims (2), a finding at their place | 1                                | 2                        |
| Faults older than the change (2)               | 2                                | 2                        |
| Blocking findings that match no row, of 178    | 120                              | 87                       |

Serious faults by the model that reviewed the change first, narrow: 11 of 18 where it was
`gpt-6.1-terra`, 8 of 12 where it was `gpt-6.2-sol`. Wide: 16 of 18 and 9 of 12.

The run reported 517 findings in all: 178 blocking, 309 non-blocking and 30 marked as older
than the change.

## What it took

|                                                     |                                      |
| --------------------------------------------------- | ------------------------------------ |
| Prompt tokens, as the `claude` program reports them | 29,711,926                           |
| Completion tokens                                   | 714,758                              |
| Time in reviews, added up                           | 5,794 s (median 62 s, longest 141 s) |
| Claude week used, whole account, before the run     | 71% at 09:07 UTC                     |
| Claude week used, whole account, after the run      | 78% at 10:47 UTC                     |

The prompt figure adds up input, cache-write and cache-read tokens over all rounds of a
review, so text read again from the cache in a later round is counted each time. It is
about nine times the 3.3 million the dry run estimates from the prompt text alone. Use the
measured figure when planning a run.

Other work ran on the same account during the run, so the 7 points between the two readings
of the week are not the run's own share. That share was not measured.

## How to read these figures

- **The corpus was made by this same model.** Its rows are findings that fresh reviews by
  `claude-opus-5-6` reported on merged changes, each with the verdict of a second check.
  This run repeats that procedure nearly, not exactly: `README.md` lists what differs (which
  files are left out, no authorship tier, no task spec, the pull request text as it is
  today). It is not a test of a different reviewer.
- **One run differs from the next.** The same model reported a finding within 5 lines of 19
  of the 30 serious faults, and somewhere in the same file for 25 of 30. How much of the gap
  comes from the differences named above and how much from chance is not known. A
  difference between two configurations means something only when it is larger than the
  difference between two runs of one configuration. That second figure has not been
  measured: it needs this run a second time under another label.
- **Neither width is a bound.** A fault reported at another line of the file is a narrow
  miss. A finding about something else that lies within 5 lines is a narrow hit, and one
  anywhere in the file is a wide hit. So narrow can count too many as well as too few, and
  the true figure need not lie between the two.
- **The unmatched findings were not judged.** 120 blocking findings name no row within 5
  lines. Nobody checked which of them are real faults, so they say nothing about false
  alarms.
- **Findings lie at the place of all three false claims.** Whether they say what the false
  claims said was not checked: the script compares places only.
