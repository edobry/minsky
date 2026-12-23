# Vercel HarnessAgent with native Claude Code and Codex, offline

**Recommendation: partial go for both providers together.** The released `@ai-sdk/harness` adapters run the real Claude Code and Codex CLIs against a local sandbox with no Vercel hosting. Both pass the same fixture trials, fresh grading and containment checks. Credentials stay out of the sandbox. Before any real trial, three gaps need custom code or controls:

1. **Minsky hooks.** The adapters deliberately turn off the CLIs' own hook systems, so Minsky's hooks cannot run through them.
2. **Subscription login.** Login mode is pinned to the vendors' hosted endpoints, so it cannot run inside a no-egress sandbox.
3. **Accidental gateway use.** A Vercel AI Gateway key anywhere in the environment silently reroutes every call to the gateway.

Findings dated 2026-12-19. The machine was macOS 27.3 on arm64 with Bun 1.4.2. Every credential used was synthetic, and no model was called.

## What was run

```sh
cd evals/feasibility/vercel
bun install --frozen-lockfile --ignore-scripts      # adapters, pinned in bun.lock (490 MB)
bun stage.ts                                        # CLIs the adapters' recipes pin (690 MB, the only network step)
                                                    # install scripts then run with Bun, confined: no network, no home, no credential CLI
bun run probe --write-summary                       # 213 checks, exits non-zero on any failure; rewrites summary.json
bun run test                                        # 12 unit tests, then the whole probe
```

Pinned versions:

- `@ai-sdk/harness`, `@ai-sdk/harness-claude-code` and `@ai-sdk/harness-codex`: 2.0.8 each (Apache-2.0).
- `@anthropic-ai/claude-code` 2.1.319 and `@openai/codex` 0.172.0. These are the exact versions the adapters' bootstrap recipes install. `stage.ts` reads them from the adapters' source rather than restating them.

The latest run passed 213 of 213 checks in 84 s of wall time. About 45 s of that is a deliberate 1.5 s cleanup re-check after each of the 30 contained auth processes, each of which itself took about 0.2–2.4 s. `/usr/bin/time -l` reported a maximum resident set of 0.76–1.09 GB across two runs; the probe process's own peak, as recorded in the summary, was about 1.0 GB.

| Trial | Native tool calls (canonical kind) | Turn | Total | Sandbox disk |
| --- | --- | --- | --- | --- |
| Claude Code, node-package | Bash(shell) → Read(readFile) → Edit(editFile) → Bash(shell) | 497 ms | 1.4 s | 1.2 MB |
| Claude Code, python-src | same | 528 ms | 1.7 s | 1.9 MB |
| Codex, node-package | shell → apply_patch(patchFiles) → shell | 516 ms | 1.6 s | 2.7 MB |
| Codex, python-src | same | 620 ms | 2.0 s | 3.4 MB |

The CLIs themselves are not copied per trial. The sandbox's offline `npm` links the staged install, so a turn includes the CLI's startup but no install.

Full per-check results are in [`summary.json`](summary.json). It is sanitized: the home directory reads as `~` and the temp root as `$TMPDIR`, and it passed `minsky security check-credentials`.

## Where authentic integration ends

Real, released code:

- `HarnessAgent` and both adapters (auth resolution, bootstrap, placeholder generation, session and turn handling).
- The Claude Agent SDK, the Codex app-server, both CLI binaries, and every tool call those CLIs made.
- The public tests, `git apply`, and the graders.

Written for this probe and labelled as such:

| Piece | Stands in for | File |
| --- | --- | --- |
| Local `HarnessV2NetworkSandboxSession` over a directory and `sandbox-exec` | a hosted sandbox provider (the adapters' required interface, implemented) | `sandbox.ts` |
| Proxy that applies the adapters' request transformations | the provider's credential-injecting egress proxy | `upstream.ts` |
| **Scripted model** answering Anthropic Messages and OpenAI Responses | inference: the only mock on the execution path | `upstream.ts`, `providers.ts` |
| OAuth token endpoint returning synthetic tokens | `platform.claude.com` / `auth.openai.com` (the adapters refresh through the host's global `fetch`, with no seam) | `auth-case.ts` |
| Keychain stub preloaded before the adapters | the OS credential stores, which no experiment may touch | `keychain-stub.ts` |
| Streamable HTTP MCP server | `minsky mcp start --http` | `mcp.ts` |

The shared host-exec baseline's scripted edit (`../host_exec.py`) was not reused as a "native" step. Here the native CLI performs the edit with its own Edit or apply_patch tool. Only the model's choice of what to call is scripted.

## One contract, two thin adapters

Both providers run the same `trial`, `grade`, containment, `authCase` and check code. The only difference is the `Provider` record in `providers.ts`. A third provider needs:

1. **A `HarnessV2` adapter** that bootstraps its CLI through `sandbox.run`, launches it through `sandbox.spawn`, and implements `prepare…SandboxAuth`. That function generates a placeholder, calls `addRequestTransformations`, and refuses a sandbox without one.
2. **A `Provider` entry** with these fields:
   - the model id
   - `directEnv` (API key plus base URL) and `loginEnv`
   - the native shell call and the native edit call
   - its MCP tool naming
   - the credential header name
3. **A wire format in `upstream.ts`** for its model API, but only if that is neither Anthropic Messages nor OpenAI Responses.

The sandbox provider's side of the contract is the `HarnessV2NetworkSandboxSession` interface. These are the members the adapters actually exercised:

- `run`
- `spawn` with stdin
- `readFile`, `writeTextFile`, `stat`
- `addRequestTransformations`
- `defaultWorkingDirectory`
- `destroy`

`getPortEndpoint` and `getPortUrl` were never called.

## Evidence per provider

Legend: **M** measured in this probe; **S** simulated (named stand-in above); **U** unsupported by the adapter or platform, with the refusal measured; **?** unverified.

| Property | Claude Code | Codex | Basis |
| --- | --- | --- | --- |
| File and process location | M | M | Every adapter command, the bootstrap and the CLI ran through the sandbox's `run`/`spawn` under its root (21–23 per trial). The repository was at `ROOT/app` (`sandboxConfig.workDir: "."`). The adapter, auth and MCP clients ran on the host. |
| Containment | M | M | The host-side file API (`readFile`, `writeFile`, `stat`, `listDirectory`) resolves symlinks and refuses any that lead out of the root, including links a sandboxed command created. Deleting a link removes the link, not its target. The following were all refused:<br>• loopback to any other port and a direct IP connection (both `EPERM`)<br>• HTTPS through the proxy (`403` on CONNECT)<br>• reads of the grader, the checkout, `~/.claude`, `~/.codex/auth.json` and `~/Library/Keychains`<br>• exec of `/usr/bin/security`<br>• writes outside the root |
| Original tool behaviour | M | M | **Claude Code:** its own Bash, Read and Edit ran.<br>**Codex:** its shell turned an `apply_patch` heredoc into a native patch item.<br>The public tests failed before the edit and passed after it, from inside the turn. |
| Secret exposure | M | M | The CLI sent only an `aisdkhc_…` placeholder, and the proxy swapped in the key. The synthetic key never appeared in the sandbox's environment, its files, or any request leaving the sandbox. After `destroy`, the placeholder buys nothing (401). |
| Cleanup | M | M | The root was removed, no process was left whose executable is under the root, and no live handles remained. Each auth case's root was still absent 1.5 s after removal. The sandbox gives every command its own process group and kills each group on `destroy`, even if the shell that started it has already exited. In an earlier run that killed only each command's shell, Codex's app-server outlived it and recreated 27 case roots. A unit test confirms that a background child of an exited shell dies on `destroy`. |
| Fresh grading | M | M | The patch was taken from `git diff` in the sandbox. It was then applied to a pristine copy, with the private grader uploaded only afterwards. Patched copies scored 1 and unpatched copies scored 0. |
| Stock isolation | M | M | Project hooks placed in the work dir did not run. The sandbox `HOME` is empty. With no `mcpServers` configured, no MCP was offered. |
| Minsky hooks | U | U | **Claude Code:** runs with `settingSources: []`, and `trustPolicy.workDirHarnessSettings` is refused. Only the adapter's own Pre- and PostToolUse hooks run.<br>**Codex:** started with `features.hooks=false`, and the same trust flag is refused. |
| Minsky MCP: registration | M | M | An HTTP MCP server was listed with `tools/list`, and its tool was offered to the model. |
| Minsky MCP: invocation | M | M | `tools/call` reached the server, and the result returned through the CLI. The adapter connects to MCP **from the host** and re-exposes the tools inside the CLI. |
| Minsky MCP over stdio | U | U | "Stdio servers are currently unsupported" (refused before the session starts). |
| Real Minsky MCP (`--http`) | ? | ? | Not run. It needs a real Minsky server and real tools. |
| Live auth with real credentials | ? | ? | Not attempted, by design. |

## Auth resolution, traced with fake inputs

Each case ran in its own process under `sandbox-exec`, with these restrictions:

- loopback-only network
- the operator's home and credential stores unreadable
- `security` not executable
- a disposable `HOME`
- the keychain stub preloaded

Results:

- **Direct mode** (explicit `auth.env`, or the host environment with no `auth`) honours `ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL`. A loopback fake endpoint works for both.
- **Accidental gateway fallback.** The default mode is `auto`. If `AI_GATEWAY_API_KEY` is present, `auto` routes every model call to `ai-gateway.vercel.sh`, even when a direct key and a base URL sit next to it. This happens whether the key comes from `auth.env` or is inherited from the host environment. Both cases were measured and the egress was refused.
- **Login mode is pinned to the hosted endpoint.**
  - Claude's transformation matches only `api.anthropic.com`, and Codex's only `chatgpt.com`, whatever base URL is set.
  - Under no egress, the turn reaches no model.
  - This is the smallest blocking interface: only TLS interception of that host would let a subscription login run offline. That is a platform limitation, not an adapter bug.
- **Host credential stores are read only with `readHostUserCredentials: true`.**
  - With the flag off and synthetic files present, both refused with "no login credential found".
  - Claude reads `.credentials.json` first and then falls back to the macOS Keychain. Codex reads the keyring only when its `config.toml` selects keyring mode.
  - With no file present, both adapters ran `/usr/bin/security find-generic-password`. The stub refused it, and the probe recorded the attempt.
  - The module-level stores use the real backends and cannot be injected through `HarnessAgent`.
- **Refresh and writeback.**
  - With an expired synthetic token and a refresh token, both adapters POSTed to their token endpoint **from the host process**.
  - Each wrote the rotated token back to the synthetic host store and called `onCredentialsRefresh` once.
  - When the endpoint answered `400 invalid_grant` (a revoked token), the turn failed closed and nothing was written back.
- **Sandboxes without request transformations** were refused with `HarnessCapabilityUnsupportedError` before any credential was used. This is the adapters' own refusal.

## Native flags and telemetry

- **The sandbox provider controls the CLI's environment.** Setting `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` / `DISABLE_TELEMETRY=1` there reached the CLI, and Claude Code then made no stray `api.anthropic.com` connection. Without those variables it does make one, and the probe refused it.
- **CLI command-line flags cannot be passed.** The adapters build the command line themselves; settings offer a fixed list such as `autoMode`, `maxBudgetUsd` and `codexConfig`.
- **Telemetry goes through the agent's `TelemetryOptions`**, which was not exercised.
- **Codex `write_stdin` stays exposed.** The adapter starts Codex with `features.unified_exec=false` precisely to remove `write_stdin`, which runs without an approval request. Codex 0.172.0 still offered `exec_command` and `write_stdin` to the model. This is recorded in `summary.json` under `tools_offered_to_model`, and the adapter's approval gate does not cover that tool.

## Platform versus adapter limitations

| Limitation | Owner |
| --- | --- |
| `sandbox-exec` cannot be nested, and its profiles filter by IP, not hostname, so host-level egress control needs the proxy | platform (macOS) |
| Subscription login needs the vendor host, and cannot be faked without TLS interception | platform (vendor endpoints) |
| No CLI hooks; project settings refused; stdio MCP refused | adapter, by design |
| Host-store backends and the refresh `fetch` cannot be injected | adapter |
| `auto` mode prefers the gateway when a gateway key is present | adapter |
| Codex still offers `write_stdin` despite the adapter disabling it | adapter vs CLI drift |
| Bootstrap runs `npm install` inside the sandbox, so it needs egress or a pre-staged package | adapter (worked around offline with a staged, version-pinned shim) |

## Remaining custom code and controls before any real trial

1. **A production sandbox provider.** Either a hosted one, or this local design hardened. The proxy must swap credentials by exact host match, and egress must be denied by default. Every process a session started must be killed on `destroy`, including its whole process group, which this probe does. Neither adapter stops Codex's app-server when a turn is aborted. A host-side file API must refuse symlinks that lead out of the sandbox. This probe resolves links before each operation, which leaves a race: a sandboxed process could swap a path component for a link between the check and the use. A production provider should do its file operations inside the sandbox instead.
2. **Always pass an explicit `auth` with `mode: "direct"` or `"login"`.** Never rely on `auto`, and strip `AI_GATEWAY_API_KEY` / `VERCEL_OIDC_TOKEN` from the host environment.
3. **Keep `readHostUserCredentials` off,** or run the adapter in a process whose Keychain access is denied, as here. Otherwise refresh writes rotated tokens back to the operator's real store.
4. **For subscription login,** an allow-listed egress path to the vendor host plus a decision on refresh writeback. Neither was tested live.
5. **Minsky hooks** must be re-implemented as host-side `HarnessAgent` tool gates or approval policy, because the native hook systems are off. Before relying on Codex's approval gate, `write_stdin` must be resolved.
6. **Minsky MCP** must be served over Streamable HTTP and be reachable from the host. Its tools would then run on the host, not in the sandbox, which changes what "contained" means for MCP side effects.
7. **Pin and stage the CLIs.** The adapters pin Claude Code 2.1.319 and Codex 0.172.0, which differ from the operator's installed 2.1.353 and 0.179.0.

## Files

- **`stage.ts`:** stages the pinned CLIs. Their install scripts run with Bun under the same profile builder as the probe's sandbox, with no network, a disposable home, writes confined to the staging directory, and `/usr/bin/security` not executable.
- **`sandbox.ts`, `upstream.ts`, `mcp.ts`, `keychain-stub.ts`:** the stand-ins described above.
- **`providers.ts`:** the common contract.
- **`trial.ts`:** fixture trials, fresh grading and containment checks.
- **`auth.ts` / `auth-case.ts`:** contained auth and capability cases.
- **`probe.ts`:** runs everything and holds the expectations.
- **`fixture.ts`:** fixture discovery, the scripted edit and summary sanitization, with no adapter imports.
- **`platform.ts`:** the macOS-only refusals measured as probe checks: a write outside the root under the trial profile, and the staging profile's refusals of home reads, outside writes, `security` and network.
- **`unit.test.ts`:** 12 platform-independent unit tests.

`unit.test.ts` runs in the repository's CI (`bun run test:evals-vercel` from the repo root, on Linux). It imports only Node builtins and type-only adapter imports, because CI never installs this directory's own dependency tree. Its commands run without `sandbox-exec`, so it tests the sandbox's logic (path resolution, environment, process tracking, revocation, the proxy's matching, fixture discovery, and the check logic in `platform.ts`). The kernel profile's actual refusals need macOS, so they are probe checks instead, as are the trials and auth cases. Run `bun run test` here on macOS for both. `evals/` stays outside the repository's lint, format and typecheck scope; typecheck with the repository's `tsgo -p tsconfig.json`.
