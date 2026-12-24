# A message on the phone when this Mac's disk fills

In the night of 2026-12-22 test runs wrote about 140 GB into this Mac's temp folder, up to 36 GB
in one hour, and nobody noticed for a day. The live database, its backup and Docker's disk all lie
on the same volume.

`disk-alarm.ts` is a Mac job. Once a minute it reads how much space is free, and every five minutes
how much the new entries of the temp folder hold. It sends one message per problem and one when
all is fine again. It goes out the way the [backup's warnings](BACKUP-ALARM.md) do, and needs
neither Minsky, nor Cockpit, nor the cluster. It deletes nothing.

The job is described by `diskAlarmJob` and installed with the cluster's other Mac jobs.

## What it reads, and what that costs

| Reading                                                         | How often    | Time                          |
| --------------------------------------------------------------- | ------------ | ----------------------------- |
| Free space of `/System/Volumes/Data` (`statfs`)                 | every minute | 0.3 ms                        |
| The names and dates of the entries directly in the temp folder  | every 5 min  | 0.5 s for 35,604 entries      |
| The size of those entries that are less than an hour old (`du`) | every 5 min  | 1.5 s for 42, 6.2 s for 9,017 |

The whole temp folder is never sized: `du` over all of it took 59 s for 106 GiB. Only entries made
within the last hour are, and what they hold is the growth of that hour. In a test folder with
70,000 entries the dates took 0.2 s, and sizing all 70,000 as new took 12 s. Measured on
2026-12-23 on this Mac under load.

The temp folder is the one the system names (`getconf DARWIN_USER_TEMP_DIR`), because a job's
`$TMPDIR` is not always a shell's. The message shows the three name stems that hold most, such as
`minsky-test-state` for `minsky-test-state-Ab3dEf`. Names of entries are shown, contents never.

macOS does not start a job that is still running, so two readings never run at once. The dates
have 10 seconds and the whole reading of the temp folder 30 seconds. A reading that takes longer
is ended and counts as failed.

## What is reported

| Problem                                             | Begins at                                   | Is over at           |
| --------------------------------------------------- | ------------------------------------------- | -------------------- |
| Less than 100 GiB are free                          | under 100 GiB                               | 120 GiB or more      |
| Free space fell fast within an hour                 | by 25 GiB or more                           | by less than 20 GiB  |
| New entries of the temp folder, an hour old at most | hold 5 GiB or more                          | hold less than 4 GiB |
| The disk cannot be read                             | 5 minutes, or 3 readings of the temp folder | it can be read again |

A message goes out at the first look that finds its problem. Each problem ends by itself, after
five looks in a row that could have found it and did not. So a second leak is reported again
while, for example, little space stays free. "Fine again" comes once, when no problem is left.
Looks from before a sleep of the Mac are not counted after it.

**Where the numbers come from.** 100 GiB is about half of what was free on 2026-12-23 (198 GiB).
The worst hour of that night wrote about 36 GB, and its second hour, with 879 folders, about 9 GB:
that hour is caught by the temp folder's limit. How much the temp folder grows in a normal hour
was not measured before. The log below shows it. Look at the limits again after a week. Two first
values from 2026-12-23, a busy evening without a leak: the new entries of one hour held 1.1 GiB,
and free space moved between 183 and 190 GiB within eight minutes, so a fall is measured from
the highest reading of the hour and may include such a swing.

**Why a message does not come and go.** A reported problem ends at a wider limit than it began
at, a fifth away, and only after five quiet minutes. Values that move around a limit cross one of
the two, not both.

**A fall is measured between two readings, by their own times.** Only readings of the last hour
are compared, so a Mac that slept for nine hours is not taken to have lost its space in one. The
message says over how many minutes the space fell.

**A reading that fails** is written to the log as failed. It is not a fall, not growth, and not a
good look: it ends no problem that it could not have seen. Readings that keep failing are a
problem of their own. An entry that goes away while the temp folder is read is left out. Any other
error on an entry's date fails the whole reading and names the entry: the date needs nothing of
the entry itself, so such an error means trouble with the folder, and leaving the entry out would
count it as no growth.

## The log

`<home>/alarm/disk-readings.jsonl` gets one line every five minutes, and one whenever a reading
starts or stops failing: the time, the free bytes, and for the temp folder the number of entries,
how many are new, what they hold and the three largest stems. At 1 MiB the older half is dropped,
so it holds one to two weeks and never more than 1 MiB. The state is in `<home>/alarm/disk.json`.

## What this does not cover

- **An entry of the temp folder that is older than an hour and still grows.** It is seen only as
  falling free space, without its name.
- **Growth outside the data volume,** and who writes outside the temp folder: the message names
  the fall, not the cause.
- **A fall slower than 25 GiB an hour.** It is reported only at 100 GiB free.
- **A second message for a problem that lasts.** One each, also when it gets worse.
- **This job itself.** macOS starts it every minute. If it is unloaded, or the checkout it runs
  from or `bun` is moved, nothing says so. The newest line of the log shows when it last read.
- **Deleting.** The message only tells.
- **What `du` cannot read inside a new entry.** It is not counted.
- **A Mac without the cluster.** This is one of the cluster's Mac jobs, although it watches the
  Mac. `handback` and `remove` of `install.ts` take all of them away, this one too, and after a
  handback the database still lies on this Mac. `bun install.ts jobs --execute` puts the jobs
  back, all three together: there is no command for this one alone.
- **A message can arrive twice, the phone channel can be unreachable, the disk can be completely
  full:** as for the [backup's warnings](BACKUP-ALARM.md).

## Rehearsals

Only the cluster named `local-minsky` reaches the phone. Any other writes its messages to
`<home>/logs/phone-stand-in.jsonl`. One look by hand at another folder, with small limits (in
bytes) and the messages in a file of your choice:

```bash
bun disk-alarm.ts look <an empty folder> --stand-in messages.jsonl \
  --temp <a test folder> --limits '{"floor":0,"tempGrowth":2097152}'
```

`--temp` and `--limits` are refused without `--stand-in`.
