# Test private Clove workspace images on macOS

Each worker gets a fresh copy-on-write volume with its own Git repository. A
prepared image supplies the dependency tree. Workers never inherit another
worker's checkout. Ordinary starts remain the default. Neither fixture measures
CPU savings.

## Try one local start

Use Apple silicon, APFS and Bun 1.5.0. Run the local CLI from a trusted Minsky
installation outside any worker checkout. Keep the pinned Clove executable in
a private directory outside the workspace and image roots. The release and
checksum are below. The pilot accepts the HTTPS origin for `edobry/minsky` on
GitHub. It needs an owned, full reference clone and noninteractive Git access.
Check that your local `main` matches the published tip.

Use the ID of a task that is ready for work. This example creates a real
workspace and follows the normal task workflow.

```sh
minsky session start --task "$task" --clove-binary /absolute/path/to/clove --json
```

The same flag is available on the local `tasks dispatch` and
`tasks prepare-claude-handoff` commands. It applies to one invocation.
Omit the flag to use the ordinary start path. A remote request cannot opt in.
Existing managed workspaces keep their own volumes when the flag is omitted.
A pending Clove start claim for the same task still blocks that ordinary start
until registration finishes or the retained workspace is recovered. The claim
is not cleared by omitting the flag.

For a direct start, inspect `session.setup` in the JSON result. It reports
`source` (`ordinary` or `clove`), `ready` and `reason`. A missing tool or
unsupported installation can lead to an ordinary clone before allocation.
If the pilot has already pinned a revision, the ordinary checkout must also
match it. A failed target check stops the start. If allocation might have
occurred, keep the returned workspace ID and follow the recovery checks below.

An ordinary fallback records preparation in `.git/minsky-fallback.json` before
registration. A repository without packages or generated files can legitimately
skip those steps. Interrupted or failed preparation blocks dispatch and handoff
even when the next call omits the flag. Keep the checkout and the record for
inspection. Never remove the record to make the workspace appear ready.

For an ordinary fallback with an `install`, `nested` or `compile` failure,
correct the cause, then run `session_update` with `noPush: true` in that
workspace. The update checks the branch, origin and revision, repeats the
root and nested installs even on an unchanged revision, restores the edits
and checks compilation. Verify `setup.ready` and any `stashRestore` result
before dispatch. If that update stops on a merge conflict, the original
setup failure remains recorded when the branch, origin and commit still
match. Finish the merge before running the repair again. An interrupted
start or uncertain target requires inspection and cannot use this repair.

When preparing a project worker, both direct prompt generation and task
dispatch check the copy again. If the check fails, neither returns a prompt.
A synthetic assignment carries no project access and does not need this check.
If a fresh start reported a setup failure, the synthetic handoff includes that
outcome so the worker's project workspace can be repaired before project use.
The same task, workspace and ownership checks still apply.

## What changes when main advances

An ordinary source commit can reuse the same image. Minsky checks the install
inputs and pins the requested revision. The private clone restores Git history,
checks out the published main tip or the existing task branch, and verifies the
origin, branch and commit again. Only trusted main can supply a new image.
A changed install input can trigger a new image on demand or an ordinary
checkout. There is no timer or image build on every push.

Each new copy still needs local work. Minsky reinstalls the native packages
whose install scripts the image build skipped, checks their entry points,
installs nested dependencies and compiles generated files. A completion record
identifies the verified installation. Updating a workspace uses the same volume
and the usual stash and restore flow. Minsky checks the owner, branch, origin
and commit before fetching and again when claiming the update. A failed fetch
leaves the completed installation alone. While the update holds the claim,
new workers cannot use the workspace. Staged and unstaged manifest edits can
go into the stash before Minsky verifies the installation. With `--no-stash`
or `--force`, the install inputs must already match. Minsky checks them again
after restoring local edits and on reuse. A source edit can remain in the
working tree. A manifest or lockfile edit can invalidate readiness even when
the commit has not changed. If the merged install was verified and the stash
was restored, a failed recheck leaves the workspace unavailable for dispatch.
Preserve the edit, restore the installed inputs and run `minsky session update`
on the same workspace. Minsky checks the install again even when main has
no new commits.

If an update reports a merge conflict, resolve the files and complete the
merge before retrying. Check that your stashed edits returned. The next
update compares against the last verified install, even if the conflict
resolution changed a manifest. A failed comparison keeps that baseline.
A failed root or nested install requires a fresh install even if the branch
returns to the previous commit. If verification rejects a damaged dependency
tree, repair it in this workspace before retrying. For a compile failure,
fix the failing source and retry the update.

A failed push still reports the publication error. Minsky restores local
edits and checks the local install and generated files independently of that
error. Check the remote branch before deciding whether a push is necessary.
An interrupted operation, a failed restore or an uncertain owner still needs
an ownership and stash check before recovery. Never edit the completion
record to force a retry.

## Check start, dispatch and update offline

Preview the plan first. Add `--execute` to create a disposable Git origin,
ordinary control and private copies. Both commands take the same executable.

```sh
bun --no-install --no-env-file scripts/verify-clove-start.ts --clove /absolute/path/to/clove
bun --no-install --no-env-file scripts/verify-clove-start.ts --clove /absolute/path/to/clove --execute
```

The fixture uses local workspace packages and injected task services. It stops
at the worker prompt. It checks the mounted device and both path spellings, a
newer main, branch recovery, source and lockfile updates, a local commit and its
hook, and release. A staged manifest edit must survive an update and prevent
reuse. The fixture keeps the edit, restores the original manifest and verifies
that a second update allows reuse on the same volume. It then commits the
saved edit to its private origin before release.
Require exit zero and every JSON check marked `passed`.
The printed directory retains the ordinary control, a detached base image and
the evidence. A failure identifies the first unconfirmed step. Inspect the
directory before attempting cleanup.

## Check isolation, remount and release

Use an unprivileged account on Apple silicon with APFS, Bun 1.5.0 and the
[Clove 0.1.67 Darwin arm64 release](https://github.com/pierre-borckmans/clove/releases/tag/v0.1.67).
Extract the executable into a private directory. The adapter checks its SHA-256
before running it.

```text
8ec7b1c945eddcebda374a3e1c5043048e63d28094774baf2f584936cee1d822
```

Preview from the checkout root. This command only prints the plan.

```sh
bun scripts/verify-clove-workspace.ts
```

For a live run, supply the absolute path to the executable. Choose a time when
the host has spare CPU and memory. Use paths with letters, digits, dots, dashes,
underscores and slashes only.

```sh
bun scripts/verify-clove-workspace.ts --clove /absolute/path/to/clove --execute
```

The live command generates a local repository in a new private temporary directory.
Its dependency is a local Bun workspace package. It accepts no existing workspace,
volume name or cleanup target. It creates four clones in sequence with at most two
mounted at once. A successful JSON report confirms that the following checks passed.

- The source contains an earlier commit with a benign file that was deleted before
  the approved tip. Every issued copy excludes that commit and the deleted file's
  blob from its Git object store. The report records this as `historyExcluded`.
- Two clones can use the same branch and a real `.git` freshness marker.
- Editing a package through its installed link and changing local Git config in one
  clone leaves the other clone and the next fresh clone unchanged.
- An edit to source alone reuses the image. A changed install input builds a new one.
- The same branch, ignored file, freshness marker and uncommitted edit survive a
  verified remount. A missing mount, dirty checkout and busy file block removal.
- A generated bare repository supplies live publication evidence. Moving the
  remote branch behind its tracking ref blocks release. An exact pull request
  head still protects publication after branch deletion and a change to main.
- Repeating release leaves the same receipt, with no mount or clone image left.

The report identifies the fixture directory. It retains two detached base images
and the ownership evidence for inspection. A failure leaves uncertain allocations
in place. Inspect the reported phase and owner records before taking any action.
Never recursively delete a mount path or assume an absent mount means the image
is gone. The outer repository ignores the inner one, so Clove alone cannot
establish that a worker's changes are safe to discard.

## How the adapter uses a trusted checkout

Bind `createLocalCloveHost` to the canonical, owner-controlled local main repository
and pinned executable. Call `provisionCloveVolume` with the workspace UUID and a
full target commit ID. Only the trusted repository's `refs/heads/main` can seed an
image. The caller must establish that source's provenance and keep it free of
secrets. Before warming, the adapter rejects tracked links, tracked `node_modules`
paths and common credential filenames. It excludes inherited files and credentials.
The caller remains responsible for sensitive content in the approved tree and
commit message, including files whose names do not identify them as credentials.

The warm step fetches the exact commit with `--depth=1 --no-tags`. Before publishing
a new generation and when issuing each copy, the adapter verifies that Git lists
only the approved commit. It compares every object in the physical store against
the objects reachable from that single commit. Unreachable objects, including
earlier versions of deleted files, fail this check even if Git hides them from
the visible history.

The install-input comparator must accept the target against the trusted pin. The
adapter also checks any reusable pin against main's ancestry and install inputs.
The returned `repoPath` still points at `sourceCommit`. Normal Git history belongs
in the private worker. During activation the startup adapter sets up the remote,
restores the required history, checks out the pinned target and verifies the
installation. The seed stays detached between uses.

A private carrier holds only the seed identity, ignore rule and pinned configuration.
Clove's [configuration](https://github.com/pierre-borckmans/clove/blob/v0.1.67/docs/configuration.md)
disables copying, automatic refresh, spare mounts and detection. Each generation has
a private home, Clove state and Bun cache. `CLOVE_NO_SERVICE=1` disables service
synchronization. A single warm step fetches the pinned Git objects and runs a
frozen install with lifecycle scripts and environment-file loading disabled.
Private paths isolate normal writes. Processes running under the same account can
still access each other's files.

## Ownership and recovery

The adapter reserves `clove/owners/<workspace-uuid>.json` under the private Minsky
state directory before mounting. PostgreSQL remains the workspace authority.
The marker binds a UUID to a profile, immutable generation, exact tool paths,
backing image path and inode, volume UUID and physical inner repository. The
ordinary `sessions/<workspace-uuid>` path is a symlink to that inner repository.
A missing, dangling or replaced link never authorizes a new checkout. Only the
verified owner can reattach a detached image. A changed disk device number after
a reboot is allowed when the image and volume identities still match. Existing
owners retain their original profile and executable when provisioning is off.

A per-profile macOS file lock protects allocation, setup, remount and release.
A managed update holds that lock from its claim through stash restoration and
the final readiness check. Each check still verifies the mount and owner.
After a clean reinstall, verification recreates a missing private Bun home
only under the verified dependency directory.
A competing start does not queue. If the first lock attempt fails, the start
stops at `profile-lock` before allocating a volume. After reservation, a lock
failure can leave a copy for inspection. Check the returned workspace ID and
its owner before retrying. A busy lock never authorizes a second checkout.

The lock file stays in place when a process exits. A separate `.mutating` record
survives an interrupted command. A legacy directory lock, incomplete write,
reserved, attaching, releasing or quarantined owner needs inspection. Do not
remove a lock, backing or record on age alone. Inspect the owner, generation,
carrier, clone manifest, Clove pending removals and macOS disk attachments
together. Keep any unexpected trash in place.

The pilot keeps at most two image generations per profile. This lets an older
workspace finish while a new image serves workers with changed dependencies.
Each generation can serve multiple workers. Neither is evicted automatically.
If both slots are full and neither image matches, Minsky can use an ordinary
checkout after verifying the target and confirming there is no reservation.

Keep each managed base intact. Do not run `clove refresh` on it to make room.
[Refresh replaces the base](https://github.com/pierre-borckmans/clove/blob/v0.1.67/docs/freshness.md)
while leaving existing copies in place. Minsky still checks the original base
before it can reattach or remove those copies. A merged PR alone cannot prove
that every copy has been released.

Recent workspace claims block removal even after merge. An older attachment from a
shared HTTP server may remain unresolved if the process cannot be proved to have
exited. Releasing a task claim or closing a connection never authorizes disposal.
When a workspace is retained, inspect its attachments as well as the volume.
Neither an override reason nor the merged status bypasses these checks.

Release requires a fresh public GitHub advertisement for the recorded repository.
The offline fixture uses its own local publication target. A tracking ref cannot
prove publication. A secondary local branch already reachable from the verified
head is safe. Dirty files, alternate worktrees, Git operations, unpublished
refs and uncertainty block disposal. A live open-file probe must see only its
own descriptor. The adapter requests an ordinary macOS eject and verifies
detachment before the named Clove purge, since a busy attached clone can schedule
a delayed removal. It records `released` only after checking the receipt, backing,
mount and registration. That receipt allows retrying a database cleanup without a
second purge. Do not use this single-host pilot with a remote workspace cleaner.
Losing the whole private state directory requires separate recovery.
