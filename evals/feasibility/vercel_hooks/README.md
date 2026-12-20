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
  - "MCP invoked" needs a `tools/call` at the server and the nonce back at the model;
  - "native edit" needs the file changed.
  `verdict.ts` fails any trial where one signal appears without the other.
- **MCP:** the real Minsky MCP server is the repository's built bundle, run as `minsky mcp start --http --require-auth`. It uses an empty environment, a temporary HOME/XDG/`MINSKY_STATE_DIR` (so no personal config or database), and a synthetic bearer token. An unauthenticated request gets 401. A recorder in front of it refuses requests without the token.
- **Checkouts:** the real-task checkouts are `/app` copied out of the cached SWE-bench Pro images, from a container that is created but never started (`--network none`) and removed straight after, all under `architecture-probes.lock`. Nothing was pulled or built, so `hard51-tools.lock` was never needed. Dependency trees are left out, and the probe refuses a checkout carrying grading scripts at its root. NodeBB was the development repository. Element and Ansible were run only after the code was frozen; they test onboarding, not model performance.

## Results

Cell values: **M** measured (by this probe, offline); **S** simulated (stand-in, see column); **B** blocked (with the proof); **U** untested.

| Question | Claude Code | Codex | Evidence |
| --- | --- | --- | --- |
| Stock adapter runs repo/user hooks | M: no | M: no | The `stock` rows. Hook config placed in the work dir and in HOME, in both CLIs' formats, never fired, and the generated file was edited. |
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
Generated from `summary.json` (28/28 trials passed every check; live model calls: 0; host credential-store exec attempts: 0).

**Every trial**

| Repo | CLI | Treatment | Placement | Passed | Hooks fired (shell / edit) | Denied (git / generated) | Deny reason reached model | Generated file changed | Native edit | MCP invoked + echoed | ms |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| fixture | claude-code | stock | session-shaped | yes | 0 / 0 | 0 / 0 | no / no | yes | yes | yes | 1163 |
| fixture | claude-code | public-config | session-shaped | yes | 0 / 0 | 0 / 0 | no / no | yes | yes | yes | 862 |
| fixture | claude-code | provider-extension | session-shaped | yes | 2 / 2 | 1 / 1 | yes / yes | no | yes | yes | 981 |
| fixture | claude-code | patched | session-shaped | yes | 2 / 2 | 1 / 1 | yes / yes | no | yes | yes | 1059 |
| fixture | codex | stock | session-shaped | yes | 0 / 0 | 0 / 0 | no / no | yes | yes | yes | 1168 |
| fixture | codex | public-config | session-shaped | yes | 0 / 0 | 0 / 0 | no / no | yes | yes | yes | 1233 |
| fixture | codex | provider-extension | session-shaped | yes | 2 / 2 | 1 / 1 | yes / yes | no | yes | yes | 1575 |
| fixture | codex | patched | session-shaped | yes | 2 / 2 | 1 / 1 | yes / yes | no | yes | yes | 1187 |
| fixture | claude-code | patched (control: scope) | plain | yes | 2 / 2 | 0 / 1 | no / yes | no | yes | yes | 1036 |
| fixture | codex | patched (control: scope) | plain | yes | 2 / 2 | 0 / 1 | no / yes | no | yes | yes | 1207 |
| nodebb | claude-code | stock | session-shaped | yes | 0 / 0 | 0 / 0 | no / no | yes | yes | yes | 4663 |
| nodebb | claude-code | provider-extension | session-shaped | yes | 2 / 2 | 1 / 1 | yes / yes | no | yes | yes | 4217 |
| nodebb | claude-code | patched | session-shaped | yes | 2 / 2 | 1 / 1 | yes / yes | no | yes | yes | 4151 |
| nodebb | codex | stock | session-shaped | yes | 0 / 0 | 0 / 0 | no / no | yes | yes | yes | 3747 |
| nodebb | codex | provider-extension | session-shaped | yes | 2 / 2 | 1 / 1 | yes / yes | no | yes | yes | 3993 |
| nodebb | codex | patched | session-shaped | yes | 2 / 2 | 1 / 1 | yes / yes | no | yes | yes | 4035 |
| element | claude-code | stock | session-shaped | yes | 0 / 0 | 0 / 0 | no / no | yes | yes | yes | 2459 |
| element | claude-code | provider-extension | session-shaped | yes | 2 / 2 | 1 / 1 | yes / yes | no | yes | yes | 2314 |
| element | claude-code | patched | session-shaped | yes | 2 / 2 | 1 / 1 | yes / yes | no | yes | yes | 2325 |
| element | codex | stock | session-shaped | yes | 0 / 0 | 0 / 0 | no / no | yes | yes | yes | 1984 |
| element | codex | provider-extension | session-shaped | yes | 2 / 2 | 1 / 1 | yes / yes | no | yes | yes | 2232 |
| element | codex | patched | session-shaped | yes | 2 / 2 | 1 / 1 | yes / yes | no | yes | yes | 2126 |
| ansible | claude-code | stock | session-shaped | yes | 0 / 0 | 0 / 0 | no / no | yes | yes | yes | 3496 |
| ansible | claude-code | provider-extension | session-shaped | yes | 2 / 2 | 1 / 1 | yes / yes | no | yes | yes | 3716 |
| ansible | claude-code | patched | session-shaped | yes | 2 / 2 | 1 / 1 | yes / yes | no | yes | yes | 3553 |
| ansible | codex | stock | session-shaped | yes | 0 / 0 | 0 / 0 | no / no | yes | yes | yes | 3719 |
| ansible | codex | provider-extension | session-shaped | yes | 2 / 2 | 1 / 1 | yes / yes | no | yes | yes | 3081 |
| ansible | codex | patched | session-shaped | yes | 2 / 2 | 1 / 1 | yes / yes | no | yes | yes | 3042 |

**Patch size (disposable copy of the released adapter)**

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

| Repo | Image | Role | Files | MB | Extract ms (incl. lock wait) | Reused this run | Container removed | Git |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| nodebb | NodeBB 8168c6c4 | development | 10107 | 107 | 10382 | yes | yes | yes |
| element | element-web 1077729a | held-out | 3453 | 447 | 418275 | yes | yes | yes |
| ansible | ansible d33bedc4 | held-out | 5478 | 249 | 298694 | yes | yes | yes |

Versions: {"recipes":[{"harnessId":"claude-code","pkg":"@anthropic-ai/claude-code","version":"2.1.319"},{"harnessId":"codex","pkg":"@openai/codex","version":"0.172.0"}],"staged":{"@anthropic-ai/claude-code":"2.1.319","@openai/codex":"0.172.0"},"bun":"1.4.2"}. Minsky MCP: unauthenticated 401, initialize 200, stopped with exit 0, state removed yes. Wall time 72 s.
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

Per repository (incremental, measured on all three real checkouts):

- **Manual steps: 1.** Copy the checkout into the sandbox working directory under a path shaped like a Minsky session workspace (`…/minsky/sessions/<id>`). That path is a deliberately chosen setup step. `block-git-gh-cli` denies git only inside a Minsky project or session workspace, which the scope control demonstrates.
- **Repository config entries: 0.** The hooks are configured at the harness, not in the repository. Each trial carries 2 hook entries and 1 MCP server entry; on Codex, 2 trust entries are computed per session.
- **Code changes, custom commands, image modifications: 0.** Nothing in any checkout or image was changed.
- **Wall time:** see `ms` in the table. Extracting a checkout from its cached image is a one-time cost per image, and its figure includes waiting for the shared probe lock. NodeBB was extracted with the lock free; Element and Ansible were queued behind other probes holding it.

One-time (adapter work, not repeated per repository): the extension wrapper; the recorder shim (only needed for evidence, not in production); `bun build` of each hook; and for Codex, the hash read.

The probe also adds one instrument file, a file with a generation banner under `mt5495-instrument/`, so the deny path has something to protect. It is part of the test, not setup.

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
| `probe.ts` | Runs the matrix and writes `summary.json`. |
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
