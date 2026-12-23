"""The common execution contract, its two provider adapters, and the scripted agent that drives them.

The contract is the smallest set of operations a host-side agent needs when every file and command lives in a
leased workspace. Both adapters reach the SAME backend (the Codex exec-server inside the lease); only the
provider-facing edge differs:

  CodexAdapter  - speaks exec-server's own protocol, the one Codex's remote environments use.
  ClaudeAdapter - speaks MCP to lease_mcp.py (the tool surface Claude Code would be given), which forwards to
                  the broker, which owns the lease's exec-server.

The agent here is a MOCK (no model): it reasons on the host, but sees the workspace only through the contract.
"""
from __future__ import annotations
from pathlib import Path
from typing import Protocol
import base64, json, os, re, shlex, subprocess, sys, tempfile, time
from agent.adapter import make_patch, prepare
from .execserver import ExecServer, RpcError, Revoked

HERE = Path(__file__).resolve().parent

# What a third provider must implement: these five, with these semantics. Paths are workspace-relative unless
# absolute; an absolute path outside the workspace must be REFUSED by the lease, never served from the host.
OPERATIONS = {
    'read_file(path) -> bytes': 'bytes of a workspace file; refusal for anything the lease cannot read',
    'write_file(path, bytes)': 'create or replace a workspace file',
    'list_dir(path) -> [{name, dir}]': 'one directory level; enough to discover a layout without hints',
    'exec(argv, timeout, env) -> (rc, output)': 'run inside the workspace with the lease env only; no host shell',
    'revoke()': 'end the lease; every later call fails and no lease process survives',
}
# revoke() is the lease OWNER's operation (the orchestrator's), not a tool the agent is given. Each adapter
# exposes it by delegating to the owner it was built with, so a trial revokes through the provider's adapter
# and still ends the whole lease, not only the provider-facing connection.


class Workspace(Protocol):
    name: str
    def read_file(self, path: str) -> bytes: ...
    def write_file(self, path: str, data: bytes) -> None: ...
    def list_dir(self, path: str) -> list[dict]: ...
    def exec(self, argv: list[str], timeout: float = 120, env: dict | None = None) -> tuple[int, str]: ...
    def revoke(self) -> dict: ...


class Refused(RuntimeError):
    """The lease declined an operation (or no longer exists)."""


class CodexAdapter:
    name = 'codex'

    def __init__(self, server: ExecServer, owner_revoke):
        self.s, self.owner_revoke = server, owner_revoke

    def _guard(self, fn, *a):
        try:
            return fn(*a)
        except (RpcError, Revoked) as e:
            raise Refused(str(e)) from e

    def read_file(self, path):return self._guard(self.s.read_file, path)
    def write_file(self, path, data):return self._guard(self.s.write_file, path, data)
    def list_dir(self, path):return self._guard(self.s.list_dir, path)

    def exec(self, argv, timeout=120, env=None):
        return self._guard(self.s.exec, argv, timeout, env)

    def revoke(self):return self.owner_revoke()


class ClaudeAdapter:
    """An MCP client standing in for Claude Code's: it starts lease_mcp.py and calls its tools."""
    name = 'claude'

    def __init__(self, broker_path: Path, owner_revoke, python: str = sys.executable):
        self.owner_revoke = owner_revoke
        self.proc = subprocess.Popen([python, str(HERE/'lease_mcp.py')], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.DEVNULL, env={'PATH': os.environ.get('PATH', ''),
                                                                    'MT5487_BROKER': str(broker_path)})
        self.next_id = 0
        self.server_info = self._rpc('initialize', dict(protocolVersion='2025-06-18', capabilities={},
                                                        clientInfo=dict(name='mt5487', version='0')))
        self._send(dict(jsonrpc='2.0', method='notifications/initialized'))
        self.tools = [t['name'] for t in self._rpc('tools/list', {})['tools']]

    def _send(self, msg):
        self.proc.stdin.write((json.dumps(msg) + '\n').encode())
        self.proc.stdin.flush()

    def _rpc(self, method, params):
        self.next_id += 1
        self._send(dict(jsonrpc='2.0', id=self.next_id, method=method, params=params))
        line = self.proc.stdout.readline()
        if not line:raise Refused('MCP server exited')
        msg = json.loads(line)
        if 'error' in msg:raise Refused(msg['error']['message'])
        return msg['result']

    def tool(self, name, **args) -> str:
        r = self._rpc('tools/call', dict(name=name, arguments=args))
        text = r['content'][0]['text']
        if r.get('isError'):raise Refused(text)
        return text

    def read_file(self, path):return base64.b64decode(self.tool('read_file', path=path, encoding='base64'))
    def write_file(self, path, data):self.tool('write_file', path=path, content=b64(data), encoding='base64')
    def list_dir(self, path):return json.loads(self.tool('list_dir', path=path))

    def exec(self, argv, timeout=120, env=None):
        r = json.loads(self.tool('exec', argv=argv, timeout=timeout, env=env or {}))
        return r['rc'], r['out']

    def revoke(self):return self.owner_revoke()

    def disconnect(self) -> dict:
        """Close the provider-facing MCP connection (not part of the contract; the lease is revoked separately)."""
        self.proc.stdin.close()
        self.proc.wait(10)
        self.proc.stdout.close()
        return dict(mcp_server_exited=self.proc.returncode is not None)


def discover(ws: Workspace) -> dict:
    """mt#5471's discover() rules, applied through the contract instead of a host checkout: no hints."""
    names = {e['name'] for e in ws.list_dir('.')}
    _, listed = ws.exec(['git', 'ls-files'])
    files = sorted(f for f in listed.split('\n') if f)
    if 'package.json' in names:
        script = json.loads(ws.read_file('package.json')).get('scripts', {}).get('test')
        tests = [f for f in files if f.endswith('.test.js') and 'node_modules' not in f]
        if script and tests:return dict(layout='node-package', argv=[*shlex.split(script), *tests], tests=tests)
    tests = [f for f in files if Path(f).name.startswith('test_') and f.endswith('.py')]
    if tests:
        src = 'src' if 'src' in names else '.'
        mods = [t[:-3].replace('/', '.') for t in tests]
        return dict(layout='python-unittest', argv=['env', f'PYTHONPATH={src}:.', 'python3', '-m', 'unittest', *mods],
                    tests=tests)
    raise LookupError('No public test command found')


def scripted_fix(ws: Workspace, fixture: Path) -> list:
    """The MOCK model's edit, from the fixture's fix.json (host-side knowledge the workspace cannot see)."""
    spec = json.loads((fixture/'fix.json').read_text())
    for e in spec:
        text = ws.read_file(e['path']).decode()
        ws.write_file(e['path'], text.replace(e['old'], e['new'], 1).encode())
    return [e['path'] for e in spec]


def extract_patch(ws: Workspace, fixture: Path) -> tuple[bytes, bytes]:
    """The submission. The raw diff is produced IN the lease; agent/adapter.py's make_patch then applies its own
    path policy unchanged, on a throwaway host copy of the pristine source with that diff applied."""
    rc, raw = ws.exec(['sh', '-c', 'git add -A && git -c core.fsmonitor=false diff --cached --binary --no-renames HEAD'])
    if rc:raise Refused(f'diff failed: {raw[-500:]}')
    raw_b = raw.encode()
    with tempfile.TemporaryDirectory(prefix='mt5487-submit-') as td:
        d = Path(td)/'src'
        subprocess.run(['cp', '-R', str(fixture/'repo'), str(d)], check=True)
        prepare(d)
        if raw_b:subprocess.run(['git', 'apply', '-'], cwd=d, input=raw_b, check=True)
        return raw_b, make_patch(d)


def patch_files(patch: bytes) -> list:
    return sorted(set(re.findall(r'^diff --git a/(\S+)', patch.decode(), re.M)))


def timed(fn, *a):
    t = time.monotonic()
    r = fn(*a)
    return r, round(time.monotonic() - t, 3)


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode()
