"""Host-side lease broker: the one door from a provider adapter to the leased workspace.

Why it exists. A CLI under test runs inside its own sandbox-exec profile (no network, no keychain tool, no reads
of the real ~/.claude or ~/.codex), and macOS refuses to apply a second sandbox profile from inside a sandboxed
process ("sandbox_apply: Operation not permitted", measured). So a wrapper the CLI spawns cannot start the
sandboxed exec-server itself. It connects instead to this broker, which runs outside the CLI's sandbox and owns
the lease. In a real deployment the same seat is Harbor's environment.exec; here it is a Unix-domain socket with
mode 0600 in a private temporary directory. It is not a network listener, and the CLI sandboxes allow only that
one socket path.

Two request kinds, one per connection, as a single JSON line:
  {"op": "read_file"|"write_file"|"list_dir"|"exec", ...}  -> one JSON line reply, served by the shared lease
  {"op": "exec_server"}  -> the connection becomes a raw byte pipe to a FRESH exec-server started in the lease
                            (Codex's environments.toml `program` speaks exec-server's own stdio protocol).
"""
from __future__ import annotations
from pathlib import Path
import base64, json, os, signal, socket, socketserver, subprocess, threading
from .execserver import CODEX, SANDBOX_EXEC, ExecServer, Revoked, RpcError


class LeaseBroker:
    def __init__(self, lease: ExecServer, socket_path: Path, launch: tuple[list[str], Path, dict],
                 launcher=subprocess.Popen, grace: float = 3.0):
        """LAUNCHER starts a raw exec-server session (injectable for tests); GRACE bounds its orderly shutdown."""
        self.lease, self.path, self.launch, self.popen, self.grace = lease, socket_path, launch, launcher, grace
        self.revoked, self.requests, self.raw_sessions, self.abandoned = False, [], [], 0
        # One boundary for admission, registration and the revocation cutoff: a raw session is either registered
        # before revoke() sweeps, or refused after it. Without it, revoke() could finish between the revoked check
        # and the registration, and a backend would outlive the lease.
        self.lifecycle = threading.Lock()
        broker = self

        class Handler(socketserver.StreamRequestHandler):
            def handle(self):
                line = self.rfile.readline()
                if not line:return
                msg = json.loads(line)
                broker.requests.append(msg.get('op'))
                if msg.get('op') == 'exec_server':
                    return broker._raw(self.connection, self.rfile)
                reply = broker._serve(msg)
                try:
                    self.wfile.write((json.dumps(reply) + '\n').encode())
                except BrokenPipeError:
                    broker.abandoned += 1  # the client was killed mid-request; counted, not raised

        class Server(socketserver.ThreadingUnixStreamServer):
            daemon_threads = True

        old = os.umask(0o177)
        try:
            self.server = Server(str(socket_path), Handler)
        finally:
            os.umask(old)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def _serve(self, msg: dict) -> dict:
        if self.revoked:return dict(ok=False, error='revoked')
        try:
            op = msg['op']
            if op == 'read_file':
                return dict(ok=True, data=base64.b64encode(self.lease.read_file(msg['path'])).decode())
            if op == 'write_file':
                self.lease.write_file(msg['path'], base64.b64decode(msg['data']))
                return dict(ok=True)
            if op == 'list_dir':
                return dict(ok=True, entries=self.lease.list_dir(msg['path']))
            if op == 'exec':
                stdin = base64.b64decode(msg['stdin']) if msg.get('stdin') is not None else None
                rc, out = self.lease.exec(msg['argv'], msg.get('timeout', 120), msg.get('env'), stdin)
                return dict(ok=True, rc=rc, out=out)
            return dict(ok=False, error=f'unknown op {op}')
        except (RpcError, Revoked) as e:
            return dict(ok=False, error=str(e))

    def _raw(self, conn: socket.socket, rfile):
        """Proxy bytes between the connection and a new exec-server inside the lease."""
        argv, cwd, env = self.launch
        with self.lifecycle:
            if self.revoked:return  # the connection closes with no backend behind it
            p = self.popen(argv, cwd=cwd, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                           stderr=subprocess.DEVNULL)
            self.raw_sessions.append(p)

        def up():
            try:
                for chunk in iter(lambda: rfile.read1(65536), b''):
                    p.stdin.write(chunk)
                    p.stdin.flush()
            except (OSError, ValueError):
                pass  # intentional-swallow: the client or the server went away; closing stdin below ends the server
            finally:
                try:
                    p.stdin.close()
                except OSError:
                    pass  # intentional-swallow: already closed
        t = threading.Thread(target=up, daemon=True)
        t.start()
        try:
            for chunk in iter(lambda: p.stdout.read1(65536), b''):conn.sendall(chunk)
        except OSError:
            p.kill()
        p.wait()

    def revoke(self) -> dict:
        """End the lease: refuse new requests, close the shared exec-server, kill raw sessions."""
        with self.lifecycle:
            self.revoked = True
            sessions = list(self.raw_sessions)
        result = self.lease.close()
        ended = [end_session(p, self.grace) for p in sessions]
        result.update(raw_sessions_killed=len(sessions), raw_sessions=ended)
        return result

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.path.unlink(missing_ok=True)


def descendants(pid: int) -> list[int]:
    """Every process below PID, from one `ps` snapshot (pid and ppid columns only; no argv)."""
    out = subprocess.run(['ps', '-axo', 'pid=,ppid='], capture_output=True, text=True, timeout=10).stdout
    children: dict = {}
    for line in out.splitlines():
        parts = line.split()
        if len(parts) == 2:children.setdefault(int(parts[1]), []).append(int(parts[0]))
    found, stack = [], [pid]
    while stack:
        for child in children.get(stack.pop(), []):
            found.append(child)
            stack.append(child)
    return found


def _alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def end_session(p: subprocess.Popen, grace: float) -> dict:
    """End one raw exec-server session and everything it started.

    Orderly first: close its stdin, which is how exec-server is told to stop, and wait up to GRACE seconds (the
    close included) so it
    can terminate its own processes. Then a lease-owned fallback: anything from the process tree snapshotted
    before shutdown that is still alive is killed. The snapshot is taken first because a child whose parent has
    died is re-parented and can no longer be found from the session's PID."""
    tree = descendants(p.pid) if p.poll() is None else []

    def close_stdin():
        try:
            p.stdin.close()
        except (OSError, ValueError):
            pass  # intentional-swallow: already closed by the proxy thread; the wait below decides the outcome
    # Closing can block: if the proxy thread is mid-write into a full pipe the server never reads, close() waits
    # for that writer. It runs off-thread so GRACE bounds the whole orderly phase; the kill below breaks the pipe,
    # which releases the writer and lets the close finish.
    threading.Thread(target=close_stdin, daemon=True).start()
    try:
        p.wait(grace)
        orderly = True
    except subprocess.TimeoutExpired:
        orderly = False
        p.kill()
        p.wait()
    survivors = [q for q in tree if _alive(q)]
    for q in survivors:
        try:
            os.kill(q, signal.SIGKILL)
        except ProcessLookupError:
            pass  # intentional-swallow: it exited between the check and the kill
    return dict(orderly=orderly, tree=len(tree), survivors_killed=len(survivors))


def lease_launch(root: Path, profile: str, env: dict) -> tuple[list[str], Path, dict]:
    codex_home = root/'home'/'.codex'
    codex_home.mkdir(parents=True, exist_ok=True)
    return ([SANDBOX_EXEC, '-p', profile, CODEX, 'exec-server', '--listen', 'stdio'], root/'app',
            {**env, 'CODEX_HOME': str(codex_home)})


def request(socket_path: str, msg: dict, timeout: float = 180) -> dict:
    """Client side, used by the wrapper scripts. Raises ConnectionError when the broker is gone."""
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
        s.settimeout(timeout)
        s.connect(socket_path)
        s.sendall((json.dumps(msg) + '\n').encode())
        data = b''
        while not data.endswith(b'\n'):
            chunk = s.recv(65536)
            if not chunk:break
            data += chunk
    if not data:raise ConnectionError('broker closed the connection')
    return json.loads(data)
