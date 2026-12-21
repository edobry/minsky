# Install the native CLI locally

On macOS or glibc Linux with Bun FFI available, use a trusted local [AOT build](cli-aot-build.md) and a private, writable
prefix. The installer defaults to `~/.local`. It adds `bin/minsky-aot` alongside the existing
`minsky` command. It leaves PATH and the default JS build unchanged.

```sh
bun scripts/build-aot.ts --verify
bun scripts/install-aot.ts install --prefix="$HOME/My Tools"
bun scripts/install-aot.ts install --prefix="$HOME/My Tools" --execute
"$HOME/My Tools/bin/minsky-aot" --version
```

Every action previews by default. For custom build output, add `--source=/path/to/executable`
to install. Keep its sibling `.assets` directory intact. The installer checks both against the
checksum saved there after verification. This detects accidental changes. Anyone who can replace
both can forge a checksum, so only install builds you trust.

To update, rebuild with verification and repeat install. The installer stages a private copy and
atomically replaces the command symlink. It retains old releases under `bin/.minsky-aot` for
rollback, including releases still in use. Each distinct update needs space for another pair.

```sh
bun scripts/install-aot.ts rollback --prefix="$HOME/My Tools"
bun scripts/install-aot.ts rollback --prefix="$HOME/My Tools" --execute
```

If publication stops before creating the first link, retry install to reuse the verified files.
Rollback checks the recorded pointer and preceding release independently of the active files,
so a damaged executable or companion does not prevent switching back. Stop processes using the native command before removing
all releases. Uninstall checks for modified or unexpected files before removing the command and
its releases. If it refuses, inspect the reported path and restore the original contents first.

```sh
bun scripts/install-aot.ts uninstall --prefix="$HOME/My Tools"
bun scripts/install-aot.ts uninstall --prefix="$HOME/My Tools" --execute
```

Run `bun scripts/verify-install-aot.ts` for a disposable lifecycle check using fixture files.
