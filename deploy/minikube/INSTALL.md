# Install the local cluster, move the database in, and take both back

`install.ts` sets up everything that Minsky's local production needs in Minikube, moves the
database into it and out again, and removes it. Every command first shows its plan. It changes
nothing until you add `--execute`. A second run finds what is there and does only the rest, so
a run that was cut off can simply be repeated.

**Nothing is installed yet.** Running it on Eugene's Mac for the live database needs his yes.

```bash
cd deploy/minikube
bun install --frozen-lockfile --ignore-scripts
bun install.ts install                          # shows the plan
bun install.ts install --execute
```

| Command                     | What it does                                                                 |
| --------------------------- | ---------------------------------------------------------------------------- |
| `install`                   | Cluster, network rules, storage, certificates, logins, images, database port |
| `database --from CONTAINER` | Copies a stopped database into the cluster and starts it there               |
| `backup`                    | Starts [the backup](BACKUP.md) and waits for the first tested one            |
| `jobs`                      | Installs the Mac jobs listed in `jobs.ts`                                    |
| `handback --to CONTAINER`   | Copies the database out again and starts it in a new container               |
| `remove`                    | Takes the cluster and its jobs away. Backups and their key stay              |

You need Docker Desktop, Minikube, kubectl, Helm and OpenSSL, and the images of
[the Reviewer](../../services/reviewer/Dockerfile) and [Ops](../../Dockerfile). `bun install.ts`
without a command lists all options.

## What it touches

Everything it creates is in one private folder, `~/.local/share/minsky/cluster`, or carries the
name of the cluster, `local-minsky`. Your own Minikube and kubectl settings are neither read nor
changed. It refuses a cluster, volume or network of that name that it did not create, a port in
use, and a Docker with too little free memory.

- `clients/<login>` holds the certificate, key and password of each login.
- `keys` holds the authority that signed them. They are valid for ten years, because nobody
  would notice one that runs out.
- `backup.key` opens the backups. Keep a second copy of it.
- `--reviewer-secrets FOLDER` takes one file per secret of the Reviewer, named like its variable
  in the deployment. Without the option the Reviewer cannot start.

Every pod starts switched off. Only this Mac reaches the cluster, on `127.0.0.1`:

| Port  | What                                                                           |
| ----- | ------------------------------------------------------------------------------ |
| 51282 | The database, only encrypted and only with a login's own certificate           |
| 51283 | The cluster's API. Fixed, because Docker otherwise renumbers it at every start |
| 51284 | Reserved for the Reviewer. Nothing answers there yet                           |

The cluster comes back by itself after a restart of Docker or the Mac.

## Move the database in

1. Stop every program that uses the old database, then stop its container with
   `docker stop -t 60 CONTAINER`.
2. Run `database --from CONTAINER`, look at the plan, and repeat it with `--execute`.

Before you stop anything, look at the plan once: it also says whether Docker's disk has room. A
move needs twice the size of the database and 15 GiB to spare, because each backup is restored
once to test it.

The command refuses a container that still runs or was not stopped cleanly. First it retires the
old container: it gets the ending `-before-minikube`, no longer starts by itself, and a tiny
container with the ending `-closed` holds its port, so Docker refuses to start it by accident. Its
data stays as it is.

Then the command copies the files on Docker's own disk and compares the copy with the original:
every byte, and every name, owner, mode and size. Only after that does PostgreSQL find it. If the
old database was started again in the meantime, the copy is not used. Then decide which of the two
counts, and start over with `remove --with-database` if it is the old one.

At last `logins.sql` gives every login its rights, and the command sets the passwords. **This file
is not in the repository yet.** Until it is, `database` refuses, and so `backup` and `handback`
have nothing to work on.

## Go back

Switch the Reviewer and Ops in the cluster off, stop every other program that uses the database,
and run `handback --to NEW-NAME`. It stops the backup and the database, copies and compares in the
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

## If the cluster's container is gone

Docker keeps the database in the volume `local-minsky`, also when somebody deletes the container
of that name. `install` then refuses, because creating the container again could clear the volume.
Restore [the backup](BACKUP.md#restore), or save the volume first if the last minutes matter.

## What this does not do

- **Move the services.** Cockpit, the Minsky server and Ops on the Mac need their new logins, and
  the Reviewer and the portable Ops job need their own steps. See [the handoff](HANDOFF.md).
- **Bring in new code.** The images are the ones given at installation.
- **Warn anybody.** `jobs` installs the Mac jobs in `jobs.ts`, and that list is still empty.
- **Survive the loss of the Mac.** Cluster, backups and keys are all on it.
- **Watch the certificates.** After ten years they have to be made again.
