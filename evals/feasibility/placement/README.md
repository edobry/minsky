# Agent placement: native Claude Code and Codex against one task contract

**Recommendation: partial go, the same for both providers.** Run the native CLI on the host. Put the task in a
disposable Linux container. Join them with one contract: an Agent Sandbox Protocol (ASP) access descriptor served
over loopback HTTP, exposed to the CLI as an MCP tool. Both CLIs carried a fix for both fixtures through this
contract, and the extracted patches passed fresh-container grading. The fix and the check were supplied by the
harness, not chosen by an agent; see "What this does and does not show".

Before any real trial, these blockers have to be closed:

- Host-native tools still act on the host.
- Claude's shell-prefix relay makes Minsky's guards fail open.
- Codex skips untrusted hooks silently.
- Revocation leaves task processes running.

Measured 2026-12-19 by running `probe.py` (mt#5489). The evidence is in [`summary.json`](summary.json). The probe makes
no real model calls, uses no credentials, and spends nothing.

## What was run

| Piece | Version / source |
| --- | --- |
| Claude Code | 2.1.353 (signed-in Mac binary, run with an isolated config dir) |
| Codex | codex-cli 0.179.0 (same) |
| Harbor | 0.29.0 (`evals/uv.lock`) |
| ASP reference | jjbuck/harbor `asp-reference-implementation` @ `25f11fcf`, vendored in `asp_ref/` (Apache-2.0) |
| Task images | `python:3.13-slim-bookworm` (pulled once for this probe, 146 MB, digest `e7eb637a`, left in place for re-runs) and `oven/bun:1.2-slim` (already local), arm64 |
| Host | macOS 27.3 arm64, Docker 29.10.2 |

```sh
cd evals
uv run --locked --offline python -m feasibility.placement.probe --out <dir> --summary feasibility/placement/summary.json
uv run --locked --offline python -m unittest feasibility.placement.test_placement   # 14 tests, no Docker
```

A full run takes about 50 s. It does everything under an exclusive lock on
`~/.local/share/minsky-eval-runs/architecture-probes.lock` and one capacity reservation (`agent/capacity.py`) for two
256 MB containers. Every container has no network, no mounts, all capabilities dropped and `no-new-privileges`, and
is removed on exit. The run leaves no containers and no reservation file behind (`cleanup` in the summary).

### How the CLIs run offline

Each CLI gets four controls:

- **Scripted model.** Each CLI is pointed at a scripted model on loopback (`fake_models.py`). This speaks Anthropic
  Messages SSE for Claude and Responses SSE for Codex, using a synthetic key.
- **Clean environment.** The CLI starts from an `env -i` environment with its own HOME, CLAUDE_CONFIG_DIR and
  CODEX_HOME.
- **Host sandbox.** It runs under `sandbox-exec` (`clis.py`). All network is denied except outbound connections to the
  model port and the ASP port; a loopback port not on that list is refused, and the probe's `sandbox_network` control
  checks this on every run. Reads of the real `~/.claude`, `~/.claude.json`, `~/.codex`, the keychain and the run's synthetic host secret
  are denied, and writes are confined to the run directory and temp.
- **Real CLI, scripted turns.** The script plays the model's turns. Everything else is the real binary: registering
  tools, executing them, MCP, hooks and tool search.

### The common contract and the per-provider adapters

`HttpTaskAccessEndpoint` → `HarborEnvironmentTaskAccessBackend` → `TaskContainer` (`docker_env.py`). The
`TaskContainer` provides only the three things the backend calls: `task_env_config.workdir`, `exec` and
`upload_file`.

| Route | Who uses it | What it is (`adapters.py`) |
| --- | --- | --- |
| `mcp` | Claude **and** Codex | stdio MCP server with `task_exec`, `task_read_file` and `task_write_file`, backed by the ASP client |
| `shell` | Claude only | `CLAUDE_CODE_SHELL_PREFIX` relay. This is the reference `task_shell` plus one change: the host cwd maps onto the task workspace, because there is no FUSE projection |

A third provider must:

- load a stdio MCP server, or offer a shell-prefix hook;
- run from an isolated home with a configurable model base URL;
- let host-native tools be turned off or denied;
- run hooks on the host with a blocking exit code.

### What this does and does not show

The harness, not an agent, picks the public check (`host_exec.discover` reads the checkout's metadata) and supplies
the fix (the fixture's `fix.json`). The scripted model only sequences the tool calls:

1. List the workspace.
2. Run the check.
3. Read the file.
4. Write the edited bytes.
5. Run the check again.

The write depends on a real earlier output, because it edits the bytes the read returned through the CLI. So the
experiment measures execution, tool transport, patch extraction and grading through each real CLI. It says nothing
about whether an agent would find the check or the fix; that needs a live model, which this task excluded.

`fake_models.py` is a test double for the model only. The CLIs, their tool loop, MCP, hooks, the ASP endpoint, the
backend and the client are all real. The task container is real Linux; it is not the mt#5471 `FakeEnvironment`
mock. Authentic integration ends at the model and at live auth. Live auth was never exercised, so this README makes
no claim about it.

## Results

### Both fixtures, both providers: patch extracted, fresh grading

For each trial:

1. The harness-selected public check (`host_exec.discover`) ran through the CLI and failed (exit 1).
2. The CLI read the file through the task tool, then wrote the harness-supplied fix through it.
3. The public check passed (exit 0).
4. `/app` was downloaded and the patch was cut with `agent.adapter.make_patch`.
5. The patch was applied to a pristine copy and uploaded into a fresh container. Only then was the private grader
   uploaded and run.

The grader was absent from the dev container throughout, and absent from the grading container until upload.

| Fixture | Claude `shell` | Claude `mcp` | Codex `mcp` | Unpatched grade (all) |
| --- | --- | --- | --- | --- |
| python-src | 1 (3.2 s) | 1 (1.0 s) | 1 (1.1 s) | 0 |
| node-package | 1 (3.8 s) | 1 (0.8 s) | 1 (0.6 s) | 0 |

The cells are the fresh grade of the extracted patch, not a solve rate.

Times are CLI wall time. The endpoint started in 0.05–0.08 s, the dev container held about 3 MiB, and every session
closed `settled` with its port closed. The descriptor file holding the bearer token is deleted when its session ends.
Claude's `shell` route is slower because every command also relays a hook call (10 relayed calls against 5).

### Per-provider scorecard

Labels:

- **M**: measured by the probe.
- **S**: simulated, with a synthetic stand-in.
- **U**: unsupported.
- **?**: unverified.

| Item | Claude Code | Codex |
| --- | --- | --- |
| Agent process location | M: host (macOS), cwd = run dir mapped to `/app` | M: host, same |
| Task file and process location | M: Linux container, via the relay (`shell`) or MCP (`mcp`) | M: Linux container via MCP |
| Containment of task commands | M: `--network none`, no caps; `mount` refused (rc 32); no `/dev/fuse` | M: same container |
| Native tools still on the host | M: `Write` landed on the **host**; `Read` of the host secret refused by Claude's own path check under the sandbox | M: `exec_command` runs `/bin/zsh -lc` on the **host**; reading the host secret was denied by the sandbox; a host write landed |
| Tool registration vs invocation | M: MCP tools are deferred behind `ToolSearch` (only `DeferredToolPlaceholder` is advertised) and are invocable after one ToolSearch. Under `shell` the MCP server shows **failed**: its launch is relayed into the task | M: `mcp__asp` tools are advertised directly and invoked |
| Synthetic secret exposure | M: the provider key and host secret were not found in the container (filesystem scan); no ANTHROPIC/CLAUDE/HARBOR env names inside; the bearer token sits only in the host descriptor file, which the agent process can read by design | M: same |
| Revocation | M (shared endpoint): wrong token → 401 `authentication_failed`; 2 s grant → 401 `authorization_expired`; after `finish` the adapter exits 125 | M: same |
| Cleanup | M: emergency revoke cancels the client call (outcome `unknown`) but **1 `sleep` process stays alive in the container**; containers and the reservation are removed | M: same |
| Fresh grading of the transported patch | M: 2/2 fixtures (fix supplied by the harness) | M: 2/2 fixtures (same) |
| Stock isolation | M: isolated config dir, strict MCP config, no inherited env | M: isolated CODEX_HOME. Its own seatbelt sandbox can't nest under `sandbox-exec` ("Command denied by sandbox"), so the run used `danger-full-access` inside the outer sandbox |
| Hooks | S: a host-only deny-all guard **blocks** on `mcp` but is **bypassed** on `shell`. The hook command is relayed into the container, exits 127 (not found), and 127 does not block, so the guard fails open. A hook that exits 2 inside the container (a host-path write it cannot make) blocked every tool in an earlier run on the same day, so its effect on this route depends on exit codes, not on the guard's verdict | S: user `hooks.json` was **silently skipped**, so the deny-all guard was bypassed. The docs say new hooks need trust; the non-interactive route is `--dangerously-bypass-hook-trust`, not used here (no security bypasses) |
| Full Minsky hooks + MCP | ?: needs real config and credentials; only synthetic stand-ins were run | ?: same |
| Live auth | ?: not exercised | ?: not exercised |

### Refusals where the reference does not fit

- **The Mac as the task environment is refused by ASP, a platform limit.** On the bare host, the backend preflight
  fails at BSD `base64` (GNU-only flags; it would hit `stat -c` and `find -printf` next).
- **The mt#5471 sandboxed `FakeEnvironment` fails earlier, an adapter limit.** Its profile forbids `mktemp` under
  `/var/folders`.
- **FUSE projection is unsupported here.** The reference Claude binding needs `/dev/fuse` plus `SYS_ADMIN` plus
  AppArmor unconfined on an agent container. The task container has no `/dev/fuse`, and `mount` returns
  permission-denied. macFUSE is not installed on the host. The probe asks for none of these privileges.
- **A non-loopback ASP bind is refused** without explicit opt-in.
- **Reference modules that were not vendored:** `local_runtime`, `agent` and `broker` need Harbor-fork trial types
  missing from 0.29.0, and `task_fs` needs fusepy and FUSE.

## What must exist before a real trial

1. **Deny host-native tools.** Claude: a tool allowlist limited to the ASP MCP tools (Read, Write, Edit and Bash off).
   Codex: a way to disable `exec_command`, which is unverified. Otherwise run the CLI itself in a Linux container,
   where the reference placement puts it.
2. **Use the MCP route, not the Claude shell prefix.** The prefix relays hook commands and MCP server launches into
   the task, so Minsky guards either fail open or block everything.
3. **Make Codex hooks trusted.** Untrusted hooks are skipped silently. Record trust for the exact hook hashes in the
   isolated CODEX_HOME, and assert at run start that the hooks ran (the mt#5471 `validate` shape).
4. **Kill the task process group on revoke and finish.** Cancelling the client leaves the command running in the
   container.
5. **Keep the outer host sandbox** with its outbound, port-scoped network rule. A `local ip "localhost:*"` allow,
   which this probe used in its first version, also admits outbound connections to every loopback service
   (measured). It is the only thing between the agent's native
   tools and the host.
6. **Make upload ownership explicit.** `docker cp` keeps the Mac uid, which capability-less root cannot overwrite;
   `docker_env.py` streams a tar through `docker exec` instead.
7. **Find a live-auth path.** Real signed-in CLIs against the real provider, then a check that no credential reaches
   the container. This was not attempted here.
