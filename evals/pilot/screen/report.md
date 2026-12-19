# Stock screen of harder SWE-bench Pro tasks (mt#5456)

**Call: the screen does not reach the 30–70% target with these repositories. The target applies to each
provider's comparison cell (one model at one effort), since that is what the three-repeat comparison runs.
Stock models solved 81% of discovery trials and 90% of held-out trials. Only Luna low is inside the range
(6 of 11, 55%); Haiku low is just above it (8 of 11, 73%). Pooled, those two lower-tier, low-effort cells
solved 14 of 22 (64%). The proposed frozen suite is all 11 supported tasks, run on those two cells, with the
higher tiers as a ceiling reference.**

- Every one of the 88 trials was graded by the independent offline verifier. There were no infrastructure
  errors and no paid spend.
- NodeBB is near the ceiling for every model. Element is harder, but only 5 of 22 Element tasks pass the
  reference controls, so the pool cannot be filtered further.
- One task (Element b007ea81) separates the tiers: Opus solved it at both efforts, and no other model solved
  it at either effort.
- High effort solved 41 of 44 trials and low effort 34 of 44. Codex's observed effort matched the requested
  effort on every trial. Claude's effort is requested only, because the CLI does not report it.
- The two cells were chosen after inspecting every cell on both splits, so their rates are exploratory, not
  an independent confirmation. On held-out alone, Haiku low solved 4 of 5 and Luna low 2 of 5.
- Accepting this means the three-repeat comparison runs on a suite where Luna low sits inside the target
  and Haiku low slightly above it.

Aggregates only. No task text, patches or transcripts are in this directory. `trials.csv` has one row per
trial and `summary.json` the strata, both written by `pilot/screen_collect.py` over the twelve Harbor job directories below (each stage's two
providers, each split into `-1` and `-2`), reconciled against each job's own trial count and the planned 88.

## Design

- **Split:** `screen/split.json` was frozen from metadata before any inference (`pilot/screen_split.py`).
  Discovery has 25 tasks and held-out 24. The NodeBB image-cleanup and Element room-list tasks are controls
  only.
- **Slots:** each split took the first supported tasks per repository in frozen order. A task was supported
  only if its nop control failed and its oracle (reference solution) passed in Harbor's offline task
  preflight. Rejections were replaced in split order. `screen/preflight.csv` lists every task considered,
  with its split, frozen order, result and a fixed reason code. Together with `split.json` it reconstructs
  the selection: discovery took 3 NodeBB at orders 1–3 and 3 Element of the first 11; held-out took 3 NodeBB
  at orders 1–3 and 2 Element of all 11, with 9 rejected.
- **Matrix:** stock arm only (`matrix.py --arms stock --split ...`), one repeat, efforts low and high, at most
  4 concurrent trials, and one Harbor job per Docker host.
- **Checks before every launch:** the harness live check, `verify_dev` controls, a dev report for each Element
  task, an exact planned-trial count, a single launch marker, and a quota check.
- **Pin:** the checkout ran from a detached worktree of the task branch at `fb6d93599`.

| stage | models | tasks | trials | jobs | wall time |
|---|---|---|---|---|---|
| D1 | Haiku, Luna | 6 discovery | 24 | dev-screen-d1-{claude,codex}-fb6d935wt(-1,-2) | 23 min + 23 min |
| D2 | Opus, Astra | same 6 | 24 | dev-screen-d2-{claude,codex}-fb6d935wt(-1,-2) | 24 min + 24 min |
| H1 | all four | 5 held-out | 40 | dev-screen-h1-{claude,codex}-fb6d935wt(-1,-2) | 32 min + 32 min |

The held-out rule was recorded in the task spec before any held-out inference. It was fixed as the first 3
supported tasks per repository, switching to 2 NodeBB and 4 Element if NodeBB reached the ceiling. NodeBB did
reach the ceiling, but only 2 held-out Element tasks passed preflight, so the default rule applied: 3 NodeBB
and 2 Element. Minsky-arm (treatment) outcomes were not produced and were not used.

## Results

### By split

| group | scored | infra | solved | rate | trial 95% CI | median s | tokens | API-equiv $ |
|---|---|---|---|---|---|---|---|---|
| discovery | 48 | 0 | 39 | 81% | 68%–90% | 96 | 14.39M | 7.72 |
| heldout | 40 | 0 | 36 | 90% | 77%–96% | 144 | 23.83M | 10.41 |

`trial 95% CI` is a Wilson interval over trials. It treats the 8 trials of each task (four models at two
efforts) as independent draws, which they are not, so it is descriptive and understates the uncertainty
about tasks in general. Discovery has 6 tasks and held-out 5; the per-task tables are the honest unit.

### Discovery, by model and effort

| group | scored | infra | solved | rate | trial 95% CI | median s | tokens | API-equiv $ |
|---|---|---|---|---|---|---|---|---|
| claude-haiku-5-5 / high | 6 | 0 | 5 | 83% | 44%–97% | 138 | 3.34M | 0.11 |
| claude-haiku-5-5 / low | 6 | 0 | 4 | 67% | 30%–90% | 47 | 1.55M | 0.06 |
| claude-opus-5-5 / high | 6 | 0 | 6 | 100% | 61%–100% | 115 | 2.03M | 2.31 |
| claude-opus-5-5 / low | 6 | 0 | 6 | 100% | 61%–100% | 84 | 1.02M | 1.38 |
| gpt-6-luna / high | 6 | 0 | 5 | 83% | 44%–97% | 120 | 1.40M | 0.03 |
| gpt-6-luna / low | 6 | 0 | 4 | 67% | 30%–90% | 133 | 1.36M | 0.02 |
| gpt-6.3-astra / high | 6 | 0 | 5 | 83% | 44%–97% | 185 | 2.72M | 2.78 |
| gpt-6.3-astra / low | 6 | 0 | 4 | 67% | 30%–90% | 116 | 0.97M | 1.03 |

### Discovery, by task

| group | scored | infra | solved | rate | trial 95% CI | median s | tokens | API-equiv $ |
|---|---|---|---|---|---|---|---|---|
| NodeBB__NodeBB-04998908ba6721d6 | 8 | 0 | 7 | 88% | 53%–98% | 120 | 2.99M | 1.73 |
| NodeBB__NodeBB-0f788b8eaa4bba3c | 8 | 0 | 8 | 100% | 68%–100% | 65 | 2.22M | 1.52 |
| NodeBB__NodeBB-f083cd559d69c164 | 8 | 0 | 8 | 100% | 68%–100% | 51 | 1.50M | 0.99 |
| element-hq__element-web-494d9de | 8 | 0 | 8 | 100% | 68%–100% | 304 | 3.42M | 1.17 |
| element-hq__element-web-b007ea8 | 8 | 0 | 2 | 25% | 7%–59% | 74 | 0.99M | 0.83 |
| element-hq__element-web-f0359a5 | 8 | 0 | 6 | 75% | 41%–93% | 257 | 3.27M | 1.48 |

### Held-out, by model and effort

| group | scored | infra | solved | rate | trial 95% CI | median s | tokens | API-equiv $ |
|---|---|---|---|---|---|---|---|---|
| claude-haiku-5-5 / high | 5 | 0 | 5 | 100% | 57%–100% | 144 | 7.59M | 0.45 |
| claude-haiku-5-5 / low | 5 | 0 | 4 | 80% | 38%–96% | 144 | 2.94M | 0.09 |
| claude-opus-5-5 / high | 5 | 0 | 5 | 100% | 57%–100% | 151 | 4.07M | 3.49 |
| claude-opus-5-5 / low | 5 | 0 | 5 | 100% | 57%–100% | 108 | 1.55M | 1.63 |
| gpt-6-luna / high | 5 | 0 | 5 | 100% | 57%–100% | 151 | 2.08M | 0.04 |
| gpt-6-luna / low | 5 | 0 | 2 | 40% | 12%–77% | 62 | 0.82M | 0.02 |
| gpt-6.3-astra / high | 5 | 0 | 5 | 100% | 57%–100% | 305 | 3.96M | 3.75 |
| gpt-6.3-astra / low | 5 | 0 | 5 | 100% | 57%–100% | 93 | 0.82M | 0.95 |

### Held-out, by task

| group | scored | infra | solved | rate | trial 95% CI | median s | tokens | API-equiv $ |
|---|---|---|---|---|---|---|---|---|
| NodeBB__NodeBB-84dfda59e6a0e8a7 | 8 | 0 | 7 | 88% | 53%–98% | 74 | 3.58M | 2.17 |
| NodeBB__NodeBB-8ca65b0c78c67c16 | 8 | 0 | 8 | 100% | 68%–100% | 130 | 2.86M | 1.34 |
| NodeBB__NodeBB-f1a80d48cc45877f | 8 | 0 | 6 | 75% | 41%–93% | 159 | 13.18M | 4.97 |
| element-hq__element-web-459df45 | 8 | 0 | 7 | 88% | 53%–98% | 286 | 3.08M | 1.43 |
| element-hq__element-web-ca58617 | 8 | 0 | 8 | 100% | 68%–100% | 147 | 1.14M | 0.49 |

Every non-solve was a scored failure. 11 were incomplete patches that failed required tests. 2 were Luna low
trials that ended their turn without a patch: one declined in its first turn, and the other stopped after
reading the code. Both are counted as failures, not as infrastructure errors.

### Effort

- claude requested high, observed unverified: 22
- claude requested low, observed unverified: 22
- codex requested high, observed high: 22
- codex requested low, observed low: 22

### Cost

Tokens and API-equivalent dollars are in the tables. They are not billed amounts: every trial was
subscription-only, with actual spend 0. Claude costs are as reported by the client. Luna is at the cited list
price. Astra is at an assumed list price ($8 input, $0.40 cached, $10 cache write and $40 output per Mtok)
because the client reports none. Quota at the last check: Claude five-hour 16% and seven-day 39%. Codex
weekly 0%: the window reset during H1, and the next reset is 2026-12-26.

## Limits of inference

- **One repeat per cell.** Each model-and-effort cell has 5 or 6 trials, and every interval is wide (see the
  CI column). Model differences other than b007ea81 are not distinguishable.
- **Selection through controls.** Only Element tasks whose reference solution passes its own tests are
  included, and those are the better-specified ones. The 5 of 22 that survive may be easier than Element in
  general.
- **NodeBB floor.** The split's minimum of two production files did not make NodeBB hard enough. It is a
  metadata proxy, not a difficulty measure.
- **Held-out is small.** It has 5 tasks, 2 of them Element, and solved 36 of 40 trials. All five held-out
  tasks were solved by at least 6 of their 8 trials (NodeBB 8ca65b0c 8, 84dfda59 7, f1a80d48 6; Element
  ca58617c 8, 459df458 7). That is consistent with the discovery rate on five more tasks. It is not a test that
  the rate holds on unseen tasks in general, and the trial intervals do not account for repeated trials of
  one task.
- **Claude effort is unverified.** Low and high differ in tokens and time, which is consistent with the
  setting taking effect, but the CLI does not echo it.
- **Eligibility is frozen at the pinned profile.** The split was drawn with the editable roots in force at
  the pin. The roots were widened after the screen ran, and under the current profile 9 more Element tasks
  would be eligible: most were excluded for reference patches that edit `res/css`. Applying that would move
  tasks between discovery and held-out after results exist, so the committed split stays as frozen;
  `screen_split.py --check` verifies it against its own pool and reports the drift. A larger Element pool is
  material for a new screen, not a change to this one.
- **Single machine, single day.** The CLI versions and the models behind each name were not held fixed
  beyond this run.

## Frozen-suite proposal

Freeze all 11 supported tasks: discovery NodeBB 0f788b8e, 04998908, f083cd55; discovery Element b007ea81,
f0359a5c, 494d9de6; held-out NodeBB 8ca65b0c, 84dfda59, f1a80d48; held-out Element ca58617c, 459df458.
Selection uses no outcome filter, because the pool is too small to filter without fitting to noise. The
comparison configuration is Haiku low (73%, 8 of 11) and Luna low (55%, 6 of 11), pooled 64% over 22 trials. Opus and
Astra at high effort are an optional ceiling reference. Raising difficulty needs a third repository; that is
a new screen, not this one.

## Three-repeat plan

- **Core:** 11 tasks × 2 configurations (Haiku low, Luna low) × 2 arms (stock, Minsky) × 3 repeats = 132
  trials, 66 per provider.
- **Optional ceiling reference:** Opus high and Astra high, stock arm only: 11 × 2 × 3 = 66 more trials.
- **Run order:** run providers in sequence under the same caps and gates. Run arms interleaved per task, so
  that quota or version drift does not line up with arm.
- **Measured throughput:** H1 ran 20 trials per provider in about 32 minutes at 4 concurrent.
- **Quota:** before each batch, re-run the quota check; refuse at Codex 95% or Claude 90%. D1 Luna (12
  trials) moved the Codex weekly meter about 1 point, and D2 Astra (12 trials) about 4.
