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

The command ends with 0 only when the new version runs, and names its commit. If interrupted,
it records the way back in `deploy-<service>.json` in the cluster's folder. Retrying the same
version checks its health again. A healthy retry clears the note even if it lacks a usable
rollback revision.

After the trial, the command refuses to swap if the Deployment changed, the controller has
not observed its current generation, or the rollback revision is unclear. A concurrent change
can also make Kubernetes reject the replacement. Wait for the rollout to settle and compare
the Deployment's image, generation and observed generation with its rollout history. After
a manual undo, the restored version has a new revision. Preview the change again before retrying.

Before every swap and again before undo, the command looks for one matching ReplicaSet owned
by this Deployment. It needs read access to ReplicaSets. It also checks the rollout identity
before reusing a saved target. A missing or ambiguous match stops recovery. An older note without a
rollout identity can finish a healthy retry, but cannot authorize a replacement or an undo.
Rollback requires permission to patch the Deployment. It restores the verified pod template
only if the Deployment still has the identity and resource version that the command checked.
If another write wins the race, the command leaves the note and stops. Check which version
is running before retrying, especially if someone restored a version by hand.
If the command cannot determine a safe rollback revision, it will not guess one for an undo.
Check the note's image and revision against the available history. If the last working version
cannot be identified, leave the note intact and stop for operator review.
Afterwards the cluster keeps this image and the one before it. The cluster can also
[remove old images by itself](INSTALL.md#old-images-in-the-cluster), after a day without a pod. Then
the image before this one is fetched again when it is needed.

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
- Both follow one rule for what goes in and when the operator is asked first:
  [How a database change reaches the live database](../../docs/local-migration-workflow.md).
  A Reviewer migration that lacks the operator's yes stops the init container. The old pod has
  ended by then, so no Reviewer runs until `deploy.ts` puts the old version back. The trial names
  what is pending, but not whether it needs a yes. So get the yes before the swap. A tool that
  applies files from Git puts nothing back by itself.

### Reviewer evidence permissions after migration 0013

An earlier run of [logins.sql](logins.sql) skips `public.reviewer_pass_evidence` if the table
does not yet exist. Migration 0013 removes excess writes without granting access. Reviewer
startup checks that the table exists. The writer also needs the right permissions.

After the approved migration and before releasing the writer, check the effective rights on
the target database.

```sql
SELECT role_name,
       has_table_privilege(role_name, 'public.reviewer_pass_evidence', 'SELECT') AS can_read,
       has_table_privilege(role_name, 'public.reviewer_pass_evidence', 'INSERT') AS can_insert,
       has_table_privilege(role_name, 'public.reviewer_pass_evidence', 'UPDATE') AS can_update,
       has_table_privilege(role_name, 'public.reviewer_pass_evidence', 'DELETE') AS can_delete
FROM (VALUES ('minsky_reviewer'), ('minsky_native_reviewer'), ('minsky_cli'),
             ('minsky_mcp'), ('minsky_cockpit'), ('minsky_native_ops')) AS roles(role_name);
```

All six roles must be able to read. Only `minsky_reviewer` and `minsky_native_reviewer`
may insert and update. None may delete. If any role is missing, the query fails or a right
differs, hold the writer release. Reconcile the roles with the updated [login procedure](#ops-and-its-jobs)
and repeat the check. If verification still fails, keep or restore the previous Reviewer
build. It works with the new table in place, so recovery does not require dropping the table.

## Ops and its jobs

The Ops pod runs `package-lifecycle` in dry-run and `table-writes` live. `deploy.ts` brings in the
settings of `chart.ts` with the image, but not database rights. When [logins.sql](logins.sql) has
changed, run it first. For migration 0013, also check [Reviewer evidence permissions](#reviewer-evidence-permissions-after-migration-0013)
after the table exists. The script is one transaction and can run again on the live database.
It sets no password:

```bash
"${K[@]}" --namespace local-minsky exec -i postgres-0 -c postgres -- \
  psql -X -U postgres -d minsky -v ON_ERROR_STOP=1 -f - < logins.sql
```

`table-writes` keeps the reading of the day before in `/state/ops/ops-table-writes.json`, beside
the schedule. A reading that names another database is not compared. `install.ts start ops
--record` writes that folder anew when the Mac's record is the newer one, and the reading goes
with it: the next run only keeps a new one.

The job runs in one place only. Nothing checks that, so turn it off on the Mac with
`minsky config set ops.jobs.table-writes off` and restart Ops there before the pod runs it.

A version from before the pod ran two jobs cannot start on a schedule that a later one has written,
so a way back to it, also the automatic one of `deploy.ts`, ends in a pod that does not come up.
Deploy a fixed newer version instead.

[The way back](MOVE.md#the-way-back) to the Mac does not take this job along. Turn it on there
again with `minsky config set ops.jobs.table-writes live` and restart Ops.
