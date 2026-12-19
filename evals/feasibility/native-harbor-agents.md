# Native Harbor agents versus a host-side execution bridge

**Recommendation: do not move to Harbor's installed Claude Code or Codex agents. Keep the signed-in clients on the host, run their commands in the trial's own task container through `environment.exec`, and grade by replaying the patch into a fresh container.**

- The installed agents put the subscription credential inside the task container. Claude Code gets an OAuth token as an environment variable, and Codex gets `auth.json` uploaded into the container. That breaks the rule that no secret enters a container.
- The host-side design keeps credentials, Minsky hooks and the Minsky MCP server on the host, as they are today. The container needs no network.
- The second Docker development container goes away, along with its capacity accounting and toolchain mounts. Commands run in the task image, which already holds the project's own tools.
- The patch must then be graded in a fresh container, because the agent's commands can change the container it ran in. Upstream's `patch_replay.py` already does this.
- What still has to be built is small: a bridge of about 60 lines from the existing `./dev` request queue to `environment.exec`, plus moving the patch replay into a fresh environment. No new framework is needed.

Saying yes to this means agreeing that `evals/agent/development.py`'s separate container is replaced, not extended. Each part has been checked offline only. No live trial has run this design.

## What was compared

| Topic | A. Installed agents (Harbor `claude-code` / `codex`, upstream `locked_*`) | B. Host client + `environment.exec` + fresh replay | C. Current development bridge |
| --- | --- | --- | --- |
| Where the client runs | In the task container | On the host | On the host |
| Credentials | In the container: Claude `CLAUDE_CODE_OAUTH_TOKEN` in exec env; Codex `auth.json` uploaded | Host only | Host only |
| Network in the agent phase | Needs inference hosts allowlisted from the container, plus network at install unless the binary is uploaded | None for the container | None for the dev container (`--network none`) |
| Permissions | `bypassPermissions` with `IS_SANDBOX=1`, full shell in the container | Same host tool limits as today; commands run as argv in the container | Host tool limits; fixed `./dev` commands only |
| Project test tools | The image's own | The image's own | A second container from the same image, plus mounted Bun and per-repository `TOOLCHAINS` |
| Telemetry | Harbor ATIF trajectory, built in | The client's own stream as today (`client.py` accounting); no ATIF | Same as B |
| Fresh grading | Upstream adds `model.patch` capture and `PatchReplayAgent` | Required: replay into a fresh container | Not needed for the dev container, but `adapter.py` replays into the same task container the agent never touched |
| Minsky hooks and MCP | Would need Minsky, Bun, the `minsky` binary and its state inside a Linux container, or an MCP connection from the container to the host | Unchanged: host-side, under `sandbox-exec` with a separate HOME | Unchanged |

### A. Installed agents: no-go

Primary source: Harbor 0.29.0 as installed from `evals/uv.lock` (`harbor/agents/installed/`).

- **Credentials enter the container.** `claude_code.py` resolves `CLAUDE_CODE_OAUTH_TOKEN` from the host and passes it in the environment of the in-container command, dropping the API key so the CLI uses the subscription (around lines 2337-2404). `codex.py` resolves `CODEX_AUTH_JSON_PATH` (default `~/.codex/auth.json`) and copies the file into a secrets directory inside the container (around lines 2136-2175). The terminal-bench-science guide (commit `034cf34e`, `CONTRIBUTING.md` lines 874-902) describes exactly this: "Harbor runs the vendor CLI *inside* the task container ... you just have to get the credential in."
- **The container needs network.** With an installed agent, model calls leave from the container. `trial/trial.py` (around lines 295-320) adds the agent's inference hosts to a restricted agent-phase policy, which needs an environment that can change network policy after start. The pinned tasks declare `[agent] network_mode = "no-network"`. Upstream `locked_codex.py` also downloads the Codex release during setup and falls back to uploading a bundled tarball. `locked_claude_code.py` pipes the bootstrap script from `downloads.claude.ai` into bash.
- **Minsky parity is the expensive part.** The Minsky arm runs TypeScript hooks with Bun from a Minsky checkout and starts `minsky mcp start` against local state (`client.py` `claude_options` and `setup`). Doing that inside a Linux task image means putting Minsky and its state into the graded container, or opening a network path from the container to the host. Both go against the current boundary.
- **The pinned upstream subclass does not match Harbor 0.29.0.** `LockedClaudeCode.install` (SWE-bench_Pro-os `66f92766`) calls `self._installed_claude_satisfies_version`, and Harbor 0.29.0's `ClaudeCode` does not define it. This was found offline by checking for the attribute. The install was not run. `LockedCodex` and `PatchReplayAgent` import and expose what they override.
- **What A does well:** the image's own tools with no bridge, built-in ATIF telemetry and Harbor's built-in timeouts.

### B. Host client, `environment.exec`, fresh replay: go

Upstream already uses this split. `v2/tooling/host_mini_swe.py` (`66f92766`) runs the model loop on the host and runs only bash commands in the sandbox. Its docstring says: "the sandbox needs NO network at all ... the API key never enters the sandbox." Harbor supports this too: `trial.py` skips the inference allowlist for an agent that is not a `BaseInstalledAgent` ("Host-side inference does not need sandbox egress permissions").

How each mechanism compares with the canonical pattern:

- **Command execution:** this extends `host_mini_swe.HarborSandboxEnvironment`. That class can route every command because mini-swe-agent has only one tool. Claude Code and Codex use their own local file tools, so edits stay in the host checkout and only explicit `./dev` commands cross to the container. The bridge therefore syncs changed files before each command, as `development.Bridge.sync` does today, and then calls `environment.exec`.
- **Grading:** this matches `patch_replay.PatchReplayAgent`. The patch is applied with `git apply` to a pristine image, and the verifier then uploads `tests/` and runs. Harbor's verifier uploads the tests after the agent phase (`verifier/verifier.py` around line 220). The private grader data is therefore absent while the agent works.
- **Submission:** this matches the current `adapter.make_patch`. The host checkout is the submission. Test, tool and configuration paths are dropped.

### C. Current development bridge

`development.instance` starts a second container per trial from the task image with `--network none`. It admits it against Docker memory (`capacity.admitted`, from mt#5445) and mounts Bun and per-repository tools. `Bridge` serves `./dev` requests from a file queue with `docker exec`. The prompt names the public tests from the profile (`development.prompt`); mt#5470 is removing those hints. Every new repository needs a `TOOLCHAINS` entry and a `DEV_MEMORY_MB` figure, which is the work mt#5466, mt#5467 and mt#5468 are doing now. Design B removes the second container and the memory accounting. It keeps the request queue, the host-side hooks and the checks for unexpected changes.

## Smallest remaining gap

1. **An exec bridge into the task container.** `ExecBridge` in `host_exec.py` is a prototype: sync the host edits, then run argv through `environment.exec`. In production it would replace `development.instance` and the `docker exec` calls in `Bridge.invoke`. It would keep the `.bench` queue and the `agent/dev` shim the clients already call.
2. **Grade in a fresh environment.** Today `adapter.py` applies the patch to the trial's task container. Once commands run in that container, the replay has to move to a pristine one, using the `PatchReplayAgent` pattern or a second Harbor trial with `-a patch_replay`.
3. **Decide what `./dev` allows.** In design B a command runs only in the container, which has no network and no credential. The fixed `check` / `lint` / `test` list could become a general argv. That is a containment change and needs its own decision. The prototype allows any argv in the container and nothing on the host.

Out of this study's reach: whether the Codex arm's host shell (`codex exec -s workspace-write`, `client.py` around line 290) should be limited to `./dev` the way Claude's is (`Bash(./dev:*)`). The study does not verify how Codex limits commands.

## Offline proof

`evals/feasibility/host_exec.py`, checked by `evals/feasibility/test_host_exec.py`:

```
cd evals
uv run --locked python -m feasibility.host_exec               # JSON report, exit 0 when every check holds
uv run --locked python -m unittest feasibility.test_host_exec
```

**Everything it reports is mock evidence.** The "container" is a directory run under macOS `sandbox-exec`, with no network, writes limited to that directory and a fake credential directory it cannot read. It exposes the `exec`, `upload_file`, `upload_dir` and `download_file` methods of Harbor's `BaseEnvironment` and returns Harbor's own `ExecResult`. The "model" is a scripted edit read from a `fix.json` outside the repository. The credential is a fake token string, put both in a host file and in the host process's environment. Docker, Harbor's runner, the real clients and any network endpoint are not involved.

For each of two layouts (a Python `src/` package tested with unittest, and a Bun package with a `test` script and `__tests__/`), the probe:

1. gets the source the way `adapter.py` does: `git archive` in the environment, download, and `adapter.prepare`;
2. chooses the public command from the checkout's own metadata (`package.json` `scripts.test`, or `test_*.py` files). No task hint or test filename is supplied. It runs the command (fails), applies the scripted edit, and runs it again (passes), with the edit synced through `ExecBridge`;
3. checks containment. A network connect and a read of the host credential file are refused by the sandbox: the probe requires the "not permitted" error and does not count other failures. A write outside the environment is refused. A symlink in the checkout is refused by the sync. The token is absent from the environment's variables and files;
4. leaves a planted file in the agent's environment, builds the submission with `adapter.make_patch`, replays it into a fresh environment and only then uploads the private grader tests. The result is reward 1. The planted file is absent from the fresh environment, and the unpatched control gets reward 0.

**Boundary it captures:** an edit made by a command inside the environment (for example a formatter or codemod run through `./dev`) changes only the container's copy and never reaches the patch. The probe reports it as `boundary_container_edit_reaches_patch: false`. A client must make edits with its own file tools.

**Negative control:** with the sandbox's file rules removed (network still denied, so no live connection is attempted), `credential_read_refused` and `host_write_refused` both turn false for both layouts. That shows those checks can fail.

## Subscription use

The terminal-bench-science guide ends its subscription section with: "subscription terms are for interactive use; keep this to developing and debugging your own task, not bulk evaluation." That is one project's guidance, not a provider policy. Designs A and B both run trials on the signed-in subscription, so the choice between them does not change this question. How much subscription use the evaluation matrix should make is a separate decision.

## Sources

- Harbor 0.29.0, from `evals/pyproject.toml` and `evals/uv.lock`, read from the installed package.
- `scaleapi/SWE-bench_Pro-os` at `66f92766bba642462d4bbe5479e83f91f9211862` (MIT), `v2/tooling/`: `locked_claude_code.py` (sha256 `f379bc78ec7e…`), `locked_codex.py` (`73eb3cc47fc5…`), `patch_replay.py` (`5c8b344de371…`), `host_mini_swe.py` (`750357bea9c6…`), fetched with `gh api` at that commit.
- `harbor-framework/terminal-bench-science` at `034cf34e3236a3b98ef3db445424b0535eed70f4`, `CONTRIBUTING.md`.
- This repository: `evals/agent/adapter.py`, `client.py`, `development.py`, `profile.py`, `local.sb`.

Nothing here claims live compatibility. Neither the real clients against design B nor the upstream locked agents against Harbor 0.29.0 have been run.
