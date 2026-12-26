# Test private Clove workspace images on macOS

This opt-in experiment gives each worker a fresh copy-on-write volume with its own
Git repository and installed dependencies. It leaves ordinary workspace creation,
hooks, services and backup settings unchanged. The smoke test checks
isolation. It does not measure CPU savings.

## Run the fixture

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
in the private worker. During activation the caller must set up its remote, fetch
the required history, check out the target, install hooks and run any nested
installs. This experiment has no startup integration.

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

A per-profile macOS file lock serializes allocation, remount and release. The
lock file stays in place when a process exits. A separate `.mutating` record
survives an interrupted command. A legacy directory lock, incomplete write,
reserved, attaching, releasing or quarantined owner needs inspection. Do not
remove a lock, backing or record on age alone. Inspect the owner, generation,
carrier, clone manifest, Clove pending removals and macOS disk attachments
together. Keep any unexpected trash in place. The profile retains at most two
generations and never evicts them automatically.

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
