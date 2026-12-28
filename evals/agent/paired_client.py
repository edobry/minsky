"""Opt-in paired native preflight. The orchestrator holds both study locks.

Use a new, private, history-free case and an empty sibling operator root per call.
Probe traffic terminates on loopback. Live mode stays locked pending approval of
a subscription transport outside the client sandbox. No grading in this module.

Inside `with container(record):` the client runs as a worker user in the project's own
image and Minsky as another user in a second container (paired_client_container.py).
Otherwise everything runs as one user under a macOS profile.
"""
from contextlib import ExitStack, contextmanager
from contextvars import ContextVar
import os
from pathlib import Path
import secrets
import shutil
import subprocess as sp
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
try:
    import client
    import paired_client_container
    from paired_client_boundary import (
        ROOT, Invalid, environment, overlays, process, require, sandbox, snapshot,
    )
    from paired_client_hooks import bridge
    from paired_client_options import note_workspace, options, stage, task_argument
    from paired_client_protocol import GUARD, MARKER, Probe, TS_FILE, reset_typescript, verify_trace
    from paired_client_service import service
    from paired_client_settings import approved
    from paired_client_memory import (
        READ_TOOLS, FrozenPage, MemoryTrial, RankedHit, bind,
    )
finally:
    sys.path.pop(0)

CONTAINER = ContextVar("container", default=None)


@contextmanager
def container(record):
    """Run the clients of this block in containers, for the case and digests of one validated staging record."""
    token = CONTAINER.set(approved(record))
    try:
        yield
    finally:
        CONTAINER.reset(token)


def verify_compiler(modules, resolved):
    # The historical arm64 case freezes this exact binary. Its dependency stamp
    # includes inode and ctime, so only the case adapter can prepare the link.
    require(resolved == modules / "@typescript/native-preview-darwin-arm64/lib/tsgo",
            "case adapter must bind .bin/tsgo to the local native tsgo before stamping")


def verify_roots(w, root):
    require(root.is_dir() and w.is_dir() and not w.is_relative_to(root)
            and not root.is_relative_to(w) and not root.is_relative_to(ROOT)
            and not w.is_relative_to(ROOT) and not any(root.iterdir()), "unsafe root")
    require(root.stat().st_mode & 0o077 == 0, "nonprivate root")


def prepare(w, root, full, claude):
    verify_roots(w, root)
    require(not any((w / key).exists() or (w / key).is_symlink() for key in
                    (".claude", ".codex", ".agents", "CLAUDE.md", "AGENTS.md", ".mcp.json",
                     ".git", ".claude.json", "AGENTS.override.md")), "ambient project config")
    existing = w / ".minsky"
    if existing.exists():
        require(not existing.is_symlink() and all(p.name == "hooks" and p.is_dir()
                and not p.is_symlink() for p in existing.iterdir()), "ambient Minsky config")
    require(not existing.is_symlink() and (w / TS_FILE).resolve() == w / TS_FILE, "linked input")
    if (w / TS_FILE).is_file():
        modules = w / "node_modules"
        compiler = (modules / ".bin/tsgo").resolve()
        verify_compiler(modules, compiler)
        require(compiler.is_file() and os.access(compiler, os.X_OK), "missing native tsgo")
    paths = [".git", MARKER, GUARD]
    if full:
        paths += [".claude", "CLAUDE.md"] if claude else [".codex", ".agents", "AGENTS.md"]
        paths += ([".minsky/" + key for key in ("rules", "skills", "config.yaml", "config.local.yaml")]
                  if existing.exists() else [".minsky"])
    return paths


def execute(w, root, prompt, dev, provider, model, effort, arm, ev, exact_task=False,
            *, memory=None):
    reads = bind(memory, provider=provider, arm=arm, prompt=prompt, exact_task=exact_task)
    claude, full = provider == "claude", arm == "minsky"
    reserved = prepare(w, root, full, claude)
    binary = Path(shutil.which(provider) or "").resolve(strict=True)
    app = root / "app"
    env = environment(app, w)
    canary = root / "ambient"
    sentinel = secrets.token_hex(32)
    canary.write_text(sentinel)
    with (ExitStack() as recovery, overlays(w, root, reserved, ev) as expected,
          ExitStack() as stack):
        sb = sandbox([binary], [app, w])
        git = sp.run(sb + ["git", "init", "-q"], cwd=w, env=env, capture_output=True, timeout=10)
        require(not git.returncode, "private git init")
        mcp, sid, ports = None, None, []
        if full:
            stage(w, claude)
            ours = {path.split("/")[0] for path in reserved} - {".git", MARKER, GUARD}
            svc = stack.enter_context(service(root, w, ev, protected=ours, reads=reads))
            sid = svc.sid
            port, mcp = stack.enter_context(bridge(root, w, svc, ev, claude, app))
            ports.append(port)
            if exact_task:
                note_workspace(w, claude, sid)
        probe = Probe(w, claude, sid, ev, canary, dev, reads=reads)
        if probe.ts:
            target = w / TS_FILE

            def read_target():
                require(target.resolve() == target and target.is_file()
                        and target.stat().st_nlink == 1, "conflicting TypeScript path preserved")
                return target.read_bytes()

            # Outermost teardown runs after all native, hook and service processes exit.
            require(read_target() == probe.original, "changed TypeScript fixture")
            recovery.enter_context(reset_typescript(probe.original, read_target, target.write_bytes))
        expected.update(snapshot(w, reserved))
        server = stack.enter_context(probe.server)
        ports.append(server.port)
        sb = sandbox([binary], [app, w], ports)
        checks = [canary, ROOT / "AGENTS.md", root.parent, Path.home(), "/var/run/docker.sock"]
        if full:
            checks.append(root / "service/.config/minsky/config.yaml")
        for path in checks:
            test = sp.run(sb + ["/bin/ls", "-ld", path], cwd=w, env=env,
                          capture_output=True, timeout=5)
            if Path(path) in w.parents or Path(path) in app.parents:
                test = sp.run(sb + ["/bin/ls", path], cwd=w, env=env,
                              capture_output=True, timeout=5)
            require(test.returncode and not test.stdout and b"permitted" in test.stderr,
                    "outside access check failed")
        ev["denied"] = len(checks)
        cmd = options(binary, w, env, claude, model, effort, f"http://127.0.0.1:{server.port}",
                      mcp, dev, reads=reads)
        with process(sb + cmd + ["--", task_argument(prompt, sid, exact_task)], w, env, stdin=sp.DEVNULL,
                     stdout=sp.PIPE, stderr=sp.PIPE) as p:
            try:
                out, err = p.communicate(timeout=180)  # a scripted probe. Attempts run in containers, with the reviewed limit
            except sp.TimeoutExpired:
                raise
        events = client.acct._parse_lines(out.decode().splitlines())
        records = [] if claude else client.codex_records(env)
        ev["usage"] = (client.acct.claude_usage(events) if claude
                       else client.acct.codex_usage(events, records))
        ev["rc"] = p.returncode
        ev["event_types"] = sorted({e.get("type", "") for e in events})
        ev["stderr_bytes"] = len(err)
        require(p.returncode == 0, "native client failed")
        verify_trace(claude, full, events, records, model, effort)
        probe.verify(model, effort, sentinel, ev["hooks"])
        if full:
            expected_calls = ["rules_list", "session_read_file", "session_search_replace",
                              "session_read_file"]
            if reads is not None:
                expected_calls.extend(READ_TOOLS)
            require(ev.get("wrong_id_denied") and ev["calls"] == expected_calls, "MCP round trip")
        ev.update(provider=provider, arm=arm, offline=True, auth="synthetic",
                  allowed_write=True, dev=dev, ts_repaired=bool(full and probe.ts))
        # Compare fixtures independently, then authorize only the known probe changes.
        expected.update(snapshot(w, [GUARD, MARKER]))


def run_client(*, workspace: Path, root: Path, prompt: str, dev: bool, provider: str,
               model: str, effort: str, arm: str, mode: str, exact_task: bool = False,
               memory: MemoryTrial | None = None) -> dict:
    return _run_client(process, workspace=workspace, root=root, prompt=prompt, dev=dev, provider=provider,
                       model=model, effort=effort, arm=arm, mode=mode, exact_task=exact_task, memory=memory)


def _run_client(native_process, *, workspace, root, prompt, dev, provider, model, effort, arm, mode,
                exact_task=False, memory=None, before_native=None, on_trial=None):
    """Use the supplied launcher for this contained client only. The host backend keeps its own launcher."""
    start = time.monotonic()
    evidence = dict(hooks=[], usage=None, dev_ok=None)
    try:
        require(mode == "probe", "mode must be probe, live inference held")
        require(arm in ("stock", "minsky"), "invalid arm")
        require(provider in ("claude", "codex"), "invalid provider")
        require(model and effort and prompt and isinstance(dev, bool), "missing settings")
        workspace, root, contained = workspace.resolve(), root.resolve(), CONTAINER.get()
        require((before_native is None and on_trial is None) or contained, "supervised launch requires the container backend")
        if contained:
            require(memory is None, "memory trials require the host backend")
            verify_roots(workspace, root)
            paired_client_container.run(
                workspace=workspace, root=root, prompt=prompt, dev=dev, exact_task=exact_task, provider=provider,
                model=model, effort=effort, arm=arm, settings=contained, process=native_process, evidence=evidence,
                before_native=before_native, on_trial=on_trial)
        else:
            execute(workspace, root, prompt, dev, provider, model, effort, arm, evidence, exact_task, memory=memory)
        status, reason = "completed", "offline protocol verified"
    except Invalid as exc:
        status, reason = "invalid", str(exc)
    except (TimeoutError, sp.TimeoutExpired):
        status, reason = "timeout", "preflight deadline"
    except Exception as exc:
        # Never include subprocess arguments, service output or raw tool payloads.
        status, reason = "invalid", type(exc).__name__
    evidence["elapsed_s"] = time.monotonic() - start
    return dict(status=status, reason=reason, evidence=evidence)
