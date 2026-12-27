# Check whether two Minsky commits have the same install inputs

Run the pilot from a trusted, prepared Minsky checkout on macOS (arm64 or x64). Use Bun 1.5.0,
the installed repository dependencies and Git with `--no-lazy-fetch` support. Both commits and
their required Git objects must be available locally in that repository.

```sh
bun --no-install scripts/check-workspace-image.ts HEAD~1 HEAD
```

The first ref identifies the prepared checkout. The second selects the target commit. Use a
commit ID, a local ref or an ancestor such as `HEAD~1`. The command reads Git objects without
fetching, checking out files, installing packages or mounting an image.

## Read the result

Exit 0 means the comparison ran. Read the single JSON object on stdout. Only
`candidate: true` with `reason: "matching-inputs"` indicates equal supported inputs.
`sourceCommit` and `targetCommit` identify the exact revisions. Keep the full target ID for checkout
even when reuse is possible. A false verdict means do a fresh install.

Exit 2 means invalid arguments or a Git read failure. Treat any nonzero exit, missing output or
invalid JSON as ineligible. Check both local refs and required objects before retrying.

## Conditions for reuse

The reported `profile` describes the running Bun version, platform, architecture and
`minsky-root-frozen-no-scripts-v1`. The caller must confirm that both installs use that profile,
including the same isolated environment, global configuration, registry and checkout filters.
The root install uses `bun install --frozen-lockfile --ignore-scripts --no-env-file`.

The pilot accepts Minsky's v1 Bun lock with config version 0, registry packages and declared
workspace links. The check matches package names and version ranges against the nearest locked
resolution, accounting for npm aliases and root overrides. The floating tag `latest` uses the
locked version. The check does not query the registry or assess registry packages' peer
compatibility. Only the known test settings in the root `bunfig.toml` are supported. Local
archives, unknown tags and unsupported settings rule out reuse.

Before using an image, verify its origin and integrity separately. Check the prepared installation
actually succeeded. Recreate workspace links, run required lifecycle steps including `prepare`
and `postinstall`, and handle nested installs such as `infra` independently in each workspace.
The comparison supplies no authorization to trust or mount an image.
