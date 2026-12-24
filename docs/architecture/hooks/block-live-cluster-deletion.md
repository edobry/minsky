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
  `local-minsky-backup...` container, `minsky-audit-pg-closed` or `minsky-audit-pg-before-minikube`.
- `docker volume rm` of a volume whose name begins with one of `local-minsky`,
  `minsky-audit-pg-closed` or `minsky-audit-pg-before-minikube`.
- `docker system prune`, `docker volume prune`, `docker container prune`.
- `docker rm`, `stop` or `kill` of every container, listed by `docker ps -q` with no filter.
- `docker compose` `down`, `stop`, `kill` or `rm` of the backup's project (`local-minsky-backup`
  or `minsky-backup`), or of `backup.compose.yaml` with no project named.

The command may stand behind a path, `sudo`, an environment assignment, `sh -c`, `eval`, `xargs`,
or anywhere in a chain.

Allowed: `minikube delete -p <another name>`, reading commands, the cluster's name inside a text,
a search or a commit message, and `bun deploy/minikube/install.ts remove` or `handback`, which are
the deliberate way.

## What it does not catch

It reads the command text only.

- A script that calls Minikube or Docker itself, a person's own terminal, Docker Desktop's reset.
- A shell text passed on by a pipe (`echo '...' | sh`), `ssh`, `su -c` or `find -exec`.
- A substitution inside double quotes (`echo "$(...)"`) or inside an unquoted here-document.
- A program name held in a variable, or a shell alias.
- A container or volume given to Docker as a variable, an id, or a list on standard input.
- Other ways to lose the data: `kubectl delete`, `minikube stop`, `minikube ssh`, `minikube kubectl`,
  `docker exec`, `docker network rm`, `docker update`, and deleting the cluster's folder.
- A chat whose harness does not load this project's hooks, and Codex.
