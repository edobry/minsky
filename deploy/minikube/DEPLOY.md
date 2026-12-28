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

Use Ops and Reviewer images that implement the HTTP probes in the chart you are
applying. Startup checks each service's identity on loopback. After that, the kubelet
calls `/minsky-ops/ready` and `/minsky-ops/live` on the Ops pod, and `/ready` and
`/minsky-reviewer/live` on the Reviewer pod. The trial turns off scheduling and
removes the probes, so an old image can pass the trial and still fail the rollout.
To return to an image from before these routes existed, restore its complete pod
template as well. The automatic rollback uses the saved ReplicaSet template.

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
2. **Database changes.** A Job applies the pending migrations that the new image brings, while the
   old version runs. If one lacks the operator's yes, or the Job fails for another reason, the
   command shows the Job's last lines and stops here. The old version goes on.
   See [Migrations](#migrations).
3. **Swap.** The old Reviewer starts no new review, records what is asked for, and finishes what
   runs. That takes as long as its longest review, 35 minutes at most. Then it ends. In the new
   pod a first container, `prepare`, waits until GitHub and the models answer, for at most half a
   minute, and fetches the `claude` program if it is not there in the wanted version: 350 MB, for
   at most 5 minutes. Then the new version starts what was recorded.
4. **Way back.** If the new version ends three times, or does not answer within three minutes after
   `prepare` has ended, the command tries to restore the last verified pod template. This can
   skip an interrupted version. `prepare` may take 20 minutes. Applied migrations stay in place.

The command ends with 0 only when the new version runs, and names its commit. If interrupted,
it records the way back in `deploy-<service>.json` in the cluster's folder. Retrying the same
version checks its health again. After a healthy answer, the command verifies that the
Deployment still belongs to this rollout, matches the requested version, is ready and
is not being deleted. It also checks that the saved note is unchanged. If any check
fails, the command stops without clearing the note or removing images. If all checks
pass, the retry clears the note even if it lacks a usable rollback revision.

Run only one deployment per service at a time. The rollout, rollback note and local images
are shared. Each manual trial and migration has a unique name. Its two network policies
select only that attempt. The command checks the identity of the Pod or Job before accepting
success. It requests deletion only for objects whose creation it confirmed, using the
Kubernetes UID so a replacement with the same name survives.

After the trial and again after migration, the command stops if the Deployment changed, the
controller has not observed its current generation, or the rollback revision is unclear. A concurrent change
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
It is up to five and a half minutes more when the new version wants another `claude` program. Do not
break it off then. Use the Job name printed by the command in place of JOB_NAME to see its
logs. The second command shows what `prepare` does.

```bash
K=(kubectl --kubeconfig "$HOME/.local/share/minsky/cluster/kubeconfig" --context local-minsky)
"${K[@]}" --namespace local-minsky logs job/JOB_NAME --tail=40
"${K[@]}" --namespace local-minsky logs deployment/reviewer -c prepare
```

The Reviewer's search for missed reviews finds pull requests that were pushed in that time.

## For a tool that applies files from Git

Three commands print what such a tool applies, one after the other. They change nothing, and the
database's own objects are in none of them:

```bash
bun service.ts --service reviewer --image IMAGE --trial     # first: must succeed
bun service.ts --service reviewer --image IMAGE --migrate   # second: must succeed
bun service.ts --service reviewer --image IMAGE             # then: the Deployment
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
- **The migration** is a Job too, with network rules of its own: `reviewer-migrate-<commit>` or
  `ops-migrate-<commit>`, with the first 12 characters of the commit. It ends after 22 minutes at
  the latest. When it failed because a change lacked the operator's yes, get the yes and delete the
  Job, and the tool makes it again. A failed one must not let the Deployment through: with `Recreate`
  the old pod would end, and the new one refuses to start on an older schema. A way back to an older
  image runs that image's Job, which finds nothing to do. This step needs `force: true` as well: a
  second image of the same commit, or a change of the chart, gives the same name.
- The Deployment names no number of pods. A new one starts with one, and a service that was
  scaled to 0 by hand stays off.

## Migrations

- With `--service reviewer` the Job applies the Reviewer's own migrations, with `--service ops`
  Minsky's own. It runs the migrate command of the new image. When nothing is pending, it changes
  nothing. That is also so for an image that is older than the schema.
- Only the Job has the login `minsky_migrate`, from the Secrets `migrate-env`
  (`MINSKY_PERSISTENCE_POSTGRES_URL`) and `migrate-db-tls` (`ca.crt`, `tls.crt`, `tls.key`). It
  reaches the database and nothing else. The Reviewer itself only compares, and does not start on a
  schema that lacks a change it needs.
- What goes in, and when the operator is asked first, is one rule for both:
  [How a database change reaches the live database](../../docs/local-migration-workflow.md). The
  yes is an answered ask in the database, and the Job finds it there. After a refusal, get the yes
  and repeat the command.
- The old version runs on the newer schema until the swap, and again after a way back. So a
  migration must leave everything in place that the version before it uses.
- All pending changes of an image go in together or not at all. Two Jobs, or a Job and a migrate
  command by hand, may start at the same moment: the second waits for the first.
- The Job ends after 22 minutes at the latest, waiting included. Kubernetes then removes its pod, so
  there may be no last lines. An interrupted transaction rolls back. A committed change stays
  applied even if the command loses contact. Apply a change approved for a longer run
  (`maxSeconds`) by hand first, with the migrate command.
- If `deploy.ts` stops, its Job can continue. Check that Job, the schema and the live version
  before retrying. A retry starts its own Job if needed. It cannot inherit another Job's result.
  The trial Pod also has a deadline, covering the download and the time allowed for startup.
- If creation or cleanup is unconfirmed, inspect the named object and both policies (the
  attempt name and that name with `-database` added). A stopped command can leave them behind.
  Check the UID and confirm the owning command has ended before arranging separate cleanup.
  Never delete all Jobs for a service. A cleanup warning alone says nothing about whether
  a transaction committed.
- An image that `deploy.ts` brought in before the Job existed still has its own container for
  this, `migrate`. A way back to it works, as long as the two Secrets stay in the cluster.

### Reviewer evidence permissions after migration 0013

Use a schema-only release first. The deploy command runs the migration Job and
can proceed to the swap as soon as the Job and identity checks pass. There is
no pause for a permission check. Keep the writer out of this release.

An earlier run of [logins.sql](logins.sql) skips `public.reviewer_pass_evidence` if the table
does not yet exist. Migration 0013 removes excess writes without granting access.
Reviewer startup checks for the table. Before a writer release, verify the Reviewer
ledger entry for 0013, the table and its `idx_reviewer_pass_review` index.
Then check effective rights on the target database.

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
may insert and update. None may delete. With separate authorization, reconcile the
roles using the [login procedure](#ops-and-its-jobs) and the version of
`logins.sql` that names this table. An older script can restore excess writes.
Repeat the query after reconciliation. If a role is missing, a check fails, or the
result differs, hold the writer release. The previous Reviewer can run with the
unused table in place. Recovery does not require dropping it.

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
