# Remote tool execution for Claude Code and Codex: offline experiment

**Recommendation: partial go, for both providers together.** Use one backend for both: the Codex exec-server,
running inside the task's leased workspace, owned by a broker on the host. Codex reaches it through its own
remote-environment configuration. Claude Code reaches it through `CLAUDE_CODE_SHELL_PREFIX` and a small MCP server.
Everything measured offline works on both providers. What stays unverified needs a model turn, and this experiment
was not allowed to run one.

- **Codex: go for the execution layer.** Its environments config registers and connects to the lease
  natively. With `include_local = false` it refuses host files and host commands. What a model turn does with
  that environment is unverified.
- **Claude Code: partial.** Shell commands, hooks and MCP startup move into the lease natively, through the
  prefix. The built-in file tools cannot be moved. They have to be withdrawn and replaced with custom MCP tools.
  Hooks that need the host (Minsky's) have to be named in a passthrough list.
- **The next step needs a model.** Run one smoke trial per provider on a real model. That is the only way to turn
  the unverified rows below into measured ones.

Dated 2026-12-19, task mt#5487. This builds on mt#5471 (`../host_exec.py`) and reuses its lease profile, fixtures
and grader unchanged. The run used codex-cli 0.179.0, Claude Code 2.1.353, Python 3.13.18, Bun 1.4.2 and
macOS 27.3. The sanitized results are in [`summary.json`](summary.json).

## What was run

No model, no network, no real credential, no Docker. The *lease* is mt#5471's stand-in for a Harbor
environment. It is a directory confined by a `sandbox-exec` profile: no network (loopback included), writes only
inside the lease, and no reads of the home directory, this checkout, the fixture's grader or a synthetic credential
directory. The agent is a script. It reads `fix.json`, the edit a model would make.

```
cd evals
uv run --locked --offline python -m feasibility.native.probe --summary feasibility/native/summary.json
uv run --locked --offline python -m unittest feasibility.native.test_native feasibility.test_host_exec
```

The probe exits non-zero if any expectation fails. Each expectation needs positive evidence: a timeout, a missing
MCP status or a missing hook marker fails it rather than standing in for a refusal. The failing names are listed
in `clis_failures`. The committed summary came from a run that exited 0 with that list empty.

- **Probe:** 47–78 s wall time over six runs. Most of it is Claude Code start-up waiting out its blocked
  network.
- **Tests:** 35 tests (26 new, 9 baseline), all passed, in about 69 s.
- **Resources:** the largest child process peaked at 135–138 MB resident. Each trial took 1.5–1.8 s. Disk use
  was a few MB in temporary directories, all removed.

**Part 1, the trials.** There were four: two fixtures (`python-src` and `node-package`) times two providers,
all through the common contract to the same backend. Each trial:

1. Discovered the test command without hints, ran it, and saw it fail.
2. Made the edit, ran the tests again, and saw them pass.
3. Extracted the patch inside the lease.
4. Graded it on fresh copies. The grader was uploaded only after submission. The patched copy scored 1 and the
   unpatched control scored 0.
5. Checked contract parity through each provider's edge: a non-UTF-8 file round-trips byte for byte, `env` reaches
   the command, and `timeout` stops a `sleep 30` with exit 124.
6. Checked containment through each provider's edge, revoked the lease through the adapter while a lease process
   was running, and cleaned up.

**Part 2, the CLIs.** These used the installed binaries under a profile that allows only the broker's socket and
denies the keychain tool and the real `~/.claude`, `~/.claude.json` and `~/.codex`. Each CLI got a fresh HOME and
config directory and a synthetic API key.

- **Claude Code:** one run routed through the prefix and one control run without it. Before any API request,
  Claude Code emits a `stream-json` init event listing the registered tools and the status of each MCP server.
  The probe reads that event.
- **Codex:** `codex app-server` with an environments config that registers the lease, plus a control with a fresh
  `CODEX_HOME`.

## The common contract

Both adapters call the same five operations. Paths are relative to the workspace. An absolute path outside the
workspace must be refused by the lease, never served from the host.

| Operation | Semantics |
| --- | --- |
| `read_file(path) -> bytes` | Bytes of a workspace file. A refusal for anything the lease cannot read. |
| `write_file(path, bytes)` | Create or replace a workspace file. |
| `list_dir(path) -> [{name, dir}]` | One directory level, enough to discover a project layout. |
| `exec(argv, timeout, env) -> (rc, output)` | Runs in the workspace with the lease's environment only. No host shell. |
| `revoke()` | Ends the lease. Every later call fails and no lease process survives. |

The first four are the agent's operations. `revoke()` belongs to the lease owner (the orchestrator), not to the
agent's tool surface. Each adapter exposes it by delegating to the owner it was built with, so revoking through
either adapter ends the whole lease, not just that provider's connection. The broker admits new exec-server
sessions and revokes under one lock, so a session cannot be admitted after revocation has swept. Each session is
ended in order (stdin closed, bounded wait), with a fallback that kills whatever is left of its process tree.

The Claude edge carries file contents as base64 (`encoding: "base64"` on the MCP file tools) and passes `timeout`
and `env` to `exec`, so the same semantics hold through both edges. The probe checks this in every trial.

**What a third provider must implement:**

- **The five operations above, with these semantics.** There are two ways to supply them, both built and
  exercised here:
  - Speak the exec-server protocol (`execserver.py`), which is what Codex does.
  - Register the MCP tool surface (`lease_mcp.py`) and withdraw the provider's own file tools, which is what
    Claude Code needs.
- **A way to send its shell, hooks and MCP startup somewhere other than the host.** Claude's prefix and Codex's
  environments config are the two examples.
- **Two controls from the list below:** the submission is built from the lease, and the grader is uploaded only
  after submission.

## Evidence matrix

Status labels:

- **measured**: observed in this run.
- **simulated**: our own code stands in for the provider, for example our MCP client in place of Claude Code's.
- **unverified**: needs a model turn, or was not probed.
- **unsupported**: the provider has no mechanism for it.

| Item | Codex | Claude Code |
| --- | --- | --- |
| Tool **registration** | **Measured.** The environments config registered `lease`. `environment/info` returned ok in about 0.1 s, `environment/status` was `ready`, and one lease session was opened through the broker. | **Measured.** With `--tools Bash` plus the MCP config, the init event listed `Bash` and the seven `mcp__lease__*` tools and no built-in file tools. The `lease` server was `connected`. |
| Tool **invocation** by the agent | Protocol calls are **measured**: every trial operation ran through exec-server. A model turn sending its tools to the environment is **unverified**. | MCP `tools/call` is **simulated**: our MCP client called `lease_mcp.py`. A model choosing those tools is **unverified**. Bash through the prefix is **unverified** because it needs a model, but hooks use the same path (below). |
| File and process location | **Measured.** The same relative path gave the lease's file through fs and through exec. An absolute host path was refused. | **Measured** for hooks and MCP startup: hooks ran with `cwd` = `<lease>/app`, and no hook files appeared on the host. The built-in Read/Edit/Write/Glob/Grep run inside the Claude process (documented, not measured) and cannot be redirected, so they are withdrawn. |
| Containment | **Measured**, through each provider's edge, on both fixtures. No network. Grader unreadable by exec and by fs. Credential directory unreadable. No host writes by exec or by fs. No synthetic token in the lease environment or files. | Same, **measured**. |
| Original tool behaviour (stock) | **Measured.** A stock app-server read the host sentinel file (`HOST`) and ran `pwd` on the host. With `include_local = false`, both were refused: "local filesystem is not configured" and "local environment is not configured". | **Measured.** Without the prefix, the control run's hooks ran on the host. |
| Secret exposure | **Measured.** The lease environment carries neither synthetic token. exec-server needed no credential: it started with an empty `CODEX_HOME` in every trial. | **Measured.** The control run's hook environment contained the synthetic `ANTHROPIC_API_KEY`. With the prefix, the hook environment did not, because the broker runs commands with the lease's environment only. `CLAUDE_CODE_OAUTH_TOKEN` was absent from the hook environment in both runs. |
| Cleanup | **Measured.** Work directory removed, socket removed, no lease process left. | **Measured.** As for Codex, and no Claude process left after the kill. |
| Fresh grading | **Measured.** Both fixtures: patched 1, unpatched 0. Tampering after submission stayed invisible to the grader. | Same, **measured**. |
| Stock isolation | **Measured.** A fresh `CODEX_HOME` contained only what the probe wrote. | **Measured.** A fresh `CLAUDE_CONFIG_DIR` with `--strict-mcp-config` and `--settings`: the init event listed exactly the configured servers and tools. The real config directories were unreadable. |
| Full Minsky hooks | **Unverified.** Not probed: where Codex runs its hooks when a remote environment is selected was not determined. | **Partial.** Hooks fire through the prefix into the lease (measured). A hook script stored on the host is unreadable from the lease (measured: `rc=2`, "Operation not permitted"). A Minsky hook must therefore be named in the host passthrough list or shipped into the lease. Shipping it means Minsky credentials in the container, which this task forbids. The full Minsky hook set was not run. |
| MCP | **Unverified.** Codex's own MCP servers were not probed. | **Measured.** The prefix captures MCP server startup. `lease_unlisted`, the same bridge left off the passthrough list, was sent into the lease and `failed`. `lease`, on the list, ran on the host and `connected`. |
| Revocation | **Measured**, through the adapter. Closing exec-server's stdin ended it (4–5 ms). The running `sleep` in the lease was gone afterwards. The next call was refused. Raw exec-server sessions (the ones Codex's environment program opens) are ended in order, by closing stdin with a bounded grace period, then any process from a tree snapshot taken beforehand that is still alive is killed. The grace period bounds the whole orderly phase, including closing stdin, which runs off-thread because it can block behind a write into a full pipe. Tests cover a command running on a raw session, a session that ignores shutdown and leaves a child, a session whose stdin is blocked, and a session admitted during revocation. Killing only the server PID, the earlier behaviour, left the running command alive. | **Measured**, through the adapter, with the MCP server still running. Its next tool call returned "revoked". |
| PreToolUse refusal of built-in file tools | n/a | **Simulated.** `route_hook.py`, fed the documented payload, denies Read/Edit/Write/Glob/Grep and passes Bash and `mcp__lease__*`. In a real run it fires only on a model's tool call. |

## Findings that change the design

1. **macOS sandboxes cannot be nested.** A process already under `sandbox-exec` gets "sandbox_apply: Operation not
   permitted" if it tries to apply another profile.
   - A Codex environment program cannot start the sandboxed exec-server itself, and neither can Claude's prefix
     wrapper. A broker outside the CLI's sandbox owns the lease instead (`broker.py`). Clients reach it over one
     Unix socket with mode 0600. The CLI sandboxes allow exactly that path, and nothing listens on the network.
   - The same limit stopped Codex's own per-command sandbox inside the probe (exit 71). The stock control turns
     it off for its single `pwd` call, and the outer profile still confines that call.
   - In a real Harbor deployment the container takes the lease profile's place. exec-server runs inside the
     container, and the broker is whatever reaches the container's stdio.
2. **The `nextSeq` field is not a safe read cursor.** `process/read` returns `nextSeq`, but passing it back as
   `afterSeq` skipped output.
   - Measured on codex-cli 0.179.0: `echo out; echo err >&2` came back incomplete in 138 of 200 runs.
   - Passing the last chunk `seq` received, and de-duplicating by seq, gave 0 incomplete in 200. A regression
     test covers this.
   - Whether `afterSeq` is exclusive was inferred from this measurement. The handler's source was not read.
3. **exec-server cannot end a process's stdin.** The pinned protocol has `process/write` but no operation that
   closes stdin, so a hook that reads its JSON payload to end of input waits forever. The fix stages the payload as
   a file in the lease and redirects it. A test failed with a 60 s hang before the fix and passes after it.
4. **Claude's prefix is all-or-nothing.** It applies to every hook command and every stdio MCP server. Commands
   that must stay on the host, such as the MCP bridge itself and control-plane hooks, are named exactly in
   `MT5487_HOST_PASSTHROUGH`. Everything else goes to the lease.
5. **Without a network, Claude Code took 17–20 s to start**, and up to 50 s in one run. That time is spent before
   the first hook or the init event. With the network allowed it should be shorter, but that was not measured.
6. **The Codex exec-server is marked `[EXPERIMENTAL]` in 0.179.0.** The macOS arm64 binary is 299 MB. Putting it in
   a task container needs the Linux build, whose size was not measured.
7. **The stock app-server tried to open a remote-control websocket to chatgpt.com.** This was seen in an
   exploratory run before the probe existed and was not measured again. The sandbox blocked it. An
   `installation_id` also appeared in a fresh `CODEX_HOME`; where it came from was not established.

## Custom code and controls still needed

Everything in this directory is adapter code. In a production version:

- **Broker** (`broker.py`). It owns the lease, serves the five operations, proxies raw exec-server sessions, and
  revokes. Against Harbor it would sit on the environment's exec channel.
- **Claude Code edge**:
  - `lease_shell.py`, the prefix target, with its passthrough list.
  - `lease_mcp.py`, the file and exec tools.
  - `route_hook.py`, the PreToolUse refusal of host file tools.
  - The launch flags `--tools Bash` and `--strict-mcp-config`.
- **Codex edge**: `lease_stdio.py`, the environment program, and an `environments.toml` with
  `include_local = false`.
- **Controls these trials depend on**:
  - The built-in file tools are withdrawn and denied.
  - The passthrough list is exact and contains only control-plane commands.
  - The CLI runs in a sandbox whose only exceptions are the broker socket and, in production, the model API host.
  - The lease runs commands with the lease's environment only, so no provider key crosses into it.
  - The submission is built from the lease, and the grader is uploaded only after submission.
  - The lease is revoked at the end of the trial.
- **Still open**:
  - A real-model smoke trial per provider.
  - Where Codex runs hooks and MCP servers when a remote environment is selected.
  - Whether Minsky hooks can be passed through to the host without exposing host state to the agent's commands.

## Files

| File | Role |
| --- | --- |
| `execserver.py` | Client for `codex exec-server --listen stdio` running inside the lease. |
| `broker.py` | Host-side owner of the lease. Unix socket, mode 0600. |
| `contract.py` | The five operations, both provider adapters, and the scripted agent. |
| `lease_shell.py` | `CLAUDE_CODE_SHELL_PREFIX` target. |
| `lease_mcp.py` | MCP server exposing lease tools to Claude Code. |
| `route_hook.py` | PreToolUse hook that denies the host file tools. |
| `lease_stdio.py` | Codex environment program: a stdio pipe to a fresh exec-server in the lease. |
| `probe.py`, `clis.py` | Part 1 trials and Part 2 CLI checks. `probe.main` writes the report. |
| `summary.py` | Sanitizes the report and refuses to write it if a path or synthetic secret remains. |
| `test_native.py` | Regression tests. They skip where `sandbox-exec`, `codex` or `claude` is missing. |
