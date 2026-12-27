"""Translate native stdio to operator-side calls without nesting macOS profiles."""
from collections import Counter
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shlex
import secrets
import select
import socket
import subprocess as sp
import threading
import time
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
    // Bun can yield an empty final line after the last newline at EOF.
    if (line.length === 0) continue;
    const response = await send(line);
    if (response) console.log(JSON.stringify(response));
  }
}
"""


HOOK_TIMEOUT = 90  # seconds
DRAIN_TIMEOUT = HOOK_TIMEOUT + 10  # so a hook that is still running can end by its own limit
MAX_REQUEST = 8 << 20
MAX_CONNECTIONS = 32  # more than the hooks one event starts; the rest wait in the kernel's queue


class Server(ThreadingHTTPServer):
    """Bounded work whatever the caller does: at most MAX_CONNECTIONS requests are read or run at once."""
    daemon_threads = False
    request_queue_size = 128

    def __init__(self, *args):
        super().__init__(*args)
        self.slots = threading.BoundedSemaphore(MAX_CONNECTIONS)

    def drain(self, seconds):
        """Wait until every request taken so far is finished and recorded. For use once no caller is left."""
        end, taken = time.monotonic() + seconds, 0
        try:
            while taken < MAX_CONNECTIONS and self.slots.acquire(timeout=max(0, end - time.monotonic())):
                taken += 1
            require(taken == MAX_CONNECTIONS, "a request was still running after the client ended")
        finally:
            for _ in range(taken):
                self.slots.release()

    def process_request(self, request, client_address):
        self.slots.acquire()
        try:
            super().process_request(request, client_address)
        except BaseException:
            self.slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()


def caller_left(connection):
    """The other side closed the connection. It sends nothing more after its request, so readable means closed."""
    if not select.select([connection], [], [], 0)[0]:
        return False
    try:
        return connection.recv(1, socket.MSG_PEEK) == b""
    except OSError:
        return True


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
    """Client and hooks run as one user. paired_client_split.SplitRelay serves a worker that is another user."""
    config = None  # an explicit Bun config for the hooks, None for Bun's own lookup
    admit = None  # called with (socket, address); a connection for which it is false is dropped

    def __init__(self, root, w, service, evidence, *, codex_hooks=client.codex_hooks):
        self.codex_hooks = codex_hooks
        self.w, self.service, self.ev = w, service, evidence
        self.hooks, self.errors = [], []
        self.limits = []  # (event, the client's own limit in seconds or None), in the same order as the hooks
        self.served = Counter()  # hook calls answered in full, per (event, exit code)
        self.lock, self.counting = threading.Lock(), threading.Lock()
        self.home = root / "hooks"
        self.env = environment(self.home, w)
        self.env.update(CLAUDE_PROJECT_DIR=str(w))
        self.ledger = None
        # Tells this relay's calls from stray ones. Not a secret: the client's user can read it.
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
        return self.run(event, path, body, literals=extra)

    def run(self, event, path, body, *, literals=None):
        cwd, payload, writes = hook_execution(path, self.home, self.w, body)
        # SplitRelay already runs in the trusted container. The host path supplies literals, even when empty.
        confined = () if literals is None else sandbox([ROOT], writes, literals=literals)
        if path == BOOTSTRAP:
            require_compiled()
        env = self.env if path != BOOTSTRAP else dict(self.env, CLAUDE_PROJECT_DIR=str(ROOT))
        p = sp.run([*confined, *bun(self.config), path], cwd=cwd, input=payload, env=env,
                   capture_output=True, text=True, timeout=HOOK_TIMEOUT)
        if path == BOOTSTRAP:
            # The bootstrap reports errors on stdout/stderr and also exits zero.
            require(p.returncode == 0 and not p.stdout and not p.stderr, "harness repair attempted")
        self.ev["hooks"].append(dict(event=event, name=path.name, rc=p.returncode,
                                     denied="deny" in p.stdout or p.returncode == 2,
                                     diagnostic="TS2322" in (p.stdout + p.stderr)))
        return p.returncode, p.stdout, p.stderr

    def count(self, event, code):
        with self.counting:
            self.served[event, code] += 1

    def handler(self):
        relay = self

        class Handler(BaseHTTPRequestHandler):
            timeout = 30  # for each read and write, so an idle connection cannot keep its place

            def log_message(self, *args):
                pass  # Never log transport bodies or identifiers.

            def do_POST(self):
                try:
                    require(self.path.startswith(relay.route), "unknown relay")
                    route = self.path[len(relay.route):]
                    size = int(self.headers["content-length"])
                    require(0 < size <= MAX_REQUEST, "invalid request size")
                    body = self.rfile.read(size).decode()
                    result = (relay.rpc(json.loads(body)) if route == "rpc"
                              else relay.hook(int(route), body))
                    # A client that gave up on its hook, on a timeout for example, ended the relay script.
                    require(route == "rpc" or not caller_left(self.connection), "the caller left before its hook was answered")
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(json.dumps(result).encode())
                    if route != "rpc":
                        relay.count(relay.hooks[int(route)][0], result[0])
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
        cfg = json.loads(target.read_text()) if claude else self.codex_hooks()
        for event, groups in cfg["hooks"].items():
            for group in groups:
                for hook in group["hooks"]:
                    path = hook_source(hook["command"], event, claude)
                    require(path.resolve() == path and path.is_file(), "unknown hook")
                    hook["command"] = shlex.join([*bun(config), str(script), str(len(self.hooks)), "hook"])
                    self.hooks.append((event, path))
                    self.limits.append((event, hook.get("timeout")))
        self.ev["configured"] = len(self.hooks)
        target.write_text(json.dumps(cfg))
        command, *args = bun(config)
        return dict(command=command, args=[*args, str(script), "rpc", "mcp"])


@contextmanager
def serving(relay, claude, app):
    """Yields (port, MCP server command) while the relay answers."""
    with Server(("127.0.0.1", 0), relay.handler()) as server:
        if relay.admit:
            server.verify_request = relay.admit
        relay.server, relay.port = server, server.server_port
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
