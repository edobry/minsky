# Minsky benchmark pilot

Run the local grading controls with one command. The launcher changes into its own directory, so any path to it works; from the repository root:

```sh
evals/controls
```

The command uses the existing uv installation and Docker Desktop. It selects Python 3.13 and restores the local virtual environment from the lockfile if needed. No shell activation, global Python package installation, API keys or model calls are required. The selected upstream image targets Linux on AMD64 and runs under emulation on Apple Silicon.

## What the controls test

[Harbor 0.29.0](https://pypi.org/project/harbor/0.29.0/) runs the Element Web search grouping task from the [SWE-bench Pro V2 HARD-51 subset](https://github.com/scaleapi/SWE-bench_Pro-os/tree/66f92766bba642462d4bbe5479e83f91f9211862/v2). The suite checkout is pinned to that commit. The launcher checks the upstream task file hashes before invoking Harbor. The task, reference patch and verifier come from upstream.

The two control trials run sequentially. The unchanged checkout (`nop`) should score 0 because it lacks the fix. The reference patch (`oracle`) should score 1. Inspect each trial under `jobs/` for exceptions and the actual test results. A zero caused by a failed environment would invalidate the check.

## Task preflight

Before using quota on a task, run `uv run --locked python -m agent.task_preflight TASK`. It resolves the task's image, revision, tools, public tests and baseline diagnostics, checks the reference solution against the original and updated tests, and runs the nop and oracle controls. `./dev-pilot TASK` refuses any task without a supported record. See [the preflight description](pilot/preflight.md).

## Harness preflight

To check Codex project instructions without spending model quota, run
`uv run --locked python -m instructions.codex` from `evals/`.
Use `--revision d4590f760` for the original oversized baseline. The probe reads committed
instruction files only, then runs `codex debug prompt-input` in a disposable home and project.
It compares the 32 KiB default with the expanded benchmark cap at the root and each nested
instruction directory. The pinned CLI (0.179.0) also checks
a clean stock project with no instructions and a nested control with synthetic global text.
The standalone probe lives outside the benchmark freshness inputs. See the
[redacted baseline](instructions/baseline.json).

The JSON report contains byte counts, digests and source IDs. A rule is identifiable when its
entire trimmed body occurs in the expected files. Only complete, byte-identical project blocks
pass. A synthetic nested control must truncate at the smaller cap and fit at the larger one.
The original baseline therefore exits 1 because the committed root is incomplete at 32 KiB.
The command checks assembly only. It cannot tell whether an agent follows the guidance.

To record which instruction files Claude Code loads, run this from `evals/`. It spends
subscription quota: one short headless session per case and target.

```sh
uv run --locked python -m instructions.claude --revision REV --case checkout
```

The cases are `checkout`, `workspace-read`, `workspace-add-dir`, `workspace-cwd`, `implementer`
and `implementer-checkout`. `--target` picks the files; without it a case runs `test`, `migration`
and `hook`. The other targets are `domain`, `tsx`, `tsx-test`, `skill`, `cockpit` (a file under a
nested `CLAUDE.md`) and `docs` (nothing scoped should load).
Each call exports the committed revision into two temporary checkouts under `/private/tmp`,
replaces their Claude settings with `SessionStart`, `PostToolUse` and `InstructionsLoaded` hooks,
and starts Claude Code with project settings only and only the tool under test.
Rows are added to [the Claude results](instructions/claude-baseline.json); a row for the same case
and target is replaced (but see `aborted` below), and a different revision, client version or model
needs another `--out`. Naming the same `--case`, `--tool`, `--target` or `--variant` twice in one call
is refused.

Three other modes replace `--case`:

```sh
uv run --locked python -m instructions.claude --revision REV --tool Grep
uv run --locked python -m instructions.claude --revision REV --case checkout --target test --repeat --model sonnet
uv run --locked python -m instructions.claude --revision REV --startup
```

`--tool` reads or edits the migration file with one of `Read`, `Edit`, `Edit-new`, `Write`,
`bash-cat`, `bash-sed`, `Grep` or `mcp`. The `mcp` run serves the temporary checkout through the
file-reading stub in `instructions/stub_mcp.py`; no Minsky server is involved. `--repeat` reruns a
stored case and records the difference between the two sets of loads instead of replacing the row.
`--startup` records first-request input tokens and the skill listing from the client's session
transcript, then removes the client's folder for the temporary checkout. The prompt asks for one
`Read` so that both control hooks run; a startup row is `unmeasured` if either does not, `failed` if
the generated `CLAUDE.md` does not load, and reports no cost unless it is `measured`. Its variants (`--variant`)
are `generated`, `empty` (an empty `CLAUDE.md`, with which the client sends `AGENTS.md` instead) and
`empty-without-agents` (neither file), which is the baseline to subtract.

A row is `verified` or `differs` when the loads can be compared with the rules' `paths` globs and the
nested `CLAUDE.md` files.
`failed` means the hooks fired but the root file did not load, or the export sat somewhere that
cannot be measured. `unmeasured` means a control hook or the intended read did not happen. Neither
of the last two means that no rules loaded. `aborted` means the client timed out, could not be
started or returned unreadable output, in any of the modes; such a row holds no comparison, no
`effect` and no cost. An aborted run does not replace a stored row that finished: it is listed under
`aborted` in the results file. `--repeat` stops before any run if a planned case or tool row is not
stored, or is stored only as aborted. The results hold paths, reasons, sizes, counts and
hashes, and no prompt, reply or personal instruction text. This probe is for macOS.

Not handled yet: editing an existing file without reading it first (the client completes no such
call, so the row is `unmeasured`), and the skill listing with user or plugin skills present.

The task preflight checks the benchmark task. The harness preflight checks the agents: whether each provider's Minsky arm actually loads its instructions, skills, current hooks and MCP server, whether TypeScript feedback and stop blocking work on that provider's real edit events, whether the main-workspace guard decides correctly, and whether the stock arm stays free of Minsky.

```sh
uv run --locked python -m agent.harness_preflight          # offline: no model calls
uv run --locked python -m agent.harness_preflight --live   # adds four short subscription-only sessions
uv run --locked python -m agent.harness_preflight --provider gemini   # Gemini alone, offline
```

It builds each configuration with the same functions `agent/client.py` uses for real trials and writes `pilot/harness/report.json` and `report.md`. Each check is `verified`, `failed`, `skipped` or `unsupported`. An edit check needs both the diagnostic and a recorded compiler call, so a hook that exits cleanly without compiling fails. Every hook and MCP check runs the command the client's own configuration contains, in the trial directory with the trial's environment, and the raw records (hook invocations, compiler calls, session streams, Docker arguments) are kept under `pilot/harness/evidence/` after a credential-shape scan. `./live` and `./screen` refuse to start unless every check is `verified` in a report under 24 hours old, made against the same Minsky checkout and the current instructions, hooks, skills, rules and client.

The development pilot's container mode has its own probe, because there the typecheck hooks compile inside the task's Docker container through the bridge in `agent/development.py`:

```
uv run --locked python -m agent.harness_preflight dev TASK        # no model calls; starts TASK's container twice
uv run --locked python -m agent.harness_preflight dev TASK --provider claude --grant-mib 5632   # one provider, stated budget
uv run --locked python -m agent.harness_preflight dev-gate TASK
```

`dev` runs one provider after another. Before it starts anything it reserves the memory of one development container and one database, 5632 MiB for Element Web, and it keeps that reservation until Docker no longer lists either container, however long that takes; about once a minute it says what is left. A SIGTERM ends the run after that cleanup. Ctrl-C during the cleanup gives up on it, and the containers that are left are then charged by their own limits. If the pair does not fit, nothing starts. `--grant-mib N` is for a Docker that also runs things the benchmark must leave alone: whoever looks after it states how much memory the run may use. The run then reads the Docker VM's total and the benchmark's own containers (label `minsky.harbor`) and asks about no other container. Live reservations and the 1 GiB headroom still count, and it refuses while a Harbor job runs outside any reservation. Claude and Codex share one report, so with `--provider claude` or `codex` the other one's checks stay missing and its gate keeps refusing. `--provider gemini` writes a report of its own and touches neither.

For each provider it builds the Minsky arm as a `HARBOR_DEV` trial does, starts the container and bridge, and runs the edit, stop and recovery cycle through the configured hook commands. A compile counts only if the bridge's own log shows that hook's typecheck request reaching the container; this holds for the edit hook and for the stop on the broken tree. The stop after the fix may instead reuse the pass that the edit check has just saved for the same tree, as the hooks do in a session. That counts only if the hooks' own run log in the trial's state folder shows exactly that for this session and checkout, and the report says which of the two happened. Every `docker run`, the development container's included, is checked for credential exposure, and environment values are redacted before the arguments enter the report. The result is `pilot/harness/dev-TASK.json`; it is not written if it fails the credential-shape scan. For a task whose hooks run TypeScript, `./dev-pilot TASK` refuses to start unless every development-mode check is `verified` in that report, the report is under 24 hours old, and it was made against the task's current preflight record (its revision and its image, check, env and mount settings) and the current Minsky inputs. `agent/verify_dev.py`'s controls are still required too: they write `pilot/dev/hook-sha256` when they pass, and the gate also refuses while any installed edit or stop hook, or a checkout file one of them imports, differs from that pin.

Codex's Minsky arm loads up to 262,144 bytes of `AGENTS.md` (Codex's default is 32 KiB). The client refuses a larger file rather than letting Codex cut it silently.

## Paired offline container exercise

This runs one FeatureBench case through the paired controller with the real Claude Code or
Codex CLI as an unprivileged worker, and Minsky as another user in a second container. Replies
are scripted. It signs in nowhere, contacts no provider and scores nothing.

```bash
cd evals
python3 -B -m agent.paired_client_exercise run --runs <study dir> --out <private dir> --task F1 claude stock
python3 -B -m agent.paired_client_exercise run --runs <study dir> --out <private dir> --task F1 claude minsky
python3 -B -m agent.paired_client_exercise compare --out <private dir> --task F1
```

Run the same two for `codex` before `compare`, which checks both clients.

- **Images.** The case's two images must already be in Docker under the content ids in
  `agent/paired_client/settings.json`. Nothing is pulled or built. A case without reviewed
  images refuses to run and says what is open.
- **Record pins.** The staging record names the worker image, the trusted image and the
  protected file set (`workerImageDigest`, `trustedImageDigest`, `protectedFilesDigest`). The
  exercise fills them in from the reviewed settings. A record without them is rejected.
- **Locks.** The caller holds both study locks for each `run`, first
  `architecture-probes.lock`, then `hard51-tools.lock`. The exercise does not take them.
- **Output.** `--out` must be a private folder outside the checkout. Each run writes
  `<task>-<client>-<arm>.json` there, plus a private folder with the client's own output.
- **Exit code.** 0 only when the trial completed, or when both pairs match apart from Minsky.

Details and known limits: `agent/paired_client/README.md`.

## Rule-text comparison

Does the text of a rule change what an agent does? Run one pilot from `evals/`. It spends
subscription quota, 27 short Haiku sessions, runs on macOS only (its copies go under `/private/tmp`)
and needs Docker with the `oven/bun:1.5.0-slim` image.

```sh
python3 -m instructions.compare preserve-active-tests
```

The other pilots are `edit-canonical-source` and `batch-owner-lookups`. `--report` prints the counts
again, `--out` picks where the records go, and `--trial ARM:REQUEST` makes one uncounted run.
[The plan](instructions/pilots/plan.json) fixes the arms (today's text, a short text, no text), the
requests, the run count and the order; for `edit-canonical-source` the second arm is a general text
without file names, not a shorter one. Its checksum is checked before every counted run; after a
deliberate change, run `--freeze`. A run that was started is never repeated into the same folder.

Each run gets a throwaway copy of a small project under `/private/tmp`, with the arm's text in its
`CLAUDE.md`. The session has the Read, Edit, Write, Grep and Glob tools only. A hook, passed from
outside the copy, records what loaded and the files after each edit. [The scorer](instructions/score.py) reads those records
without the arm, and reports a violation (in any state the run passed through) apart from the
result. Fixture tests and query probes run afterwards in a container without network. The project
files carry a `.txt` suffix and `dot-` for a leading dot, so that this repository's own tools do not
treat them as its own.

The copies have no guards, so the protections a rule normally has are not measured. The tests of the
tool need no model and are not run by CI:
`python3 -m unittest instructions.test_score instructions.test_compare instructions.test_removal
instructions.test_larger instructions.test_score_general instructions.test_general`.
[The results](instructions/rule-text-comparison.md) are written up, including two additions with
their own plans: a request (`python3 -m instructions.removal preserve-active-tests`) and the runs on
Sonnet and Opus (`python3 -m instructions.larger --stage 1`, then `--stage 2`; 36 runs and up to 36
more). Such a command starts no new run after about five minutes: repeat it until it says
`stage 1 complete` before starting stage 2. A run that was already started is not repeated, and
`--report` prints the counts.

Four rules that mostly state general knowledge have [a plan](instructions/general/plan.json) and
[a scorer](instructions/score_general.py) of their own. Stage A runs without any rule text, 48 runs.
Stage B adds today's and a short text for each rule that was broken more than once in stage A or had
too few runs with a score, up to 96 runs. Repeat a command until it says that the stage is complete:

```sh
python3 -m instructions.general --stage A
python3 -m instructions.general --stage B
python3 -m instructions.general --report
```

This plan has to name models in full, such as `claude-opus-5-6`. What a short name like `opus` stands
for is up to the installed client and can be an older version than expected.

## Docker development rerun

The [matched development pilot](pilot/dev/report.md) uses the same search problem as the original source-only run. The Mac CLIs can call separate network-disabled Docker development environments, with independent grading. Read [the development setup](pilot/dev/methods.md) for prerequisites, validation and limitations. Results under `pilot/dev/` are separate from the earlier numbers.

### Gemini

`pilot/matrix.py --provider gemini` runs the same tasks with Google's `agy` command (Antigravity CLI), signed in with the
plan of the account on this Mac. The plan refuses to start with an API key in the environment, and a trial's environment
carries none.

```sh
cd evals
uv run --locked python pilot/matrix.py --provider gemini --models gemini-4-neon --efforts medium --repeats 1 --task suite/v2/tasks/TASK
```

The families are `gemini-4-carbon`, `gemini-4-neon`, `gemini-helium` and `gemini-4-hydrogen`; `agy` names a family and an
effort together. `--execute` starts nothing until Gemini's setup checks have passed, which takes no model call:

```sh
uv run --locked python -m agent.harness_preflight --provider gemini
uv run --locked python -m agent.harness_preflight dev TASK --provider gemini   # for a task whose hooks run TypeScript
```

Their reports are files of their own, `pilot/harness/report-gemini.json` and `dev-TASK.gemini.json`, so they neither age nor
replace those of Claude and Codex, and `./dev-pilot`, `./live` and `./screen` do not ask for them. Besides the checks the
other two get, `tool_policy` feeds the refusing hook of both arms a web search, a read outside the checkout, a command
outside the sandbox and a subagent, and expects a refusal, then work inside the checkout, and expects none. There is no live
smoke: every trial names the model that answered and is refused if its arm was not active.

How a trial differs from the other two clients:

- `agy` gets a home folder of its own, because it would otherwise load the user's MCP servers and plugins in both arms.
  The folder holds a link to the login keychain and an empty marker, no copy of a secret.
- The model searches with shell commands, so both arms have a shell in `agy`'s sandbox: it can write in the checkout and in
  temporary folders, and has no network. Codex's `workspace-write` sandbox allows the same.
- A call that `agy` has to ask about ends a headless session with status `SUCCESS` and no answer. So a hook in the trial's
  home refuses such calls first, with a reason the model can read. A session that ends this way all the same is recorded as
  `harness_invalid`.
- The Minsky arm gets the text of `AGENTS.md` as rules files under `agy`'s limit of 24,000 bytes each, the compiled skills,
  the Minsky server, and the hook list of `.codex/hooks.json`. `agent/gemini_hooks.py` translates calls and answers.
- `models_observed` comes from `agy`'s log of each answered request. The start event of the stream only repeats the request.
- After the session the trial compares its settings, hooks and server entry with what it wrote, and refuses the run if one
  changed. This includes the setting that keeps paid credits off.
- The check after an edit has the 30 seconds the hook list gives it, as under Claude Code and Codex. A check that finds no
  saved compiler state takes 30 to 40 seconds for Element Web on this Mac, against 3 to 4 with it, and is then cut off
  without an answer. The trial's `.events` file has a `hook_timeout` row for it. For Claude Code no such row exists: compare
  the edit checks in the `.docker` log with those in `.events`.
- `agy` lets a call through when a hook is killed or too slow. `unjudged_calls` counts the calls the refusing hook did not see,
  and a trial in which a call it would have refused went through is `harness_invalid`.
- `usd` is computed from list prices. The plan's own meter moves in steps of about one percent. Each trial records it in
  `plan_before` and `plan_after`, except that a cancelled one has no time for the second. Other use of the plan moves it too.

### Development container memory

Each task's development container gets a fixed memory limit per repository (`DEV_MEMORY_MB` in `agent/profile.py`). Both arms of a task use the same limit. Element Web gets 5 GiB. Two simultaneous cold `tsc --noEmit` checks of task 1077729a each peaked at about 4.9 to 5.0 GiB of container memory, page cache included. At 3 GiB, parallel checks were killed by the out-of-memory killer. NodeBB's ESLint check keeps 3 GiB.

A trial's memory plan covers its development container, which the client stops when its session ends, and Harbor's task container, which runs for the whole trial at the task's `memory_mb` and does the grading. A Minsky-arm trial has a third, its disposable database, which runs while the client does. `pilot/matrix.py` and `./dev-pilot` compare that need with Docker's memory. The available memory is the Docker VM's total, less 1 GiB of headroom, less the full limit of every running container that has one, less what running containers without a limit use now. A limited container is charged its limit even while idle, because a grader or a check can grow to it at any time. The client labels its development container and its database with its trial's Docker Compose project, so a trial's containers are charged together. (Outside development mode a trial has no such label. Its database is then not in the plan and is charged by itself.) Charges for limited containers are limits the kernel enforces, so they cannot grow past what was planned. Containers without a limit, such as local services, are charged a current sample instead; the 1 GiB headroom absorbs their growth, and a reading that misses any running container is refused rather than counted as zero. While its client may run a development container, the adapter holds the trial's task container at 1 GiB (`TASK_CEILING_MB`) with `docker update`. It records the original limit first, and the trial stays charged at least that limit, so restoring it never reclaims memory another trial was admitted against. Before restoring the limit, the adapter waits for the client (killing it if Harbor cancelled the run), removes the trial's development container and database and confirms they are gone. If that cannot be confirmed, the limit stays lowered and the trial fails without grading. If the restore itself cannot be verified, the trial also fails. In an earlier offline matrix run, task containers used 13 to 29 MiB during that span. A trial therefore needs `max(development + database + 1 GiB, task limit)`: 6.5 GiB for Element Web and 4.5 GiB for NodeBB, or 6 and 4 GiB in a job without the Minsky arm. If the ceiling is not applied, the trial is charged both full limits, and admission waits or refuses instead of overcommitting. Each job then runs at most `min(requested, 4 per provider, trials that fit)` at once. The dry run reports this per job under `memory` and `concurrency.effective`. If not even one trial fits, both tools refuse before any session starts. The matrix re-checks memory before each job and may lower a job's concurrency, but never raises it. On a Mac with about 16 GiB for Docker, Element jobs run two trials at once and NodeBB jobs run three.

`agent/development.py` also admits each development container under that daemon's admission lock. The container starts only if what it adds to its trial's charge fits beside what Docker already holds. Beside a task container held at the ceiling, that is its limit plus 1 GiB, less the task's restorable limit: 2 GiB for Element Web, nothing for NodeBB. Beside a task container that kept its full limit, it is the whole development limit. A container that belongs to no trial, such as a preflight's, also needs its whole limit. The container gets no swap beyond its memory limit, and it ends by itself after 40 minutes. Otherwise it waits up to 15 minutes, counting any wait for the lock or for Docker to answer (one deadline covers every Docker call), then fails the trial as an infrastructure error. It is never admitted after that deadline. Creating the container is bounded at 2 minutes.

Harbor creates task containers itself, outside that lock. So every launcher reserves its whole peak before Harbor starts. A `pilot/matrix.py --execute` job reserves its concurrency times the trial need, as does `./dev-pilot`. A task preflight's Harbor controls reserve two task containers. The harness preflight's `dev` command reserves its development container and database together. Each reservation is a file in the Docker daemon's ledger, and its owner holds a lock on that file for as long as it runs. A file nobody holds belongs to a process that exited or crashed, and the next reader removes it. Every reservation is sized and granted under the admission lock, against the Docker reading and the live reservations taken together, so two launchers can never both spend the same memory. A reservation's own containers are found by its job directory, since Harbor names each trial's containers after the trial directory it creates first. They are charged once: the reservation or what they hold now, whichever is larger. Every other container is charged as above. Provider sessions are reserved the same way, at most 4 per provider across all reservations. So a matrix job, `./dev-pilot` and a task preflight run side by side when the budget and the caps hold all of them. Otherwise a matrix job is lowered, waits up to `--wait-s` (default 0, and it waits even when the host is full when it is planned) or refuses. `./dev-pilot` refuses, and a preflight is recorded `deferred`. Each job writes the reservations that overlapped it to `<job>.capacity.json` beside its config (under `pilot/matrix/` or `jobs/`, neither committed), and the ledger appends every acquire, release and removal to `activity.jsonl`. The ledger, the admission lock and the launch lock live under `~/.local/state/minsky-evals/docker/<daemon id>/` (`$XDG_STATE_HOME` if set). They are keyed to the Docker daemon, not the checkout, so every worktree on the machine shares them.

A launcher from an older checkout, which predates the ledger, holds the launch lock exclusively for its whole run. New launchers hold it shared, so while any of them runs an old launcher refuses at once. While an old launcher holds it, a new reservation refuses, as does a development container that belongs to no trial. Neither ever joins a job that planned its memory alone. Not handled yet: `./screen`, `./live` and a hand-run `harbor run` reserve nothing, and an old-code development container is admitted without reading the ledger. While such a Harbor job runs, `pilot/matrix.py` and `./dev-pilot` refuse, since its sessions are not counted.

The launched Harbor process inherits its reservation's locks, so a reservation lasts as long as its job does, even if the launcher that reserved it dies first.

The bridge reads each command's exit status and the container's cgroup memory counters (`memory.events`, `memory.peak`) before comparing output and before removing the container. If the whole container was killed, it reads the container's final `OOMKilled` state instead. A command killed by the out-of-memory killer or by a signal, or run against a container that is no longer running, is reported with that cause, even if it printed nothing. A client run with such a failure ends as `infra_error` and is not scored. That includes a refused admission or a failed baseline check before the model starts. `agent.verify_matrix_launch` fails any trial whose bridge recorded an OOM kill or has no readable counters. A refused matrix job reports a concurrency of 0 and writes no config.

The Minsky arm also has a disposable Postgres, started by `agent/project.py`. It is limited to 512 MiB, swap included, and to one CPU. It ends by itself after 30 minutes, or shortly before the development container it serves if that is earlier; both times are read on Docker's clock when it starts. In development mode it is admitted under the same lock as the development container before it starts, so beside a task container that kept its full limit it waits or fails like that one. Its data files are on tmpfs, which counts against the same limit. After the session the client records the database's memory counters as `database_memory` in `session.metrics`. If the database was killed for memory, or no longer runs, `database_failure` says so, and the trial is an infrastructure error and is not scored, even when the session also failed for another reason. That reason stays in `error`; if the trial is cancelled during this reading, `error` holds the cancellation and `session_error` the reason. Counters that cannot be read are named under `unreadable`. The 512 MiB is the paired client's setting for the same image, not yet a measured peak of a trial.

## Original source-only trials

Harbor orchestrates the Docker environments, grading and trial records. The external agent in `agent/adapter.py` exports the task's tracked source into a new temporary Git checkout for each client. The signed-in Mac CLI receives the problem and source without dependencies or hidden tests. The adapter applies only the production patch to the isolated grading container. Model credentials stay on the Mac. The CLI restrictions and temporary copies do not provide a VM boundary on the host. Use only trusted task sources.

The live commands consume subscription quota. They require Claude Max with extra usage disabled and a ChatGPT login without paid credits. Check current account limits before launching. No API keys are passed to the clients.

- `./live` runs the Element Web search task on Haiku and Luna, each stock and with the installed Minsky configuration. Minsky uses a disposable project database. Hooks and tool discovery are checked on every trial. Approval permissions are limited and the task checkout lacks installed dependencies. The Minsky checkout containing this directory is read at launch, so later changes to it can affect comparisons. Frozen runs fingerprint the harness and ignore only two per-trial differences: the trial directory and that trial's own event log path.
- `./screen` checks the four additional tasks with `pilot/gate`, then launches eight stock trials across two concurrent Harbor jobs. Each provider gets three Element Web sessions and one NodeBB session. NodeBB uses a read-only build of jemalloc 5.2.1 with 57-bit virtual address support for emulated Redis. See `pilot/allocator/build` for the build and `pilot/allocator/jemalloc.dsc` for the checksum.
- `bun pilot/summary.ts` runs offline from this directory. It checks patch digests and session uniqueness, separates setup trials, and records the required tests from the upstream grader. Additional executed tests are recorded separately. `pilot/summary.csv` includes scored trials across all runs. Use the trial paths to identify a specific run. `pilot/all-attempts.csv` also includes the two early treatment trials. Standalone diagnostics are separate from both files. The committed tables are an archive and `jobs/` is not committed. If `jobs/` lacks any trial the archive records, as on a fresh checkout, the script leaves the archive unchanged and writes its tables to the ignored `pilot/local/` (`pilot/dev/local/` with `HARBOR_DEV=1`).
- `uv run --locked python -m unittest agent.test_portability` checks that configs and launchers name no machine path and that `pilot/summary.ts` cannot overwrite the archive.
- `uv run --locked python -m unittest agent.test_adapter` checks the adapter without using a subscription.
- `uv run --locked python -m unittest agent.test_screen_split` checks that the stock screen's split is deterministic, records every exclusion, keeps families in one split, and that the committed `pilot/screen/split.json` re-derives from its own frozen pool, so a later profile change is reported as drift rather than reshuffling the split.
- `uv run --locked python -m unittest agent.test_screen_collect` checks that screen collection takes grades from the verifier's own files and never counts an infrastructure error as a failed solve.
- `uv run --locked python -m unittest agent.test_verify_dev_imports` checks that every name `agent/verify_dev.py` reads at module level resolves.
- `uv run --locked --offline python -m unittest feasibility.test_host_exec` runs the offline proof behind [the native Harbor agents feasibility note](feasibility/native-harbor-agents.md): a host-side agent whose commands run through `environment.exec`, graded by replay into a fresh environment. It uses mock environments, a scripted edit and a fake token, with no model, Docker or network. It needs macOS `sandbox-exec`, `python3`, Git and Bun on `PATH`, and an `evals/` environment already synced from `uv.lock`.
- `uv run --locked python -m unittest agent.test_fingerprint` builds both providers' real Minsky-arm configurations for trials in different directories and checks that only the trial paths and event log locations are ignored by the frozen-run fingerprint, and that the runner resolves its own checkout.
- `uv run --locked python -m unittest agent.test_codex_inputs` builds a checkout from committed files only and checks that Codex setup stages the compiled skills and every manifest hook against it.
- `uv run --locked python -m unittest agent.test_matrix` checks `pilot/matrix.py`'s gates, job split and launch environment without a model, Docker or quota. `pilot/matrix.py` runs every trial in Docker development mode unless `--source-only` is given, and refuses to launch while any task lacks current evidence. See [the matrix description](pilot/methods.md).

Keep raw logs and temporary settings private. These local trials use the pinned upstream tasks and grading scripts outside the official leaderboard protocol.

## Verified run on December 18, 2026

[Harbor job results](jobs/2026-12-18__12-36-08/result.json) show two completed trials, zero exceptions and 5 minutes 17 seconds elapsed. The unchanged checkout passed 24 of 26 checks and scored 0. The upstream reference passed 26 of 26 and scored 1. Despite the nine tests in the upstream fail-to-pass list, only two actually failed on the unchanged checkout.

The launcher uses jq to check the result files, including 26 distinct executed tests per trial. Harbor alone can exit with status zero after a Docker error. The initial failed job is retained to test this case. Keep Docker's platform selection automatic so the Harbor network helper can run natively on ARM while the task runs on AMD64.

## Origin and local artifacts

This directory began as a standalone checkout at `~/minsky-harbor` and moved here as source only. Large or machine-local inputs are ignored and stay on the machine that produced them:

- `suite/` is a clone of `https://github.com/scaleapi/SWE-bench_Pro-os.git` pinned to `66f92766bba642462d4bbe5479e83f91f9211862`. The launchers check that commit.
- `.venv/` is rebuilt from `uv.lock` by `uv run --locked`.
- `jobs/` and `*.log` hold raw trial output. Probe transcripts (`pilot/probe*/result.jsonl`, `result.stderr`), `pilot/dev/probe.jsonl` and the container memory samples in `pilot/dev/memory` are raw output too; their derived metrics and reports are kept.
- `pilot/pairs.jobs` indexes the local control jobs that `pilot/gate` and `pilot/analyze.py` read. `pilot/screen-controls` and `pilot/allocator/recheck` append to it, so run the screen controls on a new machine before `./screen`. The task list it pairs with, `pilot/screen.paths`, is committed.
- `pilot/dev/bun`, `pilot/dev/compiler/`, `pilot/dev/compiler.tgz` (pinned by the committed `pilot/dev/compiler.json`) and `pilot/dev/arm/` are the Bun binary, the tsgo package and Linux libraries used by the development pilot.
- `pilot/allocator/` keeps its build scripts, but the jemalloc source tarball and built `.so` files are ignored. `pilot/allocator/compose.yaml` mounts the built library from `$MINSKY_EVALS_ROOT/pilot/allocator/`. The launchers set that variable to this directory because Harbor's Compose project directory is the task's environment, so a relative path there would not resolve here. Running `harbor run` by hand with that overlay needs `MINSKY_EVALS_ROOT="$PWD"`.
- `pilot/check-init/home/`, `repo/` and `db*` are a disposable Minsky fixture, including a database credential.

To reuse a machine's existing copies, copy those paths from the old checkout into this directory.

The runner stages and runs the Minsky arms from the checkout that contains this directory, never from another one, so a pinned worktree runs its own harness. Harness preflight reports record the checkout they checked, and the gates refuse a report from a different one, so re-run the harness preflight in each new checkout. The `pilot/dev/hook-sha256` pin records only hook file names relative to the checkout, with their content hashes. Another checkout whose hooks are identical passes it; one whose hooks differ, or one with no pin, needs `agent/verify_dev.py` re-run there. Every file the Minsky arms read from the checkout is committed, so a fresh clone needs no generation step. The Codex arm's skills are `.claude/skills/`, the same compiled and vendored set the Claude arm stages, copied into the trial's `.agents/skills/`, where Codex looks for repository skills. That trial copy is the only use of `.agents/skills/`; the checkout's own `.agents/` stays retired and ignored. The arm's hook manifest is the checkout's `.codex/hooks.json`, which `minsky compile --target codex-hooks` generates. Its commands ask git for the checkout; setup puts this checkout's path there and refuses a command of any other form, including one whose script links out of the checkout. An `.agents/` in the checkout is not read. Two changes to these inputs separate the Codex Minsky arm from earlier runs, and each changed its frozen-run fingerprint. First, the skills: the arm used to copy an untracked `.agents/skills/`, which on one machine held 57 skills: 5 compiled Minsky skills fewer than `.claude/skills/` (`catch-up`, `cockpit`, `escalation-packaging`, `research-sandwich`, `voice-tells`) and one skill from a retired installer (`supabase-postgres-best-practices`). Later, the hook manifest: until the list was generated, the arm read a hand-made copy of it kept in `agent/`, with 39 entries instead of the generated 33 and five timeouts of 5 s instead of 30 s.

Some prerequisites remain machine-local, outside the checkout. Both Codex arms need `~/.codex/auth.json` from a ChatGPT login and an existing `~/.codex/hooks.json`, which setup copies into each trial's Codex home; the stock-isolation check fails if that file names a Minsky hook. The Claude arms need the signed-in Claude account.
