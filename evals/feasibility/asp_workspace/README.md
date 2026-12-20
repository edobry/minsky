# Both native CLIs on one generic ASP task workspace

**Go, with conditions, for a later matched trial on each provider's existing subscription.** Claude Code and Codex
both did remote read, edit, check and patch on three real SWE-bench Pro tasks through one generic tool surface. No
task repository was checked out on the Mac, and no per-task code, command or image change was needed. The conditions:

- Grade on an amd64 host. The NodeBB verifier's `redis-server` segfaults under QEMU emulation on this arm64 Mac, so
  NodeBB could not be graded here at all, not even with the reference patch.
- Refuse to start a Codex session until a sentinel host hook has actually run. Codex silently skips untrusted
  hooks.
- Pin the hook scripts' bytes in the harness. Codex's hook trust survives an edit to the script and is reset only
  by an edit to the `hooks.json` entry.
- Keep the process-group kill on revoke. Revoking the grant alone leaves task processes running.

Accepting this means accepting a trial design, not a backend. Nothing here was solved: the scripted edit is a
one-line comment, and every graded edit scored 0, as it should.

Run of 2026-12-20, code hash `f67639904cad71b0`: 129 expectations, 1 failed. The failure is the stat check on the
real `~/.codex/config.toml`, kept as it ran. The section on it below shows the file changed while the probe was
waiting for the shared lock, with no probe process running.

## What was run

Everything is offline. Each CLI talks to a scripted loopback model (`placement/fake_models.py`) with a synthetic key,
inside `sandbox-exec` with an isolated `HOME`, `CLAUDE_CONFIG_DIR` and `CODEX_HOME`. No live inference, paid API,
real credential or external network was used. Task containers come from cached images with `--network none`,
`--cap-drop ALL`, `no-new-privileges`, `--pull never` and `--init`. They run serialized under
`architecture-probes.lock` and a capacity reservation (`agent/capacity.py`).

| Task | Role | Layout | Change tracking |
| --- | --- | --- | --- |
| NodeBB `8168c6c4` | development | Harbor (`task.toml`) | git checkout in the image |
| Element `1077729a` | held out | Harbor | git checkout in the image |
| Ansible `d33bedc4` | held out | Harbor | git checkout in the image |
| `python-src`, `node-package` (earlier feasibility fixtures) | second layout | `repo/` + `grader/` + `fix.json` | baseline snapshot: those images have no git |

The generic code was frozen after the NodeBB and fixture development runs. Element and Ansible were then onboarded
in the same final run with no change.

The only tool surface either CLI got is `edge.py`, a stdio MCP server with five workspace-confined tools:
`ws_list`, `ws_read`, `ws_write`, `ws_exec` and `ws_patch`. It sits on the vendored ASP client. The scripted turn is
the same for every repository:

1. list the workspace
2. pick the first non-empty, non-test `.py`/`.js` file
3. read it
4. write it back with one comment line appended
5. run a syntax check chosen by file extension
6. produce the patch

Grading happens in a fresh container from the pristine image. The patch is applied first and the verifier is
uploaded only after that. The verifier never exists in a dev container, which the probe checks along with a
filesystem search for solution files.

## Results by provider

| Capability | Claude Code 2.1.353 | Codex 0.179.0 |
| --- | --- | --- |
| Remote read/edit/check/patch, 3 real tasks + 2 fixtures | measured: all 5 | measured: all 5 |
| Patch through the CLI equals the harness's own diff | measured | measured |
| Independent grading (positive control = reference patch) | measured: Element, Ansible, both fixtures; **blocked** on NodeBB (QEMU crash) | same |
| Probe edit not scored as a solve; unpatched tree scores 0 | measured | measured |
| Only the edge reaches the model | measured: `--tools ''` leaves exactly the 5 tools | measured: 6 `--disable` flags + `web_search="disabled"` leave the 5 tools plus MCP-resource tools and `request_user_input` |
| Native write into a host canary | measured: stock writes it, restricted cannot | measured: stock writes it, restricted cannot |
| Real Minsky guard (`block-git-gh-cli`) on an edge `git log` | measured: denied before reaching the container, session recovers | measured: denied once hooks are trusted; **reached the container** when they were not |
| Untrusted-hook startup refusal | Claude has no hook-trust gate; the harness still checks the sentinel | measured: Codex skips untrusted hooks silently; the harness refused the session |
| Hook trust stays in the isolated home | n/a | measured: trust written only to the isolated `CODEX_HOME/config.toml` via the CLI's own `hooks/list` |
| Process-group kill on revoke | measured (provider-independent) | measured (provider-independent) |
| Model endpoint | simulated (scripted) | simulated (scripted) |
| Model performance / solve rate | untested by design | untested by design |
| Subscription login path | untested: synthetic key only | untested: synthetic key only |

### Does an edit reach real Minsky checks?

Partly. The checks keyed on **command content** work. `block-git-gh-cli.ts` read `tool_input.command` from an
`mcp__asp__ws_exec` call on both CLIs and denied it, unmodified and running on the host. The checks keyed on a
**host file** do not apply. `check-generated-file-edit.ts` denied a native `Write` to a bannered host file (the
positive control), but allowed `mcp__asp__ws_write` for the same relative path. It does not recognise that tool, and
it reads the banner from the host filesystem, where a remote file does not exist. A guard like that has to run
against the workspace through the edge, not on the host.

### Per-provider exceptions (one-time adapter work, all measured)

- Codex prefixes every MCP result it hands the model with `Wall time: <t> seconds\nOutput:`, joined straight onto
  the tool's text. The scripted turn strips it.
- Claude Code appends a `<system-reminder>` block (a token budget) to MCP results. A read-then-write-back step would
  copy it into the file; the first dev run did exactly that.
- Claude Code hands the model a placeholder instead of an empty tool result, so the generic pick skips empty files.
- Codex advertises its MCP namespace and `message_user/request_user_input` as entries of their own.
- Codex hook trust: `[hooks.state."<key>"] trusted_hash = "<currentHash>"`, read from `codex app-server`
  `hooks/list`. After the hook *script* was edited, the status stayed `trusted`; after the `hooks.json` entry was
  edited, it became `modified`.

## Setup effort

Per task, Harbor layout (all three real tasks): 0 manual entries, 0 code changes, 0 custom commands, 0 image
modifications, 0 failures. 2 config entries were read from `task.toml` (`docker_image`, `memory_mb`). The workdir
comes from the image's own `WorkingDir`. Onboarding took 1.1–1.7 s per task.

Per layout, fixtures: 1 manual entry each, the image name, because the layout names none. Grading those needs the
verifier's own `APP`/`TESTS` environment and a host-side patch apply, since the source ships outside the image.

One-time adapter work, in non-blank, non-comment lines:

| File | What it does | Lines |
| --- | --- | --- |
| `edge.py` | MCP edge | 126 |
| `workspace.py` | process groups, baseline snapshot | 89 |
| `layouts.py` | two layout readers, host apply | 126 |
| `cli.py` | argv for both CLIs, hooks, Codex trust | 186 |
| `scripts.py` | scripted turns | 96 |
| `probe.py` | experiment | 468 |
| `report.py` | judging, sanitizing | 181 |

New custom code a production runner would keep is the edge, the workspace layer, the layout readers, and the
per-provider argv and output handling. The rest is experiment code.

Wall time on this Mac, with the amd64 images under emulation:

- Each CLI session took 0.8–4.8 s.
- One grade took about 7 min on Element and about 6 min on Ansible.
- The whole run took 2.5 h, about 1.8 h of it waiting for the shared lock.

## Revocation

An in-flight `sleep 297 & sleep 296; wait` survives an emergency revoke when nothing tracks it (control: 2
processes left). With each command under `setsid --wait` and its group recorded, a TERM then KILL of the group
leaves 0. Later calls are rejected and the port is closed. Two details were measured:

- dash rejects `kill -TERM -- -PGID` ("Illegal number"), and these images ship no `/bin/kill`.
- Without `--init`, killed processes stay zombies under `sleep infinity` and look like survivors.

## The failed check: `~/.codex/config.toml` stat drift

The probe stats the real `~/.codex/config.toml`, `~/.codex/hooks.json` and `~/.claude/settings.json` at start and at
end. It never opens them. `config.toml` went from 5787 to 5790 bytes. Timeline, from file metadata only:

| Time (EST) | Event |
| --- | --- |
| 22:35:07 | last change before the run: the "before" mtime |
| 22:40:49–50 | the two canary Codex runs, the only CLI processes before the lock |
| 22:40:50 → ~00:31 | probe blocked on `architecture-probes.lock`; no probe CLI process |
| **00:21:46** | `config.toml` changed |
| 00:31:24 → 01:11:38 | every other CLI run, after the lock was acquired |

Every probe CLI runs under a `sandbox-exec` profile that denies reads of `~/.codex` and writes outside its own run
directory. The same run measured that profile directly: a write into the run dir landed and a write under the real
`HOME` was denied. The macOS sandbox log for the whole window has no denial naming `~/.codex`. That log can drop
entries, so it supports the conclusion without proving it.

The conclusion, inferred: the change came from something else on the Mac, such as the signed-in Codex app, which
was running throughout. It did not come from the probe. The check stays failed as recorded. It brackets the whole
run, so a long lock wait counts against it.

Not handled yet: stat-bracketing each CLI session instead of the whole run, which would separate the two.

## Gaps and safe limits

- **Grading on emulation is not reliable.** One verifier crashes outright, and the rest are slow. Run the matched
  trial on amd64.
- **Limits used here:**
  - dev container: 1024 MB
  - grading container: the task's `memory_mb`
  - one reservation for the whole run, serialized on the shared lock
  - no network in task containers
- **The ASP endpoint** listens on host loopback with a bearer token. The token file is deleted at the end of each
  session, and the probe checks that.
- **Synthetic secrets** were searched for in every dev container; none were found.
- **Host-file guards** need porting to the edge before host-side Minsky checks can be called complete.
- **Codex hook trust** does not cover the script's bytes. The harness has to pin them.

## What a third CLI would need

Each item below is one-time adapter work, a few dozen lines per CLI going by these two:

- an MCP stdio client
- a way to withdraw every built-in tool, or a strict allowlist
- PreToolUse-style host hooks that receive the MCP tool name and arguments and can deny
- a configurable model endpoint for scripted runs
- a config home chosen by environment variable
- a non-interactive JSON event stream

On top of that: an argv builder, a tool-result parser for its event stream, a hook-config writer (plus a trust
record if it gates hooks), and an unwrap for any rewriting it does to tool results.

## Reproduce

From `evals/`, with the cached images present:

```
uv run --locked --offline python -m unittest feasibility.asp_workspace.test_asp_workspace
uv run --locked --offline python -m feasibility.asp_workspace.probe --out <dir> \
    --summary feasibility/asp_workspace/summary.json \
    --tasks-root <dir holding the NodeBB and Element tasks> --tasks-root <dir holding the Ansible task>
```

The probe exits non-zero when any expectation fails. `summary.json` is the sanitized evidence: outcomes and
measurements, with no tool output beyond short scrubbed excerpts, no task source, verifier or reference content,
tokens or host paths. The unit tests tie it to the code hash, recompute its `failures` from its `expectations`,
check this README against it, and scan it for secrets and host paths.
