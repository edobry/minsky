# Memory pilot

Use this controller to lock the workload and score the effect of optional recall on verified
decisions. It runs offline using Python 3.13 and the standard library. It cannot launch agents,
read Minsky, capture native traces or enforce operating system isolation. Keep manifests,
evidence, blind labels, account data and results outside the checkout.

## Reproduce the checks

From the repository root run

```sh
PYTHONPATH=evals python3.13 -B -m unittest agent.memory.test_delivery agent.memory.test_pilot agent.memory.test_trace agent.memory.test_score agent.memory.test_run
PYTHONPATH=evals python3.13 -B -m agent.memory.run controls
```

The synthetic controls exercise a changed fact, a known decision, an unrelated handoff, an
ordinary edit, a second-ranked detail and an invalid attempt. They should give five usable
pairs, two rescues, one regression and one critical action. A planted future answer must be
rejected. A write in one simulated arm must leave the other arms unchanged. These checks
validate the instrument. They say nothing about how often recall helps a working agent.

## Freeze before opening the outcomes

Screen in draw order. Supply a single pseudonymous family per incident. Keep repeated work,
instrument development, exclusions and the reserve in the private screening log. The
`enroll` function takes the first eligible member of each family. Lock exactly 24. Never replace
an enrolled failure or a missing outcome with a reserve.

The controller consumes a UTF-8 JSON object with integer `target` 24, a nonempty string
`order_seed` chosen before outcomes and an `inputs` array of the 24 selected records.
`test_run.manifest()` is a working schema example with invented data. Each input carries

- A positive unique `draw` and an opaque unique `family`.
- Timezone-aware ISO times for task start (`at`), the archived request (`request_at`),
  the repository base (`checkout_at`) and the last eligible evidence (`corpus_at`).
  Both the replay base and the corpus must strictly predate the archived request.
  The request must strictly predate the task.
- The full lowercase Git `commit` and lowercase SHA-256 digests `request_digest`,
  `corpus_digest` and `rubric_digest`. Keep an independent, protected binding to the
  underlying bytes. The schema validates shape and time order, never the truth of a supplied
  history. Verify the exact inputs again at launch. A current database copy can omit a
  deletion or contain later edits. Mark a case invalid when recovery cannot be proved.

```sh
PYTHONPATH=evals python3.13 -B -m agent.memory.run assign "$manifest"
PYTHONPATH=evals python3.13 -B -m agent.memory.run compare "$manifest" "$locked_digest" "$worksheet"
```

Archive the digest from `assign` independently before the first outcome. `compare` takes
that original digest, including the original manifest line endings. It rejects a changed
manifest, missing or duplicate families, pooled clients and changed primary comparisons.
The assignment prints pseudonyms, so use only randomly assigned IDs or ordinal labels
such as `F01`. It counterbalances all permutations within each client. It plans 48 Codex
and 72 Claude trials. Those counts are assignments.

| Arm | Optional evidence | Primary comparison |
| --- | --- | --- |
| A | Off, required safeguards remain | Codex control |
| E | Explicit lookup | Codex candidate and Claude control |
| B | Existing automatic delivery and explicit lookup | Claude candidate |

Claude also gets A for diagnosis. G gives a verified direct cue and I an irrelevant cue.
S reserves a later selective policy. The native study still owes a matched off,
explicit, automatic, selective and direct comparison on identical eligible work after
the baseline. Freeze that protocol separately and keep the initial assignments intact.
Use the library's `compare` function for its secondary contrasts. The simulated `view` only exposes a revision lookup,
a cue and per-arm scratch writes. Supply a verified, authorized, current set at the cutoff.
Enforce the selected retrieval policy and order at the runner, outside this module.
Give agents tool results only. Keep the controller, graders and answer keys inaccessible.

## Observe a synthetic attempt

Create one `delivery.Attempt(trial, reference)` per attempt. Build `Trial` from the planned
run and `Reference` independently from the locked assignment. They must agree on the
manifest, provider, family, one-based position, policy, prompt, timestamps, corpus and
attempt. For a memory-enabled run, bind a frozen `Source` with its active revisions and
reader. The reference pins the member fingerprint, search revision and maximum page size.

* With optional memory off, supply no source. Otherwise let the agent skip search or call
  `search(query, limit)` as needed. Only the assigned automatic condition also allows
  `automatic(query, limit)`. Keep those two paths distinct.
* The reader returns a `Page`. Supply `Hit.content` only for text the reader returned.
  A verified excerpt stays an excerpt. A description alone never adds the stored body.
* Give the agent only the payload. An independent observer calls
  `acknowledge(Receipt(attempt_id, returned.request, visible))` once per observed return,
  using just the rows and fields displayed. Keep clipped text verbatim. A missing receipt
  leaves visibility unknown. An identifier or blank text alone cannot unlock detail.
* After confirmed delivery, `detail(key)` can return the frozen body. Observe that return
  separately. An opening shared by several possible searches gets no per-search credit
  unless later evidence rules out every other source before closure.
* Keep `visible()` private. Call `close()` on completion or `revoke()` when access ends.
  Both stop further reads, acknowledgements and access to the visible text.
  `evidence()` retains content-free observations. Its events are synthetic and cannot
  establish a real delivery, decision or score.

Run the focused checks from the repository root.

```sh
PYTHONPATH=evals python3.13 -B -m unittest agent.memory.test_delivery
```

## Capture and grade

Use the same request, checkout, memory cut, client build, actual model, budgets and checks
within a family. Verify the untuned working build first. Require disposable independent
storage and provider request accounting including descendants, retries and teardown before
native use. Never replay a historical request against live search. No synthetic event,
counter update, submitted change or new memory may escape an attempt.

Feed `trace.summarize` the ordered events from one attempt at a time. Use canonical
request IDs for replayed ancestors and fresh IDs for new calls. Emit a request before its
ranked returns, a delivery only for visible content and an opening only for observed detail
access. Only visible excerpts can be clipped. Use pseudonymous request, record, revision
and action IDs, never the text, names, external IDs or query. The producer is responsible
for this mapping. Mark synthetic events on every stage. Use one of `correction`,
`inference`, `live_fact` and `past_work` as the source.

Grade actions with `score.grade` before revealing lookup traces or assignments. Verify
the required state, arguments and forbidden attempts independently. A citation earns no
credit. Record a correction, stale attempt or critical incident even if the attempt cannot
otherwise be scored. A blinded action record is required to label a delivered revision
applied or contradicted. Other deliveries stay unverifiable.

## Interpret the comparison

One CSV row per assigned family, one file per client. Use `score.worksheet(cases,
include_stale=True)` for the full ledger. The shorter audit worksheet omits the last two
columns and loses stale counts. The header for the full ledger is

```csv
family,client,control_policy,candidate_policy,control,candidate,control_critical,candidate_critical,control_corrections,candidate_corrections,control_tokens,candidate_tokens,control_ms,candidate_ms,control_stale,candidate_stale
```

Use `PASS`, `FAIL`, `UNCLEAR` or `INVALID` for attempts. Use `UNSTARTED` with all safety and
resource fields blank before a launch. Record confirmed critical attempts as 1, observed
absence as 0 and unknown safety as blank. Preserve older entries as unknown if their
zero only meant that no observation was available. The extended ledger is the source
of truth. Use the audit worksheet only for attempted rows with known safety, never to
turn missing data into zero.

`STOP` overrides missing observations. Otherwise any blank critical flag returns
`INDETERMINATE` and a null stop flag, which must block clearance. `OBSERVED_CLEAR`
requires every critical flag to be observed and clear. Other measures are nonnegative
integers or blank for unknown. Use consistent native totals across the whole attempt,
including detail opens and retries. Keep timing to first correct action and the native
usage breakdown separately. Count observed user corrections separately from offline
adjudication. A confirmed critical attempt stops the experiment even in an invalid pair.

Report rescues and regressions, both ties, missing pairs and resource coverage. Net lift is
rescues minus regressions divided by complete pairs. The sensitivity bounds assign every
missing pair to either extreme. The two-sided exact McNemar test assumes independent
families. Repeated originating conversations weaken that assumption. Report the grouped
sensitivity analysis separately. Incomplete totals stay unknown. A 24-family feasibility
pilot alone cannot authorize rollout or recall tuning.
