# Disk space of `node_modules` in session workspaces

Every session workspace has its own `node_modules`, installed by `bun install` with Bun's defaults.
**Keep the defaults.** On macOS and on Linux, Bun already shares the package files between all
workspaces on the same disk. No setting is needed.

## What Bun does

Bun keeps one unpacked copy of each package version in `~/.bun/install/cache` and builds each
`node_modules` from it.

| System       | Default method | Effect                                                                                                                                                     |
| ------------ | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS (APFS) | `clonefile`    | Each file is a clone: a new directory entry that points to the same disk blocks. A changed file gets blocks of its own, so an edit stays in one workspace. |
| Linux        | `hardlink`     | Each file is a second name for the file in the cache. An edit in place changes the cache and every other workspace.                                        |

If the cache is on another disk or the file system supports neither, Bun copies the files.

## `du` does not show this on macOS

`du` counts the blocks of a clone once per copy. One workspace shows about 1.5 GB of
`node_modules`; about 1 MB of that belongs to it alone. What a workspace really costs is the
bookkeeping of the file system for its roughly 79,000 files and folders.

Measured with Bun 1.5.0 on an otherwise empty APFS disk image, five installs each, by the change in
used space:

| Install                                   | `du`   | Real space per workspace   | Files, folders and links |
| ----------------------------------------- | ------ | -------------------------- | ------------------------ |
| Default (hoisted, clones)                 | 1.5 GB | 27 MB                      | 79,000                   |
| `--linker isolated`                       | 1.4 GB | 30 MB                      | 79,000                   |
| `--linker isolated` with the global store | 0.3 GB | 8 MB, plus one shared copy | 21,000                   |

Deleting the installs gave back the same amounts. To see what a folder really frees, compare free
space (`df`) before and after deleting it, on a disk where nothing else writes. A program can read
the same figure per file with `getattrlist` and `ATTR_CMNEXT_PRIVATESIZE`.

## The pnpm-like option, and why it is off

Bun has pnpm's layout: `linker = "isolated"` together with `globalStore = true` in the `[install]`
section of `bunfig.toml`. `node_modules` then holds links into one shared folder,
`~/.bun/install/cache/links`. Minsky does not use it:

- It saves about 19 MB per workspace, because the package contents are shared already.
- An edit inside `node_modules` changes the package for every workspace. With clones it does not.
- `bun pm cache rm` breaks every workspace until `bun install` runs there again.
- The repository relies on the flat layout. Root code imports `@minsky/domain` and `@minsky/shared`,
  and some files import `js-yaml`, `unified`, `hast`, `tmp` or `@octokit/webhooks-methods`, without a
  declaration in the matching `package.json`. With the isolated linker, the type checks, the tests
  and `bun run build` fail until these are declared, and a few type errors remain after that.

## What not to do

- Do not set `backend = "hardlink"` in `bunfig.toml` or `BUN_INSTALL_BACKEND`. Bun ignores both. Only
  the flag `bun install --backend hardlink` works. On macOS it saves about 7 MB per workspace,
  installs took more than twice as long, and it gives up the protection against edits.
- Do not run `bun pm cache rm` to save space. The blocks stay in use while a workspace still has
  clones of them, and later installs download the packages again and share nothing with the older
  workspaces.

## What does free space

Old workspaces, because of their checkouts, git data and build output rather than their packages.
`minsky session cleanup` lists stale and orphaned workspaces and deletes nothing unless told to.
