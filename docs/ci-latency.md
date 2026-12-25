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

## Baseline measured 2026-12-25

The table covers the preceding 14 UTC days. Earlier builds ran the whole suite
in a single job. Their observations stay separate from the later gate. The old
standalone migration workflow also ran the check itself before commit
`1f2a91cb9` moved it into the bundle smoke job. The archived workflow is queried
through its last observed PR run date, December 22.

Across 7,277 eligible workflow runs, 1,816 pushes had all three checks and
1,574 passed them all. The first table gives **limit / interquartile range**
in seconds. The push limit spans changes of workflow shape and days with high
contention. Its 1,033-second spread makes the per-job comparisons particularly
important.

| Job                         |   Waiting |  Setup | Running |     Total |
| --------------------------- | --------: | -----: | ------: | --------: |
| build (legacy)              | 2521/1259 | 101/33 |  579/33 | 2866/1160 |
| Prevent Placeholder Tests   |  1306/367 |  53/10 |     8/1 |  1336/366 |
| cold-start-migrate (legacy) |    791/63 |   52/8 |    43/2 |    844/63 |
| push (all outcomes)         | 2617/1029 |   77/9 | 880/336 | 2884/1216 |
| push                        | 2687/1037 |  80/10 |  628/88 | 2831/1033 |
| test-unit                   |   606/192 |   61/2 |  206/28 |   721/202 |
| test-suites                 |  1219/204 |   64/4 |  106/20 |  1274/186 |
| static-checks               |  1202/190 |   49/2 |  203/24 |  1278/200 |
| lint                        |  1168/220 |   35/3 |    86/5 |  1221/213 |
| build                       |    571/59 |    1/0 |     9/2 |    578/59 |
| test-unit-part              |  2147/992 |   40/3 |  253/80 |  2219/960 |
| bundle-boot-smoke           |  1165/561 |   48/2 |  168/37 |  1166/484 |
| cold-start-migrate          |   960/451 |    1/0 |     7/0 |   967/452 |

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
