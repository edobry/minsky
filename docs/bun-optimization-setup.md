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

`du` counts the blocks of a clone once per copy, so one workspace shows about 1.5 GB of
`node_modules`. Its real cost is about 28 MB:

- About 1 MB of file contents that no other folder shares.
- About 27 MB of file-system bookkeeping for its roughly 79,000 files and folders.

Measured with Bun 1.5.0 and this repository's packages. The space is the change in used space on an
otherwise empty APFS disk image, five installs each, without install scripts. The time is
`bun install` on the normal disk with a filled cache; the rest of `session start` does not depend on
the layout.

| Install                                   | `du`   | Real space per workspace   | Files, folders and links | Time      |
| ----------------------------------------- | ------ | -------------------------- | ------------------------ | --------- |
| Default (hoisted, clones)                 | 1.5 GB | 27 MB                      | 79,000                   | 2.0-3.4 s |
| `--linker isolated`                       | 1.4 GB | 30 MB                      | 79,000                   | 1.5-2.4 s |
| `--linker isolated` with the global store | 0.3 GB | 8 MB, plus one shared copy | 21,000                   | 0.4-1.0 s |

Deleting the installs gave back the same amounts.

To measure folders yourself, use the script below. It only reads, and it shows for each folder what
`du` adds up, what deleting it would free now, and how much distinct data is behind it:

```bash
bun scripts/measure-private-size.ts ~/.local/state/minsky/sessions/*
```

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

## What fills the workspaces

Not the packages. This is what deleting would free, measured over 539 workspaces, 328 of them unused
for more than 90 days:

| Real size | What                                                                                  |
| --------- | ------------------------------------------------------------------------------------- |
| 18.5 GB   | A 61 MB program file `cli` in 302 old workspaces, from when git tracked it by mistake |
| 13.7 GB   | Checked-out sources and everything not listed here                                    |
| 8.0 GB    | Git data, almost all in old workspaces that hold a full copy of the history           |
| 5.4 GB    | `build/`, a tracked 13.8 MB file in most workspaces                                   |
| 2.3 GB    | `dist/`, build output                                                                 |
| 1.8 GB    | `talks/`                                                                              |
| 1.5 GB    | `node_modules`, plus about 3 GB of bookkeeping                                        |
| 1.4 GB    | `cockpit-tray/src-tauri/target`, build output of one workspace                        |
| 0.9 GB    | `.specstory/` in old workspaces                                                       |

So deleting old workspaces is what frees space. This lists them and deletes nothing unless told to:

```bash
minsky session cleanup --older-than 90d
```
