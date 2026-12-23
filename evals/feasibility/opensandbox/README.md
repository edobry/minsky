# OpenSandbox and Harbor for Claude Code and Codex: offline feasibility probe

Run on 2026-12-19, on macOS 27.3 (arm64) with Docker 29.10.2. Every credential used was synthetic. No model was
called, no image was pulled, and no sandbox container was created.

## Recommendation: partial, for both providers together

- **Go:** one execution contract for both providers. The provider runs on the host, the task commands run in
  the sandbox through a single stdio MCP tool, `sandbox_exec`, and grading happens on a fresh copy. Claude Code
  and Codex both register this contract with their own signed-in CLIs, and both fixture layouts pass end to end:
  the public test fails before the fix, passes after it, the patched fresh grade returns reward 1 and the
  unpatched one returns 0. The sandbox in this run is a stand-in, so the contract is proven and the backend is
  not.
- **No-go:** Harbor's `OpenSandboxEnvironment` on OpenSandbox's local Docker runtime as a real-trial backend.
  Harbor can't express model-only egress, can't revoke egress mid-run, never enables the credential vault, and
  defaults to a 24-hour sandbox TTL. OpenSandbox's Docker runtime also publishes an unauthenticated execd to
  host ports, and refuses `secureAccess`.
- **Path forward:** OpenSandbox on Kubernetes. That runtime has execd token auth and `secureAccess` through the
  gateway, and it is the runtime the Kubernetes Agent Sandbox path uses. The `exec_mcp` backend would drive
  the SDK directly rather than through Harbor's adapter.

## Run it

From `evals/`. The only network use is `uv sync`, which runs once.

```sh
uv sync --locked --project feasibility/opensandbox
uv run --locked --offline --project feasibility/opensandbox \
  python -m feasibility.opensandbox.probe --summary feasibility/opensandbox/summary.json --lock-wait 60
MT5488_SERVER=1 uv run --locked --offline --project feasibility/opensandbox \
  python -m unittest -v feasibility.opensandbox.test_probe
```

`--skip-server` leaves out the real-server section, which is the only part that uses Docker. Without
`MT5488_SERVER=1`, the test suite skips its real-server test.

## Pinned versions

| Component | Version |
| --- | --- |
| Harbor | 0.29.0, the same pin `evals/` uses |
| OpenSandbox Python SDK | 1.3.1 |
| `opensandbox-server` | 1.3.1, Docker runtime |
| execd and egress images | `opensandbox/{execd,egress}:release-1.3.0`, named in the config, never pulled |
| Claude Code | 2.1.353, `/opt/homebrew/bin/claude` |
| Codex | codex-cli 0.179.0, `/opt/homebrew/bin/codex` |
| Python | 3.13.18 |
| Bun | 1.4.2 |

The probe resolves each CLI once from `PATH`, skipping entries under `node_modules` (a repo-local
`node_modules/.bin/codex` 0.152.1 used to shadow the Homebrew one), and uses that binary for the version check
and every trial. Versions are checked first: if either CLI is missing or does not report the version above, or
a Python package differs from `uv.lock`, no further evidence is collected, the recommendation is withheld, the
evidence matrix is skipped, and the command exits 1. A section that raises is handled the same way. Any existing summary
file is deleted at the start, so a run that fails part-way never leaves an earlier result behind.

## Timings and resource use

The whole run took 17.1s wall time and peaked at 310 MB resident (2026-12-19). The table breaks that down by section.

| Section | Seconds | Where the time goes |
| --- | --- | --- |
| Harbor capability checks | 0.2 | |
| Wire capture | 3.5 | Harbor gives up after 3 create attempts. An earlier run on the same day took 38.6s here, with the extra time in the SDK's HTTP client winding down after the failure; that run also held under a sandbox-exec profile denying non-loopback egress, so the delay was not an outbound attempt. The variance is unexplained. |
| Real server | 4.9 | Startup through the read-only Docker proxy, Harbor's own refused create, five refusal requests, then shutdown. |
| Harbor agent recording | 1.3 | |
| Four provider trials | 5.8 | 1.3 to 1.7s each. Registering the MCP server takes 0.15s on Codex and 0.35s on Claude Code. |

Disk use: 514 MB for the uv environment (`.venv`, git-ignored). No images were pulled, and 219 GiB was free
at the start.

## What ran, and how authentic each part is

Every result in `summary.json` carries one of these labels: **measured** (the real component ran),
**simulated** (a named stand-in replaced a component), **unsupported** (the component refused, or has no way
to say it), or **unverified** (not exercised, with the reason stated).

| Part | Real | Stand-in | Module |
| --- | --- | --- | --- |
| Harbor adapter checks | Harbor `OpenSandboxEnvironment` | none | `wire.py` |
| Create request on the wire | Harbor, the SDK, and HTTP | a loopback endpoint that records the request and answers 400 | `wire.py` |
| Server refusals | `opensandbox-server` 1.3.1 talking to the Docker daemon | none; every request is refused before Docker work | `server_probe.py` |
| Harbor's native agents | Harbor's `claude-code` and `codex` agent classes | a recorder in place of the sandbox handle, so nothing executes | `harbor_agents.py` |
| Provider registration | the `claude` and `codex` CLIs in a disposable home | none | `providers.py` |
| Tool invocation | the MCP server, `ExecBridge`, the fixture tests, `make_patch`, and grading | a scripted client in place of the model; `FakeEnvironment` from `feasibility/host_exec.py` (macOS sandbox-exec) in place of the container | `trials.py`, `exec_mcp.py` |

Authentic integration ends at two points. On the Harbor/OpenSandbox side it ends at the server's validation
layer: no sandbox exists. On the provider side it ends at registration and a scripted call to the tool: no model
chose to call `sandbox_exec`. The probe imports `FakeEnvironment`, the fallback mock in `feasibility/host_exec.py`, rather than
copying it, and every result built on it is labelled simulated.

## Findings

### Harbor's adapter (measured)

- **Prebuilt images only.** Harbor accepts a task with `docker_image`. It refuses a Dockerfile-only task
  (`ValueError: ... requires a prebuilt image`), a compose task (`... does not support docker-compose tasks
  yet`), and a task with neither (`FileNotFoundError`).
- **Network is all or nothing.** The adapter reports `disable_internet=True`, `network_allowlist=False` and
  `dynamic_network_policy=False`.
  - With the network disabled, Harbor sends `defaultAction=deny, egress=[]`.
  - With the network public, Harbor sends no policy at all.
  - An allowlist such as `api.anthropic.com` is refused by Harbor's own validation: *"network_mode='allowlist'
    is not supported by EnvironmentType.OPENSANDBOX environment"*.
  - So model-only egress can't be expressed, and there is no phase switch that would allow timed revocation.
- **What goes on the wire.** The create request carries:
  - `timeout: 86400` and `resourceLimits {cpu: "1", memory: "2Gi"}`;
  - `secureAccess: false`;
  - no `credentialProxy` field;
  - the provider key as plaintext in `env.ANTHROPIC_API_KEY`.

  The OpenSandbox API key travels in the `OPEN-SANDBOX-API-KEY` header. Harbor retries a refused create 3
  times.

### OpenSandbox server, Docker runtime (measured, and nothing was created)

The server reached Docker only through a read-only proxy (see Safety controls): 43 reads were forwarded and it
attempted no mutation. Before startup, no container carried the `opensandbox.io/id` label, and none did
afterwards. The server process exited on SIGTERM and was reaped. Each refusal below is required, not just
recorded: the probe stops at the first request that is not refused with the expected message.

| Request | Result |
| --- | --- |
| List sandboxes without the API key | 401 |
| List sandboxes with the API key | 200, empty |
| Harbor's own create, with its defaults | refused: *"Sandbox timeout 86400s exceeds configured maximum of 3600s"* |
| `secureAccess: true` | 400: *"secureAccess is not supported when runtime.type='docker'. Use the Kubernetes runtime"* |
| `extensions.poolRef` | 400: *"poolRef is not supported by the Docker provider"* |
| `credentialProxy.enabled` with a default-deny, model-only policy | 400: *"credentialProxy.enabled requires server [egress].mode = "dns+nft""* |
| `GET .../networkpolicy` and `GET .../credential-vault` on an unknown sandbox | 404 with the key, 401 without |

The last row shows that the routes for egress revocation and for the vault exist and require
authentication. What they actually do needs a live sandbox.

### Why no live sandbox (blocker)

In bridge mode the Docker runtime publishes execd (port 44772) to host ports, and with a network policy it
also publishes the egress sidecar's API (`services/docker/networking.py`). execd token auth and `secureAccess`
exist only on the Kubernetes runtime, and Docker refuses `secureAccess`, as the table above shows.
`publish_host = "127.0.0.1"` narrows the exposure to loopback, but every host process could still reach an
unauthenticated remote-exec endpoint, and this task forbids exposing one.

That is a platform limitation of the Docker runtime, not of Harbor. One of these would clear it:

- OpenSandbox on Kubernetes, with execd auth and `secureAccess` through the gateway, which is also the Agent
  Sandbox path;
- an authenticating proxy in front of execd.

The credential vault needs `[egress].mode = "dns+nft"` as well. That mode programs nftables inside a sidecar
holding `NET_ADMIN`. It is a server-config prerequisite, not something a request can turn on.

### What Harbor's stock agents would put in a sandbox (measured by recording)

| | claude-code | codex |
| --- | --- | --- |
| Commands sent | 10, 6 of them as root | 15, 8 of them as root |
| Install egress | `downloads.claude.ai`, the distro package mirror, and whatever hosts the downloaded installer picks | `raw.githubusercontent.com` (nvm) and the npm registry |
| Credential | `ANTHROPIC_API_KEY` in the exec env | `OPENAI_API_KEY` in the exec env, then written to `auth.json` inside the sandbox |
| Approvals | `--permission-mode=bypassPermissions` | `--dangerously-bypass-approvals-and-sandbox` |

For both agents, the credential never appeared in command text. Running the stock agents therefore needs
install and model egress, which Harbor can only grant as fully public, and it puts the credential inside the
sandbox. That combination is what the vault is meant to prevent, and Harbor can't turn the vault on.

### Codex native exec

Codex 0.179.0 accepts `shell_tool = false` and the setting takes effect. `unified_exec = false` does not: the
CLI reports its effective state as `true` through all four channels tried.

- `[features] unified_exec = false` in `config.toml`
- `-c features.unified_exec=false`
- the global `--disable unified_exec`
- `codex features disable unified_exec`, which writes the key itself

A native exec tool therefore stays available to Codex. Keeping execution on `sandbox_exec` then depends on
instructions, or on Codex's own host sandbox, which this probe didn't exercise. Codex 0.152.1 behaves the same
way.

## Per-provider evidence

"Same" means the cell matches the Claude Code column.

| Dimension | Claude Code | Codex |
| --- | --- | --- |
| File and process location | simulated: edits land on the host checkout and commands run in the environment | same |
| Containment | simulated: no network, grader unreadable, credential unreadable, no write to the host; the MCP server was launched with the synthetic token in `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `OPENAI_API_KEY` and `CODEX_API_KEY`, and a working `env` inside the environment did not show it (a negative-control test shows `env` does show a token that is passed); OpenSandbox's own isolation is unverified | same |
| Original tool behaviour | unverified: `permissions.deny=[Bash]` is written, and enforcing it needs a live session | unsupported: `unified_exec` can't be disabled; `shell_tool` can |
| Secret exposure | measured: Harbor puts the key in the sandbox env as plaintext; the host path keeps the token out of the sandbox (simulated); the vault isn't available through Harbor or on Docker with `dns` egress; live auth is unverified | measured: the same, plus `auth.json` written inside the sandbox |
| Cleanup | measured: the MCP server exits and is reaped; the OpenSandbox server is reaped and created no containers; sandbox kill is unverified | same |
| Fresh grading | simulated: reward 1 patched and 0 unpatched on fresh copies; a tamper marker was confirmed written in the agent's environment and was absent from both grading copies; the grader is uploaded only after the patch | same |
| Stock isolation | unsupported: no allowlist, and the stock agent needs install egress | same |
| Full Minsky hooks | unverified: one deny-Bash `PreToolUse` hook command was run on a synthetic payload and denied; the full set needs a live session and, on the Harbor path, the hooks and Bun inside the image | unverified: the `hooks` feature is on, and no hook was exercised |
| MCP | registration measured: `claude mcp add`, read back from config, health check reports Connected; tool list is `sandbox_exec`; invocation simulated | registration measured: `codex mcp add`, read back with `mcp get --json`; Codex's `mcp list` does no health check, so the probe's client did the handshake; invocation simulated |

Registration and invocation are reported separately. Registration means the provider stored the command and
the server answered `tools/list`. Invocation means a scripted client called the tool, not a model.

## What a third provider must implement

The registration adapter in `providers.py` is the only provider-specific code. A third provider needs three
things:

1. `register`: add the stdio server with the provider's own CLI or config.
2. `read_back`: return the command the provider actually stored.
3. `contain`: deny the provider's native shell, and report whether the CLI honours that.

`exec_mcp`, `ExecBridge`, the fixtures, patch extraction and grading are all shared.

## Custom code and controls needed before any real trial

1. A runtime with authenticated exec: OpenSandbox on Kubernetes, or an authenticating proxy in front of execd.
2. An OpenSandbox backend for `exec_mcp` that calls the SDK directly. It would use `Sandbox.create` with a
   default-deny policy, `patch_egress_rules` and `delete_egress_rules` to revoke egress mid-run, and
   `credential_vault` with a `dns+nft` egress server. The alternative is Harbor adapter changes adding
   allowlist support, dynamic policy and `credential_proxy`.
3. A bounded sandbox TTL instead of Harbor's 24-hour default.
4. Codex: a way to remove `unified_exec`, or a hook or exec policy that denies it, verified live.
5. Claude Code: confirm `permissions.deny=[Bash]` and the `PreToolUse` hook in a live session.
6. Live authentication for both CLIs through the vault, which this probe didn't attempt.
7. The full Minsky hook set, run and verified where the provider runs.

## Safety controls used

- Every provider CLI call, including `--version`, runs under sandbox-exec. Network access is denied, as are
  keychain lookups and reads of the real `~/.claude`, `~/.claude.json` and `~/.codex`. Each CLI runs against a
  disposable home.
- The real server runs on 127.0.0.1 on an ephemeral port, with a synthetic API key and a disposable HOME,
  sqlite store and config. Its bind-mount allowlist is an empty directory.
- The server step refuses to run unless the installed versions match the pins, because the refusal ordering it
  relies on was read from those versions.
- It holds an exclusive `fcntl.flock` on `~/.local/share/minsky-eval-runs/architecture-probes.lock`, retrying
  without blocking until `--lock-wait` seconds pass, and checks for at least 12 GiB of free disk.
- It requires the current Docker context to be a local Unix socket owned by this user, then puts a read-only
  proxy in front of it. The proxy forwards GET and HEAD and answers every other method with 403, so the server
  cannot create, start, stop or remove anything even if a request under test were accepted. The container
  count before and after goes through the same proxy, so both checks see the daemon the server sees.
- The Docker daemon version is read inside this step, through the proxy; with `--skip-server` Docker is not
  contacted at all.
- The probe validates every claim its recommendation cites before writing one. Each observation a finding states
  (the captured create request and its network policy, Harbor's capability refusals and sent policies, each stock
  agent's credential variables, credential file, bypass flags and install hosts, the server postflight) is pinned
  in `probe.EXPECTED_FINDINGS` and compared exactly. The server refusal set must be complete, so
  `--skip-server` always yields a withheld report. The trial results are checked too (coverage of both providers
  and both layouts, fail-then-pass, fresh-copy rewards, tamper and canary controls, cleanup, and the Codex feature
  reading). On any failure, or if any step raises, the verdict is `withheld`, a report is still written, and
  the command exits 1.
- It refuses to start if any container already carries `opensandbox.io/id`, because the server's startup
  routine would adopt and expire such containers. It fails the run if the proxy refused any mutation, if the
  count changed, or if the server was not reaped.
- No image pulls, Docker restarts or prunes. The only resources created were temporary directories and
  processes, all removed.
