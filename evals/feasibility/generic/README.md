# Profile-free onboarding: one generic runner on known, held-out and unseen Harbor tasks

**Recommendation: conditional go for a later matched subscription trial, the same for both CLIs.**

The trial would be limited to tasks whose image has git and whose grading controls pass on the trial host. On this
Mac that is Element and Ansible with no setup, and NodeBB with one declared setup step. Do not trial WebClients or
the Terminal-Bench task here: their reference solutions score 0 under amd64 emulation, so a score of 0 from a model
would mean nothing. The Minsky arm is not yet comparable to stock, because four hook steps are missing (see "Hooks").
No backend is promoted. Every CLI cell below is a scripted edit, not a solve.

Consequences of accepting this:

- The runner needs no repository profile. Five task images from four repositories and two benchmarks loaded,
  started and had their workdir found from the image alone.
- Adding a SWE-bench Pro task in a known layout costs zero setup. NodeBB needed one compose overlay plus a locally
  built allocator library. A second benchmark costs one pinned source entry.
- Images without git are blocked with a stated reason, not silently mis-extracted. This blocked the fixture and the
  Terminal-Bench task.
- Before a Minsky-vs-stock comparison means anything, the remote edit tool has to reach the Minsky edit hook (the
  typecheck-on-edit hook).

Measured 2026-12-19 by `probe.py` with the runner frozen at the commit that added the per-task lock. The evidence
is in [`summary.json`](summary.json) (task runs) and [`hooks-summary.json`](hooks-summary.json) (hook dispatch).
There were no model calls, no credentials and no spend.

After review, the runner was hardened without new task runs. `summary.json` was recomputed from the same run
directories under the stricter rules, and `hooks-summary.json` was regenerated with the sandboxed fixture. Every
result below survived the recomputation. "Hardening after the runs" lists what changed and what was not
re-measured.

## What was run

| Piece | Version / source |
| --- | --- |
| Claude Code | 2.1.353, the signed-in Mac binary, run with an isolated home and config dir |
| Codex | codex-cli 0.179.0, run the same way |
| Harbor | 0.29.0 (`evals/uv.lock`) |
| Docker | 29.10.2 on macOS arm64; task images are amd64, so they run under QEMU |
| Python | 3.13.18 |

Design: each CLI stays on the Mac and is driven by a scripted loopback model (`models.py`). It reaches the task
only through a stdio MCP server, `task`, with three tools: `task_exec`, `task_read_file` and `task_write_file`. That
server calls a token-authenticated loopback bridge (`bridge.py`), which runs Harbor's own `environment.exec` against
the task's own environment. The agent job runs with the verifier disabled. The edit is extracted as a tree-to-tree
diff (`workspace.py`) and replayed into a fresh environment by a separate grading job. The grader, tests and
solution are never in the agent's context.

## Results by task

Rewards come from fresh official grading. "nop" is the unchanged control and "oracle" is the reference solution.
In the replay column, "oracle" is the reference patch after extraction from the agent container, and "corrupt" is
a deliberately broken copy of it.

| Task | Role | Workspace found | Controls nop / oracle | Replay oracle / corrupt | Claude Code | Codex | Wall (controls + agent + grade) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| NodeBB 8168c6c4, no setup | development | git repo, `/app` from image | 0 / **0** | 0 / 0 (refused) | simulated, 0 | simulated, 0 | 49 + 49 + 78 s |
| NodeBB 8168c6c4, declared setup | development | same | 0 / 1 | 1 / 0 (refused) | simulated, 0 | simulated, 0 | 287 + 49 + 548 s |
| Element 1077729a | held-out | same | 0 / 1 | 1 / 0 (refused) | simulated, 0 | simulated, 0 | 1253 + 54 + 2479 s |
| Ansible d33bedc4 | held-out | same | 0 / 1 | 1 / 0 (refused) | simulated, 0 | simulated, 0 | 724 + 51 + 1515 s |
| WebClients 715dbd4e | unseen repo | same | 0 / **0** | 0 / 0 (refused) | simulated, 0 | simulated, 0 | 1832 + 58 + 3833 s |
| Terminal-Bench 2.0 `regex-log` | second benchmark | no git, `/app` from image | 0 / **0** | not run | blocked | blocked | 90 + 19 s |
| no-git fixture | toolchain-less fixture | no git, `/` | 0 / 1 | not run | blocked | blocked | 21 + 27 s |

The reference patch had 5, 2, 7 and 9 files for NodeBB, Element, Ansible and WebClients. It was reverted and
reapplied cleanly inside the agent container before grading every time.

**False passes: none.** A false pass is any of these:

- nop scores above 0;
- the corrupt patch scores above 0, or applies at all;
- a scripted CLI edit scores above nop.

The probe exits 2 when it finds one. No run had one.

**Containers left behind: none.** Harbor names each container after its trial, so the check matches the trial
names of all 55 trials in the four runs. It ran at summary time, and `docker ps` exited 0. The check recorded at
run time matched on a name pattern that cannot see trial containers, so it is not counted as evidence. The
summarizer trusts only a trial-name record and recomputes any other one; a failed listing stays a failure.

Cell meanings:

- **simulated**: the whole route held:
  - the real CLI exited 0 against the scripted model, with no script error;
  - it made at least one model request (observed: Claude 6, Codex 5);
  - it wrote nothing in the host workdir;
  - through the bridge it made exactly `exec`, `write`, `read`, `exec`, with no failed or extra call, and both
    commands exited 0;
  - the CLI got one successful result for each of the four task operations, in order, and no tool error at all;
  - the edit was non-empty, reverted and re-applied cleanly, applied in a fresh environment, and was graded there
    (a reward, no exception).

  Anything less is reported as `failed`, with the unmet conditions listed. A simulated cell proves the route works.
  It is not a solve.
- **blocked**: the runner stopped before the CLI with a stated reason.

### First real failure for each blocked or invalid case

- **NodeBB, no setup.** The reference solution scored 0 because the grader's `redis-server` segfaults under QEMU
  (`qemu: uncaught target signal 11`). The fix is the allocator compose overlay; see "Setup accounting".
- **WebClients.** The reference solution passed 2 of 4 required tests. The two
  `ContactEmailSettingsModal.test.tsx` cases timed out in `waitFor`, after 535 s for one suite. The likely cause is
  QEMU slowness rather than the runner, but that is inferred and not separately tested. The runner itself worked:
  it found the workspace, extracted and replayed the patch, and refused the corrupt patch.
- **Terminal-Bench `regex-log`.** The verifier downloaded `uv` from the network, then `uv init`, `uv add pytest` and
  `uv run pytest` all segfaulted under QEMU. The image also has no git, so the runner blocks extraction with
  `blocked: the task image has no git, so the generic tree diff cannot run`.
- **no-git fixture.** Blocked by the same no-git rule, as designed. Its controls pass (0 / 1), so the blocking is the
  runner's choice, not a grading fault.

## Network

Agents run without network access. The Element, Ansible, NodeBB and WebClients tasks, and the fixture, declare
`[agent] network_mode = "no-network"`. Harbor enforces that with its egress-control sidecar, so every CLI cell above
ran with no egress from the task environment. The CLIs themselves run under `sandbox-exec`, which allows only the
scripted model and bridge ports on loopback.

The Terminal-Bench task declares no agent network mode, so Harbor gives its agent phase public network. No CLI ran
there (it was blocked on no-git), but the hardened runner now refuses any agent job whose agent phase allows network.

Every official verifier except the fixture's declares `network_mode = "public"`. That egress belongs to grading on
a separate, clean instance, never to the probe, and the verifiers are left unchanged. The Terminal-Bench verifier
uses it to install `uv` and `pytest`.

## Setup accounting

**One-time adapter work.** This package is 1.7k lines of Python, tests included. None of it is task-specific. It
has no task-name switches, no per-task command overrides, no hardcoded `/app` and no repository profile imports.
`/app` in the table was discovered from each image's working directory.

Incremental setup:

| Case | Manual steps | Config entries | Code changes | Custom commands | Image changes | Setup wall time |
| --- | --- | --- | --- | --- | --- | --- |
| Element, Ansible (SWE-bench Pro v2) | 0 | 1: the tasks directory (`--suite` / `--mt5461`) | 0 | 0 | 0 | 0 s; images already cached |
| WebClients (SWE-bench Pro v2, unseen) | 0 | 1: the tasks directory | 0 | 0 | 0 | 1108.5 s image pull |
| NodeBB (repository setup) | 1: build the allocator library, which is gitignored and present only in the main checkout | 2: `--extra-compose pilot/allocator/compose.yaml`, `--compose-root <evals dir>` | 0 | 1: `pilot/allocator/build`, run in a container | 0 (a compose overlay, not an image edit) | allocator build **not captured**; image already cached |
| Terminal-Bench 2.0 (benchmark setup) | 0 | 1: a pin in `upstream.py` (repo, commit, archive sha256, task path) | 0 beyond the shared fetcher | 0 | 0 | fetch 0.53–1.52 s over 3 fresh fetches (12.6 MB archive, sha256 checked); image pull 2.9 s |

Setup wall time is kept apart from job time, which is in the results table, and from lock waits. The lock waits
were 3005 s for NodeBB with setup, 236, 399, 105, 0 and 18 s for the held-out run, and 3514 s for the WebClients
rerun. The 2.9 s Terminal-Bench pull most likely reused layers that were already local, so treat it as a lower bound.

The allocator build was done before this study, by the pilot that owns it, and its time was not recorded. Timing it
needs one Docker run, and Docker work for this study was closed out before review asked for the timing. It is the
one setup timing missing, and it is tracked separately.

The task loader (`harbor.models.task.task.Task`) loaded the pinned Terminal-Bench task unchanged. It declares no
workdir and default networking. Its verifier installs `uv` and `pytest` from the network at grading time, so
grading it needs egress on the grader side only.

The first WebClients attempt failed only because its task lives in a different tasks directory than the one passed.
That is one config entry, not a runner change. It was rerun alone.

## Claude Code and Codex, separately

| | Claude Code 2.1.353 | Codex 0.179.0 |
| --- | --- | --- |
| Route to task (task MCP over bridge) | measured, all 5 runnable tasks | measured, all 5 runnable tasks |
| Extraction and fresh grading | measured | measured |
| Image without git | blocked (needs a non-git snapshot) | blocked (same) |
| Hooks on the remote edit | dispatched; typecheck-on-edit not reached | PostToolUse only; PreToolUse not dispatched for MCP |
| Solving a task | untested (needs a live model) | untested (needs a live model) |
| CLI-specific setup | a ToolSearch turn before the MCP tools are callable | `default_tools_approval_mode = "approve"` on the server, otherwise "MCP tool call requires approval" |

**What still needs a model.** Every agent discovery was scripted here:

- which command runs the tests;
- which files to change;
- how to read a failure;
- whether to use the task tools or the host-native ones.

Claude Code's host-native tools are disallowed: Bash, Edit, Write, Read, Glob, Grep, web fetch and web search.
Codex keeps its shell, in its read-only sandbox over an empty workdir, so a real Codex model could still try that
shell. No run wrote anything on the host.

**What a third CLI needs:**

- a non-interactive mode with an isolated config directory;
- a model base-URL override, so the scripted loopback model can drive it offline;
- stdio MCP servers with auto-approved tools;
- for the Minsky arm, a hook surface that names MCP tools.

In code, that means one argv and config builder in `clis.py`, plus a stream dialect in `models.py` if the CLI's wire
protocol differs from both existing ones.

## Hooks: stock and Minsky arms on a remote edit

`hooks_probe.py` ran both CLIs against a disposable local repo with the real hook manifests: Claude's
`.claude/settings.json` and, for Codex, a hand-made list that has since been removed. The probe now reads the
generated `.codex/hooks.json`, which has no SessionEnd hook, so a new run will not repeat the Codex numbers
below. Every command was swapped for a recorder, so a hook
counts only if the CLI itself dispatched it on the actual `task_write_file` call. Setup and custom markers don't
count.

- **Stock arm.** Both CLIs completed the remote edit and dispatched no hooks.
- **Claude, Minsky arm.** 25 dispatches across SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, Stop,
  SessionEnd and MessageDisplay. The hooks saw the tool as `mcp__task__task_write_file`. On the write, the recorder
  saw `record-conversation-run-state.ts` and `two-strikes-record.ts`.
- **Codex, Minsky arm.** 7 dispatches across SessionStart, PostToolUse, Stop and SessionEnd. PreToolUse was not
  dispatched for the MCP call. On the write, it saw `two-strikes-record.ts`.
- **Neither CLI** reached typecheck-on-edit for the remote write. Its matcher is `Write|Edit|mcp__minsky__session_*`,
  plus `apply_patch` on Codex, so this was predicted from the matcher.

Missing steps before a matched Minsky-vs-stock comparison:

1. Add the remote edit tool to the typecheck-on-edit matcher.
2. Make that hook typecheck inside the task environment, through the bridge. Today it runs `tsgo` in a local project
   root, which is empty on the host.
3. Give the real hooks a disposable Minsky state store. They also wrap themselves in `sandbox-exec`, which macOS
   refuses to nest inside the probe's own sandbox (`sandbox_apply: Operation not permitted`). That is why the probe
   used recorders.
4. Point the Minsky MCP server (`minsky mcp start`), which works on host paths, at the remote workspace.

## Hardening after the runs

The task runs used the frozen runner. Review then found gaps, fixed here with regression tests. A test was
confirmed failing against the pre-fix code where marked "control".

- **Extraction of a repository with nothing committed.** The temporary index is now seeded from a copy of the
  repository's own index, which is never modified. Control.
- **Harness scratch inside the captured root.** It is now excluded from the capture. Control.
- **A failed patch write.** It now fails extraction, because the patch write and the file listing are joined with
  `&&`. The control for this one is weak: it fails on a missing helper rather than on the behaviour.
- **The corrupt control.** It now appends a hunk that modifies a file that does not exist. `git apply` is
  all-or-nothing, so the patch refuses even when the reference only creates files. A corrupt patch that applies now
  counts as a false pass. Control. All four reference patches here modify existing files, so the old corrupt
  control refused correctly in every run.
- **Exit codes.** A run and `--summarize` share one exit policy: 2 on a false pass, else 3 when any run's cleanup
  is unverified or left a container, else 0. The summary or report is written first either way. The hook probe exits 1
  when a dispatch control fails.
- **Dockerfile-only tasks.** These now hold `hard51-tools.lock` for every job, because any job may build the image.
  None of the measured tasks is one.
- **Agent jobs with network.** These are now refused unless the task's agent phase is `no-network`.
- **The hook probe's stand-in environment.** Every command now runs under its own `sandbox-exec` profile, with no
  network (loopback included), no reads of the real Claude or Codex homes, and an empty environment with no host
  git configuration. That includes the fixture's own `git init`, `add` and `commit`, and each setup step must
  succeed. File transfers run inside the same sandbox, and the fixture-side path, with symlinks followed, must
  stay inside the fixture or the runner's scratch directory. Previously the setup and every command used the host
  shell with the inherited environment. The recorder
  log now sits inside the CLI's writable root. Each arm must complete the full route: the bridge sequence with both
  commands exiting 0, one successful result per task operation, and nothing in the host workdir. The probe exits 1
  unless every control holds, including the positive control that a Minsky hook was dispatched on the remote write
  itself.
- **Portable tests.** The workspace and bridge tests use a test double with the same empty environment and no
  sandbox, so they run on any host. Test fixtures are built with git under an empty HOME and no system or global
  config, sandboxed on macOS, so no host hook or filter runs. The sandbox tests and both CLI tests need macOS `sandbox-exec` and are skipped
  without it.

None of these changes the measured outcomes, so no task was re-run. Docker use for this study had ended.

## Limits and deviations

- No live inference. Every reward for a CLI is a scripted probe edit, not an attempt at the task.
- The Element, Ansible and NodeBB task data was used read-only from existing caches. Harbor fetched the pinned
  Terminal-Bench task at run time and checked it against the archive sha256. Neither is committed.
- `fixtures/no-git-task` is a controlled fixture written for this probe. It is not an upstream task.
- **Lock deviation.** `python:3.13-slim` (the fixture's image) was pulled once by a manual `docker run` without
  `hard51-tools.lock`, on the wrong belief that it was cached. Every other pull went through `probe.py`, which takes
  `architecture-probes.lock` and then `hard51-tools.lock`.
- The probe lock was released between tasks. Waits per held-out task were 236, 399, 105, 0 and 18 s.
- The WebClients image was removed by exact tag under both locks once the measurements were done. The fixture and
  Terminal-Bench images stay cached.

## Reproduce

From `evals/`:

```sh
# offline unit tests: workspace, bridge auth, MCP protocol, verdicts, hook manifests, both real CLIs
uv run --locked --offline python -m unittest feasibility.generic.test_generic

# hook dispatch, stock vs Minsky, both CLIs (no Docker)
uv run --locked --offline python -m feasibility.generic.hooks_probe --out <dir> --summary feasibility/generic/hooks-summary.json

# fetch the pinned second-benchmark task(s), verify the sha256, and check they load, without Docker
uv run --locked --offline python -m feasibility.generic.upstream --check [--store <empty dir>]  # --store times a fresh fetch

# task runs (Docker; takes architecture-probes.lock per task, then hard51-tools.lock for any pull)
R=~/.local/share/minsky-eval-runs
uv run --locked --offline python -m feasibility.generic.probe --out $R/mt5494-heldout \
  --task element-1077729a --task ansible-d33bedc4 --task no-git-fixture --upstream tb2-regex-log
uv run --locked --offline python -m feasibility.generic.probe --out $R/mt5494-webclients \
  --suite $R/mt5461/suite/v2/tasks --task webclients-715dbd4e
uv run --locked --offline python -m feasibility.generic.probe --out $R/mt5494-nodebb-setup \
  --task nodebb-8168c6c4 --extra-compose pilot/allocator/compose.yaml --compose-root <evals dir with the built allocator>

# fold run directories into the committed summary (host paths are scrubbed)
uv run --locked --offline python -m feasibility.generic.probe --summarize $R/mt5494-dev \
  --summarize $R/mt5494-nodebb-setup --summarize $R/mt5494-heldout --summarize $R/mt5494-webclients
```
