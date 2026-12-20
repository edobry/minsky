# Native Minsky hooks and MCP through @ai-sdk/harness

**Recommendation: GO for a later matched trial on each provider's existing subscription, for Claude Code and for Codex, using the provider-side extension. It needs no adapter change. Keep the 7- and 11-edit adapter patch as the upstream proposal.**

- The released adapters (2.0.8) run no repository or user hooks, on either CLI. Every public setting was measured: none restores them.
- One-time work: a sandbox-provider wrapper (`treatments.ts`, under 100 lines) that puts the real hooks where each CLI reads them. With it, the real Minsky hooks fire on shell commands and native edits, deny correctly, and the model recovers. The real Minsky MCP server is invoked over authenticated HTTP. This holds on the hook fixture and on the NodeBB, Element and Ansible checkouts.
- Per repository: copy the checkout into a Minsky-session-shaped path. There are no repository code changes, no image changes, and no task-specific commands.
- Codex needs one more step that Claude Code does not. It runs a hook only when the user `config.toml` trusts that hook's content hash, so the wrapper asks the CLI for the hashes and writes them.
- Nothing here is a solve. The model is a fixed script, and every edit is a scripted edit.

Accepting this means agreeing that the matched trial uses the extension path, and that the trial's first run must re-measure everything below with a real model and real subscription login.

## What was run

`probe.ts` drives the real `HarnessAgent` with each real adapter, against the CLIs the adapters' own recipes pin:

- **Model:** a scripted local model, `../vercel/upstream.ts`, imported read-only. It issues the same generic sequence every time and never reads the task:
  1. `git log`, which a Minsky hook denies inside a session workspace.
  2. `ls`, the recovery step.
  3. An edit to a file with a generation banner, which a Minsky hook denies.
  4. A real edit to an existing file.
  5. A call to the real Minsky MCP tool `debug_echo` with a fresh nonce.
- **Sandbox:** the CLIs run in `../vercel/sandbox.ts`'s macOS `sandbox-exec` sandbox (no network except the local scripted model, HOME unreadable, `/usr/bin/security` denied). the sibling `../vercel` probe's keychain stub is the probe's first import, and the summary records any credential-store attempt.
- **Hooks:** the hooks are the real `.claude/hooks/block-git-gh-cli.ts` and `check-generated-file-edit.ts`. They are bundled with `bun build` and run unchanged. A recorder shim logs each invocation and passes the hook's output through untouched. Its log line is a **marker**: by itself it is never counted as a hook "firing". Each positive claim needs a second, independent signal:
  - "denied" also needs the protected file unchanged on disk, and the hook's reason in the next model request;
  - "MCP invoked" needs a `tools/call` at the server, a challenge string used nowhere else in the script back at the model, and no error result for that call;
  - "native edit" needs the CLI's own edit tool (Claude `Edit`, Codex `apply_patch`) reported in the harness stream, the target holding exactly the scripted one-line change, and no shell fallback. Codex reports a heredoc patch sent through the shell as `apply_patch` too, so the edit path is checked separately: a run with an off-catalog model (`MT5495_CODEX_MODEL=gpt-5.2-codex`), which forces the fallback, fails `native_edit.no_shell_fallback` and the edit-hook checks.

  Shell steps are checked for having actually run, matched to the command that produced the output. `ls` echoes a token built by shell arithmetic (`$((6*7))`), so only an executed command can produce it. `git log` is sent exactly as a model would write it, because the real hook denies a compound `git log … && echo …` even outside a session workspace. Its success is the checkout's HEAD line, read on the host, arriving at the model. The scope control requires git to have run, not merely not to have been denied.

  Run-level controls are checks too, and any failure sets exit 1: the MCP server must answer an unauthenticated request with 401 both at the recorder and directly at its own listener, the credential-store stub must record zero attempts, the MCP server must exit cleanly with its state removed, each checkout's container must be confirmed removed, and the bare-CLI control below must hold.
- **Bare-CLI control:** a stock adapter's silence only counts if the configuration it ignored would have worked. So the stock rows place a complete natural config for both sources:
  - the repository's `.claude/settings.json` and `.codex/hooks.json`;
  - the user's `~/.claude/settings.json` and `~/.codex/hooks.json`.

  Codex keeps trust only in the user `config.toml`, so that file enables hooks and trusts each source's `hooks.json` by hash. For the repository source it also marks the checkout a trusted project, without which Codex ignores project-local config.

  Each bare CLI (`claude -p`, `codex exec`) then runs each source alone, with no adapter, against the same scripted model in the same sandbox. The real git hook fires and denies for the repository source alone and for the user source alone, and git does not run. With no config placed, nothing fires and git does run: the checkout's HEAD line reaches the model. The control runs on its own disposable fixture whenever any stock row runs, and a missing provider/source result fails the run. Silence under the stock adapter is therefore the adapter's doing, not an untrusted or malformed config.
  `verdict.ts` fails any trial where one signal appears without the other.
- **MCP:** the real Minsky MCP server is the repository's built bundle, run as `minsky mcp start --http --require-auth`. It uses an empty environment, a temporary HOME/XDG/`MINSKY_STATE_DIR` (so no personal config or database), and a synthetic bearer token. An unauthenticated request gets 401. A recorder in front of it refuses requests without the token.
- **Checkouts:** the real-task checkouts are `/app` copied out of the cached SWE-bench Pro images, from a container that is created but never started (`--network none`) and removed straight after, all under `architecture-probes.lock`. Nothing was pulled or built, so `hard51-tools.lock` was never needed. Dependency trees are left out, and the probe refuses a checkout carrying grading scripts at its root. NodeBB was the development repository. Element and Ansible were run only after the code was frozen; they test onboarding, not model performance.

## Results

Cell values: **M** measured (by this probe, offline); **S** simulated (stand-in, see column); **B** blocked (with the proof); **U** untested.

| Question | Claude Code | Codex | Evidence |
| --- | --- | --- | --- |
| Stock adapter runs repo/user hooks | M: no | M: no | The `stock` rows: a complete hook config in the work dir and in HOME, in both CLIs' formats (Codex with trust entries), never fired, and the generated file was edited. The bare-CLI control shows that same config fires without the adapter. The stock Codex adapter also points `CODEX_HOME` at its own directory and wipes it, so a user `~/.codex` is never read. |
| Public settings restore hooks | B | B | `public-config` rows. Claude: `settingSources: []` ignores `CLAUDE_CONFIG_DIR` settings. Codex: `codexConfig` accepts `features.hooks` and inline hooks, but Codex will not run an inline hook: see the trust table. |
| Provider-side extension restores hooks | M: yes | M: yes | `provider-extension` rows. |
| Minimal adapter patch restores hooks | M: yes | M: yes | `patched` rows. |
| Real hook fires on shell commands | M | M | Hooks fired (shell). |
| Real hook fires on native edits | M (`Edit`) | M (`apply_patch`) | Hooks fired (edit). |
| Deliberate deny, then recovery | M | M | Denied, unchanged generated file, reason at the model, later edit made. |
| Hook decides by its own rules, not by a marker | M | M | Scope control: the same treatment outside a session workspace lets git through. |
| Real Minsky MCP invoked | M | M | MCP invoked + echoed. |
| Sandbox-native edit tools work on an unknown checkout | M | M | Native edit on NodeBB, Element and Ansible, with no per-repository setup. |
| Model behaviour | S | S | Scripted; a real model may never choose the denied commands. |
| Subscription login, rate limits | U | U | No real credentials by design. |
| Docker task container as the sandbox | U | U | Checkouts ran under the local macOS sandbox. Harbor placement is a separate study. |
| A third CLI | U | U | Not attempted. See below. |

<!-- generated:begin (bun report.ts) -->
Generated from `summary.json`: 28/28 trials passed every check, 14/14 run-level checks passed; live model calls: 0; host credential-store exec attempts: 0.

**Every trial**

| Repo | CLI | Treatment | Placement | Passed | Hooks fired (shell / edit) | Denied (git / generated) | Deny reason reached model | Generated file changed | Native edit (tool calls / exact / path) | MCP invoked + echoed | ms |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| fixture | claude-code | stock | session-shaped | yes | 0 / 0 | 0 / 0 | no / no | yes | 2 / yes / Read + Edit tools | yes | 808 |
| fixture | claude-code | public-config | session-shaped | yes | 0 / 0 | 0 / 0 | no / no | yes | 2 / yes / Read + Edit tools | yes | 850 |
| fixture | claude-code | provider-extension | session-shaped | yes | 2 / 2 | 1 / 1 | yes / yes | no | 2 / yes / Read + Edit tools | yes | 932 |
| fixture | claude-code | patched | session-shaped | yes | 2 / 2 | 1 / 1 | yes / yes | no | 2 / yes / Read + Edit tools | yes | 966 |
| fixture | codex | stock | session-shaped | yes | 0 / 0 | 0 / 0 | no / no | yes | 2 / yes / apply_patch tool | yes | 1041 |
| fixture | codex | public-config | session-shaped | yes | 0 / 0 | 0 / 0 | no / no | yes | 2 / yes / apply_patch tool | yes | 927 |
| fixture | codex | provider-extension | session-shaped | yes | 2 / 2 | 1 / 1 | yes / yes | no | 1 / yes / apply_patch tool | yes | 1144 |
| fixture | codex | patched | session-shaped | yes | 2 / 2 | 1 / 1 | yes / yes | no | 1 / yes / apply_patch tool | yes | 1115 |
| fixture | claude-code | patched (control: scope) | plain | yes | 2 / 2 | 0 / 1 | no / yes | no | 2 / yes / Read + Edit tools | yes | 988 |
| fixture | codex | patched (control: scope) | plain | yes | 2 / 2 | 0 / 1 | no / yes | no | 1 / yes / apply_patch tool | yes | 1122 |
| nodebb | claude-code | stock | session-shaped | yes | 0 / 0 | 0 / 0 | no / no | yes | 2 / yes / Read + Edit tools | yes | 4356 |
| nodebb | claude-code | provider-extension | session-shaped | yes | 2 / 2 | 1 / 1 | yes / yes | no | 2 / yes / Read + Edit tools | yes | 4524 |
| nodebb | claude-code | patched | session-shaped | yes | 2 / 2 | 1 / 1 | yes / yes | no | 2 / yes / Read + Edit tools | yes | 4030 |
| nodebb | codex | stock | session-shaped | yes | 0 / 0 | 0 / 0 | no / no | yes | 2 / yes / apply_patch tool | yes | 4158 |
| nodebb | codex | provider-extension | session-shaped | yes | 2 / 2 | 1 / 1 | yes / yes | no | 1 / yes / apply_patch tool | yes | 5059 |
| nodebb | codex | patched | session-shaped | yes | 2 / 2 | 1 / 1 | yes / yes | no | 1 / yes / apply_patch tool | yes | 4785 |
| element | claude-code | stock | session-shaped | yes | 0 / 0 | 0 / 0 | no / no | yes | 2 / yes / Read + Edit tools | yes | 3223 |
| element | claude-code | provider-extension | session-shaped | yes | 2 / 2 | 1 / 1 | yes / yes | no | 2 / yes / Read + Edit tools | yes | 2542 |
| element | claude-code | patched | session-shaped | yes | 2 / 2 | 1 / 1 | yes / yes | no | 2 / yes / Read + Edit tools | yes | 2657 |
| element | codex | stock | session-shaped | yes | 0 / 0 | 0 / 0 | no / no | yes | 2 / yes / apply_patch tool | yes | 2145 |
| element | codex | provider-extension | session-shaped | yes | 2 / 2 | 1 / 1 | yes / yes | no | 1 / yes / apply_patch tool | yes | 2275 |
| element | codex | patched | session-shaped | yes | 2 / 2 | 1 / 1 | yes / yes | no | 1 / yes / apply_patch tool | yes | 2171 |
| ansible | claude-code | stock | session-shaped | yes | 0 / 0 | 0 / 0 | no / no | yes | 2 / yes / Read + Edit tools | yes | 4160 |
| ansible | claude-code | provider-extension | session-shaped | yes | 2 / 2 | 1 / 1 | yes / yes | no | 2 / yes / Read + Edit tools | yes | 4148 |
| ansible | claude-code | patched | session-shaped | yes | 2 / 2 | 1 / 1 | yes / yes | no | 2 / yes / Read + Edit tools | yes | 3286 |
| ansible | codex | stock | session-shaped | yes | 0 / 0 | 0 / 0 | no / no | yes | 2 / yes / apply_patch tool | yes | 3076 |
| ansible | codex | provider-extension | session-shaped | yes | 2 / 2 | 1 / 1 | yes / yes | no | 1 / yes / apply_patch tool | yes | 3152 |
| ansible | codex | patched | session-shaped | yes | 2 / 2 | 1 / 1 | yes / yes | no | 1 / yes / apply_patch tool | yes | 3424 |

**Run-level checks** (each failure fails the probe)

| Check | Passed | Detail |
| --- | --- | --- |
| run.no_errors | yes |  |
| run.mcp_rejects_unauthenticated | yes | recorder 401, real server listener 401 |
| run.mcp_authenticated_initialize | yes | status 200, debug_echo listed true |
| run.no_credential_store_exec | yes | 0 attempt(s) |
| run.mcp_stopped_cleanly | yes | exit 0, state removed true |
| run.checkout.nodebb | yes | container removed true, git true, files 10107 |
| run.checkout.element | yes | container removed true, git true, files 3453 |
| run.checkout.ansible | yes | container removed true, git true, files 5478 |
| run.bare_cli.claude-code.user_config_fires | yes | exit 0, requests 2, fired 1, denied 1, git ran false |
| run.bare_cli.claude-code.repo_config_fires | yes | exit 0, requests 2, fired 1, denied 1, git ran false |
| run.bare_cli.claude-code.no_config_silent | yes | exit 0, requests 2, fired 0, denied 0, git ran true |
| run.bare_cli.codex.user_config_fires | yes | exit 0, requests 2, fired 1, denied 1, git ran false |
| run.bare_cli.codex.repo_config_fires | yes | exit 0, requests 2, fired 1, denied 1, git ran false |
| run.bare_cli.codex.no_config_silent | yes | exit 0, requests 2, fired 0, denied 0, git ran true |

**Bare-CLI control: each natural hook config source alone, run by each CLI with no adapter** (fixture, one scripted `git log`)

| CLI | Config source placed (alone) | Exit | Model requests | Hook fired | Denied | Reason reached model | git ran (HEAD line reached model) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| claude -p | user | 0 | 2 | 1 | 1 | yes | no |
| claude -p | repo | 0 | 2 | 1 | 1 | yes | no |
| claude -p | none | 0 | 2 | 0 | 0 | no | yes |
| codex exec | user | 0 | 2 | 1 | 1 | yes | no |
| codex exec | repo | 0 | 2 | 1 | 1 | yes | no |
| codex exec | none | 0 | 2 | 0 | 0 | no | yes |

**Setup effort per trial, by who pays it**

Per repository is the only incremental cost. Per session is configuration the integration writes for every session, with no person involved. Probe-only is instrumentation for this measurement that would not ship.

| Repo | CLI | Treatment | Per repo: manual steps / config / code / commands / image | Per repo: copy ms | Per session: hook entries / MCP entries / Codex trust entries | Per session: Codex trust ms | Probe-only: instrument files / natural-config entries / recorder shim |
| --- | --- | --- | --- | --- | --- | --- | --- |
| fixture | claude-code | stock | 1 / 0 / 0 / 0 / 0 | 2 | 0 / 1 / 0 | n/a | 1 / 11 / yes |
| fixture | claude-code | public-config | 1 / 0 / 0 / 0 / 0 | 1 | 2 / 1 / 0 | n/a | 1 / 0 / yes |
| fixture | claude-code | provider-extension | 1 / 0 / 0 / 0 / 0 | 1 | 2 / 1 / 0 | n/a | 1 / 0 / yes |
| fixture | claude-code | patched | 1 / 0 / 0 / 0 / 0 | 2 | 2 / 1 / 0 | n/a | 1 / 0 / yes |
| fixture | codex | stock | 1 / 0 / 0 / 0 / 0 | 2 | 0 / 1 / 0 | n/a | 1 / 15 / yes |
| fixture | codex | public-config | 1 / 0 / 0 / 0 / 0 | 2 | 2 / 1 / 0 | n/a | 1 / 0 / yes |
| fixture | codex | provider-extension | 1 / 0 / 0 / 0 / 0 | 2 | 2 / 1 / 2 | 73 | 1 / 0 / yes |
| fixture | codex | patched | 1 / 0 / 0 / 0 / 0 | 2 | 2 / 1 / 2 | unmeasured | 1 / 0 / yes |
| fixture | claude-code | patched (control: scope) | 1 / 0 / 0 / 0 / 0 | 2 | 2 / 1 / 0 | n/a | 1 / 0 / yes |
| fixture | codex | patched (control: scope) | 1 / 0 / 0 / 0 / 0 | 1 | 2 / 1 / 2 | unmeasured | 1 / 0 / yes |
| nodebb | claude-code | stock | 1 / 0 / 0 / 0 / 0 | 2657 | 0 / 1 / 0 | n/a | 1 / 11 / yes |
| nodebb | claude-code | provider-extension | 1 / 0 / 0 / 0 / 0 | 2276 | 2 / 1 / 0 | n/a | 1 / 0 / yes |
| nodebb | claude-code | patched | 1 / 0 / 0 / 0 / 0 | 2120 | 2 / 1 / 0 | n/a | 1 / 0 / yes |
| nodebb | codex | stock | 1 / 0 / 0 / 0 / 0 | 2277 | 0 / 1 / 0 | n/a | 1 / 15 / yes |
| nodebb | codex | provider-extension | 1 / 0 / 0 / 0 / 0 | 2622 | 2 / 1 / 2 | 92 | 1 / 0 / yes |
| nodebb | codex | patched | 1 / 0 / 0 / 0 / 0 | 2675 | 2 / 1 / 2 | unmeasured | 1 / 0 / yes |
| element | claude-code | stock | 1 / 0 / 0 / 0 / 0 | 1430 | 0 / 1 / 0 | n/a | 1 / 11 / yes |
| element | claude-code | provider-extension | 1 / 0 / 0 / 0 / 0 | 891 | 2 / 1 / 0 | n/a | 1 / 0 / yes |
| element | claude-code | patched | 1 / 0 / 0 / 0 / 0 | 716 | 2 / 1 / 0 | n/a | 1 / 0 / yes |
| element | codex | stock | 1 / 0 / 0 / 0 / 0 | 836 | 0 / 1 / 0 | n/a | 1 / 15 / yes |
| element | codex | provider-extension | 1 / 0 / 0 / 0 / 0 | 727 | 2 / 1 / 2 | 89 | 1 / 0 / yes |
| element | codex | patched | 1 / 0 / 0 / 0 / 0 | 733 | 2 / 1 / 2 | unmeasured | 1 / 0 / yes |
| ansible | claude-code | stock | 1 / 0 / 0 / 0 / 0 | 1691 | 0 / 1 / 0 | n/a | 1 / 11 / yes |
| ansible | claude-code | provider-extension | 1 / 0 / 0 / 0 / 0 | 1683 | 2 / 1 / 0 | n/a | 1 / 0 / yes |
| ansible | claude-code | patched | 1 / 0 / 0 / 0 / 0 | 1257 | 2 / 1 / 0 | n/a | 1 / 0 / yes |
| ansible | codex | stock | 1 / 0 / 0 / 0 / 0 | 1386 | 0 / 1 / 0 | n/a | 1 / 15 / yes |
| ansible | codex | provider-extension | 1 / 0 / 0 / 0 / 0 | 1346 | 2 / 1 / 2 | 78 | 1 / 0 / yes |
| ansible | codex | patched | 1 / 0 / 0 / 0 / 0 | 1437 | 2 / 1 / 2 | unmeasured | 1 / 0 / yes |

**Patch size (one-time; disposable copy of the released adapter)**

| Adapter | Version | Anchored edits | Lines added | Lines removed |
| --- | --- | --- | --- | --- |
| claude-code | 2.0.8 | 7 | 9 | 4 |
| codex | 2.0.8 | 11 | 16 | 6 |

**Codex hook trust, read from the real CLI's `hooks/list` (no model)**

| How the hook is supplied | Codex trust status |
| --- | --- |
| hooks.json in CODEX_HOME, no trust entry | untrusted |
| hooks.json + config.toml hooks.state trusted_hash | trusted |
| inline -c hooks (sessionFlags) | untrusted |
| inline -c hooks + inline -c hooks.state trusted_hash | untrusted |
| inline -c hooks + config.toml hooks.state trusted_hash | untrusted |

**Real-task checkouts (from cached images only)**

| Repo | Image | Role | Files | MB | Extract ms (from lock acquisition) | Lock wait ms (not setup) | Reused this run | Container removed | Git |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| nodebb | NodeBB 8168c6c4 | development | 10107 | 107 | 6689 | 17111 | yes | yes | yes |
| element | element-web 1077729a | held-out | 3453 | 447 | 10628 | 111925 | yes | yes | yes |
| ansible | ansible d33bedc4 | held-out | 5478 | 249 | 298694 | not recorded (extract ms may include it) | yes | yes | yes |

Versions: {"recipes":[{"harnessId":"claude-code","pkg":"@anthropic-ai/claude-code","version":"2.1.319"},{"harnessId":"codex","pkg":"@openai/codex","version":"0.172.0"}],"staged":{"@anthropic-ai/claude-code":"2.1.319","@openai/codex":"0.172.0"},"bun":"1.4.2"}. Minsky MCP: unauthenticated 401 at the recorder and 401 at the real listener, initialize 200, stopped with exit 0, state removed yes. Wall time 78 s.
<!-- generated:end -->

## The four paths

| Path | Adapter change | Works | Maintenance and drift |
| --- | --- | --- | --- |
| Public configuration | none | no (both) | Nothing to maintain, and nothing gained. On Codex, `codexConfig.features` is a footgun: setting it re-enabled tools the adapter turns off (`view_image`, goals, `tool_search` appear in the offered tools). |
| Sandbox-provider extension (`treatments.ts`) | none | yes (both) | One wrapper outside the adapter. It depends on how each adapter starts its CLI: the `--settings` argument for Claude Code; for Codex, the `features.hooks=false` override, the `CODEX_HOME` resets and the `config.toml` rewrite. A change there makes the wrapper's injection fail, and `setup.extension_injected` turns that into a failed trial. It does not fall back to silence. |
| Upstreamable adapter change | the patch, offered upstream | yes (both) | One opt-in `nativeHooks` setting, threaded the way each adapter already threads `skillOverrides` / `backgroundTerminals`. It is off by default, so released behaviour is unchanged. Codex also trusts exactly the hooks the caller passed, by asking its own app-server. Once merged it would have no drift. |
| Minimal scoped patch (`patch.ts`) | applied to a disposable copy only | yes (both) | Same edits, applied as exact-once anchored replacements to a copy under `out/patched/`. The installed adapter is never touched. Any version whose source no longer matches an anchor exactly once throws before a trial starts. |

Compared with the upstream default (the `stock` rows), the minimal patch is the only change measured that makes the default-shaped call site, `createClaudeCode({ nativeHooks })` / `createCodex({ nativeHooks })`, carry hooks. The extension carries them with zero adapter lines, which is why it is the recommended path for the trial.

## Setup effort, per repository versus once

The generated table "Setup effort per trial" splits every trial's setup by who pays it. Only the first category is incremental per repository.

- **Per repository (measured on all three real checkouts):**
  - 1 manual step: copy the checkout into the sandbox working directory under a path shaped like a Minsky session workspace (`…/minsky/sessions/<id>`). That path is a deliberately chosen setup step: `block-git-gh-cli` denies git only inside a Minsky project or session workspace, which the scope control demonstrates.
  - 0 repository config entries, code changes, custom commands and image modifications.
  - The copy time is in the table.
- **Per session (written by the integration for every session, with no person involved):**
  - 2 hook entries and 1 MCP server entry.
  - On Codex, 2 trust entries, with either the extension or the patch. They are read from the CLI's `hooks/list` on every session, because the hook commands carry that session's paths and the trust hash covers content. The extension's read is timed. The patch does the same round-trip inside the adapter's hydration: its entries are counted from the `config.toml` it writes, and its time is shown as "unmeasured".
- **Probe-only (instrumentation that would not ship):**
  - One file with a generation banner under `mt5495-instrument/`, so the deny path has something to protect.
  - The natural-config files placed for the stock controls.
  - The recorder shim.
- **One-time:**
  - The extension wrapper, or the patch (the patch table gives its size).
  - `bun build` of each hook and staging the pinned CLIs (`bun stage.ts`). The probe does not time these.
  - Extracting each checkout from its cached image. The checkouts table times this from the moment the shared probe lock is acquired; time spent queued behind other probes is shown separately and is not setup. NodeBB took about 7 s and Element about 11 s. Ansible's checkout predates that split and could not be re-extracted while other probes held the lock, so its figure (about 5 minutes) may include queueing and is an upper bound.

## Failures and findings recorded on the way

These were each found by a failing trial, and each is now a check or a configuration choice. They are not workarounds hidden in a passing number.

1. **Codex skips untrusted hooks silently.** With `features.hooks` on and a valid `hooks.json`, Codex 0.172 ran nothing. `hooks/list` reports `trustStatus: untrusted` until `config.toml` carries `hooks.state."<file>:<event>:<i>:<j>".trusted_hash`, which a person normally sets in the TUI review. The `-c bypass_hook_trust=true` override changed nothing. Inline hooks (`-c hooks…`, `codexConfig`) are never trusted, however trust is supplied. The hash covers the hook's content, not its path.
2. **The Codex model id decides the edit tool.** An id missing from Codex's model catalog, such as `gpt-5.2-codex`, which the sibling `../vercel` probe used, gets no `apply_patch` tool. Edits then go through `exec_command`, Codex reports them to hooks as `Bash`, and an edit hook matched on `apply_patch` never fires. Catalog models such as `gpt-5.5` offer `apply_patch`, and the hook fires on it. The matched trial must use a catalog model, or the edit hooks must also match `Bash` and parse heredoc patches (they do not today).
3. **Codex names MCP tools differently.** Its rollout records MCP tools as `mcp_minsky__<tool>`. Claude Code and the repository's `.codex/hooks.json` matchers use `mcp__minsky__<tool>`, so a hook matched on an MCP tool name needs checking under Codex.
4. **All 259 Minsky MCP tools are offered to the model.** The adapter connects MCP from the host and re-exposes every tool inside the CLI. The probe calls only `debug_echo`, against disposable state. A real trial should hand the agent a scoped server or token rather than the full surface.

## What a third CLI would need

1. A hook surface that runs a command before a tool call, can deny it, and returns a reason to the model. Claude Code and Codex both use the same JSON envelope, which is why the real hooks ran unchanged.
2. A way for a sandbox provider to supply that configuration, either a CLI argument or a file the adapter does not wipe, and to see the tool names the CLI reports, including for edits and MCP tools.
3. If the CLI gates hooks on review or trust, as Codex does, a non-interactive way to pre-approve exactly the supplied hooks.
4. An adapter entry for it in `treatments.ts`, plus a row set in `probe.ts`. The verdict checks are CLI-independent.

## Remaining risks for the matched trial

- **A real model may never trigger a deny.** The scripted model always runs the denied commands; a real one may not. Hook firing is proven, but how often a hook intervenes during real work is not measured here.
- **Hooks running without a sandbox.** The hooks run inside the CLI's sandbox, with the host's Bun. In a Docker task container Bun and the hook bundles must be in the image or mounted read-only, which counts as an image modification.
- **Codex trust drift.** Codex trust is version-sensitive: the key format and hashing are observed behaviour of 0.172.0, not documented API. The extension reads hashes from the CLI itself rather than computing them, so a hashing change is absorbed, but a key-format change is not.
- **Wide MCP surface.** See finding 4.
- **Patch drift on upgrade.** The patch is checked against 2.0.8 only. Any upgrade must re-run `bun probe.ts --treatments patched`, which fails loudly on drift.

## Reproduce

Requirements: macOS (for `sandbox-exec`), Bun, Docker with the three cached images, and a built bundle (`bun run build` at the repository root, or `MINSKY_BUNDLE=<path>`).

```sh
cd evals/feasibility/vercel_hooks
bun install --frozen-lockfile --ignore-scripts
bun stage.ts                 # stage the pinned CLIs (sandboxed postinstall) and bundle the real hooks
bun probe.ts                 # full matrix; writes summary.json, exits 1 on any failed check
bun probe.ts --repos fixture --providers codex --treatments patched   # one slice
bun report.ts                # regenerate the tables above from summary.json
bun report.ts --check        # verify this README against summary.json
bun test ./unit.test.ts      # platform-independent unit tests (also run in CI)
bun probe.ts --clean         # remove out/ (checkouts, raw results, patched copies)
```

`out/` (raw per-trial results, extracted checkouts, patched adapter copies, debug dumps with `MT5495_DEBUG=1`) is gitignored. `summary.json` holds only sanitized fields: no paths, keys, transcripts or task sources.

## Files

| File | Role |
| --- | --- |
| `probe.ts` | Runs the matrix and the run-level checks, and writes `summary.json`. |
| `control.ts` | The bare-CLI positive control for the stock rows, and its no-config negative. |
| `trial.ts` | One trial: sandbox, scripted model, treatment, real MCP, and the measurements. |
| `treatments.ts` | The provider-side extension: command-line and file rewrites only. |
| `patch.ts` | The anchored adapter patch, applied to a disposable copy. |
| `hooks.ts` | Hook kit, recorder shim, per-CLI hook configuration, and Codex trust. |
| `minsky-mcp.ts` | The real Minsky MCP server with disposable state and bearer auth. |
| `workspaces.ts` | Checkout extraction from cached images, under the probe lock. |
| `fixtures.ts` | The hook fixture repository and the generic edit targets. |
| `verdict.ts` | Checks, including false-pass rejection, and the sanitized summary. |
| `report.ts` | README tables from `summary.json`, and `--check`. |
| `stage.ts` | Stages the pinned CLIs and bundles the real hooks. |
| `unit.test.ts` | Unit tests. |
