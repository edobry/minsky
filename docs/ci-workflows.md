# CI workflows

Reference for the repository's GitHub Actions gates.

## Runs on `main`

A push to `main` runs `ci.yml`, `docker-build-smoke.yml`, `bundle-boot-smoke.yml` and
`test-quality.yml` in full. When merges follow each other quickly, one run of each workflow is active
and at most one waits: a newer push replaces the waiting run. A run that has started is never
cancelled.

- **The newest commit is the one that gets tested.** It contains the commits whose runs were replaced.
- **A red run points to a range.** The cause can be any commit since the last run of that workflow
  that finished. To narrow it down, run the failing test on the commits in between.
- **A replaced run is not a failure.** GitHub lists it as `cancelled`. None of its jobs started, so its
  commit has no checks from that workflow. `main-watch.yml` reports only runs that failed or timed out.
- **To check `main` after a merge,** read the newest finished run of the workflow
  (`mcp__minsky__forge_ci_run_list` with `branch: main`), not the checks of the merge commit.

Repeating an old run does not join this queue, so it cannot replace the newest one. GitHub does not
promise the order in which two runs created in the same moment join it. If the older of the two comes
last, the newer commit is tested with the next push.

## Parts of the main suite

`test-unit-part` and `test-forced-tz-part` run the main suite whole or split over several machines.
The matrix of `test-unit-part` in `ci.yml` sets this for both, and the note there gives the measured
reason for the current choice. See
[testing-patterns.md](./testing-patterns.md) §Parallel-sharded test runner.

## Docker image checks

`.github/workflows/docker-build-smoke.yml` runs on every push to `main` and on PRs that change
something the images are built from. It has one job per Dockerfile, and each is a check of its own:

| Check                                               | What it proves                                                                                                                                |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `docker-build-smoke (Dockerfile)`                   | The MCP image and its native variant build, start against an empty database, answer the probes and stop cleanly.                              |
| `docker-build-smoke (services/reviewer/Dockerfile)` | The same for the Reviewer. See [native-service-images.md](./native-service-images.md) §Validation and rollback for the probes of both.        |
| `docker-build-smoke (services/cockpit/Dockerfile)`  | Every step of the Cockpit Dockerfile succeeds, the web build included. The service is not started, so an image that cannot start stays green. |

Compressing and unpacking an image takes longer than most of the builds, and this workflow pushes
none. So the images that are started keep their new layers uncompressed, and the Cockpit build uses
`--output type=cacheonly`, which runs every step and keeps no image. A step that starts the Cockpit
image would have to change that output first.

## Bundle checks

`.github/workflows/bundle-boot-smoke.yml` runs on every PR and every push to `main`. One job,
`bundle-boot-smoke`, installs dependencies and builds the bundle once, then runs each check as a step
with its own name:

| Step                                            | What it checks                                                                                                                                                                                                                                                                                            |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bundle-boot-smoke`                             | The bundle starts and `GET /health` returns 200. A second step starts it through the installed-CLI entry point.                                                                                                                                                                                           |
| `cold-start-hooks`                              | A copy of `dist/`, away from the source, can run `minsky init` and install working hooks.                                                                                                                                                                                                                 |
| `cold-start-cockpit-web`                        | The same kind of copy can serve the cockpit web app.                                                                                                                                                                                                                                                      |
| `rebuild-keeps-serving`                         | A build that runs while Minsky is in use, is killed, or runs twice at once leaves the page, the programs and the migrations complete.                                                                                                                                                                     |
| `cold-start-migrate`                            | `minsky persistence migrate --execute` works from a temp folder outside the repo: the `tasks` table is created and a second dry run reports 0 pending migrations. `scripts/verify-bootstrap-schema.ts` then compares the schema a new installation gets with that of a database that ran every migration. |
| `npm-pack-install-smoke`                        | The package that would be published installs locally and globally, runs, and can migrate an empty database.                                                                                                                                                                                               |
| `tasks list against the migrated test database` | `minsky tasks list` runs against the database `cold-start-migrate` prepared.                                                                                                                                                                                                                              |
| `No cluster tool was called`                    | No step above called `kubectl`, `docker`, `minikube`, `kind`, `helm` or `flux`.                                                                                                                                                                                                                           |

Other users of Minsky have no cluster, but GitHub's runners have these tools installed. So each step
that runs Minsky puts stand-ins for them first on its own `PATH`. A stand-in records the call and
exits 127, and `No cluster tool was called` fails on a record, also when the caller swallowed the
error. A record holds the tool's name, its first argument cut at any `=`, and the working directory.
No later argument is kept, because the log is public and arguments can carry a password. A password
glued to a short flag in the first place (`-pVALUE`) would still be recorded.

The same step fails when a `run` step after the stand-ins lacks the `export PATH` line, so a new step
there needs it. It looks for that exact line, not for its position in the step, and it does not see a
step placed before the stand-ins or one that uses an action instead of a script. The step that starts
Postgres comes before them and keeps the real Docker.

The check does not see a call by absolute path, a call through a library, code that no step runs, or
work the server does after it first answers `/health`.

A failing check does not stop the ones after it. The job fails if any check failed or did not run, and
the job summary lists every result by name. To see which check failed, open the job and look at its
summary or step list.

Two of these names are also job names, and other things depend on them:

- **`bundle-boot-smoke`** — the merge gate refuses a merge unless this job concluded successfully.
  Because the job covers every check above, a failure in any of them blocks the merge. See CLAUDE.md
  §Build & Test for how to reproduce the boot check locally.
- **`cold-start-migrate`** — a required check on `main`. A small second job reports the result of that
  step under this name.

The `cold-start-migrate` check is the regression gate for the bundle-aware migration resolver (see
[persistence-configuration.md](./persistence-configuration.md) §Schema migrations). It proves that the
production binary can find and apply its bundled migrations from an arbitrary working directory. It
also runs `scripts/verify-bootstrap-schema.ts`, which compares the schemas: a new installation must
get what a database that ran every migration holds.
