# A message on the phone when the cluster stops following its repository

Flux in the cluster follows the private repository Minsky-Infra: a commit there becomes what runs.
That can stop without anybody noticing. The services run on with old code, and a fix that seems to
be live is not.

`gitops-alarm.ts` is a Mac job. Once a minute it asks the cluster with `kubectl`, read only, and
sends one message per problem and one when everything is fine again. It goes out the way the
[backup's warnings](BACKUP-ALARM.md) do, and needs neither Minsky, nor Cockpit, nor access to the
repository.

The job is described by `gitopsAlarmJob` and installed with the cluster's other Mac jobs. Until it
has once seen the object `infra` that Flux follows, it does nothing, so it is harmless on a cluster
that follows no repository.

## What it reads

- In `flux-system`: the GitRepository `infra`, the Kustomizations `trial` and `services` (plus
  `migration` when `services` declares it in `dependsOn`, failing closed if that step is missing),
  and the Deployments of Flux itself.
- Everywhere: the Deployments and Jobs that carry the label Flux puts on what it applies
  (`kustomize.toolkit.fluxcd.io/name`).
- Only when the `migration` step fails health checks with a matching failed Job in its current
  inventory: Pods in `local-minsky` carrying `minsky.dev/flux-migration`. Retained Jobs alone do
  not trigger a Pod read. This uses only the existing read-only `kubectl` access, with no new
  cluster grant.

The time limits are not written into the job either. It reads `timeout` and `interval` of each
step from the cluster, so it cannot disagree with `flux/follow.yaml` of the repository. The times
below use the limits for the two-step chain and the proposed three-step chain.

## When the message arrives

Counted from the moment something breaks, on a Mac that stays awake.

| What is wrong                                                                  | Message after about                  |
| ------------------------------------------------------------------------------ | ------------------------------------ |
| `kubectl` or the cluster does not answer, or answers with something unreadable | 5 minutes                            |
| `infra` or a required step is gone, or a part of Flux is not running           | 5 minutes                            |
| A new version fails its trial                                                  | 5 minutes after the trial failed     |
| A database migration fails or waits for approval                               | 5 minutes after the migration failed |
| A new version names an image that does not exist                               | 33 minutes                           |
| A new version passes its trial and then does not come up                       | 15 minutes                           |
| A trial runs and never ends, without Flux saying anything                      | 30 minutes                           |
| Migration stays behind a passed trial, without Flux saying anything            | 24 minutes more                      |
| Services stay behind their last dependency, without Flux saying anything       | 65 minutes more                      |
| The newest commit of the repository was not signed on the Mac                  | 10 minutes at most                   |
| The cluster's list of trusted keys cannot be read                              | 10 minutes at most                   |
| The repository cannot be fetched, for example with an expired key              | 95 or 119 minutes                    |
| A service was changed by hand and Flux does not put it back                    | 125 minutes                          |

- A refused version is reported when Flux says so. Flux says so 28 minutes after a tag that does
  not exist and 10 minutes after a version fails behind its trial. Then the job wants to see it
  five times in a row.
- A commit that Flux refuses because of its signature is reported the same way: Flux says so at
  its next look at the repository, which is 5 minutes after the push at the latest, and then the
  job wants to see it five times in a row. It skips the source-fetch delay because Flux has given
  its reason and nothing will change by itself. Measured in a test cluster where Flux looked every
  30 seconds and the job every 20: the message came 130 seconds after the unsigned push, 46 until
  the job first saw the refusal and 80 for the four looks after it. With the real times that is
  10 minutes at most: up to 5 until Flux looks, up to one until the job looks, and four more
  looks a minute apart. The real times themselves were not run.
- 30 and 65 minutes are the steps' own limits: a trial ends after 28 minutes at the latest, and
  the Reviewer may take 35 minutes to finish a review before it stops.
- For a source fetch failure, the alarm adds up the timeouts of the steps it follows. Trial and
  services give 30 + 65 = 95 minutes. With migration in between, the Job has 22 minutes plus two
  minutes of margin, so the delay is 30 + 24 + 65 = 119 minutes.
- 125 minutes is Flux's hour plus the 65 minutes: Flux puts a change by hand back at its next run,
  and that may start a rollout.

A refused version's message names the service, the commit in its image's tag, and the commits of
Minsky-Infra that was tried and that runs.

**A database migration failure and missing approval.** When `services` depends on `migration`, the
alarm watches `trial -> migration -> services` and suppresses downstream alerts on `services` while
`migration` is troubled. Legacy two-step clusters where `services` depends directly on `trial` keep
their existing behavior.

The alarm says "waits for approval" only when every check below agrees.

- Flux has fetched the revision, and the trial has passed at that revision. The migration step's
  current `Ready` condition says `HealthCheckFailed` for the same revision. Its own
  `observedGeneration` must match the step's generation. The outer `status.observedGeneration`
  can lag on the first failure.
- Each Job in the current inventory matches exactly one Job in `local-minsky`. Flux's labels
  must identify the migration step and its namespace. Each Job must be complete or failed,
  with a distinct UID and no deletion in progress. The Job and Pod template must name the
  same service (`reviewer` or `ops`) in both `minsky.dev/flux-migration` and
  `minsky.dev/migration`. The template records a nonnegative integer in
  `minsky.dev/migration-attempt`.
- Each failed Job has one failed Pod under its controller UID. The Pod must match the Job's
  namespace, name in the owner reference, service labels, attempt and image. Its only container,
  `migrate`, must have exited with code 1. Code 2 allows a retry after a connection failure.
- The termination message must fit in 4096 bytes. The exact compact JSON format is
  `{"code":"minsky.migration.approval-required.v1","tags":["0042_add_index"]}`, with one optional
  final newline. Keys appear once in that order. Tags must be unique and start with four digits
  and an underscore, followed by lowercase letters or digits in groups separated by single
  underscores or hyphens. The alarm counts omitted tags and never cuts a name in half.

Missing, stale, malformed or conflicting evidence gives one generic migration failure. A missing
Job on a failed step does not trigger another message. Retained Jobs outside the inventory and
Pods with retired owner UIDs cannot supply evidence. Raw Flux errors, Job conditions and
termination text stay out of migration messages, including when the step is slow. A new set of
tags or a change between generic failure and missing approval starts a new notification on the
same revision. One recovery message follows when everything recovers.

**A commit refused because of its signature.** The cluster takes the newest commit of Minsky-Infra
only if it was signed with a key in its own list, the Secret `trusted-keys`; that key is on the
Mac. A merge or an edit made on GitHub, or a push from a clone without the key, is refused, and
what runs keeps running. The message is titled "a commit of Minsky-Infra was refused" and names
the refused commit, the commit that runs (the one the services last took over), and what Flux
said, for example `InvalidCommitSignature: signature verification of commit '...' failed:
unsupported signature type: empty` for a commit without any signature. A signed commit on top
from the Mac ends it. The job reads this from the condition `SourceVerified` of `infra`. If the list itself is
missing, the message says that instead.

## Once per problem

A problem is reported once and stays reported until everything has been fine for five minutes.
Then one message says so. The next refused commit is a new problem and gets its own message.

**A pause says nothing.** While `infra` or any followed step has `suspend: true`, the job sends
no message, whatever else is wrong, and every limit starts again when the pause ends.

A change by hand is a followed Deployment with a field that somebody other than Flux holds. It
counts from the moment the job first saw the Deployment: what held fields of it then, such as what
installed it, is taken as given. The number of copies is judged by its value instead, because
`kubectl scale` leaves no trace of who set it: where the repository names no number, anything but
one copy is a change by hand.

## What this does not cover

- **A pause that is forgotten.** It stays silent for as long as it lasts.
- **The Mac or Docker being off, and this job itself.** macOS starts it every minute. If it is
  unloaded, or the checkout it runs from, `bun` or `kubectl` is moved, nothing says so.
- **A repository that Flux no longer fetches while its last status still says Ready.** From the Mac
  nobody can see that the repository has a newer commit.
- **An older signed commit put back by a force push.** Its signature is good, so Flux takes it and
  the cluster goes back to that version. To this job that looks like any new version: it is silent
  when the old version comes up, and reports it like a refused version when it does not.
- **Who signed.** Any key in the cluster's list counts, and so does whoever uses the Mac's key.
- **A change by hand that Flux puts back within its hour,** a restart by hand, and a service that
  was switched off and on again.
- **Manual changes outside Deployments.** The field ownership check covers Deployments only.
- **A service that fails long after its version came up.**
- **A second look at a reported problem.** One message each. The rest is in
  `kubectl -n flux-system get gitrepositories,kustomizations`.
- **A message can arrive twice, the phone channel can be unreachable, the disk can be full:** as
  for the [backup's warnings](BACKUP-ALARM.md).
- **Lost state.** It is in `<home>/alarm/gitops.json`. Without it the job starts as new: it may
  report a current problem once more, and takes a change by hand that is there as given.

## Rehearsals

Only the cluster named `local-minsky` reaches the phone. Any other writes its messages to
`<home>/logs/phone-stand-in.jsonl`. One look by hand, with the messages in a file of your choice:

```bash
bun gitops-alarm.ts look <home> <profile> --stand-in messages.jsonl
```

`bun backup-alarm.ts check` says whether the phone channel can be read. It sends nothing.

## Before following is taken away on purpose

Pause it, or unload this job first. Otherwise it reports within five minutes that `infra` is gone.
