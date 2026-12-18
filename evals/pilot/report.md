# Minsky and Harbor pilot · 18 December 2026

**The four-task screen gave both stock clients a 50% solve rate.** They cleared different tasks even though both passed over 98% of required checks. Use fully resolved tasks as the primary outcome. Keep the names of remaining failures and regressions to diagnose near misses.

## Difficulty screen

| Task | Unchanged | Reference | Claude Haiku 5.5 | Codex GPT-6 Luna |
|---|---:|---:|---:|---:|
| Element Web voice seekbar | 39/63 | 63/63 | **63/63** | **63/63** |
| Element Web device state | 52/61 | 61/61 | 60/61 | 60/61 |
| Element Web IndexedDB | 66/68 | 68/68 | 63/68 | **68/68** |
| NodeBB image cleanup | 307/311 | 311/311 | **311/311** | 310/311 |
| Required checks | 464/503 | 503/503 | 497/503 | 501/503 |
| Tasks resolved | 0/4 | 4/4 | **2/4** | **2/4** |

Both missed account data removal after device sign-out. Luna missed group cover removal on NodeBB. Haiku missed both database closure cases and regressed three crypto initialization checks. Haiku fixed 36 of the 39 original failures and introduced three. Luna fixed 37 and introduced none.

| Stock client | Mean CLI time | Mean trial with grading | Tokens including cache | API equivalent | Estimated weekly share |
|---|---:|---:|---:|---:|---:|
| Haiku | 127.5 s | 338.5 s | 3,598,765 | $0.15959 | ~0.020% |
| Luna | 132.2 s | 344.7 s | 1,646,392 | $0.03834 | ~0.0034% |

The two Harbor jobs ran together in **7m 11s**. All eight clients overlapped, four per provider. From first client start to last exit took 3m 44s. Grading overlapped model work and the jobs finished 3m 16s after the last client exited. Adding trial durations would yield 45m 33s. The sampled peak across main containers was 5.98 GiB on a Docker VM reporting 15.63 GiB. This is a warm-image run with no trial errors.

## Paired Minsky check

One fresh client per cell worked on the same Element Web search grouping problem. The unchanged checkout passed 24/26. The four accepted patches all passed 26/26.

| Client | Configuration | CLI | Trial with grading | Tokens | API equivalent |
|---|---|---:|---:|---:|---:|
| Haiku | Stock | 107.6 s | 338.8 s | 412,882 | $0.02307 |
| Haiku | Minsky | 102.8 s | 348.1 s | 1,279,882 | $0.12527 |
| Luna | Stock | 121.0 s | 349.6 s | 276,913 | $0.00743 |
| Luna | Minsky | 183.3 s | 406.7 s | 657,642 | $0.01524 |

With Minsky, token counts rose by factors of 3.10 and 2.37 respectively. The CLI time changes went in opposite directions. This one task checks integration and cannot establish an effect on correctness. The [methods and limitations](methods.md) document the hook failure, permissions, initial attempts and controls.

## Subscription usage

The 12 scored sessions used 7,872,476 tokens at $0.369 API equivalent. Including two early treatment attempts and two diagnostic probes brings the total to **9,802,249 tokens and $0.510 API equivalent**. Of those tokens 8,853,856 were cache reads. Paid spend was $0.

| Subscription | Tokens including setup | API equivalent | Approximate weekly share |
|---|---:|---:|---:|
| Claude Max 5x | 6,477,947 | $0.42976 | 0.055% |
| ChatGPT Pro $100 | 3,324,302 | $0.07996 | 0.0071% |

The [weekly estimates](methods.md#units-and-assumptions) use observed session usage and uncertain community denominators. The percentages are model-dependent and unsuitable as exact quotas.

## Decision

Continue with a broader difficulty check before scheduling recurring runs. Use the [16 candidates](candidates.csv) for calibration across repositories and test both a lower and upper model tier per provider. At four tasks, a single changed outcome moves a model by 25 percentage points. If upper-tier models exceed 80% fully resolved, add harder tasks before freezing a separate evaluation set. Compare stock and current Minsky on the same held-out tasks with two effort settings and three independent runs per cell. With 16 evaluation tasks that would be 768 sessions. Estimate that budget from actual upper-tier and effort samples first.

[Scored sessions](summary.csv) · [Attempts including setup](all-attempts.csv) · [Element Web job](../jobs/screen-20261218T180614Z-45667-element/result.json) · [NodeBB job](../jobs/screen-20261218T180614Z-45667-nodebb/result.json)
