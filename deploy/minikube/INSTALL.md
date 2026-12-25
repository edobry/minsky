# Install the local cluster, move the database in, and take both back

`install.ts` sets up everything that Minsky's local production needs in Minikube, moves the
database into it and out again, and removes it. Every command first shows its plan. It changes
nothing until you add `--execute`. A second run finds what is there and does only the rest, so
a run that was cut off can simply be repeated.

**It is installed on Eugene's Mac since 2026-12-22**, with the live database, the backup and the
alarm. [MOVE.md](MOVE.md) has the exact steps of that move and the way back. This page explains
the commands.

```bash
cd deploy/minikube
bun install --frozen-lockfile --ignore-scripts
bun install.ts install                          # shows the plan
bun install.ts install --execute
```

| Command                       | What it does                                                                                     |
| ----------------------------- | ------------------------------------------------------------------------------------------------ |
| `install`                     | Cluster, network rules, storage, certificates, logins, images, database port, the Claude program |
| `sign-in`                     | A person signs the cluster's Reviewer in to ChatGPT, on this Mac                                 |
| `database --from CONTAINER`   | Copies a stopped database into the cluster and starts it there                                   |
| `start ops`, `start reviewer` | Starts a service in the cluster, once it is off on this Mac                                      |
| `backup`                      | Starts [the backup](BACKUP.md) and waits for the first tested one                                |
| `jobs`                        | Installs the Mac jobs listed in `jobs.ts`. One tells your phone when the backup stops            |
| `stop ops`, `stop reviewer`   | Stops a service in the cluster, so that this Mac can take it back                                |
| `handback --to CONTAINER`     | Copies the database out again and starts it in a new container                                   |
| `remove`                      | Takes the cluster and its jobs away. Backups and their key stay                                  |

You need Docker Desktop, Minikube, kubectl, Helm and OpenSSL, and the images of
[the Reviewer](../../services/reviewer/Dockerfile) and [Ops](../../Dockerfile). `bun install.ts`
without a command lists all options.

## What it touches

Everything it creates is in one private folder, `~/.local/share/minsky/cluster`, or carries the
name of the cluster, `local-minsky`. Your own Minikube and kubectl settings are neither read nor
changed. It refuses a cluster, volume or network of that name that it did not create, a port in
use, a Docker with too little free memory, and a private folder that already holds other files.

`remove` deletes only the names that these commands write, and only when the folder has their
record, `install.json`. Other files in it stay. An installation that stopped before its cluster
existed has no record yet. Repeat `install`, or look into the folder and delete it yourself. No
command of `install.ts` accepts your home folder, or one that contains it, as the private folder.

- `clients/<login>` holds the certificate, key and password of each login. Only you can read
  these files. The menu bar app refuses them otherwise.
- `keys` holds the authority that signed them. They are valid for ten years, because nobody
  would notice one that runs out.
- `backup.key` opens the backups. `install` makes it. Keep a second copy.
- `--reviewer-secrets FOLDER` takes one file per secret of the Reviewer, named like its variable
  in the deployment. Without the option the Reviewer cannot start.

Every pod starts switched off. Only the one that fetches the Claude program, 350 MB, runs once and
is removed. Only this Mac reaches the cluster, on `127.0.0.1`:

| Port  | What                                                                           |
| ----- | ------------------------------------------------------------------------------ |
| 51282 | The database, only encrypted and only with a login's own certificate           |
| 51283 | The cluster's API. Fixed, because Docker otherwise renumbers it at every start |
| 51284 | The Reviewer, for its [public address](MOVE.md)                                |

The cluster comes back by itself after a restart of Docker or the Mac.

## Protection against deletion

During `install`, the Kubernetes API server gets a policy and binding named `keep-live-data`.
The API refuses to delete the `local-minsky` namespace, its StatefulSets, volume claims and
Secrets, and any persistent volume whose claim reference points to that namespace. This also
applies to bulk deletions. Unprotected objects named by the same command can still be deleted.

On an existing installation, rerun `install` to preview the change. If all other steps are
already done, `install --execute` applies only the policy and binding. This step needs no pod,
image or restart.

An intentional deletion of protected objects requires removing the binding first. The API
refusal gives the command with this cluster's kubeconfig and context, ready to copy into
Bash or Zsh. For the default installation it is:

```bash
kubectl --kubeconfig="$HOME/.local/share/minsky/cluster/kubeconfig" --context=local-minsky delete validatingadmissionpolicybinding keep-live-data
```

This lifts every protection listed above. Rerun `install --execute` with the original installation
options to restore the binding. Ordinary edits and scaling still work. The policy does not cover
edits that erase data or credentials, SQL, or actions that remove the Minikube node, its Docker
volumes or its files.
See the [command guard](../../docs/architecture/hooks/block-live-cluster-deletion.md) for its
separate coverage.

## Move the database in

1. Stop every program that uses the old database, then stop its container with
   `docker stop -t 60 CONTAINER`.
2. Run `database --from CONTAINER`, look at the plan, and repeat it with `--execute`.

Before you stop anything, look at the plan once: it also says whether Docker's disk has room. A
move needs twice the size of the database and 24 GiB to spare, because each backup is restored
once to test it, and that test refuses to fill Docker's disk.

The command refuses a container that still runs or was not stopped cleanly. First it retires the
old container: it gets the ending `-before-minikube`, no longer starts by itself, and a tiny
container with the ending `-closed` holds its port, so Docker refuses to start it by accident. Its
data stays as it is.

Then the command copies the files on Docker's own disk and compares the copy with the original:
every byte, and every name, owner, mode and size. Only after that does PostgreSQL find it. If the
old database was started again in the meantime, the copy is not used. Then decide which of the two
counts, and start over with `remove --with-database` if it is the old one.

At last `logins.sql` gives every login its rights, and the command sets the passwords.

## Start Ops and the Reviewer there

Neither may ever run on both sides: Ops would do its job twice, and only one Reviewer may renew the
sign-in to ChatGPT. So `start` looks at this Mac first and refuses while the same service answers
here. A second copy in the cluster is refused by a lock.

- `start ops --record FILE` takes the Mac's `ops-loops.json`, which it only reads. Ops goes on with
  its schedule instead of running its job at once. A record whose last run is not finished is
  refused.
- `start ops` and `stop ops` also write down who runs the job, in `local-service-ownership.json`.
  The menu bar app reads that file when it starts.
- `start reviewer` needs a `sign-in` and the secrets. The Reviewer does not start on a database that
  lacks one of its changes, and its log then says "pending". Use the Reviewer Deployment's image
  for `IMAGE`. Before applying, check for an existing Reviewer migration and wait for any active
  run to finish. Replace `JOB` with the exact Job name printed by the apply command.

  ```bash
  K=(kubectl --kubeconfig "$HOME/.local/share/minsky/cluster/kubeconfig" --context local-minsky \
    --namespace local-minsky)
  "${K[@]}" get jobs --selector=minsky.dev/migration=reviewer
  bun service.ts --service reviewer --image IMAGE --migrate | "${K[@]}" apply -f -
  "${K[@]}" wait --for=condition=Complete job/JOB --timeout=23m
  ```

  Start the Reviewer only after the Job completes. The Job has 22 minutes and the wait allows
  another minute for Kubernetes to report its result. On timeout, check the named Job and its
  logs. Keep waiting if it is running. If it failed because a migration needs
  [approval](../../docs/local-migration-workflow.md), obtain that approval first. Confirm the
  failed Job belongs to this run, remove just that Job with
  `"${K[@]}" delete job/JOB --cascade=foreground --wait=true`, then repeat the apply and wait.

- `stop reviewer` lets running reviews finish, for up to 35 minutes.
- `stop ops --record NEW-FILE` writes the latest schedule for the Mac.

A pod waits for the database before its program starts. So the order after a restart does not
matter.

## Go back

Run `stop reviewer` and `stop ops`, stop every other program that uses the database, and run `handback --to NEW-NAME`. It removes the Mac jobs, stops the backup
and the database, copies and compares in the
same way, and starts a new container on the old port with the old image. Everything written in the
cluster is in it. The copy in the cluster is renamed, so that both can never run at the same time.

If the cluster itself is broken and **nothing was written there**, the old container still has
everything:

```bash
bun install.ts remove --with-database --execute
docker start CONTAINER
```

If something was written there, restore [the backup](BACKUP.md#restore) instead.

The old container is never changed or deleted. It holds the state from before the move.

## Remove the cluster

`remove` refuses while the cluster holds a database. Hand it back first, or add
`--with-database` to delete it. In that case the old container gets its name, its port and its
automatic start back. It stays stopped, and it holds the state from before the move.

Backups and `backup.key` stay in the folder, and so does the image `minsky-backup:local`, because
a restore needs all three.

### Names of images

`install` gives each image a name made from its content, such as `minsky-db:54d3b41c1953`, so two
installations on one Mac that use the same image share the name. `remove` deletes only the names
that its own installation made. A name that was there already when `install` wanted to give it
stays.

A name can also disappear and be made again by another installation, and then it stays too. The
image cannot show that, because the name comes from its content. So whoever makes a name gives the
image a second one, the mark, such as `minsky-db:54d3b41c1953-by-0f3a9c2b7d1e`, and removes other
marks of that name. An installation whose mark is gone leaves the name. `remove` deletes its marks
with its names, and the plan lists what goes and what stays.

**How an older record is read:** a record written by an older `install` lists names without a mark.
`remove` counts such a name as made by that installation, as before, unless the name carries a mark:
then another installation made it anew, and it stays. The oldest records count every listed name
as their own under the same rule.

Recreating a name by hand or with an older installer adds no new mark. Check the removal
plan for each installation. A record with a mark deletes the name only if its own mark remains.
An older record without a mark deletes it only if no marks remain. A record that merely lists
the name as found leaves it alone. For example, if only the second installation's mark survives,
the first leaves the name and the second can delete it.

**After a removal with an older checkout:** it can leave the file `images-found` in the private
folder. The next `install` into that folder deletes it and says so.

**The limitation:** an installation does not know who started to use its names later. If you remove
the older of two installations, the newer one loses the names they share. After a removal, check the
names that the other installation uses:

```bash
docker image inspect --format='{{.Id}}' minsky-db:TAG minsky-reviewer:TAG minsky-ops:TAG
```

On a repeat run, `install` first looks up its configured source images on the Mac. If a missing
name is itself an input, restore it before retrying or the lookup will fail. If all inputs resolve
and all images are already pinned in the node, `install` skips the step that assigns names on
the Mac. To restore a missing name, verify that Docker still has the image whose ID starts with
the tag's twelve hexadecimal characters, then run `docker tag IMAGE_ID NAME`.

## Old images in the cluster

The cluster keeps its images on Docker's disk, and every new version of a service adds one.

- **Images that `install` brought in stay.** They exist only on this Mac, and their pods cannot
  fetch them again. `install` marks them in the node as pinned, and then the cluster removes them
  neither for their age nor because the disk is full, also when their pod is off. Each one stays
  until the cluster is removed.
- **Every other image goes when no pod has used it for a day.** Published versions of the Reviewer
  and Ops are fetched again when a pod needs them, without a login. `start` and `sign-in` do that
  first, a download of about 300 MB.

**Why 24 hours:** one version takes about 0.7 GB for the Reviewer and 0.8 GB for Ops on the node
(measured with six and five versions of 2026-12-22). GitHub published 79 versions in the 24 hours
before 2026-12-24 04:05 EST. If every one came into the cluster, a day would keep 79 versions or
about 115 GB, and 7 days about 550 versions or 800 GB. Only chosen versions come in, so it is less:
with 5 a day, 5 versions or 8 GB against 35 versions or 50 GB. The age is one setting,
`OLD_IMAGE_HOURS` in `install-steps.ts`. After a change, run the command below again.

**Not handled:**

- Going back to a version whose image has left the node while the registry cannot be reached, or
  after its tag was deleted there.
- A Mac or a Docker that restarts every day. The day starts again whenever the cluster or its
  kubelet (the program that runs the pods) restarts, so nothing goes then.

A new cluster does this from the start. **A cluster that exists is not changed by itself:** a
repeated `install` marks the images and leaves the kubelet alone. Turn the rule on with:

```bash
bun install.ts install --remove-old-images             # shows the plan
bun install.ts install --remove-old-images --execute
```

Give it the same other options as at the installation, above all the three images. It restarts the
kubelet, but neither the node nor any pod. In a test the kubelet was away for less than a tenth of
a second, no container restarted and the database stayed reachable.

What the cluster has, and what is pinned:

```bash
docker exec local-minsky crictl images -o json | jq -r '.images[] | [.pinned, .repoTags[]] | @tsv'
```

To turn the rule off again, delete the file and set the age back to `0s`:

```bash
docker exec local-minsky sh -ec 'rm /etc/systemd/system/kubelet.service.d/30-old-images.conf
  sed -i "s/^imageMaximumGCAge: .*/imageMaximumGCAge: 0s/" /var/lib/kubelet/config.yaml
  systemctl daemon-reload; systemctl restart kubelet'
```

`docker exec local-minsky crictl rmi` and `deploy.ts` also remove pinned images when they are told
to. The mark binds only the cluster's own cleaning.

## If the cluster's container is gone

Docker keeps the database in the volume `local-minsky`, also when somebody deletes the container
of that name. `install` then refuses, because creating the container again could clear the volume.
Restore [the backup](BACKUP.md#restore), or save the volume first if the last minutes matter.

## What this does not do

- **Choose the logins of the programs on the Mac, or change the public address.** See [MOVE.md](MOVE.md).
- **Bring in new code.** The images are the ones given at installation. `deploy.ts` brings a new one.
- **Survive the loss of the Mac.** Cluster, backups and keys are all on it.
- **Watch the certificates.** After ten years they have to be made again.
