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

Every pod starts switched off. The database is reachable on `127.0.0.1:51282`, only encrypted and
only with a login's own certificate. The next port, 51283, is the cluster's API. It is fixed,
because Docker otherwise gives it a new number at every start.

## Move the database in

1. Stop every program that uses the old database, then stop its container with
   `docker stop -t 60 CONTAINER`.
2. Run `database --from CONTAINER`, look at the plan, and repeat it with `--execute`.

The command refuses a container that still runs or was not stopped cleanly. It copies the files
on Docker's own disk and then compares the copy with the original: every byte, and every name,
owner, mode and size. Only after that does PostgreSQL find it.

The old container keeps its data and cannot be started by accident. It gets the ending
`-before-minikube`, no longer starts by itself, and a tiny container with the ending `-closed`
holds its port, so Docker refuses to start it.

At last `logins.sql` gives every login its rights, and the command sets the passwords.

## Go back

Switch the Reviewer and Ops in the cluster off, stop every other program that uses the database,
and run `handback --to NEW-NAME`. It stops the backup and the database, copies and compares in the
same way, and starts a new container on the old port with the old image. Everything written in the
cluster is in it. The copy in the cluster is renamed, so that both can never run at the same time.

If the cluster itself is broken and **nothing was written there**, the old container still has
everything:

```bash
docker stop local-minsky
docker rm --force CONTAINER-closed
docker rename CONTAINER-before-minikube CONTAINER
docker update --restart=unless-stopped CONTAINER
docker start CONTAINER
```

If something was written there, restore [the backup](BACKUP.md#restore) instead.

The old container is never changed or deleted. It holds the state from before the move.

## Remove the cluster

`remove` refuses while the cluster holds a database. Hand it back first, or add
`--with-database` to delete it. Backups and `backup.key` stay in the folder, and so does the image
`minsky-backup:local`, because a restore needs all three.

## What this does not do

- **Move the services.** Cockpit, the Minsky server and Ops on the Mac need their new logins, and
  the Reviewer and the portable Ops job need their own steps. See [the handoff](HANDOFF.md).
- **Bring in new code.** The images are the ones given at installation.
- **Survive the loss of the Mac.** Cluster, backups and keys are all on it.
- **Watch the certificates.** After ten years they have to be made again.
