# The evening of the move

Minsky's database, the Reviewer and one Ops job move from this Mac into Minikube. Cockpit, the
Minsky server and the other Ops jobs stay on the Mac and get new logins.

**Nobody starts part B without Eugene's yes.** Do the steps in order. Each says who does it, how
it is checked, how long it takes, and what to do when it fails. "Supervisor" is the chat that
runs the move. "Rehearsed" is a database of 2.2 GB, "expected" is for today's 19 GB. When a step
takes longer than its last number, something hangs: look at it instead of waiting.

**There is no point of no return.** Until step 10 the old database has everything. After it, new
data is only in the cluster, and [the way back](#the-way-back) takes it along.

All commands run in `deploy/minikube` of the main checkout, on the newest `main`. This folder has
packages of its own. Without the second line every command fails with "Cannot find package
'cdk8s'". Run each command with `--execute` once without it first, and read its plan.

```bash
cd ~/Projects/minsky/deploy/minikube
bun install --frozen-lockfile --ignore-scripts
M=~/.local/share/minsky/cluster        # the cluster's private folder
S=~/.local/state/minsky                # what the menu bar app and the command line read
OLD=minsky-audit-pg                    # the old database's container
TAG=main-...                           # one published version, the same for both images
K=(kubectl --kubeconfig "$M/kubeconfig" --context local-minsky --namespace local-minsky)
```

## A. In the days before. Nothing is interrupted

After Eugene's yes the supervisor does steps 1 to 5 without them. Then Eugene has three small
things to do, at any time before the evening.

| #   | What                                                                                                                       | Who        | Check                                | Time                                                          |
| --- | -------------------------------------------------------------------------------------------------------------------------- | ---------- | ------------------------------------ | ------------------------------------------------------------- |
| 1   | Every change that the move uses is merged. Those that only one reviewer saw got their second review                        | Supervisor | No open finding                      |                                                               |
| 2   | [The rehearsal](#rehearse) passed on this code and these images                                                            | Supervisor | `PASSED` at the end of its log       | 30 min                                                        |
| 3   | Pull the images that GitHub built. **Never use images built from the working checkout:** pods cannot read all of its files | Supervisor | Both have the same `TAG`             | 5 min                                                         |
| 4   | Collect the Reviewer's secrets, see below                                                                                  | Supervisor | One file per name, none empty        | 5 min                                                         |
| 5   | Install the cluster. It stays empty and switched off, and uses 1 to 2 GiB of memory                                        | Supervisor | A second run says "Nothing to do"    | Rehearsed 5 to 8 min and 2 for the Claude program, at most 20 |
| 6a  | Sign the Reviewer in to ChatGPT. It is a new sign-in beside the one on the Mac, so nothing changes yet                     | **Eugene** | A second run says "Nothing to do"    | 1 min                                                         |
| 6b  | Make a Claude token with `claude setup-token`, as [CLAUDE-SIGN-IN.md](CLAUDE-SIGN-IN.md) says. It is valid for a year      | **Eugene** | "Saved"                              | 2 min                                                         |
| 6c  | Put a second copy of `$M/backup.key` into Bitwarden, or into `pass`. Without this key no backup can be read                | **Eugene** | The copy opens and has 64 characters | 1 min                                                         |

```bash
docker pull ghcr.io/edobry/minsky-reviewer:$TAG
docker pull ghcr.io/edobry/minsky:$TAG
bun install.ts install --reviewer-secrets "$M-secrets" --execute \
  --reviewer-image ghcr.io/edobry/minsky-reviewer:$TAG --ops-image ghcr.io/edobry/minsky:$TAG
bun install.ts sign-in --execute
```

If step 5 fails, repeat the command. It goes on where it stopped. To give up instead,
`bun install.ts remove --execute` takes everything away again, once the cluster existed. Before that
there is only the folder `$M` with keys that nothing uses. Look into it and delete it yourself. The
live services do not notice either.

After step 6b the supervisor puts Eugene's token into the cluster and deletes the folder with the
secrets. Check: the first command prints "patched".

```bash
jq -Rs '{stringData: {CLAUDE_CODE_OAUTH_TOKEN: .}}' "$M-secrets/CLAUDE_CODE_OAUTH_TOKEN" |
  "${K[@]}" patch secret reviewer-env \
    --type=merge --patch-file=/dev/stdin &&
  rm -r "${M:?}-secrets"
```

**When the sign-in of 6a breaks off,** because the page was closed, a code was wrong or eight minutes
were over, the command says so and ends. Run it again: it clears what is left of the first try and
opens a new page. If it says that ChatGPT may still list the first try, Eugene can remove that
connection in ChatGPT's settings. Nobody holds its key.

**Without 6b** the move works all the same. ChatGPT then reviews everything, and nobody reviews
while its plan is used up. Delete the folder with the secrets then too.

**The Reviewer's secrets.** `--reviewer-secrets` is a private folder with one file per variable.
Write the values straight into the files, never onto the screen. `install` names every file that
is missing.

| File                                     | Where the value is today                                                          |
| ---------------------------------------- | --------------------------------------------------------------------------------- |
| `MINSKY_REVIEWER_APP_ID`                 | `appId` in `~/.config/minsky/minsky-reviewer.json`                                |
| `MINSKY_REVIEWER_INSTALLATION_ID`        | `installationId` in the same file                                                 |
| `MINSKY_REVIEWER_PRIVATE_KEY`            | `~/.config/minsky/minsky-reviewer.pem`                                            |
| `MINSKY_REVIEWER_WEBHOOK_SECRET`         | Pulumi, stack `prod`: `secrets:minsky-reviewer-webhook-secret`                    |
| `REVIEWER_RETRIGGER_TOKEN`               | `mcp.auth.token` in the Minsky configuration                                      |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | Pulumi: `secrets:minsky-reviewer-telegram-bot-token`, `reviewer-telegram-chat-id` |
| `CLAUDE_CODE_OAUTH_TOKEN`, optional      | Eugene makes it in step 6b                                                        |

```bash
umask 077; mkdir -p "$M-secrets"
(cd ../../infra && pulumi config get secrets:minsky-reviewer-webhook-secret --stack prod) \
  | tr -d '\n' >"$M-secrets/MINSKY_REVIEWER_WEBHOOK_SECRET"
```

## B. The outage

Minsky is away from step 8 to step 13. Rehearsed 36 seconds without step 9, expected 10 to 20
minutes, half of it for running reviews and Docker. The supervisor does all of it. Eugene is only needed if the supervisor cannot reach
the menu bar in step 8.

**7. Announce it, and take a dump.** Rehearsed 1 minute, expected 10, still without an outage.

- Tell every chat: for about 20 minutes no Minsky tools, no Cockpit, no reviews, no merges.
- **Step 9 restarts Docker, so every container on this Mac stops,** also those of benchmarks and
  other chats. Look at `docker ps` and ask the owners of everything that must not stop.
- Take a fresh dump. Check: the last line prints the number of tables, more than 60.

  ```bash
  DUMP=~/Backups/minsky-db/before-the-move.dump
  (umask 077; docker exec "$OLD" pg_dump -U postgres -Fc minsky >"$DUMP")
  docker exec -i "$OLD" pg_restore --list <"$DUMP" | grep -c 'TABLE DATA'
  ```

If something may not stop, or the dump fails: do not go on. Nothing has changed.

**8. Stop everything that uses the database.** Expected 1 to 6 minutes, because the Reviewer may
finish its running reviews for 5 minutes. At most 10.

1. Note the time **before** the Reviewer stops. While it finishes, it already refuses new
   webhooks, and step 12 has all of them sent again from this moment on.

   ```bash
   SINCE=$(date -u +%Y-%m-%dT%H:%M:%SZ)
   ```

2. Keep the command line, hooks and scripts off the old database:

   ```bash
   bun ../../scripts/select-local-database.ts hold --execute
   ```

3. Ops hands its schedule over only after a run that ended well. Check: this prints `true`.
   If not, wait for its next run, at most 15 minutes.

   ```bash
   jq '."package-lifecycle" | .lastRunAt >= .lastStartedAt and (.lastErrorAt // "") < .lastStartedAt' "$S/ops-loops.json"
   ```

4. In the menu bar, stop the **Reviewer daemon** and wait until it is off. Then quit the Minsky
   Cockpit app. That stops Cockpit, the Minsky server and Ops.
5. Check: the first command still prints `true`, the other two print nothing.

   ```bash
   jq '."package-lifecycle" | .lastRunAt >= .lastStartedAt and (.lastErrorAt // "") < .lastStartedAt' "$S/ops-loops.json"
   lsof -nP -iTCP:3000 -iTCP:3737 -iTCP:48765 -iTCP:48767 -sTCP:LISTEN
   docker exec "$OLD" psql -XwAtU postgres -d minsky -c "SELECT usename, application_name
     FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()"
   ```

6. Stop the old database:

   ```bash
   docker stop -t 60 "$OLD"
   ```

If a check fails: start the app again, wait 15 minutes and repeat from 1, or give up with
`bun ../../scripts/select-local-database.ts restore --execute`. Nothing has moved.

**9. Give Docker more memory and disk.** See [the numbers](#memory-and-disk). Not rehearsed.
Expected 2 to 4 minutes, at most 10.

```bash
docker desktop stop
D=~/Library/Group\ Containers/group.com.docker/settings-store.json
cp "$D" ~/Backups/docker-settings-before-the-move.json
jq '.MemoryMiB = 28672 | .DiskSizeMiB = 262144' "$D" >"$D.new" && mv "$D.new" "$D"
docker desktop start
```

Check: `docker info --format '{{.MemTotal}}'` prints about 29,900,000,000, and
`docker ps --filter name="$OLD"` lists nothing. If Docker started the old database again, repeat
`docker stop -t 60 "$OLD"`.

If Docker does not start: stop it, copy the saved settings back and start it. Then go on without
more memory, but not while a benchmark runs.

**10. Move the database.** Rehearsed 3 to 11 seconds, expected 1 to 3 minutes, at most 10.

```bash
bun install.ts database --from "$OLD" --execute
```

Check: the last line is "Give 9 logins their rights and passwords". If it fails, repeat it once.
After that take [the short way back](#the-way-back).

**11. Start Ops and the Reviewer in the cluster.** Rehearsed 14 seconds, expected 30 seconds, at
most 15 minutes, if the Reviewer has to download the Claude program after all. From here on the menu bar app no longer runs this Ops job.

```bash
bun install.ts start ops --record "$S/ops-loops.json" --execute
bun install.ts start reviewer --execute
```

Check: a second run of both says "Nothing to do". This shows `claude_sign_in.present`, or
`claude_sign_in.missing` if Eugene left step 6b out:

```bash
"${K[@]}" logs deployment/reviewer | grep -o 'claude_sign_in\.[a-z_]*' | sort -u
```

If one is refused or fails and you do not solve
it within 15 minutes, go back.

**12. Lead the public address to the cluster.** Rehearsed 6 seconds, expected 30, at most 5
minutes. Missed webhooks are sent again.

```bash
bun address.ts switch --since "$SINCE" --execute
```

Check: it prints "answers" twice, and then either "No webhook is missing" or that all of them
arrived. It also says when a webhook may have come already. Look at that pull request yourself.
If the address does not answer, repeat the command once, then go back.

**13. Give the programs on the Mac their new logins, and start them.** Rehearsed 1 second without
the app, expected 1 minute, at most 5.

```bash
bun ../../scripts/select-local-database.ts use --clients "$M/clients" --execute
open -a "Minsky Cockpit"
```

Check: [the table below](#c-checks). If `use` refuses, do not start the app. Solve it within 15
minutes or go back.

## C. Checks

| Check                                          | Expected                                                         |
| ---------------------------------------------- | ---------------------------------------------------------------- |
| `curl -s http://127.0.0.1:48767/health`        | `package-lifecycle` is not enabled. The other jobs are as before |
| The menu bar app                               | No controls for the Reviewer                                     |
| `lsof -nP -iTCP:3000 -sTCP:LISTEN`             | Nothing. The app starts no Reviewer of its own                   |
| One Minsky tool in a chat, one page in Cockpit | Both answer                                                      |
| The command below                              | One line per program, each with its own login                    |
| Push to an open pull request                   | A review appears within 10 minutes                               |

```bash
"${K[@]}" exec postgres-0 -c postgres -- \
  psql -XwAtU postgres -d minsky -c "SELECT usename, count(*) FROM pg_stat_activity
    WHERE datname = 'minsky' AND pid <> pg_backend_pid() GROUP BY 1"
```

If one fails and is not solved within 15 minutes, go back.

**14. Start the backup, and the job that reports its trouble.** The supervisor does it. Rehearsed
1 to 2 minutes, expected 5 to 25, at most 45. Minsky can be used meanwhile.

```bash
bun install.ts backup --execute
bun backup-alarm.ts check   # can the phone be reached? It sends nothing
bun install.ts jobs --execute
```

Check: a second run of `backup` says "Nothing to do". If it fails, Minsky keeps running and the
old container still has everything up to step 8. Solve it the same evening or go back.

**15. Restart the cluster once.** Rehearsed 52 to 73 seconds, expected the same, at most 5
minutes.

```bash
docker restart local-minsky
```

Check: nobody does anything, and the checks of part C pass again. If they do not, go back.

**16. Tell every chat that Minsky is back.** Leave the old container as it is for two weeks.

## After a restart of the Mac

The cluster comes back by itself, about a minute after Docker. That holds only for a cluster that
`install.ts` made. Minikube alone leaves its cluster switched off. The programs on the Mac may
start before it. The Minsky server, Cockpit and Ops on the Mac then connect as soon as they can.
Until Ops has, its health page says that the database is not reachable and which jobs wait.

## The way back

**Short, when step 10 failed.** Nothing ran in the cluster yet. Rehearsed 27 seconds.

```bash
bun install.ts remove --with-database --execute
docker start "$OLD"
bun ../../scripts/select-local-database.ts restore --execute
open -a "Minsky Cockpit"
```

Then have the webhooks sent again that were missed since step 8. The address itself still leads to
this Mac. The same command without `--cluster-off` does it when you give up in step 8.

```bash
bun address.ts switch-back --since "$SINCE" --cluster-off --execute
```

**Long, from step 11 on.** Something may have written to the database in the cluster, and nothing
of it is lost. The supervisor does all of it. Rehearsed 15 seconds, expected 5 to 10 minutes, up
to 35 more if a long review still runs. Every command can be repeated.

1. Note the time. **If step 12 did not finish, leave this out:** the webhooks missed since step 8
   are still open, and step 6 needs the time from there.

   ```bash
   SINCE=$(date -u +%Y-%m-%dT%H:%M:%SZ)
   ```

   Keep hand-started programs off:

   ```bash
   bun ../../scripts/select-local-database.ts hold --execute
   ```

2. Stop both services in the cluster:

   ```bash
   bun install.ts stop reviewer --execute
   bun install.ts stop ops --record "$S/from-cluster.json" --execute
   ```

   If Ops was stopped in the middle of its job, it says so and writes no schedule. Go on. The Mac
   then runs the job at once.

   If it says that the schedule in the cluster is damaged, it writes none either. Go on: the Mac
   goes on with its own.

3. Quit the Minsky Cockpit app. Check: this prints nothing.

   ```bash
   lsof -nP -iTCP:3000 -iTCP:3737 -iTCP:48765 -iTCP:48767 -sTCP:LISTEN
   ```

4. Move the database out. It refuses while a program is still connected, and names it. The new
   container has the old port, the old password and everything that was written in the cluster.
   Rehearsed 6 to 13 seconds, expected 1 to 3 minutes, at most 10.

   ```bash
   bun install.ts handback --to minsky-pg --execute
   ```

5. Put the old settings back, and give Ops its schedule:

   ```bash
   bun ../../scripts/select-local-database.ts restore --execute
   if [ -f "$S/from-cluster.json" ]; then
     jq --slurpfile new "$S/from-cluster.json" '. * $new[0]' "$S/ops-loops.json" >"$S/loops.new" &&
       mv "$S/loops.new" "$S/ops-loops.json" && rm "$S/from-cluster.json"
   fi
   ```

6. Lead the public address back. It asks you to start the app, and waits for it:

   ```bash
   bun address.ts switch-back --since "$SINCE" --execute
   ```

Check: the checks of part C, but with the Reviewer on port 3000 and `package-lifecycle` enabled.

Never start the old container `minsky-audit-pg-before-minikube` after something was written in the
cluster. Docker refuses it anyway while its port is taken.

## Memory and disk

Docker's memory today is 20 GiB of the Mac's 64. What it needs, in GiB:

| Part                                                          | Limit |
| ------------------------------------------------------------- | ----: |
| Cluster with the database, up to ten reviews at once, and Ops |     8 |
| Backup and its check                                          |  2.25 |
| Largest benchmark run                                         |    14 |
| Small helpers of the chats                                    |   0.5 |
| Together. Docker gets 28                                      | 24.75 |

Docker's disk: a move needs twice the database and 24 GiB to spare, 62 GiB for today's 19. The
spare part is what the restore test of each backup needs. The way back needs the database once more
and 15 GiB, 34 in all. Today 68 are free, so both fit without a change. `database` and `handback`
check it again before they stop anything. The higher limit is for the next benchmarks, which need
about 67. Raising it is safe, lowering it deletes everything in Docker.

## Rehearse

A rehearsal runs the blocks of this page beside the live services, with generated data. Give it a
home folder of its own, so that `~` never leads to the live files, and other names and ports:

```bash
export HOME=/path/to/rehearsal DOCKER_CONFIG=/Users/YOU/.docker
```

| Command                        | Also needs                                                                                                                                                                 |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every `install.ts`             | `--profile minsky-rehearsal --port 51382`                                                                                                                                  |
| `install.ts start` and `stop`  | `--mac-port PORT --state "$S"`, with the port of the rehearsal's own old service                                                                                           |
| `address.ts`                   | `--profile minsky-rehearsal --private --mac-port PORT --cluster-port 51384`, a private Tailscale entry on a free port, and `GITHUB_API_URL` with the address of a stand-in |
| `select-local-database.ts use` | `--port 51382`                                                                                                                                                             |
| Step 9, the menu bar app       | Left out: they would touch the live services                                                                                                                               |

**Not rehearsed:** the real public address, the page of the real sign-in, a database of 19 GB, the
menu bar app with the new logins, and a restart of Docker itself. A hard stop of the cluster's
container stands in for the last one.
