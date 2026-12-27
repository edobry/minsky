"""Translate native stdio to operator-side calls without nesting macOS profiles."""
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shlex
import secrets
import subprocess as sp
import threading
import uuid

import client
from paired_client_boundary import BUN, ROOT, environment, require, sandbox
from paired_client_protocol import MARKER

RELAY = """
async function send(body) {
  const r = await fetch(endpoint + process.argv[2], {method:'POST',body});
  if (!r.ok) process.exit(1);
  return r.json();
}
if (process.argv[3] === "hook") {
  const [rc,out,err] = await send(await Bun.stdin.text());
  process.stdout.write(out);
  process.stderr.write(err);
  process.exitCode = rc;
} else {
  for await (const line of console) {
    // Bun can yield an empty final line after the last newline at EOF.
    if (line.length === 0) continue;
    const response = await send(line);
    if (response) console.log(JSON.stringify(response));
  }
}
"""


COMPILE_CHECK = "scripts/ensure-compiled.ts"
BOOTSTRAP = ROOT / COMPILE_CHECK


def hook_source(command, event, claude):
    """Resolve the tracked Claude bootstrap separately from generated hooks."""
    if claude and event == "SessionStart" and command == "$CLAUDE_PROJECT_DIR/" + COMPILE_CHECK:
        return BOOTSTRAP
    path = Path(command.replace("$CLAUDE_PROJECT_DIR", str(ROOT)))
    expected = ROOT / (".claude" if claude else ".codex") / "hooks"
    require(path.parent == expected, "unknown hook")
    return path


def hook_execution(path, home, workspace, body):
    if path == BOOTSTRAP:
        # The harness owns the compiled hooks. A case is an incomplete overlay,
        # never a source checkout to build, even if it has its own src/cli.ts.
        return ROOT, json.dumps(dict(hook_event_name="SessionStart", cwd=str(ROOT))), [home]
    return workspace, body, [home, workspace]


def require_compiled():
    # Stop before the repair branch of ensure-compiled.ts. No write to either tree.
    require(all((ROOT / name).is_file() for name in
                ("CLAUDE.md", "AGENTS.md", ".claude/hooks/session-start.ts"))
            and all(any((ROOT / ".claude" / name).iterdir())
                    for name in ("rules", "agents", "skills", "hooks")), "uncompiled harness")


class Relay:
    def __init__(self, root, w, service, evidence):
        self.w, self.service, self.ev = w, service, evidence
        self.hooks, self.errors = [], []
        self.lock = threading.Lock()
        self.home = root / "hooks"
        self.env = environment(self.home, w)
        self.env.update(CLAUDE_PROJECT_DIR=str(w))
        self.ledger = None
        self.route = "/" + secrets.token_urlsafe(24) + "/"

    def rpc(self, req):
        with self.lock:
            reply = self.service.forward(req)
            if req["method"] == "notifications/initialized":
                wrong = str(uuid.uuid4())
                marker = (self.w / MARKER).read_bytes()
                for op, extra in [("session_read_file", {}),
                                  ("session_search_replace", dict(search=marker.decode().strip(),
                                                                  replace="wrong"))]:
                    args = dict(sessionId=wrong, path=MARKER, **extra)
                    response = self.service.rpc("tools/call", dict(name=op, arguments=args))
                    data = json.loads(response["result"]["content"][0]["text"])
                    require(not data["success"] and wrong in data["error"]
                            and marker == (self.w / MARKER).read_bytes(), "wrong id accepted")
                self.ev["wrong_id_denied"] = True
            return reply

    def hook(self, index, body):
        event, path = self.hooks[index]
        msg = json.loads(body)
        require(msg["hook_event_name"] == event and Path(msg["cwd"]).resolve() == self.w,
                "wrong hook context")
        extra = []
        if path.name in {"typecheck-on-edit.ts", "typecheck-on-stop.ts"}:
            sid = msg["session_id"]
            require(str(uuid.UUID(sid)) == sid and not msg.get("agent_id"), "wrong hook id")
            ledger = Path(f"/private/tmp/claude-typecheck-roots-{sid}-main.txt")
            with self.lock:
                if self.ledger is None:
                    os.close(os.open(ledger, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                                     0o600))
                    self.ledger = ledger
                require(self.ledger == ledger, "changed conversation")
            extra.append(ledger)
        cwd, payload, writes = hook_execution(path, self.home, self.w, body)
        if path == BOOTSTRAP:
            require_compiled()
        args = sandbox([ROOT], writes, literals=extra)
        env = self.env if path != BOOTSTRAP else dict(self.env, CLAUDE_PROJECT_DIR=str(ROOT))
        p = sp.run([*args, BUN, "--no-env-file", path], cwd=cwd, input=payload, env=env,
                   capture_output=True, text=True, timeout=90)
        if path == BOOTSTRAP:
            # The bootstrap reports errors on stdout/stderr and also exits zero.
            require(p.returncode == 0 and not p.stdout and not p.stderr, "harness repair attempted")
        self.ev["hooks"].append(dict(event=event, name=path.name, rc=p.returncode,
                                     denied="deny" in p.stdout or p.returncode == 2,
                                     diagnostic="TS2322" in (p.stdout + p.stderr)))
        return p.returncode, p.stdout, p.stderr

    def handler(self):
        relay = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass  # Never log transport bodies or identifiers.

            def do_POST(self):
                try:
                    require(self.path.startswith(relay.route), "unknown relay")
                    route = self.path[len(relay.route):]
                    self.connection.settimeout(30)
                    size = int(self.headers["content-length"])
                    require(0 < size <= 8 * 1024**2, "invalid request size")
                    body = self.rfile.read(size).decode()
                    result = (relay.rpc(json.loads(body)) if route == "rpc"
                              else relay.hook(int(route), body))
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(json.dumps(result).encode())
                except Exception as exc:
                    relay.errors.append(type(exc).__name__)
                    self.send_error(500)
        return Handler

    def install(self, claude, app, port):
        script = app / "relay.ts"
        base = f"http://127.0.0.1:{port}" + self.route
        script.write_text(f"const endpoint = {json.dumps(base)};\n" + RELAY)
        target = self.w / (".claude/settings.json" if claude else ".codex/hooks.json")
        cfg = json.loads(target.read_text()) if claude else client.codex_hooks()
        for event, groups in cfg["hooks"].items():
            for group in groups:
                for hook in group["hooks"]:
                    path = hook_source(hook["command"], event, claude)
                    require(path.resolve() == path and path.is_file(), "unknown hook")
                    hook["command"] = shlex.join([str(BUN), "--no-env-file", str(script),
                                                  str(len(self.hooks)), "hook"])
                    self.hooks.append((event, path))
        self.ev["configured"] = len(self.hooks)
        target.write_text(json.dumps(cfg))
        return dict(command=str(BUN), args=["--no-env-file", str(script), "rpc", "mcp"])


@contextmanager
def bridge(root, w, service, evidence, claude, app):
    relay = Relay(root, w, service, evidence)
    with ThreadingHTTPServer(("127.0.0.1", 0), relay.handler()) as server:
        server.daemon_threads = False
        port = server.server_port
        mcp = relay.install(claude, app, port)
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        try:
            yield port, mcp
        finally:
            server.shutdown()
            thread.join()
            server.server_close()
            if relay.ledger:
                # For non-TS edits the exclusively reserved file stays empty.
                consumed = not relay.ledger.exists() or relay.ledger.stat().st_size == 0
                relay.ledger.unlink(missing_ok=True)
                evidence["ledger_clear"] = consumed and not relay.ledger.exists()
                require(evidence["ledger_clear"], "unconsumed typecheck ledger")
            evidence["relay_errors"] = relay.errors
            require(not relay.errors, "relay failure")
