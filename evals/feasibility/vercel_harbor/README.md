# Vercel HarnessAgent in cached Harbor task containers

**Recommendation: go for the workspace side for both providers, no-go for a subscription-funded matched trial until a vendor-host egress path exists.** The released `@ai-sdk/harness` adapters bootstrap the real Claude Code and Codex CLIs inside the unmodified, cached Harbor task images. They make a native edit, return a patch, are graded by the task's own verifier in a fresh container, and are removed afterwards. Two things stand in the way of a subscription-funded trial:

1. **Login mode goes to the vendor's own host.** Both adapters send a subscription-token CLI to `api.anthropic.com` or `chatgpt.com` and ignore a base-URL override. A no-egress task container therefore refuses the request. There is no API-key or gateway fallback.
2. **Harbor's own environment can't host either adapter.** `BaseEnvironment.exec` has no stdin and returns only when the command finishes. Both CLIs need a long-lived process they can write to. The probe uses its own Docker sandbox over the same images instead.

Accepting this means accepting that the next trial needs a TLS-terminating egress proxy that injects the subscription token for the vendor host. It also needs a sandbox that is not Harbor's `exec`. No backend is promoted here. The scripted edits are not solves: every one graded 0.

Findings dated 2026-12-19, on macOS arm64 with Docker 29.10.2 (linux/arm64 VM, amd64 images under qemu user-mode emulation) and Bun 1.4.2. Every credential was synthetic and no model was called; a local scripted upstream played the model.

## What was run

```sh
cd evals/feasibility/vercel_harbor
bun install --frozen-lockfile --ignore-scripts
cd ../.. && uv run --locked --offline python -m feasibility.vercel_harbor.lease \
  --containers 2 --memory-mb 4096 --wait 7200 -- \
  bun --cwd feasibility/vercel_harbor probe.ts \
    --task <NodeBB 8168c6c4 dir> --task <Element 1077729a dir> --task <Ansible d33bedc4 dir> \
    [--compat-task NodeBB --compat-mount <evals>/pilot/allocator/libjemalloc.so.2:/opt/minsky-compat/libjemalloc.so.2 \
     --compat-env LD_LIBRARY_PATH=/opt/minsky-compat]
cd feasibility/vercel_harbor && bun run test     # unit tests, plus this README checked against summary.json
```

The probe stages the CLIs the adapters' recipes pin, per variant (`stage.ts`; its npm download is the only network step), inside the lease, because the arm64 variant copies musl's loader out of a cached image. `stage.ts` refuses to start that container outside the lease.

The lease takes `~/.local/share/minsky-eval-runs/architecture-probes.lock` and a capacity reservation (`evals/agent/capacity.py`) for the Docker portion, and labels every container it creates. The probe refuses to run with less than 8 GiB free in the Docker VM. It uses only cached images (`--pull never`). The lease refuses with less than 12 GiB free on the host. It saves each finished item to `out/checkpoints.json`, so an interrupted run, or a capacity wait that times out, re-runs only the outstanding work. An item is reused only if its fingerprint matches: the hash of every runtime source file here plus the item's inputs (the task image's id, and for the workaround its mounted file's hash and environment). Each item keeps the duration of the run that produced it. (The lock wait itself has no timeout; `--wait` bounds only the capacity reservation.) It exits non-zero if any assertion fails. `summary.json` is the sanitized result.

NodeBB was the development task; the generic code was frozen (commit fb77cfc29) before Element and Ansible ran as held-out tasks. The held-outs test onboarding, not model performance. Nothing after the freeze was prompted by a held-out result or is task-specific: the report's wording, the opt-in workaround section (off unless its flags are passed), the timing of the Harbor `exec` check, and, after review, stricter negative controls, fingerprinted checkpoints, and an offline npm shim that refuses a staged manifest with no payload. The last two change runtime files, so the committed `summary.json` comes from one full re-run of all three tasks with that code.

Pinned versions: `@ai-sdk/harness`, `-claude-code` and `-codex` 2.0.8; Claude Code 2.1.319 and Codex 0.172.0, the versions the adapters' recipes install; Harbor 0.29.0.

## Capability matrix

M = measured here, S = simulated (synthetic inputs, a recorder, or an offline replay), B = blocked (with the reason), U = untested.

| Capability | Claude Code | Codex |
| --- | --- | --- |
| Adapter bootstrap from its own recipe, unmodified build | B (see failures) | M (NodeBB, Element) |
| Native command + native edit in the task repo | M (NodeBB, Element, Ansible) | M (NodeBB, Element, Ansible) |
| Patch extraction (git diff of the task worktree) | M (NodeBB, Element, Ansible) | M (NodeBB, Element, Ansible) |
| Grading by the task's verifier in a fresh container | M (Element, Ansible); NodeBB B without setup, M with onboarding workaround | M (Element, Ansible); NodeBB B without setup, M with onboarding workaround |
| Cleanup: container removed, placeholder revoked | M (NodeBB, Element, Ansible) | M (NodeBB, Element, Ansible) |
| No egress but the scripted model (no network, CONNECT refused) | M (NodeBB, Element, Ansible) | M (NodeBB, Element, Ansible) |
| API-key mode, no gateway: placeholder in container, swap at proxy | S (proxy simulated; routing measured) | S (proxy simulated; routing measured) |
| Subscription (login) token via proxy rules | S (rules replayed offline; CLI ignores base URL, pins vendor host) | S (rules replayed offline; CLI ignores base URL, pins vendor host) |
| Subscription token to the real vendor host | B (CONNECT refused by design; no fallback) | B (CONNECT refused by design; no fallback) |
| Host-store refresh on the host, rotated token stays host-side | S (synthetic store; refresh written back) | S (synthetic store; refresh written back) |
| Harbor `exec`-only environment as the sandbox | B (needs stdin streaming) | B (needs stdin streaming) |
| Real subscription inference (matched trial) | U (out of scope: no live inference) | U (out of scope: no live inference) |

**Simulated is not proven.** The API-key row's swap happens at a local stand-in for the sandbox provider's egress proxy. The login rows replay the recorded proxy rules against synthetic requests: the real CLI request is TLS to the vendor host and is only ever refused, because intercepting real provider traffic is out of scope.

## Incremental setup per task

Counted separately from the one-time adapter work below. A variant chosen by hand, or a task-specific workaround, counts as setup.

| Task | Provider | Variant used | Extra setup beyond generic code | Grading setup | Turn incl. bootstrap ms | Total trial ms | Grade ms |
| --- | --- | --- | --- | --- | --- | --- | --- |
| NodeBB | claude-code | claude-code-arm64 | host-only: arm64 build + musl loader (not needed on amd64 hosts) | 1 read-only mount + 1 env entry (runner commands crash under qemu: redis-server) | 2753 | 14695 | 8314 |
| NodeBB | codex | codex | none | 1 read-only mount + 1 env entry (runner commands crash under qemu: redis-server) | 6790 | 18747 | 8390 |
| Element | claude-code | claude-code-arm64 | host-only: arm64 build + musl loader (not needed on amd64 hosts) | none | 2840 | 355716 | 348368 |
| Element | codex | codex | none | none | 6656 | 361189 | 350216 |
| Ansible | claude-code | claude-code-arm64 | host-only: arm64 build + musl loader (not needed on amd64 hosts) | none | 3111 | 332610 | 325875 |
| Ansible | codex | codex-nonode | 1 config entry (select no-node launcher variant) | none | 6211 | 334549 | 324812 |

- **Claude Code's portable build can't run on this host.** The linux-x64 binary the recipe installs aborts at `--version` under qemu with `ASSERTION FAILED: MemoryExhaustion` (exit 134), on all three images. The arm64 musl build, run through musl's loader copied from the cached `alpine:3.20` image, works. That variant is host-specific: an amd64 host would run the portable build directly, so it is not counted as task setup.
- **Codex on Ansible needs a launcher change.** Ansible's image has no Node, and Codex's npm launcher is a Node script, so it fails with `node: No such file or directory` (exit 127). The `codex-nonode` variant is a 4-line shell launcher that execs the static vendor binary directly: 1 configuration entry, with no image change.
- **NodeBB can't be graded on this host without setup.** Its test runner starts `redis-server`, which segfaults under qemu, so the gold patch and the empty patch both grade 0/311. That is the observed no-setup result, and it stays in the frozen run. The repo already has a local fix (`evals/pilot/allocator/`): a rebuilt jemalloc mounted read-only, plus `LD_LIBRARY_PATH`. With that workaround passed to the opt-in onboarding section, the gold patch grades 1 (311/311) and the empty patch 0 (307/311); `redis-server` no longer crashes, and both providers' scripted edits grade 0 (307/311). Its cost is counted as onboarding, separately from adapter work: 1 read-only mount (sha256 prefix `21cec19151e4bea8`), 1 environment entry, 0 image modifications, 0 task or benchmark changes, about 6.2 minutes of controls and regrades.
- **Element and Ansible need no grading setup.** Gold grades 1 (503/503 and 107/107 required tests) and the empty patch grades 0 on both.
- Wall time is dominated by grading on the held-outs (about 6 minutes each under emulation). The turn itself, including the adapter's bootstrap, took 3-7 s.

## What bootstrap relies on

| Task | OS | libc | Arch in container | Node | npm | Python | curl | Network |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| NodeBB | Debian 11 | 2.31 | x86_64 (qemu) | 18.20.8 | absent | 3.9.2 | present | none |
| Element | Debian 11 | 2.31 | x86_64 (qemu) | 22.15.0 | absent | 3.9.2 | present | none |
| Ansible | Debian 12 | 2.36 | x86_64 (qemu) | absent | absent | 3.11.13 | absent | none |

The adapter bootstrap writes a `package.json` under `$HOME/.ai-sdk-harness/.harness-bootstrap/<id>`, runs `npm install --no-audit --no-fund`, then `./node_modules/.bin/<cli> --version`, and writes a marker. With no network and no npm in any image, `npm install` is served by a 17-line offline shim that links the pre-staged, read-only `node_modules` for the exact `name@version` the recipe asks for, and refuses anything else. The image's own npm, given the network-less container, fails with `EAI_AGAIN` (the negative control). Beyond that, bootstrap needs a writable `$HOME`, `/tmp` that allows exec, `setsid -w`, `readlink -f`, `git` and `python3` (for the in-container relay). All three images have them.

## Auth, traced with synthetic inputs

Each case runs in a child process under `sandbox-exec` with a disposable `HOME`. Reads of `~/.claude`, `~/.codex`, `~/.claude.json` and the keychain are denied, as are running `/usr/bin/security` and remote network access. Token endpoints are answered by a recorder.

- **Direct mode, no gateway:** the container gets a placeholder, the proxy rule (host `127.0.0.1`) swaps it for the key, and the upstream receives the swapped request. No gateway was contacted.
- **Login mode:** the rules target `api.anthropic.com` (Claude) or `chatgpt.com` (Codex) and inject the token only when the placeholder is present and only for that host (offline replay). Pointing the base URL at the upstream changes nothing, because the request is still refused at CONNECT to the vendor host.
- **Host-store refresh:** an expired synthetic token is refreshed on the host, and the rotated token is written back to the synthetic store and injected by the rule. A revoked refresh fails closed (`OAuth access token refresh failed with status 400`). With no request transformations available, login mode is refused (`AI_HarnessCapabilityUnsupportedError`).
- No synthetic value appeared in the container's environment or files in any case.

## Harbor's `exec` contract

Harbor 0.29.0's `BaseEnvironment.exec(command, cwd, env, timeout_sec, user)` returns `stdout`, `stderr` and `return_code` on completion, with no stdin and no streaming (read from the installed package). The probe wraps the same container in exactly that contract. Both adapters' bootstrap ran to completion through it: `npm install`, then `<cli> --version`, 7 commands for Claude Code and 8 for Codex. Each was then refused at its first stdin spawn: Claude Code's `--input-format stream-json` process and Codex's app-server. Neither made a model request, and the container was removed.

## A third CLI would need

- An `@ai-sdk/harness` adapter with a bootstrap recipe (`npm install` of a pinned package, then `--version`), staged per architecture for the offline npm shim.
- A binary that runs without Node, or a launcher variant like `codex-nonode`, for images with no Node.
- A long-lived process the sandbox can write to, so Harbor's `exec` alone is not enough.
- Direct-mode environment variables for its API key, and request-transformation rules naming its vendor host, if it has a login mode.

## One-time adapter work

The generic code is about 2,300 lines in this directory, written once and frozen before the held-outs. The Docker sandbox implementing the adapters' sandbox-session interface is 343 lines. The in-container relay that lets the no-network container reach the local upstream over stdio is 124 + 95 lines. Variant staging is 137, the offline npm shim 17, Harbor task loading and grading 112, and the trial driver 150. The rest is the probe, auth cases, the Harbor `exec` wrapper, the report and tests. Per-task onboarding was configuration only: no adapter code, image or benchmark change.

## Remaining risks before a matched trial

- The login path has only been simulated. A real trial must show that an egress proxy can terminate TLS to the vendor host and inject the token without the token entering the container.
- Every timing here is under qemu emulation; an amd64 host will differ.
- Claude Code on an amd64 host is expected to need no variant, but that was not run here.
- The adapters disable the CLIs' own hook systems, so Minsky's hooks were not exercised here. The separate hooks probe restores them through a sandbox-provider wrapper (`../vercel_hooks/README.md`); a matched trial combining both has not been run.

## Files

`probe.ts` (driver), `trial.ts`, `docker-sandbox.ts`, `relay.ts` + `incontainer/`, `stage.ts`, `harbor-task.ts`, `harbor-exec.ts`, `providers.ts`, `upstream.ts`, `auth.ts` + `auth-case.ts`, `keychain-stub.ts`, `lease.py`, `report.ts` (computes the two tables above from `summary.json`), `unit.test.ts`, `ci-adapter-stub.mjs` (lets CI run the unit tests without this directory's adapter install), `summary.json`.
