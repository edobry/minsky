# Paired calibration runner

This opt-in driver makes plans and checks offline wiring. It has no live mode, scorer,
or report import. Every output has `scoring_allowed: false`. The existing Harbor launcher
and historical jobs are independent.

Run from the repository root with Python 3.13 and the dependencies in `evals/uv.lock`.
Use a trusted checkout on the study Mac. The two private manifests are
`~/.local/share/minsky-eval-runs/mt5546/manifest.json` (FeatureBench) and
`~/.local/share/minsky-eval-runs/mt5547/manifest.json` (Minsky).
The runner checks their SHA-256 pins before parsing and selects only the six accepted
cases per family. Missing files or changed pins stop the run.

## Plan a comparison

```sh
PYTHONPATH=evals python3.13 -B -m agent.paired_runner plan \
  --claude small-claude large-claude --codex small-codex large-codex \
  --effort low --effort high --repeats 2 --seed paired
```

Supply the budget model first and the higher tier second for each provider. The example
names are placeholders. Each repeat has its own trial IDs nested within case, provider
and effort. The seed and design fingerprint determine block order and a rotating order
for the four cells within each block. This example yields 384 rows across 96 blocks.
A repeat is a separate attempt on the same task. It adds no independent task.

Compare budget Minsky to higher stock and to budget stock. The other two comparisons
separate the higher-tier harness effect and the stock model gap. Use complete matched
blocks for paired correctness and report exclusions. For cost per solve, include all
attempts in the numerator, including failures, retries and invalid attempts. Report failed
attempt cost separately as a subset. Zero solves leaves the ratio undefined. Missing spend
stays unavailable. Keep API-equivalent estimates, actual spend, tokens and time separate.

## Preview and verify

```sh
PYTHONPATH=evals python3.13 -B -m agent.paired_runner verify \
  --claude claude-haiku-5-5 higher-claude --codex gpt-6-luna higher-codex \
  --effort low --minsky-case 5447 \
  --featurebench-case mwaskom__seaborn.7001ebe7.test_algorithms.1f0181c2.lv1
```

The preview shows eight cells and expected unchanged grader counts. Append `--execute`
to exercise both real CLIs against scripted local responses using only the first model
of each pair and one effort. The higher-tier names above are planning placeholders.
This checks one case from each family. It cannot establish coverage of all cases or models.

Execution requires the matching `agent.paired_client`, `agent.paired_featurebench` and
`agent.paired_minsky` modules and their helpers, installed CLIs, local service and task
images, pinned artifacts and an idle Docker admission slot. The runner takes
`architecture-probes.lock` then `hard51-tools.lock` in the study directory.
It waits at most 20 minutes per cell and releases the first lock on contention.
It checks host headroom, reserves Docker memory with the existing capacity ledger,
and releases both locks after each case. The FeatureBench adapter checks VM disk.
Do not nest this runner inside another holder of either lock.

Each cell opens a fresh private case, calls `run_client(mode="probe")`, checks the client
evidence, calls `case.grade()` on the restored checkout and leaves both contexts before
recording success. The operator state and disposable tree are removed. Both clients must run the same public command and receive matching prompts across arms.
FeatureBench must also record a public invocation in the grader. Both graders must
confirm zero changes after the probe removes its edits. Treatment checks include generated-file denial,
same-tree MCP and database removal. Only Minsky exercises TypeScript diagnostics and
repair. Stock must have neither hooks nor MCP. Synthetic usage is never billed as spend.

The process prints the private report path under `~/.local/share/minsky-eval-runs/mt5555/`.
A nonzero exit means verification failed. Inspect the first invalid stage and missing
cells, correct the cause, and start a new run. An early failure can return its stage
before a report exists. No partial result is reused. Changed environment fingerprints or
a run longer than 24 hours invalidate coverage. Even a successful report is only an
offline wiring check. Separate full controls, live authentication safety, subscription
limits and authorization remain prerequisites for any scoring.

Run independent tests with `PYTHONPATH=evals python3.13 -B -m unittest agent.test_paired_runner`.
