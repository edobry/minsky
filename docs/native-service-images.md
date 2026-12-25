# Native MCP and Reviewer images

The standard [MCP](../Dockerfile) and [Reviewer](../services/reviewer/Dockerfile)
builds run JavaScript under Bun. To build a native image locally, choose a target in
[the separate Dockerfile](../docker/aot.Dockerfile) and use the repository root as
the BuildKit context. Both targets use the same digest-pinned Bun 1.5.0 slim base
as the default images. Bun's ahead-of-time compiler is experimental.

```sh
docker build -f docker/aot.Dockerfile --target mcp-native -t minsky-mcp:native .
docker build -f docker/aot.Dockerfile --target reviewer-native -t minsky-reviewer:native .
```

For a clean checkout, add `--build-arg BUILD_COMMIT="$(git rev-parse HEAD)"` to the
MCP build to record that revision in the executable. Omit it for a modified tree.
Build on the target architecture. Both images retain Bun for subprocesses and
probes. Neither needs the build tree, installed dependencies or a JS image layer.
The compiler runs with `--compile --aot --env=disable` and keeps source locations
in the executable. Supply configuration and credentials at runtime.

## Running the services

Both images use `PORT` (default 3000). Let the default command run so the service
receives SIGTERM as PID 1. A JS-specific command override must be removed or
translated before using the native image.

- MCP runs `/app/minsky-aot mcp start --http --host 0.0.0.0 --port "$PORT" --require-auth`.
  Configure `MINSKY_MCP_AUTH_TOKEN` and the existing Postgres settings. Check
  `/health` for `ready: true` before sending work. The binary embeds
  its migrations, hooks, rules and Cockpit frontend. The image still supplies the
  standard Minsky configuration file.
  Use `/app/minsky-aot persistence migrate --dry-run` to inspect pending changes.
  The explicit apply command is `/app/minsky-aot persistence migrate --execute`.
  [Native CLI limitations](cli-native-distribution.md) also apply to tool calls
  that need project code, checkout scripts or external programs.
- Reviewer runs `/app/reviewer` with the [usual service settings](../services/reviewer/DEPLOY.md).
  It embeds its migration journal and SQL. Postgres' parser, which the migration rule
  reads them with, is the file `/app/storage/libpg-query.wasm` beside it. Unset `MINSKY_REVIEWER_MIGRATIONS` to apply
  at startup, or set it to `verify` after migrating out of band. Use `/ready` for
  traffic admission. The Claude provider's file helper runs separately under Bun
  via `/app/reviewer-bun`. The image does not install a Claude CLI or supply logins.

## Validation and rollback

[Docker Build Smoke](../.github/workflows/docker-build-smoke.yml) builds for Linux
amd64 on GitHub-hosted runners. Each service gets an internal network, disposable
credentials and a fresh pgvector database. MCP bootstraps it with the native CLI.
The Reviewer job bootstraps the shared schema, applies Reviewer migrations
with native code and switches to read-only ledger verification for comparison.
It sends a signed merge and checks that Reviewer marks the seeded task done and
the workspace merged before removing its row. The image build also compiles
the provider's file-helper configuration with the server flags and runs that
command without credentials.

The probes run JS, native, then JS again against the same database.
They require authenticated tool use or signed webhook handling
and a clean exit after SIGTERM. Every start must exit zero through
`docker stop`, with no signal sent to a child process. The default JS MCP
command is an explicit shell that runs `exec bun`, so Bun replaces the shell as
PID 1 and receives SIGTERM directly. The JS MCP check allows ten seconds before
Docker forces a kill, and a forced kill (exit 137) fails the check. Native MCP
and Reviewer keep a 300-second allowance for Reviewer's drain budget. Keep the
`exec` when changing the JS command, or Docker's stop signal stops at the shell.

Read `bytes` as Docker's local image size. The workflow leaves the layers it builds
uncompressed, so this is larger than the size of a pushed image. Read `ready_ms` as elapsed time from
`docker start` to receipt of the first successful readiness signal. The Linux
runner samples its uptime at both points (10 ms resolution), so this includes
process, probe launch and signal delivery overhead. These single starts check
functionality.
They do not measure sustained throughput, interrupted in-flight work or live
provider behavior. The [Linux ARM64 validation](native-arm64-validation.md) covers both standalone targets
on Docker Desktop, including process memory and three JS rollback runs per service.

To return to JS, drain the native process and start the matching JS image with
its original command and runtime settings. Recheck readiness and authentication.
The switch leaves database state intact. It assumes both images support the
installed schema. Neither target changes release or deployment selection.
