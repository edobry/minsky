# Test private Clove workspace images on macOS

This opt-in experiment gives each worker a fresh copy-on-write volume with its own
Git repository and installed dependencies. It leaves ordinary workspace creation,
cleanup, hooks, services and backup settings unchanged. The smoke test checks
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
- The fixture checks the owner record, mount, backing identity, inner Git status
  and idle state before unmounting and purging each disposable clone.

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

The adapter reserves `clove/owners/<workspace-uuid>.json` in the Minsky state
directory before any mount, including initialization. The fixture substitutes its
own isolated state directory. A per-repository and install-profile lock serializes
builders. Each profile holds at most two generations so a changed install can
coexist with live work. Further changes require inspection. Nothing automatically
evicts a generation or repairs a leftover lock.

The adapter publishes a generation only after validating a fresh clone. It checks
the mounted device, volume UUID, canonical image path and the backing file's
device and inode. It verifies the independent Git directory and the links in the
checkout. A reserved or quarantined owner record blocks reuse of that workspace
ID. An interrupted build without a completed generation record blocks that profile.
Review these records alongside Clove and macOS disk state before any manual recovery.
