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
from paired_client_boundary import ROOT, Invalid, bun, environment, require, sandbox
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
    const response = await send(line);
    if (response) console.log(JSON.stringify(response));
  }
}
"""


class Relay:
    """Client and hooks run as one user. paired_client_split.SplitRelay serves a worker that is another user."""
    config = None  # an explicit Bun config for the hooks, None for Bun's own lookup
    admit = None  # called with (socket, address); a connection for which it is false is dropped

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
                self.refuse_other_sessions(*self.sample())
            return reply

    def sample(self):
        """(file in the tree, text in it) for the check below."""
        return MARKER, (self.w / MARKER).read_text().strip()

    def refuse_other_sessions(self, name, text):
        """On every connection, prove that another session id reads and writes nothing."""
        wrong = str(uuid.uuid4())
        before = (self.w / name).read_bytes()
        for op, extra in [("session_read_file", {}),
                          ("session_search_replace", dict(search=text, replace="wrong"))]:
            args = dict(sessionId=wrong, path=name, **extra)
            response = self.service.rpc("tools/call", dict(name=op, arguments=args))
            data = json.loads(response["result"]["content"][0]["text"])
            require(not data["success"] and wrong in data["error"]
                    and before == (self.w / name).read_bytes(), "wrong id accepted")
        self.ev["wrong_id_denied"] = True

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
        return self.run(event, path, body, sandbox([ROOT], [self.home, self.w], literals=extra))

    def run(self, event, path, body, confined=()):
        p = sp.run([*confined, *bun(self.config), path], cwd=self.w, input=body, env=self.env,
                   capture_output=True, text=True, timeout=90)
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
                    # Our own refusals are fixed sentences. Anything else could quote a payload.
                    relay.errors.append(str(exc) if isinstance(exc, Invalid) else type(exc).__name__)
                    self.send_error(500)
        return Handler

    def install(self, claude, app, port):
        script, config = app / "relay.ts", None
        if self.config:  # the relay client runs in the task tree too, as the worker
            config = app / "bunfig.toml"
            config.write_text("")
        base = f"http://127.0.0.1:{port}" + self.route
        script.write_text(f"const endpoint = {json.dumps(base)};\n" + RELAY)
        target = self.w / (".claude/settings.json" if claude else ".codex/hooks.json")
        cfg = json.loads(target.read_text()) if claude else client.codex_hooks()
        for event, groups in cfg["hooks"].items():
            for group in groups:
                for hook in group["hooks"]:
                    path = Path(hook["command"].replace("$CLAUDE_PROJECT_DIR", str(ROOT)))
                    expected = ROOT / (".claude" if claude else ".codex") / "hooks"
                    require(path.resolve().parent == expected and path.is_file(), "unknown hook")
                    hook["command"] = shlex.join([*bun(config), str(script), str(len(self.hooks)), "hook"])
                    self.hooks.append((event, path))
        self.ev["configured"] = len(self.hooks)
        target.write_text(json.dumps(cfg))
        command, *args = bun(config)
        return dict(command=command, args=[*args, str(script), "rpc", "mcp"])


@contextmanager
def serving(relay, claude, app):
    """Yields (port, MCP server command) while the relay answers."""
    with ThreadingHTTPServer(("127.0.0.1", 0), relay.handler()) as server:
        server.daemon_threads = False
        if relay.admit:
            server.verify_request = relay.admit
        relay.port = server.server_port
        mcp = relay.install(claude, app, relay.port)
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        try:
            yield relay.port, mcp
        finally:
            server.shutdown()
            thread.join()


@contextmanager
def bridge(root, w, service, evidence, claude, app):
    relay = Relay(root, w, service, evidence)
    try:
        with serving(relay, claude, app) as served:
            yield served
    finally:  # no hook is running any more
        if relay.ledger:
            # For non-TS edits the exclusively reserved file stays empty.
            consumed = not relay.ledger.exists() or relay.ledger.stat().st_size == 0
            relay.ledger.unlink(missing_ok=True)
            evidence["ledger_clear"] = consumed and not relay.ledger.exists()
            require(evidence["ledger_clear"], "unconsumed typecheck ledger")
        evidence["relay_errors"] = relay.errors
        require(not relay.errors, "relay failure")
