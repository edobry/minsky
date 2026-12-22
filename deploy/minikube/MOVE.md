# The evening of the move

Minsky's database, the Reviewer and one Ops job move from this Mac into Minikube. Cockpit, the
Minsky server and the other Ops jobs stay on the Mac and get new logins. Do the steps in order.
Each has its check. If a check fails, stop and use [the way back](#the-way-back).

**Nobody starts part B without Eugene's yes.** His own steps are marked **Eugene**.

There is no point of no return. Until step 9 the old database has everything. After it, new data
is only in the cluster, and the way back takes it along.

All commands run in `deploy/minikube` of the main checkout, on the newest `main`. This folder has
packages of its own. Without the second line below every command fails with "Cannot find package
'cdk8s'". Every
`install.ts` and `address.ts` command shows its plan first. Look at it, then repeat it with
`--execute`.

```bash
cd ~/Projects/minsky/deploy/minikube
bun install --frozen-lockfile --ignore-scripts
M=~/.local/share/minsky/cluster        # the cluster's private folder
S=~/.local/state/minsky                # what the tray and the command line read
OLD=minsky-audit-pg                    # the old database's container
```

## A. In the days before. Nothing is interrupted

| #   | What                                                                                                                                                                  | Check                             |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| 1   | Every change that the move uses is merged. Those that only one reviewer saw got their second review. A database address in the environment wins over `local-cli.json` | No open finding                   |
| 2   | [The rehearsal](#rehearse) passed on exactly this code and these images                                                                                               | `PASSED` in its log               |
| 3   | Pull the images that GitHub built. **Never use images built from the working checkout:** pods cannot read all of its files                                            | Both tags name the same commit    |
| 4   | Collect the Reviewer's secrets, see below                                                                                                                             | One file per name, none empty     |
| 5   | Install the cluster. It stays empty and switched off. About 6 minutes                                                                                                 | A second run says "Nothing to do" |
| 6   | **Eugene** signs the Reviewer in to ChatGPT. This is a new sign-in beside the one on the Mac, so nothing changes yet                                                  | A second run says "Nothing to do" |

```bash
docker pull ghcr.io/edobry/minsky-reviewer:TAG
docker pull ghcr.io/edobry/minsky:TAG
bun install.ts install --reviewer-secrets "$M-secrets" \
  --reviewer-image ghcr.io/edobry/minsky-reviewer:TAG --ops-image ghcr.io/edobry/minsky:TAG
bun install.ts sign-in
```

The installation needs 8 GiB of Docker's memory. If they are not free yet, do step 5 and 6 after
step 8 instead.

**The Reviewer's secrets.** `--reviewer-secrets` is a private folder with one file per variable.
Write the values straight into the files, never onto the screen:

| File                                     | Where the value is today                                                          |
| ---------------------------------------- | --------------------------------------------------------------------------------- |
| `MINSKY_REVIEWER_APP_ID`                 | `appId` in `~/.config/minsky/minsky-reviewer.json`                                |
| `MINSKY_REVIEWER_INSTALLATION_ID`        | `installationId` in the same file                                                 |
| `MINSKY_REVIEWER_PRIVATE_KEY`            | `~/.config/minsky/minsky-reviewer.pem`                                            |
| `MINSKY_REVIEWER_WEBHOOK_SECRET`         | Pulumi, stack `prod`: `secrets:minsky-reviewer-webhook-secret`                    |
| `REVIEWER_RETRIGGER_TOKEN`               | `mcp.auth.token` in the Minsky configuration                                      |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | Pulumi: `secrets:minsky-reviewer-telegram-bot-token`, `reviewer-telegram-chat-id` |

```bash
umask 077; mkdir -p "$M-secrets"
(cd ../../infra && pulumi config get secrets:minsky-reviewer-webhook-secret --stack prod) \
  | tr -d '\n' >"$M-secrets/MINSKY_REVIEWER_WEBHOOK_SECRET"
```

`install` names every file that is missing. Delete the folder after step 5.

## B. The outage

Minsky is away from step 8 to step 12. Expect 5 to 10 minutes.

**7. Tell every chat.** Minsky's tools, Cockpit and reviews are away for about ten minutes. No
merges, no new sessions. Then take a fresh dump of the database.

**8. Stop everything that uses the database.**

1. In the menu bar, stop the **Reviewer daemon**. It finishes its running reviews first.
   Write down the time, step 11 needs it:

   ```bash
   SINCE=$(date -u +%Y-%m-%dT%H:%M:%SZ)
   ```

2. Quit the Minsky Cockpit app. That stops Cockpit, the Minsky server and Ops.
3. Check that nothing answers any more and nothing is connected. Both must print nothing:

   ```bash
   lsof -nP -iTCP:3000 -iTCP:3737 -iTCP:48765 -iTCP:48767 -sTCP:LISTEN
   docker exec "$OLD" psql -XwAtU postgres -d minsky -c "SELECT usename, application_name
     FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()"
   ```

4. Stop the database: `docker stop -t 60 "$OLD"`
5. Give Docker more memory and disk, see [the numbers](#memory-and-disk). The old database stays
   stopped, the cluster comes back by itself.

   ```bash
   docker desktop stop
   D=~/Library/Group\ Containers/group.com.docker/settings-store.json
   cp "$D" ~/Backups/docker-settings-before-the-move.json
   jq '.MemoryMiB = 28672 | .DiskSizeMiB = 262144' "$D" >"$D.new" && mv "$D.new" "$D"
   docker desktop start
   docker info --format '{{.MemTotal}}'   # about 29,900,000,000
   ```

**9. Move the database.** 1 to 3 minutes for 16 GiB.

```bash
bun install.ts database --from "$OLD"
```

Check: the last line of the run with `--execute` is "Give 9 logins their rights and passwords".

**10. Start Ops and the Reviewer in the cluster.** About 30 seconds.

```bash
bun install.ts start ops --record "$S/ops-loops.json"
bun install.ts start reviewer
```

Ops refuses while the same job still runs on the Mac, or if its last run did not finish. The
Reviewer refuses without a sign-in.

**11. Lead the public address to the cluster.** Missed webhooks are sent again.

```bash
bun address.ts switch --since "$SINCE"
```

**12. Give the programs on the Mac their new logins, and start them.**

```bash
umask 077
for file in local-service-ownership.json local-service-database.json local-cli.json; do
  bun install.ts print $file >"$S/$file.new" && mv "$S/$file.new" "$S/$file"
done
open -a "Minsky Cockpit"
```

## C. Checks

| Check                                                                                                                                                                                          | Expected                                                          |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `curl -s http://127.0.0.1:48767/health`                                                                                                                                                        | `package-lifecycle` is not enabled. The other jobs are as before  |
| The menu bar app                                                                                                                                                                               | "Reviewer external", no controls for it                           |
| `lsof -nP -iTCP:3000 -sTCP:LISTEN`                                                                                                                                                             | Nothing. The app starts no Reviewer of its own                    |
| One Minsky tool in a chat, one page in Cockpit                                                                                                                                                 | Both answer                                                       |
| `kubectl --kubeconfig $M/kubeconfig -n local-minsky exec postgres-0 -- psql -XwAtU postgres -d minsky -c "SELECT usename, count(*) FROM pg_stat_activity WHERE datname = 'minsky' GROUP BY 1"` | One line per program with its own login. No program as `postgres` |
| Push to an open pull request                                                                                                                                                                   | A review appears                                                  |

**13. Start the backup, and the job that reports its trouble.** The first backup takes 5 to 25
minutes. Minsky can be used meanwhile.

```bash
bun install.ts backup
bun backup-alarm.ts check   # can the phone be reached? It sends nothing
bun install.ts jobs
```

Keep a second copy of `$M/backup.key`. Without it no backup can be read.

**14. Restart the cluster once.** `docker restart local-minsky`. Without anybody's help the
database answers after about a minute, and the checks above pass again.

**15. Tell every chat that Minsky is back.** Leave the old container as it is for two weeks.

## After a restart of the Mac

The cluster comes back by itself, about a minute after Docker. That holds only for a cluster that
`install.ts` made. Minikube alone leaves its cluster switched off after a restart of Docker. The programs on the Mac may start
before it. The Minsky server and Cockpit then connect as soon as they can. **Ops on the Mac does
not:** its jobs fail until it is started again, although its health page answers. Look at it once
after a restart, and use the app's menu, Ops daemon, Restart, if a job shows an error.

## The way back

Go back if step 9 fails, or if a check in part C fails and is not solved within 15 minutes.

| Situation                                      | What to do                                                                    |
| ---------------------------------------------- | ----------------------------------------------------------------------------- |
| Step 9 failed, nothing ran in the cluster yet  | `bun install.ts remove --with-database --execute`, then `docker start "$OLD"` |
| Something wrote to the database in the cluster | The steps below. Nothing is lost. About as long as the way in                 |

1. `SINCE=$(date -u +%Y-%m-%dT%H:%M:%SZ)`
2. `bun install.ts stop reviewer`. Running reviews finish first, for up to 35 minutes.
3. `bun install.ts stop ops --record "$S/from-cluster.json"`
4. Quit the Minsky Cockpit app. Check that nothing answers on the four ports of step 8.
5. `bun install.ts handback --to minsky-pg`. It refuses while a program is still connected, and
   names it. It also removes the job for the phone, so nobody gets a false alarm. The new container has the old port and the old password, and everything that was
   written in the cluster.
6. Take the three files away and give Ops its schedule back:

   ```bash
   rm "$S/local-service-ownership.json" "$S/local-service-database.json" "$S/local-cli.json"
   jq --slurpfile new "$S/from-cluster.json" '. * $new[0]' "$S/ops-loops.json" >"$S/loops.new"
   mv "$S/loops.new" "$S/ops-loops.json"
   ```

7. `bun address.ts switch-back --since "$SINCE"`. It asks you to start the app.

Never start the old container `minsky-audit-pg-before-minikube` after something was written in the
cluster. Docker refuses it anyway while its port is taken.

## Memory and disk

Docker's memory, in GiB:

| Part                                                          | Limit |
| ------------------------------------------------------------- | ----: |
| Cluster with the database, up to ten reviews at once, and Ops |     8 |
| Backup and its check                                          |  2.25 |
| Largest benchmark run                                         |    14 |
| Small helpers of the chats                                    |   0.5 |
| Together. Docker gets 28                                      | 24.75 |

Docker's disk: the move needs twice the database and 15 GiB to spare, about 47 GiB. `database`
checks that before it stops anything. Raising the limit is safe, lowering it deletes everything.

## Rehearse

The rehearsal does the same steps with generated data on a cluster of its own, beside the live
one. It uses another name, port and folder for every command:

```bash
bun install.ts install --home /path/to/rehearsal --profile minsky-rehearsal --port 51382
```

`start` also needs `--mac-port` with a port where nothing answers, or it finds the live services
and refuses.

**Not rehearsed:** the real public address, the page of the real sign-in, a database of 16 GiB, the
menu bar app with the new logins, and a restart of Docker itself. A hard stop of the cluster's container stands in for the last one.
