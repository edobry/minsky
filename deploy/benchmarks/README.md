# Benchmark planner (working name)

An experiment. It turns one Harbor-format task folder plus a suite profile into the Kubernetes
manifests for a single benchmark trial, and can create them in order with `kubectl`. It replaces
nothing: the existing runners are unchanged, and no score from this package is comparable with
theirs.

## What a trial does

1. **Worker.** A namespace with no network in either direction, then a pod from the task's image. It
   proves the network is closed, records the starting tree, does the control's work and writes the
   difference as its submission.
2. The worker pod is deleted and confirmed gone, and the submission is checked.
3. **Grader.** A fresh pod from the same image applies the submission and runs the task's own
   `tests/test.sh`. Only a reward that script writes, with test evidence that agrees with it, is a
   score.
4. The namespace is deleted and confirmed gone. Only the namespace this run created is ever
   deleted: by its exact name, and only while it carries the run's own `benchmark-planner/owner`
   annotation.

A test run in which no required test passed is not evidence, whatever reward was written.

The controls are `untouched` (nothing), `marker` (one new file that is not code) and `reference`
(the task's `solution/solve.sh`).

## What a task image must contain

`sh`, `git`, `timeout`, `sha256sum`, `base64`, `gzip`, the usual file tools (`find`, `awk`, `sed`,
`comm`, `mktemp`), and for the network probe `python3`, or `bash` together with `nc`.

## Running it

From this folder, after `bun install --frozen-lockfile --ignore-scripts`:

```sh
bun cli.ts render --task fixtures/featurebench-shape --suite featurebench \
  --control reference --image example:tag --trial t1
```

`render` prints the worker phase and the grader phase as two `v1 List` objects and contacts
nothing. Before a worker has run, the grader's submission and tree ids are placeholders.

```sh
bun cli.ts run --task <folder> --suite featurebench --control reference --image <name> \
  --trial t1 --out <folder> --kubeconfig <path> --context <name> --images-imported
```

`run` prints what it would create and in which cluster. Add `--execute` to do it. `--backend` and
`--emulation` are recorded in the result as given.

It refuses to start when a `STOP` file is in the output folder's parent, when a trial namespace is
left over, without an explicit kubeconfig and context, on the context `local-minsky`, and with
`~/.kube/config` or a kubeconfig under `~/.local/share/minsky/cluster/`.

The output folder gets `result.json`, both logs, both manifest lists, both records and pod states,
the submission and the test evidence.

## Checks

`bun run typecheck` and `bun test`.

## Not handled yet

- A grader with a network. A task that asks for one is refused.
- Building or importing images.
- Agent trials, and filtering what a candidate submitted.
- A changed file that git ignores is not part of the submission. New ones are counted and noted;
  a change to a file that was already ignored is not seen.
