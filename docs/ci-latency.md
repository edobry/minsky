# CI latency

[CI latency](../.github/workflows/ci-latency.yml) runs at 03:17 UTC on the default
branch and on manual dispatch. Open **Actions → CI latency → Summary** for the previous
UTC day's table. A breach fails the run and adds an error annotation, as in the scheduled
integration tests. The measurement has read-only permissions and never runs on a
pull request. On main, the existing `main-watch` workflow reports failures by
opening a P0 issue or commenting on the open one for that workflow.

## Read a date range

Supply a read-only GitHub token through the environment (`GITHUB_TOKEN` or
`GH_TOKEN`). The scheduled job grants read access to contents, actions and checks.
No dependencies need installing.

```sh
bun scripts/ci-latency.ts 2026-12-11 2026-12-24
bun scripts/ci-latency.ts --check
bun scripts/ci-latency.ts 2026-12-24 2026-12-24 --check
```

Both dates are inclusive. Without dates, the script measures yesterday in UTC.
Without `--check`, it prints candidate limits for the given days. For a manual
rehearsal use `bun scripts/ci-latency.ts --run-id ID --check` against one completed
CI dispatch. This compares the build and its prerequisites in isolation. Dispatches
never enter the daily sample.

## What the columns mean

- Pair runs by head repository, branch, SHA and, when supplied, PR number.
  Separate events more than three seconds apart. Three seconds was the largest
  observed creation skew in the baseline. GitHub has no shared event ID in the
  listing. Multiple candidate PRs or duplicate gates in one window fail the
  measurement. Sparse runs outside the window can leave incomplete samples.
  The clock starts at the first
  eligible workflow creation on GitHub. Run records do not expose the exact push
  timestamp, so time before GitHub creates the workflows is absent. A commit's
  author timestamp could precede its push by hours.
- The sample includes completed first attempts with success or failure. It excludes
  cancellations and reruns. An outstanding first attempt fails collection with
  its workflow and run ID. A job can contribute to its own row
  even if another workflow was cancelled. The push row requires all three GitHub
  Actions checks on main to succeed. The all-outcomes row includes failures. Reviewer time and the local pre-push gate are
  outside the measurement. Workflows created on opposite sides of UTC midnight
  can leave an incomplete sample.
- For each push, take the path ending last. For `build` this includes the last
  finishing required leg among static checks, lint, unit tests and other suites.
  For `cold-start-migrate` it includes the bundle smoke job. Placeholder detection
  runs independently. Concurrent durations never add together. A matrix row uses
  its last finishing part. The gate's own row starts when its last prerequisite
  ends, so upstream work does not look like queueing.
- Waiting runs from eligibility to job start, including dispatch overhead. Setup
  sums the union of job initialization, checkout, tool and dependency installs,
  cache operations and their cleanup steps within that job. Running is the
  remaining time, including gaps and teardown. Step labels determine the split.
  A label change or new dependency needs a review of `scripts/ci-latency.ts`.
- Percentiles use the nearest rank, separately per column. The displayed
  percentiles need not add up. The report ranks jobs by total p95 and names the
  largest phase by phase p95.

## Limits

For each job and phase, take the p95 of nonempty daily p95s plus their
interquartile range (p75 minus p25). Apply the same calculation to total
duration. Empty days have no weight. A single available day gives zero measured
spread. A value equal to the limit passes. Smaller regressions can remain below
the limit, particularly after busy queue days.

The script reads the checked-out workflow definitions, compares each gate's
`needs` with the recorded graph and measures the declared legs, including new
ones. Changes fail the check until the expected graph and limits are updated.
It checks branch protection and all pages of applicable rulesets for changes to the
required contexts, excluding the separate reviewer. A new context fails the run
by name. Add its workflow, dependencies and baseline before accepting the new
configuration. An incomplete API response or quota below the 20% reserve also
fails the run. The script lists runs in pages of 100 and rejects listings over
GitHub's 1,000-result search cap. It uses one REST jobs request per CI run and
batches the smaller workflows eight at a time with GraphQL. Each run prints its
request and point counts. Split large historical ranges at day boundaries if
quota is tight.

## Baseline measured 2026-12-31

The table covers the 14 UTC days from December 17 to 30. `build (legacy)`, the whole suite
in one job, ran only on December 17, so its row rests on 12 runs of one day and has no
spread. The unsplit `test-unit` job and the old standalone migration workflow,
`cold-start-migrate (legacy)`, ended on December 22. `test-unit-part`, `bundle-boot-smoke`
and today's `cold-start-migrate` exist since December 22, so they have nine days.

The first table gives **limit / interquartile range** in seconds.

The baseline before it, from December 25, had only three days of the last three jobs, and
their setup and running times had hardly any spread. From December 29 the check failed
every day. Compared with that baseline most limits are lower, because the queues of the
first days left the range. Ten went up. The step times below are medians of 40 to 60
sampled runs a day, unless they say otherwise.

A limit is the highest daily p95 of its range here, plus the spread. Only four of the ten
rose because a day was slower than before. The other six have the old peak and more spread:

| Limit that went up                | Old (peak + spread) | New (peak + spread) |
| --------------------------------- | ------------------: | ------------------: |
| bundle-boot-smoke setup           |         48 (46 + 2) |         55 (51 + 4) |
| Prevent Placeholder Tests running |           8 (7 + 1) |         13 (12 + 1) |
| cold-start-migrate running        |           7 (7 + 0) |           9 (8 + 1) |
| test-suites running               |       106 (86 + 20) |      116 (105 + 11) |
| static-checks running             |      203 (179 + 24) |      233 (179 + 54) |
| lint running                      |         86 (81 + 5) |       108 (81 + 27) |
| static-checks setup               |         49 (47 + 2) |         50 (47 + 3) |
| test-unit-part setup              |         40 (37 + 3) |         43 (37 + 6) |
| build waiting                     |      571 (512 + 59) |      573 (512 + 61) |
| build total                       |      578 (519 + 59) |      579 (519 + 60) |

Limits that had been breached:

- **`bundle-boot-smoke` setup, 48 to 55 s. Only partly explained.** The daily p95 was 46 to
  47 s on December 24 to 27 and 50 to 51 s on December 28 to 30. Downloading the
  dependency cache (about 600 MB) took 3.9 s on average on December 26 and 27 and 4.1 to
  4.8 s on the next three days, so it accounts for less than 1 s. Unpacking and
  `bun install` took up to 2 s longer on single days, and no step stands out. Earlier, on
  December 24, the cache had grown from 478 to 593 MB, which added 3 to 4 s to restoring
  it. Almost all of today's cache is needed: one built from empty is 584 MB.
- **Prevent Placeholder Tests running, 8 to 13 s.** The log-only coverage step runs the
  tests that a pull request adds. On December 30 it took 10 to 13 s on one pull request, up
  to 9 s on a few others and hardly any time on most. One pull request with slow tests and
  many pushes can breach this limit.
- **`cold-start-migrate` running, 7 to 9 s.** One second is a single day that read 8. The
  other is spread: all three days of the old baseline read 7, and four later days read 6.

Limits that had not been breached by December 30:

- **`static-checks` running, 203 to 233 s. The job became slower, and the limit is loose.**
  Its daily p95 was 53 to 63 s on December 18 to 22 and 104 to 117 s since December 24. Two
  steps account for most of it: the Minikube manifest check went from 1 to 14 s on
  December 23, and the type check of the native compile, new on December 24, takes 23 s.
  The peak of 179 s is from December 17. The gap between the two levels is the spread.
- **`test-suites` running, 106 to 116 s. The job became slower.** Its daily p95 rose from
  62 s on December 22 to 105 s on December 30. The hook and Cockpit tests went from 29 to
  49 s while their number grew from about 11,300 to 14,900. The PostgreSQL operations test
  (11 s, since December 26) and the parity tests (6 s, since December 30) are new.
- **`lint` running, 86 to 108 s. The limit is loose.** The job became faster: its daily p95
  was 57 to 62 s on December 17 to 23 and 19 to 35 s on December 25 to 29. That gap is the
  spread; the peak of 81 s on December 24 is the old one. The p95 of 71 s on December 30
  comes from 9 of 158 runs that found no cached Prettier or ESLint results.
- **Four others, by 1 to 3 s:** only the spread grew.

December 31 is outside the range and tests the limits. Against the p95s that the scheduled
check measured for it, one limit is breached: Prevent Placeholder Tests running, 30 s
against 13 s. All 13 runs above 13 s in the coverage step belong to one pull request.

| Job                         |  Waiting | Setup | Running |    Total |
| --------------------------- | -------: | ----: | ------: | -------: |
| build (legacy)              |    149/0 |  68/0 |   540/0 |    625/0 |
| Prevent Placeholder Tests   |   615/63 | 52/10 |    13/1 |   643/65 |
| cold-start-migrate (legacy) |   307/62 |  51/7 |    43/2 |   362/62 |
| push (all outcomes)         | 1849/261 | 67/11 |  494/68 | 1905/252 |
| push                        | 1910/260 | 69/13 |  495/69 | 1962/252 |
| test-unit                   |  606/192 |  61/2 |  206/28 |  721/202 |
| test-suites                 | 1170/155 |  63/3 |  116/11 | 1233/145 |
| static-checks               | 1175/163 |  50/3 |  233/54 | 1253/175 |
| lint                        | 1093/145 |  35/3 |  108/27 | 1170/162 |
| build                       |   573/61 |   1/0 |     9/2 |   579/60 |
| test-unit-part              | 1312/157 |  43/6 |  200/11 | 1450/191 |
| bundle-boot-smoke           |   682/78 |  55/4 |  156/20 |   740/58 |
| cold-start-migrate          |   564/55 |   1/0 |     9/1 |   565/50 |

## Daily observations

Durations below are **p50 / p95** in seconds. The sample count is per row.

### 2026-12-11 UTC

No eligible runs.

### 2026-12-12 UTC

No eligible runs.

### 2026-12-13 UTC

No eligible runs.

### 2026-12-14 UTC

No eligible runs.

### 2026-12-15 UTC

Slowest job by p95: build (legacy) (546s), largest phase: running.

| Job                         |   n | Waiting | Setup | Running |   Total |
| --------------------------- | --: | ------: | ----: | ------: | ------: |
| build (legacy)              |   2 |     2/3 | 30/35 | 457/513 | 494/546 |
| push (all outcomes)         |   2 |     2/3 | 30/35 | 457/513 | 494/546 |
| cold-start-migrate (legacy) |   2 |     2/3 | 18/26 |   33/34 |   53/63 |
| Prevent Placeholder Tests   |   2 |     2/2 | 28/32 |     2/4 |   32/38 |

### 2026-12-16 UTC

Slowest job by p95: build (legacy) (1706s), largest phase: waiting.

| Job                         |   n | Waiting | Setup | Running |    Total |
| --------------------------- | --: | ------: | ----: | ------: | -------: |
| push                        |  58 | 76/1301 | 42/70 | 443/540 | 641/1798 |
| build (legacy)              | 139 | 49/1262 | 39/68 | 466/546 | 597/1706 |
| push (all outcomes)         | 116 | 21/1108 | 39/68 | 460/544 | 575/1668 |
| Prevent Placeholder Tests   | 147 |  16/939 | 28/43 |     3/5 |   54/970 |
| cold-start-migrate (legacy) | 124 |   7/728 | 23/40 |   30/37 |   72/781 |

### 2026-12-17 UTC

Slowest job by p95: build (legacy) (625s), largest phase: running.

| Job                         |   n | Waiting | Setup | Running |   Total |
| --------------------------- | --: | ------: | ----: | ------: | ------: |
| build (legacy)              |  12 |  11/149 | 44/68 | 441/540 | 542/625 |
| push                        | 159 |  35/335 | 33/56 | 105/426 | 212/542 |
| push (all outcomes)         | 166 |  35/328 | 33/56 | 103/426 | 212/507 |
| lint                        |  58 |  79/283 | 19/29 |   47/57 | 152/350 |
| test-unit                   | 154 |  25/237 | 34/59 |  62/178 | 178/343 |
| static-checks               | 154 |  24/252 | 26/47 |  85/179 | 164/340 |
| test-suites                 | 154 |  23/260 | 33/60 |   56/66 | 121/337 |
| cold-start-migrate (legacy) | 228 |  11/100 | 26/40 |   32/39 |  74/160 |
| Prevent Placeholder Tests   | 236 |  10/115 | 27/42 |     3/5 |  46/142 |
| build                       | 154 |    5/92 |   0/1 |     3/5 |    8/95 |

### 2026-12-18 UTC

Slowest job by p95: test-unit (329s), largest phase: waiting.

| Job                         |   n | Waiting | Setup | Running |   Total |
| --------------------------- | --: | ------: | ----: | ------: | ------: |
| push (all outcomes)         | 118 |  38/321 | 21/35 |   64/84 | 129/385 |
| push                        | 113 |  44/321 | 21/33 |   64/83 | 129/385 |
| test-unit                   | 118 |  20/247 | 19/33 |   58/67 | 104/329 |
| lint                        | 118 |  21/195 | 18/26 |   45/57 |  87/281 |
| test-suites                 | 118 |  21/206 | 19/31 |   62/80 | 110/281 |
| static-checks               | 118 |  20/215 | 16/25 |   40/53 |  84/279 |
| cold-start-migrate (legacy) | 135 |   12/99 | 24/38 |   33/39 |  74/157 |
| Prevent Placeholder Tests   | 137 |    9/88 | 29/41 |     3/5 |  46/122 |
| build                       | 118 |    7/76 |   0/1 |     3/5 |   10/79 |

### 2026-12-19 UTC

Slowest job by p95: test-suites (150s), largest phase: running.

| Job                         |   n | Waiting | Setup | Running |   Total |
| --------------------------- | --: | ------: | ----: | ------: | ------: |
| push (all outcomes)         | 117 |   23/79 | 20/31 |   74/88 | 120/174 |
| push                        | 104 |   22/73 | 20/30 |   74/88 | 118/170 |
| test-suites                 | 117 |    7/51 | 18/28 |   71/83 | 105/150 |
| static-checks               | 117 |    7/62 | 16/23 |   42/57 |  73/140 |
| test-unit                   | 117 |    7/53 | 19/31 |   59/75 |  93/133 |
| lint                        | 117 |    8/50 | 17/26 |   46/59 |  80/120 |
| cold-start-migrate (legacy) | 126 |    7/37 | 22/33 |   33/38 |   65/97 |
| Prevent Placeholder Tests   | 127 |    7/35 | 29/38 |     3/5 |   41/70 |
| build                       | 117 |    7/23 |   0/1 |     3/5 |   10/28 |

### 2026-12-20 UTC

Slowest job by p95: test-suites (151s), largest phase: running.

| Job                         |   n | Waiting | Setup | Running |   Total |
| --------------------------- | --: | ------: | ----: | ------: | ------: |
| push (all outcomes)         | 153 |   24/78 | 20/32 |   75/90 | 123/184 |
| push                        | 140 |   24/77 | 21/32 |   74/90 | 122/182 |
| test-suites                 | 153 |    8/56 | 18/30 |   71/86 | 107/151 |
| test-unit                   | 153 |    8/55 | 19/28 |   67/82 |  97/141 |
| lint                        | 153 |    7/63 | 17/25 |   47/60 |  81/137 |
| static-checks               | 153 |    8/52 | 16/24 |   44/57 |  76/118 |
| cold-start-migrate (legacy) | 161 |    7/38 | 24/32 |   33/40 |   67/98 |
| Prevent Placeholder Tests   | 161 |    7/43 | 28/37 |     4/5 |   41/75 |
| build                       | 153 |    7/33 |   0/1 |     3/5 |   10/36 |

### 2026-12-21 UTC

Slowest job by p95: test-unit (190s), largest phase: running.

| Job                         |   n | Waiting | Setup | Running |   Total |
| --------------------------- | --: | ------: | ----: | ------: | ------: |
| push (all outcomes)         | 173 |  31/131 | 19/33 |  78/102 | 133/223 |
| push                        | 165 |  30/131 | 19/32 |  78/101 | 133/221 |
| test-unit                   | 173 |    8/92 | 19/31 |   73/98 | 109/190 |
| test-suites                 | 173 |    8/81 | 18/31 |   71/85 | 108/179 |
| lint                        | 173 |    8/85 | 17/26 |   49/62 |  82/168 |
| static-checks               | 173 |   8/101 | 16/24 |   45/60 |  79/168 |
| cold-start-migrate (legacy) | 194 |    7/52 | 22/34 |   34/41 |  68/119 |
| Prevent Placeholder Tests   | 194 |    7/66 | 29/41 |     4/6 |  42/102 |
| build                       | 173 |    7/40 |   0/1 |     3/5 |   10/44 |

### 2026-12-22 UTC

Slowest job by p95: test-unit-part (1259s), largest phase: waiting.

| Job                         |   n |  Waiting | Setup | Running |    Total |
| --------------------------- | --: | -------: | ----: | ------: | -------: |
| push                        | 435 |  75/1650 | 21/39 |  70/105 | 177/1710 |
| push (all outcomes)         | 504 |  83/1588 | 21/39 |  69/103 | 186/1653 |
| test-unit-part              | 210 | 384/1155 | 21/35 |   67/93 | 480/1259 |
| test-suites                 | 507 |  49/1015 | 20/33 |   46/62 | 121/1088 |
| static-checks               | 507 |  46/1012 | 18/26 |   35/63 |  99/1078 |
| lint                        | 507 |   50/948 | 20/28 |   14/62 |  89/1008 |
| bundle-boot-smoke           | 398 |   23/604 | 32/44 |   45/94 |  116/682 |
| Prevent Placeholder Tests   | 627 |   26/552 | 20/27 |     4/6 |   52/578 |
| build                       | 507 |    9/512 |   0/1 |     4/7 |   15/519 |
| test-unit                   | 297 |    8/414 | 19/32 |  75/103 |  109/519 |
| cold-start-migrate          | 398 |   14/509 |   0/1 |     4/7 |   19/515 |
| cold-start-migrate (legacy) | 194 |   28/245 | 30/44 |   32/37 |   93/300 |

### 2026-12-23 UTC

Slowest job by p95: test-unit-part (1064s), largest phase: waiting.

| Job                       |   n | Waiting | Setup | Running |    Total |
| ------------------------- | --: | ------: | ----: | ------: | -------: |
| push (all outcomes)       | 250 | 32/1360 | 23/42 |  96/124 | 168/1439 |
| push                      | 203 | 24/1168 | 23/42 |  97/130 | 163/1254 |
| test-unit-part            | 250 |  19/952 | 20/34 |  93/118 | 142/1064 |
| test-suites               | 250 |  15/847 | 20/34 |   54/65 |   97/933 |
| static-checks             | 250 |  17/788 | 17/26 |   64/81 |  108/873 |
| lint                      | 250 |  18/822 | 20/29 |   15/59 |   67/857 |
| bundle-boot-smoke         | 278 |  18/481 | 32/44 |  87/106 |  143/610 |
| Prevent Placeholder Tests | 300 |  20/410 | 21/28 |     4/6 |   49/441 |
| build                     | 250 |   6/331 |   0/1 |     4/7 |   13/336 |
| cold-start-migrate        | 278 |   9/325 |   0/1 |     4/7 |   14/328 |

### 2026-12-24 UTC

Slowest job by p95: test-unit-part (299s), largest phase: running.

| Job                       |   n | Waiting | Setup | Running |   Total |
| ------------------------- | --: | ------: | ----: | ------: | ------: |
| push (all outcomes)       | 217 |  15/235 | 23/42 | 133/178 | 193/379 |
| push                      | 197 |  14/231 | 23/42 | 134/178 | 193/357 |
| test-unit-part            | 217 |   8/163 | 22/37 | 127/173 | 177/299 |
| static-checks             | 217 |   8/182 | 18/27 |  80/114 | 120/262 |
| test-suites               | 217 |   8/148 | 21/35 |   66/85 | 108/242 |
| bundle-boot-smoke         | 229 |    8/43 | 34/46 |  95/131 | 142/198 |
| lint                      | 217 |   8/140 | 21/32 |   15/81 |  51/191 |
| Prevent Placeholder Tests | 237 |    8/72 | 23/31 |     4/7 |  37/100 |
| build                     | 217 |    4/71 |   0/1 |     4/7 |    9/76 |
| cold-start-migrate        | 229 |    4/58 |   0/1 |     4/7 |    9/63 |

### 2026-12-25 UTC

Slowest job by p95: test-unit-part (385s), largest phase: running.

| Job                       |   n | Waiting | Setup | Running |   Total |
| ------------------------- | --: | ------: | ----: | ------: | ------: |
| push (all outcomes)       | 330 |  34/261 | 22/39 | 148/193 | 219/473 |
| push                      | 316 |  32/261 | 22/39 | 148/194 | 218/473 |
| test-unit-part            | 333 |  17/185 | 21/32 | 146/189 | 201/385 |
| static-checks             | 333 |  15/204 | 18/25 |  91/116 | 138/315 |
| test-suites               | 333 |  16/192 | 21/32 |   68/85 | 112/295 |
| bundle-boot-smoke         | 356 |  10/100 | 36/47 |  94/111 | 147/240 |
| lint                      | 333 |  18/179 | 21/29 |   14/19 |  58/216 |
| Prevent Placeholder Tests | 369 |    8/92 | 22/29 |     4/6 |  38/123 |
| build                     | 333 |    4/72 |   0/1 |     4/6 |    9/76 |
| cold-start-migrate        | 356 |    5/67 |   0/1 |     4/6 |    9/69 |

### 2026-12-26 UTC

Slowest job by p95: test-unit-part (210s), largest phase: running.

| Job                       |   n | Waiting | Setup | Running |   Total |
| ------------------------- | --: | ------: | ----: | ------: | ------: |
| push (all outcomes)       | 264 |   11/60 | 22/46 | 136/168 | 182/233 |
| push                      | 258 |   11/61 | 22/46 | 136/168 | 182/231 |
| test-unit-part            | 264 |    7/51 | 21/30 | 130/164 | 165/210 |
| bundle-boot-smoke         | 266 |    7/35 | 35/47 |  94/129 | 140/182 |
| static-checks             | 264 |    7/58 | 18/24 |  91/117 | 124/176 |
| test-suites               | 264 |    7/52 | 21/32 |   66/86 | 100/145 |
| lint                      | 264 |    7/58 | 20/28 |   23/35 |  55/106 |
| Prevent Placeholder Tests | 268 |    7/29 | 22/28 |     4/6 |   34/58 |
| build                     | 264 |    3/15 |   0/1 |     4/6 |    7/19 |
| cold-start-migrate        | 266 |    3/13 |   0/1 |     4/6 |    7/19 |

### 2026-12-27 UTC

Slowest job by p95: test-unit-part (238s), largest phase: running.

| Job                       |   n | Waiting | Setup | Running |   Total |
| ------------------------- | --: | ------: | ----: | ------: | ------: |
| push (all outcomes)       | 132 |  11/123 | 21/39 | 128/157 | 174/273 |
| push                      | 131 |  11/123 | 21/39 | 128/156 | 174/273 |
| test-unit-part            | 132 |    7/93 | 20/29 | 125/153 | 163/238 |
| test-suites               | 132 |    8/89 | 21/32 |   76/92 | 113/193 |
| bundle-boot-smoke         | 133 |    7/58 | 35/46 |  95/114 | 141/192 |
| static-checks             | 132 |    8/66 | 18/25 |  82/104 | 118/176 |
| lint                      | 132 |    8/99 | 20/30 |   28/34 |  61/146 |
| Prevent Placeholder Tests | 140 |    7/54 | 22/28 |     4/6 |   34/80 |
| build                     | 132 |    3/39 |   0/1 |     4/6 |    7/45 |
| cold-start-migrate        | 133 |    3/36 |   0/1 |     4/6 |    7/39 |

### 2026-12-28 UTC

Slowest job by p95: test-unit-part (191s), largest phase: running.

| Job                       |   n | Waiting | Setup | Running |   Total |
| ------------------------- | --: | ------: | ----: | ------: | ------: |
| push (all outcomes)       |  91 |   11/41 | 24/54 | 127/162 | 174/240 |
| push                      |  87 |   11/41 | 23/54 | 127/162 | 173/240 |
| test-unit-part            |  91 |    7/21 | 19/28 | 124/159 | 153/191 |
| bundle-boot-smoke         |  91 |    7/22 | 37/51 |  98/128 | 144/182 |
| static-checks             |  91 |    7/19 | 18/27 |  82/104 | 116/134 |
| test-suites               |  91 |    7/17 | 19/27 |   76/91 | 105/125 |
| lint                      |  91 |    7/22 | 21/29 |   27/32 |   58/92 |
| Prevent Placeholder Tests |  91 |    7/22 | 23/31 |     4/6 |   34/54 |
| cold-start-migrate        |  91 |    3/12 |   0/1 |     4/8 |    8/19 |
| build                     |  91 |     3/7 |   0/1 |     4/6 |    7/13 |

### 2026-12-29 UTC

Slowest job by p95: bundle-boot-smoke (182s), largest phase: running.

| Job                       |   n | Waiting | Setup | Running |   Total |
| ------------------------- | --: | ------: | ----: | ------: | ------: |
| push (all outcomes)       |  45 |   11/31 | 27/49 | 126/160 | 168/197 |
| push                      |  44 |   11/31 | 27/49 | 126/160 | 167/197 |
| bundle-boot-smoke         |  47 |    7/21 | 37/51 |  97/134 | 145/182 |
| test-unit-part            |  45 |    7/18 | 19/28 | 118/156 | 145/181 |
| static-checks             |  45 |    7/18 | 18/24 |  81/106 | 111/132 |
| test-suites               |  45 |    7/18 | 20/27 |   79/95 | 109/127 |
| lint                      |  45 |    7/16 | 21/29 |   28/35 |   57/71 |
| Prevent Placeholder Tests |  47 |    7/14 | 22/26 |     4/6 |   33/43 |
| build                     |  45 |    3/11 |   0/1 |     4/7 |    8/19 |
| cold-start-migrate        |  47 |     3/9 |   0/1 |     4/7 |    7/15 |

### 2026-12-30 UTC

Slowest job by p95: test-unit-part (194s), largest phase: running.

| Job                       |   n | Waiting | Setup | Running |   Total |
| ------------------------- | --: | ------: | ----: | ------: | ------: |
| push (all outcomes)       | 158 |   11/45 | 23/46 | 136/170 | 176/221 |
| push                      | 148 |   11/45 | 23/46 | 134/170 | 176/221 |
| test-unit-part            | 158 |    7/28 | 20/28 | 129/163 | 165/194 |
| bundle-boot-smoke         | 162 |    7/22 | 37/50 |  96/136 | 143/192 |
| test-suites               | 158 |    7/35 | 20/30 |  86/105 | 119/154 |
| static-checks             | 158 |    7/23 | 19/27 |  83/106 | 115/140 |
| lint                      | 158 |    7/29 | 21/30 |   28/71 |  59/119 |
| Prevent Placeholder Tests | 163 |    7/18 | 23/29 |    4/12 |   35/51 |
| build                     | 158 |    3/10 |   0/1 |     4/6 |    7/16 |
| cold-start-migrate        | 162 |     3/7 |   0/1 |     4/6 |    7/13 |
