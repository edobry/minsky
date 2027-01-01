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

## Select a build in Minsky-Infra

Pass `--serial N` after the output path to print a proposed pin as the final line of
a successful package run. Use a strictly increasing positive safe integer. The earlier
lines describe the build and its checks. Copy only the last JSON line, including its
single LF, into `mac-services.json` at the root of Minsky-Infra. This file is separate
from the cluster's `versions.json` and Flux paths. Review the whole difference from
the last trusted infrastructure revision before signing. An SSH signature covers the
whole commit, including changes inherited from earlier commits.

The format is one compact UTF-8 JSON object with these fields in order.

| Field      | Meaning                                                                 |
| ---------- | ----------------------------------------------------------------------- |
| `format`   | Schema number 1                                                         |
| `serial`   | Sequence of the selection, independent of package version               |
| `commit`   | Full 40-character lowercase source commit in the application repository |
| `version`  | Application package version, including any prerelease suffix            |
| `platform` | `darwin-arm64` or `darwin-x64` for the Bun process                      |
| `bun`      | Exact runtime version                                                   |
| `bytes`    | Length of the compressed archive                                        |
| `sha256`   | Lowercase SHA-256 of those exact bytes                                  |

A code version can repeat. An earlier archive can be selected deliberately by
signing its metadata with a new, higher serial. Reusing a serial requires an
identical pin, even when the infrastructure commit changed for another reason.
The verifier still checks the archive on a repeat.

## Verify a selection offline

Run the verifier and Bun from a trusted location independent of the candidate.
Use a locally managed Git object store and its trusted configuration. Supply the
absolute Git directory (the bare repository or a checkout's `.git`), an exact
infrastructure commit, a protected trust directory and a local archive.

```sh
bun --no-env-file --no-install scripts/verify-mac-pin.ts \
  "$INFRA_GIT_DIR" "$INFRA_COMMIT" "$TRUST_DIR" "$ARCHIVE"
```

Provision the trust directory independently, outside that repository. Its owner
must control both files. Do not copy either from an unverified candidate.

- `allowed_signers` is an OpenSSH allowed signers file. The operator verifies the
  existing Mac signing public key through the established trust path. Restrict it
  to Git signatures. See [Git signature verification](https://git-scm.com/docs/git-config).
- `selection` starts with the literal word `initial`, one space, the independently
  approved first infrastructure commit and one LF, only on a verified first install.
  After acceptance this file contains exactly the canonical pin. If state is lost,
  recover the last trusted selection independently. Bootstrapping again from a
  downloaded tip would allow an older valid signature to reset the serial.

Use a normalized absolute path for the trust directory. Every directory from the
filesystem root through the trust directory must be a real directory. The verifier
checks parents first and rejects symbolic links. Both files must be ordinary files
with no other hard links. The directories and files must be owned by the current
user or root and deny group and other writes. Keep all other access to that path
under the same control, including any additional permissions granted by macOS.
The verifier disables replacement objects and lazy fetching. It checks the SSH
signature and reads one non-executable regular blob from that exact commit. It
does not follow a branch or consult the working tree. A preview returns the
commit, pin and decision. Failure exits nonzero. No preview changes the selected
release, proves remote freshness or writes state.

An installer must serialize updates, read the latest trusted selection again
under its lock and verify the same archive bytes it will safely extract. Use
`verifyMacCandidate` for those bytes. Reopening the archive path after this command
would permit a file swap. After extraction to private staging, run
`verifyPinnedRelease` against the extracted inventory and check startup before
activation. Persist the canonical selection with the verified release using a
recoverable atomic switch. A crash must never silently clear the highest accepted
serial. Keep local recovery to an already verified compatible installation
separate from admitting a new selection.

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
