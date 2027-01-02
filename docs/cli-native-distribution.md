# Native CLI distribution

## Linked source installs

On macOS and Linux with Bun 1.5 or later, a linked `minsky` automatically uses
a verified ahead-of-time (AOT) build for these reads when it is ready.

| Command             | Recognized arguments                                                                                            |
| ------------------- | --------------------------------------------------------------------------------------------------------------- |
| `minsky --version`  | No additional arguments                                                                                         |
| `minsky tasks list` | `--all`, `--all-projects`, `--json`, `--limit`, `--status`, `--kind`, `--tag`, `--filter`, `--since`, `--until` |
| `minsky rules list` | `--json`, `--format`, `--tag`, `--since`, `--until`                                                             |
| `minsky config get` | One positional key path and optional `--json`                                                                   |

Other forms, writes, rule compilation, deployment commands and MCP keep their usual
Bun paths. The MCP shim still runs before any CLI selection. Published JS packages,
Mac releases, CI and the optional `minsky-aot` installation are independent.

### First use and updates

The first eligible call uses the usual Bun launcher. It can still rebuild the JS
bundle. It also requests a background native build without waiting for it.
The helper stages only the read assets, uses a private home, and sends no build
output to the command. It checks the embedded migration digest and version at
the final executable path, warming that path before switching a single file,
`dist-native/linked-cli/current.json`, to the verified build.

Each eligible call checks the linked CLI checkout, independently of the project
where you run it. A different commit, OS, architecture or Bun build invalidates
the selection. Staged edits, working tree changes and untracked files keep Bun
in use. The only exceptions for untracked files are `.claude/launch.json`,
`.codex/config.toml`, `.cursor/permissions.json` and
`evals/pilot/preflight/instance_*.json`. Ignored files stay ignored.

If Git cannot verify the checkout, the executable changed, or a build is busy
or failed, the command can still run under Bun. Once the native command starts,
its exit status and signals are final. The launcher never repeats it.
Concurrent requests share one build. A failed or interrupted request leaves
`dist-native/linked-cli/attempt.json` with its phase and a retry time in Unix
milliseconds. A later eligible call can try again after the 12-minute build
and probe budget. A new revision can start its own build immediately.

### Disk use

The `dist-native/linked-cli` directory keeps the current executable and can also
hold the previous one. Each measured about 163.5 MiB on macOS arm64 with Bun 1.5.0.
Size depends on the checkout, platform and Bun version. Preparation also needs
space for the assets it stages. At the start of a build, the helper removes its
older unselected executables and leftover asset directories. A checkout that
never runs an eligible read does not request a build.

### Check or bypass the selection

From the linked CLI checkout, this prints the path a supported read would use
right now, or `Bun`. The check starts no build.

```sh
bun --no-env-file -e '
  import { linkedCli } from "./scripts/lib/cli-aot-cache";
  const root = process.cwd();
  const head = linkedCli.enabled(root) && linkedCli.revision(root);
  console.log((head && linkedCli.active(root, head)) || "Bun");
'
```

For a single direct source invocation use `bun run src/cli.ts --version`.
For all linked calls, create an empty `dist-native/disable-cli-aot` file in
the CLI checkout. Remove that file to resume automatic selection. A build
already in progress rechecks the marker before switching.

## Standalone executable

Build the optional native CLI from a source checkout with Bun 1.5.0 or newer.
For the JavaScript services used by the tray, see [Mac service builds](mac-service-builds.md).

```sh
bun run build:aot --verify
```

The default executable is `dist-native/minsky-aot`. You can copy or rename it on its own.
Bun embeds the runtime files with `--asset` from a filtered directory that the build removes
before verification. A successful `--verify` also writes `dist-native/minsky-aot.verified-sha256`
for the installer. Only the installer needs this receipt. Rebuilding without verification
removes the previous build's receipt. The build leaves older `.assets` directories alone.

Release archives contain two executables. Use `runtime-minsky-<platform>` for the embedded
runtime and `minsky-<platform>` for commands that load project TypeScript.

The embedded files are the runtime files used by production commands:

- Postgres migration SQL, its journal, and fresh-database bootstrap SQL and metadata
  (migration-authoring snapshots are omitted).
- Shipped rule corpus copied by project initialization.
- Shipped skill corpus copied by project initialization: for each skill the shipped
  rules name, its `SKILL.md` and the markdown files in its `references/` folder.
- Baseline hook sources provisioned by initialization.
- Built Cockpit web app.

The `mcp shim` invocation is handled by the native entry before loading the full CLI.
The JS package launcher keeps its existing independent shim bundle.

## Runtime prerequisites

Run the native executable on the OS and architecture where it was built.
Commands that invoke separate tools still need those tools on PATH. Provisioned hooks
use their existing Bun shebang, so running them requires Bun installed separately.
MCP client configuration generated by setup can refer to the `minsky` command on PATH.
Install or name the executable accordingly, or point the client at the desired executable.

Use exported environment variables or the Minsky config file for runtime configuration.
The native compiler disables environment inlining, and Bun's AOT executable does not
autoload `.env` or `bunfig.toml`. The embedded files contain only the listed
runtime asset groups. The explicit migration, rule corpus, skill corpus
(`MINSKY_SKILL_CORPUS_DIR`) and hook source directory overrides retain their established
precedence where supported: a set override wins over the embedded files, and one that
names a missing directory is an error.

Cockpit `--dev` requires a JS source checkout and Vite; run the JS CLI for development,
or omit `--dev` to serve the production frontend. Checkout-specific commands that launch
repository scripts (such as the operations conductor's maintenance scripts) still require
a source installation. A native distribution provides no general source-code tree.

Native source freshness reports the build commit only when built from a clean checkout.
There is no checkout HEAD to compare after relocation, so freshness remains indeterminate.

## Project TypeScript

Use the JS CLI under Bun from a trusted project to compile `.minsky/rules/<name>/rule.ts`
or load `services/<name>/deploy.config.ts`. The installed JS package supports both without
a Minsky source checkout. These files execute code. The native CLI refuses them before
writing the affected rule output or contacting a deployment provider. Flat `.mdc` rules
do not need a TypeScript import.

On Bun 1.5.0, the relocated executable and installed JS CLI both reported the same
type mismatch for an array mapping and accepted a valid Promise expression in
`context generate --components error-context`. This checks standard library use,
not TypeScript plugins or localized diagnostics. Express view-engine loading also
remains untested. MCP health and static Cockpit serving do not exercise a view engine.

## Verify

`--verify` copies only the executable to a temporary installation, uses an
isolated home and unrelated working directory, and checks version, help, MCP health and
shim initialization. It initializes a disposable project to verify byte-identical rule and
hook files. In the same project it compares every installed skill file, reference files
included, with this checkout's compiled skill minus the generated-file banner: a missing
file, an empty one and one with other content each fail the build. It checks the HTML,
JavaScript and a font served by Cockpit. It also checks
that unknown assets return HTTP 404 and that the native CLI rejects dev mode. A second
build deliberately omits the embedded files to exercise missing-file diagnostics.

For a read-only migration-plan check, set `MINSKY_NATIVE_VERIFY_POSTGRES_URL` to a
disposable local Postgres database before running the build with `--verify`. The probe
reads the migration journal and SQL and does not apply migrations. With the variable
unset, the build reports that this database-dependent probe was skipped.

To also test fresh-database bootstrap, set `MINSKY_NATIVE_VERIFY_FRESH_POSTGRES_URL` to an
empty disposable loopback Postgres database with pgvector available. This separate opt-in
runs `persistence migrate --execute`, verifies the `tasks` table exists, and checks that
no migrations remain pending. Use a new scratch database for each run.

The skill comparison runs only in this build. A pull request that touches a path in the list
of `.github/workflows/docker-build-smoke.yml` does compile the native executable, for the
server image. That list holds the scripts the asset staging imports and the sources it reads or generates
from, so staging that cannot run fails there. It does not install the skills and compare them. The comparison runs
on a pull request only when it changes `.github/workflows/release.yml`; otherwise its first
run after a change is the release build of a `v*` tag, which fails before it publishes. After
a change to the skill corpus, the shipped skill list or the asset staging, run
`bun run build:aot --verify` locally.

The server image is built from a narrowed copy of the repository:
`docker/aot.Dockerfile.dockerignore` admits paths one by one. A new script the build imports,
or a new folder the staging reads, must be added there and to the path list of
`docker-build-smoke.yml`. `tests/architecture/native-image-context.test.ts` fails when one is
missing.

Generated folders are the exception: `.claude/hooks` and `.claude/skills` are not admitted, and
the same test fails when they are. The staging generates them inside the build, so what is
admitted is their sources: `.minsky/skills/**`, and of `.minsky/hooks/` only the files the
staging embeds (`BASELINE_INSTALL_FILES`), each by name. A hook added to that list must be
added to the ignore file. The other hook sources stay out because the server's own source
reaches them: `src/domain/calibration/swept-entries.ts` imports
`scripts/lib/calibration-log-declarations.ts`, which imports the hook registry and the guard
canaries, and the native compile type-checks every hook source it finds there. In the image
those imports find nothing, so the build only warns (`Could not resolve`), and that
executable's calibration review falls back to its static list of logs.

An executable built without its embedded files reports the missing path. Rebuild it from source.
The native asset resolvers do not search for a checkout in the current working directory.
