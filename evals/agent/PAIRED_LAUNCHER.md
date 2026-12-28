# Exercise the three-client launcher offline

Run these controls from the repository root with Python 3.13 on macOS or Linux.
Use a different empty private directory for each command. Keep it so you can
check the receipts. The examples use `mktemp -d` to reserve a fresh one.

```sh
control_dir="$(mktemp -d)"
PYTHONPATH=evals python3.13 -B -m agent.paired_launch_cli one --directory "$control_dir" --approve-synthetic --case F1 --client gemini --arm minsky --tier 1
```

Choose `claude`, `codex` or `gemini`, `stock` or `minsky`, tier 1 or 2, and
F1, F2, F3, F4, F6 or F8. The tiers select illustrative profiles from
[the comparison](PAIRED_COMPARISON.md). They convey no price or capability claim.
The question for a future study is whether full Minsky improves a cheaper model
relative to that model alone, and whether it can then match a stronger model.

```sh
round_dir="$(mktemp -d)"
PYTHONPATH=evals python3.13 -B -m agent.paired_launch_cli round --directory "$round_dir" --approve-synthetic --gemini-profiles 1
```

One Gemini profile gives 60 attempts across five profiles. Two give 72 across
six. Each profile covers both conditions on each task. A completed pair means
the two synthetic records could be joined. Every blind job returns a known
synthetic miss. Neither command produces a benchmark score.

## What the command checks

- The proposal stays disabled. The entry point checks its digest, original
  Claude and Codex profiles, fixture pins and a separate time-bounded local
  approval. Absent or substituted route, billing or treatment evidence prevents
  the start. `--approve-synthetic` permits only these local controls.
- A child and a nested sender use private pipes. They have no inherited login
  or client configuration. The supervisor journals each opaque identifier in
  SQLite before delivery to a separate receiver. It records completion only
  after acknowledgement. The sender can make an ordinary control edit in both
  conditions. A protected edit must be absent only in the Minsky control.
- The supervisor closes access before removing the exact synthetic workspace.
  A fresh start refuses unresolved or foreign state. An interrupted attempt
  remains ineligible even after recovery. Keep the directory if the command
  fails. The test suite exercises `paired_local_lease.recover` on a named local
  fixture after a crash. It never removes unfamiliar files.
- The control checks a simulated 3,600-second boundary. Individual local pipe
  operations have short timeouts. Synthetic before, active and after samples
  exercise a 50% host and Docker load limit with a one-second sampling gap.
  These values have no authority over a real study. Timing problems do not
  discard correctness evidence.
- A round closes collection before choosing an independent blind order. It
  stores `order.json` privately before dispatch. Each fresh interpreter gets
  only one handoff and its checked control edit, in a separate empty directory.
  It checks the patch, task and synthetic pins. The supervisor saves
  `evidence.json` before it joins either condition to a sealed result.

## Reading the results

If a completed attempt has a verified submission, cutoff and cleanup, a difference
between its request counts alone preserves correctness. The one-attempt command
keeps both counts and sets `usage` to `unknown`. The round reports `matched` for
correctness, `usageComparable` for matched pairs with reconciled request counts,
and `usageUnknown` for other matched pairs. A discrepancy on either arm removes
that pair from usage comparisons only. The command reports aggregate `admissions`
as null when counts disagree. Keep unknown usage out of cost comparisons.

This exception requires a strict subset of verified identifiers from one source.
It cannot resolve a pending acknowledgement, a mixed-up trial identity or an
unconfirmed shutdown. See [the measurement rule](../../docs/architecture/adr-050-benchmark-correctness-and-usage.md).

## Check a proposed native attempt

Use `paired_launch_inputs.prepare_trial` on the operator side, before any
sandbox or client start. Supply the disabled proposal, one blind identifier,
the independently kept proposal commitment and the four original Claude
and Codex profiles. Supply the reviewed settings with their separate
`paired_comparison.hash_json` digest and the approved seconds per attempt.
The proposal, reviewed settings and observed duration must all agree.
The old 1,100-second settings cannot stand in for a 3,600-second amendment.
Preserve the original files.

The runtime observation records `blindId`, `arm`, `provider`, `runtime`,
`model`, `effort` and `seconds`. Read the configured runtime independently
of the requested profile. A Gemini model ending in `-low` must also report
low effort. Do not infer an effort from a missing setting. This preflight
cannot establish what ran. Retain the actual client identity separately.
The trusted image must list the client version and hook count for both
conditions. The stock condition keeps hooks inactive.

Supply separate route approval and observed records and a current
timestamp. Both records must match the worker image, proposal, isolation
digest, attempt and subscription restrictions. The returned record has
`launch=False` and expires at the earlier of the two route expirations.
It summarizes the checks and grants no access. Keep it private.

Pass the plan and the same blind ID to `stage_trial` with the reviewed
staging record and its independently retained digest. It checks the public
archive and prompt bytes with `stage_worker`, then compares the tree and
prompt returned by `observe_workspace()` with the staged inputs. Keep the
paths and prompt private. The staged result still has `launch=False`.

For one supervised attempt, `supervise_trial` repeats these checks. The owner
supplies a separate manifest binding the plan, settings and stage, the approved
schedule and current route evidence. The owner's `claim(trial)` reserves the
attempt exactly once. It must return true before any client starts.

The owner runs `execute(blind_id, deadline_ns)` outside the client. Enforce
the earlier of the approved duration and route expiry. After a successful
claim, completion, loss, cancellation or timeout triggers `revoke(blind_id)`
first. Only confirmed cutoff permits `retire(blind_id)`. If either step
lacks proof, keep the attempt incomplete for recovery. Matching request
counts cannot replace explicit revocation or cleanup.

## Join a native client result

Stage the public tree and prompt before starting a client. The independent
owner supplies a `Workspace` with the immutable sandbox identity, root
`/sandbox`, observed tree and prompt. Pass this observation, the supervised
inputs, the timing limits fixed before the run and a separate
`collect(blind_id)` reader to `paired_native_attempt.run_attempt`.

After the native process exits successfully, stop all remaining writers.
Keep the sandbox alive while the owner saves one uncompressed tar of the
workspace outside it. Finish within the original absolute deadline and
before returning from `execute`. Return a `ClientExit` with the blind ID,
sandbox and client identities, native exit code and a `Retrieval` bound
to those identities. Record the staging digest, archive digest, byte
length and monotonic completion time. On loss or timeout, request
revocation immediately. A partial export cannot supply a submission.

After supervision, supply the retained archive as `archive` together
with independent evidence for that attempt. Never accept a patch from
the client. After verified retirement, the trusted side checks the
archive against the receipt and derives the patch from the public base.
The archive limit is 136 MiB and its files may total up to 128 MiB.
Exclude the verified client setup files at export in both arms.
The reader rejects a setup directory or file at the root of either
the public base or the export. This keeps setup files out of the
blind patch and prevents accidental deletions. A project may use
the same basenames below its own subdirectories.
Keep the archive digest separate from the resulting patch digest.

Keep the native events, policy and case pins, meter reconciliation,
receiver IDs and outside load samples outside the client. For Codex,
retain the terminal turn from stdout separately from the model and
effort trace. For Claude, retain the final result in the event stream.
For Gemini, join the terminal event to independently observed models
for every generation, including nested calls. All three require the
actual client exit and a completed native result.

Keep failed observations so a later attempt cannot claim their request
IDs. A verified candidate stays private. Once the round closes, call
`paired_evidence.release_batch` to check for conflicts and release
only blind jobs.

Use one monotonic clock for the supervisor and load samples. Record
two baseline snapshots before the client, then sample through retirement
and take a final snapshot after cleanup. Uncovered or contaminated
intervals invalidate timing. A count discrepancy alone leaves usage
unknown and keeps an otherwise verified submission eligible for grading.

## Limits

The program has no provider or Docker transport. It never reads a real login,
an allocation key, a private task or a grader image. The process separation
checks protocol behavior with trusted scripts. It does not confine hostile code.
A real run still requires independent evidence of OpenShell isolation,
credential protection, model identity, billing, actual Minsky intervention,
native traffic accounting, outside load and cleanup after a host restart.
A full-duration trial, the chosen per-case images, real grading and current
operator authorization remain separate. Leave the proposal disabled.
