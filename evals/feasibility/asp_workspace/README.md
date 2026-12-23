# Both native CLIs on one generic ASP task workspace

**Go, with conditions, for a later matched trial on each provider's existing subscription.** Claude Code and Codex
both did remote read, edit, check and patch on three real SWE-bench Pro tasks through one generic tool surface. No
task repository was checked out on the Mac, and no per-task code, command or image change was needed. The conditions:

- Grade on an amd64 host. The NodeBB verifier's `redis-server` segfaults under QEMU emulation on this arm64 Mac, so
  NodeBB could not be graded here at all, not even with the reference patch.
- Keep the edge's per-call hook gate. Codex silently skips untrusted hooks, so the edge refuses any call that the
  host's sentinel hook did not record, with the same tool and arguments, in the same session.
- Pin the hook scripts' bytes in the harness. Codex's hook trust survives an edit to the script and is reset only
  by an edit to the `hooks.json` entry.
- Keep the process-group kill on revoke. Revoking the grant alone leaves task processes running.

Accepting this means accepting a trial design, not a backend. Nothing here was solved: the scripted edit is a
one-line comment, and every graded edit scored 0, as it should.

Current run, 2026-12-20, code hash `3b91ce633f91671a`: 161 expectations, 0 failed. It followed review fixes: path
confinement inside the container, the per-call hook gate, refusing commands when `setsid` is missing, a stricter
one-edit control, and a judge that fails on any missing section.

The first full run (`f67639904cad71b0`) is kept as recorded in `summary-prior-run.json`. It had 129 expectations and
1 failure, the real-config stat check. See "The first run's failed check" below.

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
| Real Minsky guard (`block-git-gh-cli`) on an edge `git log` | measured: denied before reaching the container, session recovers | measured: denied once hooks are trusted |
| Per-call hook gate in the edge | measured: every call admitted, each matched to its own hook event | measured: trusted, every call admitted; untrusted, every call refused and none reached the container |
| Path confinement (absolute, `..`, and a workspace symlink to `/etc`) | measured: all 5 attempts refused; nothing written outside | measured: same |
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
comes from the image's own `WorkingDir`. Onboarding took 1.0–1.4 s per task.

Per layout, fixtures: 1 manual entry each, the image name, because the layout names none. Grading those needs the
verifier's own `APP`/`TESTS` environment and a host-side patch apply, since the source ships outside the image.

One-time adapter work, in non-blank, non-comment lines:

| File | What it does | Lines |
| --- | --- | --- |
| `edge.py` | MCP edge, confinement, hook gate | 184 |
| `workspace.py` | process groups, baseline snapshot | 93 |
| `layouts.py` | two layout readers, host apply | 126 |
| `cli.py` | argv for both CLIs, hooks, Codex trust | 189 |
| `scripts.py` | scripted turns | 103 |
| `probe.py` | experiment | 491 |
| `report.py` | judging, patch parsing, sanitizing | 303 |

New custom code a production runner would keep is the edge, the workspace layer, the layout readers, and the
per-provider argv and output handling. The rest is experiment code.

Wall time on this Mac, with the amd64 images under emulation:

- Each CLI session took 0.9–5.2 s.
- One grade took about 6 min on Element and about 5.5 min on Ansible.
- The current run took 89 min, about 53 min of it waiting for the shared lock. The first run took 2.5 h, about
  1.8 h of it waiting.

### Edge hardening (review fixes, all measured in the current run)

- **Symlinks.** A path that passes the lexical check is resolved inside the container (`realpath -m`) and refused
  unless it stays under the workspace. A link to `/etc` planted with `ws_exec` was refused for both a read and a
  write, and nothing landed in `/etc`. An image without `realpath` refuses every path tool. The check and the use
  are two container calls, so a process the agent left running could swap a link between them. Calls are
  sequential and the probe found no such process, but this is a known limit.
- **Hook gate.** Each edge call must match an unconsumed PreToolUse event in the host sentinel's log, for the same
  tool and arguments. The edge process lives for exactly one CLI session, so a preflight in another process cannot
  vouch for it. Untrusted Codex: the preflight call and both guard-turn calls were refused, and `git log` never
  reached the container. In the first run it did.
- **Process groups.** A command runs only under `setsid --wait`. Without `setsid` it is refused (exit 125)
  instead of running untracked.

### The one-edit control and the patch formats it understands

`report.patch_summary` reads every header form: `diff --git` (both paths), `---`/`+++` including `/dev/null`, mode,
rename, copy, binary and combined-diff lines. Hunk bodies are skipped by their line counts, and an unknown header
is reported as `unparsed` rather than ignored. The control passes only when the patch touches exactly the picked
file, as a plain text modification. Unit tests run real git for each negative case:

- an extra deletion
- a mode-only change, on the edited file or another
- a binary file
- a new file
- a rename
- a staged change
- a committed change

`ws_patch` diffs the worktree against the commit recorded at workspace creation. It therefore includes staged and
committed changes, with untracked files marked intent-to-add.

Not covered by the prototype:

- Git-ignored files.
- Changes outside the workspace.
- In the snapshot form (no git), mode-only changes are invisible. A deleted or emptied file shows only as an empty
  side, which is reported as `delete`. Binary changes appear only as "Binary files ... differ", which is reported
  and cannot be applied.

## Revocation

An in-flight `sleep 297 & sleep 296; wait` survives an emergency revoke when nothing tracks it (control: 2
processes left). With each command under `setsid --wait` and its group recorded, a TERM then KILL of the group
leaves 0. Later calls are rejected and the port is closed. Two details were measured:

- dash rejects `kill -TERM -- -PGID` ("Illegal number"), and these images ship no `/bin/kill`.
- Without `--init`, killed processes stay zombies under `sleep infinity` and look like survivors.

## The first run's failed check: `~/.codex/config.toml` stat drift

This section is about the first run (`summary-prior-run.json`), kept as recorded. In the current run the whole-run
check passed, and so did a new supplementary check. It stats the same three files around each of the 50 probe CLI
processes, including each `codex app-server` call, and saw no change in any of them. Together they attribute a
future change to a probe session or rule one out, instead of leaving only the whole-run bracket.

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
- **The hook gate proves that a host hook ran, not which hook.** It keys on the sentinel's log. A guard that is
  configured but silently skipped (not the sentinel) is caught only by its own controls, as here.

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
check this README against it, and scan it for secrets and host paths. A separate test checks that
`summary-prior-run.json` keeps its code hash and its one failure.
