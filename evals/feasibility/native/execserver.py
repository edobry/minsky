"""The shared backend: the installed Codex exec-server, run INSIDE a leased workspace and spoken to over stdio.

The lease is mt#5471's local stand-in for a Harbor environment: a directory confined by a macOS sandbox-exec
profile (host_exec.profile: no network, writes only inside the lease, no reads of the home directory, this
checkout, the fixture's grader or the host credential directory). The exec-server process is started under that
profile, so every file and process operation it performs on a client's behalf is confined the same way. The
client stays on the host and never touches the lease's files directly.

Wire format (codex-cli 0.179.0, verified by running it): newline-delimited JSON-RPC on stdin/stdout, methods
from codex-rs/exec-server-protocol/src/protocol.rs at rust-v0.179.0: initialize, fs/readFile, fs/writeFile,
fs/readDirectory, process/start, process/read, process/terminate. Paths are file:// URIs. Closing stdin ends
the server, which is how a lease is revoked here.
"""
from __future__ import annotations
from pathlib import Path
import base64, json, os, resource, shutil, subprocess, threading, time, uuid

CODEX = shutil.which('codex') or '/opt/homebrew/bin/codex'
SANDBOX_EXEC = '/usr/bin/sandbox-exec'


class Revoked(RuntimeError):
    """The lease's backend is gone: every later operation must fail, never fall back to the host."""


class RpcError(RuntimeError):
    def __init__(self, method: str, error: dict):
        super().__init__(f'{method}: {error.get("message")}')
        self.method, self.error = method, error


def version() -> str:
    return subprocess.run([CODEX, '--version'], capture_output=True, text=True, check=True).stdout.strip()


class ExecServer:
    """One stdio connection to `codex exec-server --listen stdio` running under the lease's sandbox profile.

    ARGV is the full launch command; LEASE root/app is the workspace the server starts in. Every call is
    timed into self.timings so the probe can report per-operation latency."""

    def __init__(self, argv: list[str], cwd: Path, env: dict):
        # The lease's own variables, given to every process it runs: exec-server starts a process with exactly the
        # `env` it is sent, so the backend (not each provider adapter) owns the lease environment.
        self.cwd, self.base_env = cwd, {k: v for k, v in env.items() if k != 'CODEX_HOME'}
        started = time.monotonic()
        self.proc = subprocess.Popen(argv, cwd=cwd, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.PIPE)
        self.stderr: list[bytes] = []
        def drain():
            with self.proc.stderr:self.stderr.extend(self.proc.stderr)
        threading.Thread(target=drain, daemon=True).start()
        self.next_id, self.lock, self.timings = 0, threading.Lock(), []
        self.info = self.call('initialize', {'clientName': 'mt5487-native-probe'})
        self._send({'method': 'initialized', 'params': {}})
        self.startup_s = time.monotonic() - started

    @classmethod
    def in_lease(cls, root: Path, profile: str, env: dict) -> 'ExecServer':
        codex_home = root/'home'/'.codex'
        codex_home.mkdir(parents=True, exist_ok=True)
        argv = [SANDBOX_EXEC, '-p', profile, CODEX, 'exec-server', '--listen', 'stdio']
        return cls(argv, root/'app', {**env, 'CODEX_HOME': str(codex_home)})

    def _send(self, msg: dict):
        try:
            self.proc.stdin.write((json.dumps(msg) + '\n').encode())
            self.proc.stdin.flush()
        except (BrokenPipeError, ValueError, OSError) as e:
            raise Revoked(f'backend closed: {e}') from e

    def call(self, method: str, params: dict):
        with self.lock:
            if self.proc.poll() is not None:raise Revoked(f'backend exited with {self.proc.returncode}')
            self.next_id += 1
            rid, t = self.next_id, time.monotonic()
            self._send({'id': rid, 'method': method, 'params': params})
            while True:
                line = self.proc.stdout.readline()
                if not line:raise Revoked(f'backend closed during {method}')
                msg = json.loads(line)
                if msg.get('id') == rid:break  # anything else is a notification; process output is polled instead
            self.timings.append((method, time.monotonic() - t))
            if 'error' in msg:raise RpcError(method, msg['error'])
            return msg['result']

    @staticmethod
    def uri(path: str | Path) -> str:
        return Path(path).as_uri()

    # File operations. Relative paths are the workspace's; absolute paths are passed through unchanged so the
    # probe can ask for a host path and observe the lease's refusal.
    def resolve(self, path: str) -> Path:
        return Path(path) if path.startswith('/') else self.cwd/path

    def read_file(self, path: str) -> bytes:
        r = self.call('fs/readFile', {'path': self.uri(self.resolve(path)), 'sandbox': None})
        return base64.b64decode(r['dataBase64'])

    def write_file(self, path: str, data: bytes):
        self.call('fs/writeFile', {'path': self.uri(self.resolve(path)),
                                   'dataBase64': base64.b64encode(data).decode(), 'sandbox': None})

    def list_dir(self, path: str) -> list[dict]:
        r = self.call('fs/readDirectory', {'path': self.uri(self.resolve(path)), 'sandbox': None})
        return [dict(name=e['fileName'], dir=e['isDirectory']) for e in r['entries']]

    def exec(self, argv: list[str], timeout: float = 120, env: dict | None = None, stdin: bytes | None = None) -> tuple:
        pid = f'p-{uuid.uuid4().hex[:12]}'
        if stdin is not None:
            # process/write delivers bytes but the protocol (0.179.0) has no call that closes a process's stdin, so
            # a reader such as `cat` or a hook parsing its JSON payload would wait forever. The payload is staged
            # as a file inside the lease and redirected instead; the file is removed when the command ends.
            staged = f'../tmp/stdin-{pid}'
            self.write_file(staged, stdin)
            argv = ['/bin/sh', '-c', '"$0" "$@" < "$STDIN_FILE"; rc=$?; rm -f "$STDIN_FILE"; exit $rc', *argv]
            env = {**(env or {}), 'STDIN_FILE': str(self.resolve(staged))}
        self.call('process/start', {'processId': pid, 'argv': argv, 'cwd': self.uri(self.cwd),
                                    'env': {**self.base_env, **(env or {})},
                                    'tty': False, 'pipeStdin': False, 'arg0': None})
        # afterSeq is the last chunk seq already received, and chunks are de-duplicated by seq, so this is correct
        # whether the server treats afterSeq as exclusive (inferred from the measurement below) or inclusive.
        # Passing the response's nextSeq as afterSeq skips a chunk: measured 2026-12-19 on codex-cli 0.179.0,
        # `echo out; echo err >&2` came back incomplete in 138 of 200 runs that way, and in 0 of 200 this way.
        out, seen, last, deadline = bytearray(), set(), None, time.monotonic() + timeout
        while True:
            r = self.call('process/read', {'processId': pid, 'afterSeq': last, 'maxBytes': None, 'waitMs': 500})
            for c in sorted(r['chunks'], key=lambda c: c['seq']):
                if c['seq'] in seen:continue
                seen.add(c['seq'])
                out += base64.b64decode(c['chunk'])
                last = c['seq']
            if r['exited'] and r['closed']:
                return (r['exitCode'] if r['exitCode'] is not None else -1), out.decode(errors='replace')
            if time.monotonic() > deadline:
                self.terminate(pid)
                return 124, out.decode(errors='replace') + '\ntimed out'

    def terminate(self, pid: str) -> dict:
        return self.call('process/terminate', {'processId': pid})

    def start(self, argv: list[str]) -> str:
        """Start a long-running process and return its handle (used by the revocation check)."""
        pid = f'p-{uuid.uuid4().hex[:12]}'
        self.call('process/start', {'processId': pid, 'argv': argv, 'cwd': self.uri(self.cwd), 'env': self.base_env,
                                    'tty': False, 'pipeStdin': False, 'arg0': None})
        return pid

    def close(self, timeout: float = 10) -> dict:
        """Revoke: close stdin and wait. Reports whether the server exited by itself."""
        t = time.monotonic()
        try:
            self.proc.stdin.close()
        except OSError:
            pass  # intentional-swallow: already closed; the wait below reports the outcome
        try:
            self.proc.wait(timeout)
            clean = True
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()
            clean = False
        self.proc.stdout.close()
        return dict(exited_on_stdin_close=clean, returncode=self.proc.returncode,
                    seconds=round(time.monotonic() - t, 3))


def child_maxrss_mb() -> float:
    """Peak resident size of the largest reaped child so far (macOS reports bytes)."""
    return round(resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss / 2**20, 1)


def alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
