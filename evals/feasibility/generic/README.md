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

**False passes: none.** The verdict check fails a run if nop scores above 0, if the corrupt patch scores above 0, or
if a scripted CLI edit scores above nop. No run tripped it. **Containers left behind: none**, in every run.

Cell meanings:

- **simulated**: the real CLI ran against the scripted model. Through the bridge it made exactly `exec`, `write`,
  `read`, `exec`. One probe file was extracted from the container, reversibly, and graded fresh. Claude made 6 model
  requests and Codex 5. The host workdir stayed empty. A simulated cell proves the route works. It is not a solve.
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

## Setup accounting

**One-time adapter work.** This package is 1.7k lines of Python, tests included. None of it is task-specific. It
has no task-name switches, no per-task command overrides, no hardcoded `/app` and no repository profile imports.
`/app` in the table was discovered from each image's working directory.

Incremental setup:

| Case | Manual steps | Config entries | Code changes | Custom commands | Image changes |
| --- | --- | --- | --- | --- | --- |
| Element, Ansible, WebClients (SWE-bench Pro v2) | 0 | 1: the tasks directory (`--suite` / `--mt5461`) | 0 | 0 | 0 |
| NodeBB (repository setup) | 1: build the allocator library (`pilot/allocator/build`), gitignored and present only in the main checkout | 2: `--extra-compose pilot/allocator/compose.yaml`, `--compose-root <evals dir>` | 0 | 0 | 0 (a compose overlay, not an image edit) |
| Terminal-Bench 2.0 (benchmark setup) | 0 | 1: a pin in `upstream.py` (repo, commit, archive sha256, task path) | 0 beyond the shared fetcher | 0 | 0 |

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

Host-native Bash and Write stay enabled. Their workdir is empty, and no run wrote to it, but nothing forces a real
model to prefer the task tools.

**What a third CLI needs:**

- a non-interactive mode with an isolated config directory;
- a model base-URL override, so the scripted loopback model can drive it offline;
- stdio MCP servers with auto-approved tools;
- for the Minsky arm, a hook surface that names MCP tools.

In code, that means one argv and config builder in `clis.py`, plus a stream dialect in `models.py` if the CLI's wire
protocol differs from both existing ones.

## Hooks: stock and Minsky arms on a remote edit

`hooks_probe.py` ran both CLIs against a disposable local repo with the real hook manifests
(`.claude/settings.json`, `evals/agent/codex-hooks.json`). Every command was swapped for a recorder, so a hook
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
uv run --locked --offline python -m feasibility.generic.upstream --check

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
