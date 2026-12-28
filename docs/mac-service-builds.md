# Mac service builds

Use one JavaScript build for Cockpit, its web assets, the MCP server and shim, and Mac Ops.
The release includes its six capacity programs, the installed CLI entry point, runtime
dependencies and the storage, rules, skills and hook assets the CLI loads at runtime.
It targets the Mac architecture and Bun version that built it. The operator supplies Bun,
project data and service configuration separately. Commands that use programs such as
Git still need them on the service's PATH.

## Build and check

Use an isolated build directory at the reviewed revision with the frozen lockfile.
Install dependencies with `bun install --frozen-lockfile`. The build regenerates the
same hook and skill assets as `bun run build`. Keep the output outside the source tree.

```sh
bun scripts/package-mac.ts
bun scripts/package-mac.ts --verify
bun scripts/package-mac.ts --execute /tmp/mac-services.tar.gz
```

The first command previews the revision and commands. The second creates a disposable
archive and verifies the extracted files. It can run on edits in progress. The last
command also requires a clean Git working tree before and after the build, rejects
an existing output path and prints the archive SHA-256, source commit, package version,
platform and Bun version. Keep the digest with the exact source commit. Package versions
can repeat and two builds of the same commit can have different timestamps.

The verifier starts each service on its own loopback port from a fresh home with a
restricted environment. It checks the responding process and revision, initializes the
shim, compares the served index with the built page, checks the Ops loops are off and
exercises argument validation in the calibration helper. It leaves running services
alone. This test covers startup. No production login, job tick or database migration
is part of the check.

## Use from the tray

Before extraction, authenticate the expected archive digest from the signed infrastructure
revision. A digest in the downloaded archive cannot establish who supplied it.
Compare the extracted inventory against `release.json` and require the same source, platform
and Bun version. Vite's build manifest and the source asset lists define the required
files before packaging. The verifier also fetches the scripts and styles named in the
page and checks their digests, since an HTTP 200 can be a fallback page.
Run Bun with `--no-env-file --no-install` and the selected release's
absolute `scripts/cli-entry.ts` path. Each packaged service requires its embedded commit
to match the stamp read by that launcher. Leave `MINSKY_BUILD_COMMIT` unset or supply
the same full commit. A conflicting value stops startup.
Use a working directory outside the project tree. The source repository is a separate
input for project commands. A production launch must stop on a missing file or mismatched
identity. Keep the previous verified installation for rollback.

Packaging alone never selects a release or restarts a service. For the standalone
native CLI see [Native CLI distribution](cli-native-distribution.md).
