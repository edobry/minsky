"""A loopback-only, token-authenticated HTTP bridge from host tools to one Harbor environment.

The bridge runs inside the Harbor agent process, on the host. It exposes three operations and nothing else:

* `exec`  {command, cwd?}      -> environment.exec in the TASK container (cwd defaults to the discovered workdir)
* `read`  {path}               -> environment.download_file
* `write` {path, content}      -> environment.upload_file

Every request needs the per-run bearer token; a request without it gets 401 and is logged as refused. The bridge
binds 127.0.0.1 on an ephemeral port, so it is not an unauthenticated host port. Each call is appended to the
bridge log (host side), which is the probe's record of what actually crossed into the task.
"""
from __future__ import annotations
import asyncio, hmac, json, secrets, socketserver, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from feasibility.generic import workspace as W

MAX_OUTPUT = 60_000


class _Server(ThreadingHTTPServer):
    daemon_threads = True

    def server_bind(self):  # skip getfqdn, which hangs without network
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = '127.0.0.1', self.server_address[1]


class Bridge:
    def __init__(self, env, ws: W.Workspace, loop: asyncio.AbstractEventLoop, log: Path, timeout_s: int = 600):
        self.env, self.ws, self.loop, self.log, self.timeout_s = env, ws, loop, log, timeout_s
        self.token = secrets.token_urlsafe(24)
        self.calls: list[dict] = []
        self._lock = threading.Lock()
        self.httpd = _Server(('127.0.0.1', 0), self._handler())
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *exc):
        self.httpd.shutdown()
        self.httpd.server_close()

    def _record(self, rec: dict) -> None:
        rec = {**rec, 't': round(time.time(), 3)}
        with self._lock:
            self.calls.append(rec)
            with self.log.open('a') as f:
                f.write(json.dumps(rec) + '\n')

    def _run(self, coro):
        return asyncio.run_coroutine_threadsafe(coro, self.loop).result(self.timeout_s)

    def handle(self, op: str, body: dict) -> dict:
        ws = self.ws
        if op == 'exec':
            cwd = W.resolve(ws, body.get('cwd') or ws.workdir)
            r = self._run(W.sh(self.env, body['command'], cwd=cwd, timeout=int(body.get('timeout') or 600)))
            out = ((r.stdout or '') + (r.stderr or ''))[-MAX_OUTPUT:]
            self._record(dict(op='exec', ok=True, exit_code=r.return_code, command=body['command'][:300], cwd=cwd))
            return dict(exit_code=r.return_code, output=out)
        if op == 'read':
            path = W.resolve(ws, body['path'])
            text = self._run(W.read_text(self.env, path))
            self._record(dict(op='read', ok=True, path=path, bytes=len(text)))
            return dict(content=text[:MAX_OUTPUT])
        if op == 'write':
            path = W.resolve(ws, body['path'])
            self._run(W.write_text(self.env, path, body['content']))
            self._record(dict(op='write', ok=True, path=path, bytes=len(body['content'])))
            return dict(written=path)
        raise ValueError(f'unknown op {op}')

    def _handler(self):
        outer = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _send(self, code: int, obj: dict):
                data = json.dumps(obj).encode()
                self.send_response(code)
                self.send_header('content-type', 'application/json')
                self.send_header('content-length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_POST(self):
                got = self.headers.get('authorization', '')
                if not hmac.compare_digest(got, f'Bearer {outer.token}'):
                    outer._record(dict(op=self.path.strip('/'), ok=False, refused='unauthenticated'))
                    return self._send(401, {'error': 'unauthenticated'})
                try:
                    body = json.loads(self.rfile.read(int(self.headers.get('content-length', 0))) or b'{}')
                    return self._send(200, outer.handle(self.path.strip('/'), body))
                except Exception as exc:  # reported to the tool caller and logged
                    outer._record(dict(op=self.path.strip('/'), ok=False, error=str(exc)[:300]))
                    return self._send(500, {'error': str(exc)[:500]})
        return H
