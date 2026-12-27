# Warnings from the database backup on the phone

`backup-alarm.ts` is a Mac job. Once a minute it reads the status that the database backup
writes to `<home>/backup/state/status.json`. When trouble lasts, it sends one message to the
phone, and one more when the backup works again. It goes out the way `principal.notify` sends
it and needs neither Minsky, nor Cockpit, nor a database.

The job is described by `backupAlarmJob` and installed with the cluster's other Mac jobs. It runs
since the move to Minikube on 2026-12-22. A second job sends the same way when the cluster stops
[following its repository](GITOPS-ALARM.md), and a third when [this Mac's disk fills](DISK-ALARM.md).

## When the message arrives

Counted from the moment something breaks, on a Mac that stays awake.

| What breaks                                          | Message after about |
| ---------------------------------------------------- | ------------------- |
| Docker or the backup check is down                   | 7 minutes           |
| The backup is stopped                                | 7 minutes           |
| The backup is behind or failing                      | 7 to 12 minutes     |
| The backup is short of disk, or a restore test fails | 6 minutes           |
| The database cannot be reached by the backup         | 8 minutes           |
| Full backups keep failing                            | 24.5 hours          |
| The backup has never been fine since its first start | 35 minutes          |

The backup waits before it warns, and the job then wants to see the problem five times in a row.
A message about recovery follows five good minutes. A problem that is there most of the time
counts as one that lasts.

## What this does not cover

- **A backup that never wrote a status.** The job waits for the first one, so look at the first
  start by hand: `state/status.json` in the backup's folder must appear.
- **A message can arrive twice,** when it was sent and the confirmation did not come back.
- **This job itself.** macOS starts it every minute, also after a crash. If it is unloaded, or the
  checkout it runs from or `bun` is moved, nothing says so.
- **A second problem during the first.** One message per episode. What else went wrong is in
  `backup/state/status.json`.
- **A gap that closes by itself within five minutes.** The backup takes a new full copy and the
  problem is over before it counts as lasting.
- **Loss of the Mac, or a Mac that is off, asleep or offline.** A due message waits and is sent
  when the job can send again.
- **The phone channel being unreachable.** The token is read through Pulumi, so the message needs
  Pulumi's service and a valid Pulumi login as well as Telegram. The job tries again, at most ten
  minutes apart.
- **A completely full Mac disk.** A message that cannot be recorded is not sent. The backup warns
  at 42 GiB free, long before that.

## Rehearsals

Only the cluster named `local-minsky` reaches the phone. Any other writes its messages to
`<home>/logs/phone-stand-in.jsonl`.

`bun backup-alarm.ts check`, run from the checkout that will run the job, says whether the phone
channel can be read. It sends nothing.

## Before the database is stopped on purpose

A handback or removal must unload this job first. Otherwise it reports a backup that can no
longer reach the database.
