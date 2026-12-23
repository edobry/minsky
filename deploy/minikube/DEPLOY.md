# Bring a new version into the cluster

GitHub builds the images after a merge, and one command brings an image into the cluster.
Nothing does the second step by itself yet.

## Images

The workflow [Publish service images](../../.github/workflows/publish-service-images.yml) builds
the Reviewer and Minsky for ARM64, starts each once against an empty database, and publishes them:

- `ghcr.io/edobry/minsky-reviewer:main-<date>-<time>-<commit>`
- `ghcr.io/edobry/minsky:main-<date>-<time>-<commit>`, used for Ops

A `main-` tag exists only when both images of that commit have arrived. Before that each is pushed
as `half-...`, and that tag stays. So never deploy from a `half-` tag: it does not say whether the
other image is there. The summary of each run names both images, or the one that is missing.

The tags sort by time. Both packages are public, so the cluster needs no login for them, and the
workflow refuses an image with a file in `/app` that is not in the public repository at that
commit.

## Deploy

```bash
cd deploy/minikube
bun install --frozen-lockfile --ignore-scripts
bun deploy.ts --home ~/.local/share/minsky/cluster --profile local-minsky \
  --service reviewer --image ghcr.io/edobry/minsky-reviewer:main-...
```

`--home` and `--profile` are those of the cluster. This only lists what would change. Add
`--execute` to do it:

1. **Trial.** The new version starts beside the running one, with the same settings and the same
   database login. Its jobs are off, it has no sign-in, it reaches only the database, and it
   changes nothing there. If it does not come up, the command stops here.
2. **Swap.** The old Reviewer starts no new review, records what is asked for, and finishes what
   runs. That takes as long as its longest review, 35 minutes at most. Then it ends and pending
   Reviewer migrations are applied. A second container, `prepare`, waits until GitHub and the
   models answer, for at most half a minute, and fetches the `claude` program if it is not there
   in the wanted version: 350 MB, for at most 5 minutes. Then the new version starts what was
   recorded.
3. **Way back.** If the new version ends three times, or does not answer within three minutes after
   `prepare` has ended, the version from before the swap starts again. The migrations and
   `prepare` together may take 20 minutes. A migration that is applied stays applied.

The command ends with 0 only when the new version runs, and names its commit. If it was cut off,
repeat it: it wrote down what it replaced, in `deploy-<service>.json` in the cluster's folder.
Afterwards the cluster keeps this image and the one before it.

It is for a cluster from `migration.ts --mode prepare`.

Between the end of the old pod and the start of the new one nothing answers. That is some seconds.
It is longer when there are large migrations, and up to five and a half minutes more when the new
version wants another `claude` program. Do not break it off then. These show what it does, one
after the other:

```bash
K=(kubectl --kubeconfig "$HOME/.local/share/minsky/cluster/kubeconfig" --context local-minsky)
"${K[@]}" --namespace local-minsky logs deployment/reviewer -c migrate
"${K[@]}" --namespace local-minsky logs deployment/reviewer -c prepare
```

The Reviewer's search for missed reviews finds pull requests that were pushed in that time.

## For a tool that applies files from Git

Two commands print what such a tool applies, one after the other. They change nothing, and the
database is in neither:

```bash
bun service.ts --service reviewer --image IMAGE --trial   # first: must succeed
bun service.ts --service reviewer --image IMAGE           # then: the Deployment
```

- **The trial** is a Job, `reviewer-trial` or `ops-trial`, with the two network rules it needs. It
  is the trial of step 1, run inside the cluster: it waits until it reaches the database, starts
  the version, and succeeds only when `/health` names the service and the commit at the end of the
  image's tag. The version has 3 minutes to answer. If it ends by itself, the Job fails at once.
  The last line of its log says why, and the lines above are the version's own.
- Only a lost pod, or a database that does not answer, gets a second try. The Job ends after 28
  minutes at the latest, also when the image never arrives, so the tool's own time limit for this
  step must be longer. A Job that ended at that limit has no last line: look at the Job's
  condition and the pod's events.
- A failed Job stays failed. To run the trial again when the version is good, delete it
  (`kubectl delete job reviewer-trial`, or `ops-trial`). The tool makes it again.
- The Job has the same name for every version, and Kubernetes does not let a Job be changed. So
  the tool must be told to replace it (Flux: `force: true` on this step). Then a new version and a
  way back both run it, and applying the same files again runs nothing. Do not give it a time after
  which it is removed: the tool would make it again and run it again.
- The Deployment names no number of pods. A new one starts with one, and a service that was
  scaled to 0 by hand stays off.

## Migrations

- The init container `migrate` applies the Reviewer's own migrations. Only it has the login
  `minsky_migrate`, from the Secrets `migrate-env` (`MINSKY_PERSISTENCE_POSTGRES_URL`) and
  `migrate-db-tls` (`ca.crt`, `tls.crt`, `tls.key`).
- After a way back the old version runs on the newer schema. So a Reviewer migration must leave
  everything in place that the version before it uses.
- Minsky's own migrations are not applied here. Run `minsky persistence migrate` as before.
