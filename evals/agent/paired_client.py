"""Opt-in paired native preflight. The orchestrator holds both study locks.

Use a new, private, history-free case and an empty sibling operator root per call.
Probe traffic terminates on loopback. Live mode stays locked pending approval of
a subscription transport outside the client sandbox. No grading in this module.
"""
from contextlib import ExitStack
import json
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
    from paired_client_boundary import (
        ROOT, Invalid, environment, overlays, process, require, sandbox, snapshot,
    )
    from paired_client_hooks import bridge
    from paired_client_protocol import GUARD, MARKER, Probe, TS_FILE, reset_typescript, verify_trace
    from paired_client_memory import (
        READ_TOOLS, FrozenPage, MemoryTrial, RankedHit, bind,
    )
    from paired_client_service import TOOLS, service
finally:
    sys.path.pop(0)


def verify_compiler(modules, resolved):
    # The historical arm64 case freezes this exact binary. Its dependency stamp
    # includes inode and ctime, so only the case adapter can prepare the link.
    require(resolved == modules / "@typescript/native-preview-darwin-arm64/lib/tsgo",
            "case adapter must bind .bin/tsgo to the local native tsgo before stamping")


def prepare(w, root, full, claude):
    require(root.is_dir() and w.is_dir() and not w.is_relative_to(root)
            and not root.is_relative_to(w) and not root.is_relative_to(ROOT)
            and not w.is_relative_to(ROOT) and not any(root.iterdir()), "unsafe root")
    require(root.stat().st_mode & 0o077 == 0, "nonprivate root")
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


def stage(w, claude):
    client.stage(w, "haiku" if claude else "luna")
    if not claude:
        require((w / "AGENTS.md").stat().st_size <= client.CODEX_DOC_MAX_BYTES,
                "Codex document would be truncated")
        shutil.copytree(ROOT / ".codex/agents", w / ".codex/agents")
        skills = ROOT / client.CODEX_SKILLS
        require(not any(p.is_symlink() for p in [skills, *skills.rglob("*")]), "linked skills")
        shutil.copytree(skills, w / ".agents/skills")


def options(binary, w, env, claude, model, effort, url, mcp, dev, *, reads=None):
    require(reads is None or mcp, "memory requires a private MCP relay")
    # Synthetic credentials never refer to any account, and are not shared across trials.
    key = "offline-" + secrets.token_hex(16)
    if claude:
        env.update(CLAUDE_CODE_TMPDIR=env["TMPDIR"], ANTHROPIC_API_KEY=key,
                   ANTHROPIC_BASE_URL=url, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1",
                   DISABLE_AUTOUPDATER="1", DISABLE_TELEMETRY="1", DISABLE_ERROR_REPORTING="1")
        tools = ["Read", "Glob", "Grep", "Edit", "Write"]
        if dev:
            tools.append("Bash(./dev:*)")
        if mcp:
            names = TOOLS if reads is None else TOOLS + READ_TOOLS
            tools.extend("mcp__minsky__" + tool for tool in names)
        return [binary, "-p", "--model", model, "--effort", effort, "--setting-sources", "project",
                "--verbose", "--include-hook-events", "--output-format", "stream-json",
                "--no-session-persistence", "--max-turns", str(client.MAX_TURNS["haiku"]),
                "--permission-mode", "dontAsk", "--strict-mcp-config", "--mcp-config",
                json.dumps(dict(mcpServers={"minsky": mcp} if mcp else {})),
                "--allowedTools", *tools, *([] if mcp else ["--safe-mode"])]
    env["FAKE_KEY"] = key
    cfg = f'''approval_policy="never"
web_search="disabled"
project_doc_max_bytes={client.CODEX_DOC_MAX_BYTES if mcp else 0}
[projects.{json.dumps(str(w))}]
trust_level="trusted"
[features]
apps=false
plugins=false
mcp_lazy_stdio_startup=false
'''
    if mcp:
        cfg += f'''[mcp_servers.minsky]
command={json.dumps(mcp["command"])}
args={json.dumps(mcp["args"])}
required=true
startup_timeout_sec=45
'''
    (Path(env["CODEX_HOME"]) / "config.toml").write_text(cfg)
    provider = dict(name="scripted", base_url=url + "/v1", env_key="FAKE_KEY", wire_api="responses")
    table = ",".join(f"{k}={json.dumps(v)}" for k, v in provider.items())
    # The enclosing profile restricts the CLI itself, tools, subprocesses and MCP relay.
    return [binary, "exec", "--json", "--color", "never", "-s", "danger-full-access",
            *(["--dangerously-bypass-hook-trust"] if mcp else []), "-m", model, "-c",
            f"model_reasoning_effort={json.dumps(effort)}", "-c", 'model_provider="scripted"',
            "-c", "model_providers.scripted={" + table + "}"]


WORKSPACE_NOTE = "\nThe Minsky workspace ID for this checkout is {sid}.\n"


def task_argument(prompt, sid, exact_task):
    """The task text on the native command line. Exact study mode never appends treatment text to it."""
    return prompt if exact_task or sid is None else prompt + WORKSPACE_NOTE.format(sid=sid).rstrip("\n")


def note_workspace(w, claude, sid):
    """Exact study mode: deliver the workspace ID through the staged Minsky overlay document, which is
    removed with the other overlays, instead of through the task argument."""
    doc = w / ("CLAUDE.md" if claude else "AGENTS.md")
    require(doc.is_file() and not doc.is_symlink(), "missing staged overlay document")
    with doc.open("ab") as f:
        f.write(WORKSPACE_NOTE.format(sid=sid).encode())
    if not claude:
        require(doc.stat().st_size <= client.CODEX_DOC_MAX_BYTES, "Codex document would be truncated")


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
            svc = stack.enter_context(service(root, w, ev, reads=reads))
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
                out, err = p.communicate(timeout=180)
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
    start = time.monotonic()
    evidence = dict(hooks=[], usage=None, dev_ok=None)
    try:
        require(mode == "probe", "mode must be probe, live inference held")
        require(arm in ("stock", "minsky"), "invalid arm")
        require(provider in ("claude", "codex"), "invalid provider")
        require(model and effort and prompt and isinstance(dev, bool), "missing settings")
        execute(workspace.resolve(), root.resolve(), prompt, dev, provider, model, effort, arm, evidence,
                exact_task, memory=memory)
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
