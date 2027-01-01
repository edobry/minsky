# block-live-cluster-deletion

**Event:** PreToolUse (`Bash`, `session_exec`, the Claude app's `run_in_terminal`, `Monitor`) ·
**Posture:** denies · **Override:** `MINSKY_HOOK_OVERRIDE=block-live-cluster-deletion`

## Why it exists

The live database, the Reviewer and Ops run in the Minikube cluster `local-minsky`. The cluster
keeps its Minikube folder away from the default one, so `minikube profile list` in a normal shell
calls it an "invalid profile" and prints the command that deletes it. That advice is wrong.

## What it refuses

- `minikube delete` with `--all`, naming `local-minsky`, without `-p` / `--profile`, or with a
  profile it cannot read (a variable, a substitution, a missing value).
- `docker rm`, `stop`, `kill` (also `docker container ...`) naming `local-minsky`, a
  `local-minsky-backup-...` or `minsky-backup-...` container, `minsky-audit-pg-closed` or
  `minsky-audit-pg-before-minikube`.
- `docker volume rm` of a volume whose name begins with one of `local-minsky`, `minsky-backup`,
  `minsky-audit-pg-closed` or `minsky-audit-pg-before-minikube`.
- `docker system prune`, `docker volume prune`, `docker container prune`.
- `docker rm`, `stop` or `kill` of every container, listed by `docker ps -q` with no filter.
- `docker compose` `down`, `stop`, `kill` or `rm` of the backup's project (`local-minsky-backup`
  or `minsky-backup`), or of `backup.compose.yaml` with no project named.

The command may stand behind a path, `sudo`, `env`, `time`, `timeout`, `nohup`, `nice`, `exec`,
`command`, an environment assignment, `sh -c`, `eval`, `xargs`, inside `$(...)` or backticks (also in double quotes), or anywhere in a
chain.

Behind that exact reading stands one backstop. A command of the line whose program is neither
Minikube nor Docker is also refused when it has
`minikube` with `delete`, or `docker` with `rm`, `remove`, `stop`, `kill`, `down` or `prune`,
together with a protected name or `--all`, outside single quotes. The word `minikube` or `docker`
must be one that could be calling the program, not the value of an option such as `--context`.
`echo`, `printf`, `grep`, `rg`, `git`, `gh` and the `minsky` command line (also
`bun run src/cli.ts`) are left out, because their arguments are text. The forms of that command
line that run a command (`session exec`, `mcp call` or `mcp inspect` of the exec tool,
`mcp proxy`) are not left out. There a quoted argument is read alone, as written. The single words
are read from left to right up to the first one that names a program the guard knows (`minikube`,
`docker`, `docker-compose`, a shell, `eval`, or one of the programs whose arguments are text), and
the line from that word on is one command. What stands to its left is not judged, and the backstop
does not run on that line.

The backstop catches, for example,
`ssh`, `su -c`, `find -exec` and a wrapper the exact reading does not know. It also refuses a
double-quoted text that quotes such a command under another program (`python3 -c`). Put it in
single quotes or in a file.

Allowed: `minikube delete -p <another name>`, reading commands, the cluster's name inside a text,
a search or a commit message, and `bun deploy/minikube/install.ts remove` or `handback`, which are
the deliberate way.

## The override

The refusal names it: `MINSKY_HOOK_OVERRIDE=block-live-cluster-deletion`.

## What it does not catch

It reads the command text only.

- A script that calls Minikube or Docker itself, a person's own terminal, Docker Desktop's reset.
- A wrapper it does not know (`caffeinate`, `sudo --user root`, `env -S`) or `ssh` and `su -c`,
  when the text is in single quotes or names nothing protected and no `--all`, as a bare
  `minikube delete` does.
- A shell text passed on by a pipe (`echo '...' | sh`).
- A substitution inside an unquoted here-document, or nested more than four deep.
- In the run forms of the `minsky` command line, a program named as the value of an option: the
  reading starts there, so `--repo git minikube delete` passes as text.
- A program name held in a variable, or a shell alias.
- A container or volume given to Docker as a variable, an id, or a list on standard input.
- Other ways to lose the data: `minikube stop`, `minikube ssh`, `docker exec`,
  `docker network rm`, `docker update`, and deleting the cluster's folder.
- Deletions through `kubectl` or `minikube kubectl`. The cluster refuses some of them itself, see
  below.
- A chat whose harness does not load this project's hooks, and Codex.

## What the cluster refuses itself

`deploy/minikube/keep-live-data.ts` puts a `ValidatingAdmissionPolicy` and its binding, both named
`keep-live-data`, into the cluster. The API server then refuses to delete the namespace
`local-minsky`, in it every StatefulSet, volume claim and Secret, and every volume that belongs to
a claim in it. This holds for whoever asks: a chat, Codex, a script or a person's terminal. A bulk
deletion with `kubectl` is refused object by object. Objects outside that list, in the same
command, are still deleted.

The deliberate way around it is to delete the binding. The refusal names that command, with the
installation's own kubeconfig. `bun deploy/minikube/install.ts install --execute` puts it back.
It takes a moment to count, under a second in the test cluster.

It does not cover:

- SQL in the database.
- Removing the node's container or volume in Docker.
- `minikube ssh` and files on the node.
- An edit that empties a Secret or the StatefulSet's command.
- Somebody who deletes the binding or the policy first.
