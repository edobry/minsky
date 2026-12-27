"""Thin provider adapters over one execution contract (exec_mcp.sandbox_exec), for Claude Code and Codex.

Each adapter does only what is provider-specific: register the common MCP server with the provider's own CLI,
read the registration back, and (Claude Code) add the native-tool containment the provider can express. The
signed-in CLIs run against a DISPOSABLE home under sandbox-exec: no network, no keychain, no reads of the real
provider homes, so no real credential is reachable and no provider traffic can leave.

What a third provider must implement: `register(home, command)` and `read_back(home) -> command` with its own
CLI or config file, plus `contain(home)` if it can restrict its native shell. Everything else is shared.
"""
from __future__ import annotations
from pathlib import Path
import functools, json, os, select, shutil, subprocess, tempfile, time

from .common import MEASURED, SIMULATED, UNSUPPORTED, UNVERIFIED, cli_profile, clean_env, evidence

SERVER_NAME = 'minsky-sandbox'


def _cli(work: Path, home: Path, argv: list, cwd: Path | None = None) -> dict:
    env = clean_env(HOME=str(home), CLAUDE_CONFIG_DIR=str(home/'.claude'), CODEX_HOME=str(home/'.codex'))
    t = time.monotonic()
    p = subprocess.run(['/usr/bin/sandbox-exec', '-p', cli_profile(work), *argv], env=env, cwd=cwd or work,
                       capture_output=True, text=True, timeout=90)
    # Full output: parsers below read whole tables (codex features list is ~250 lines). Never put `out` in a report.
    return dict(rc=p.returncode, out=p.stdout + p.stderr, seconds=round(time.monotonic() - t, 2))


@functools.cache
def resolve(binary: str) -> str | None:
    """The signed-in Mac CLI, not a repo-local copy: PATH entries under node_modules are skipped, so running the
    probe from a checkout with node_modules/.bin on PATH cannot silently swap in a different version. Resolved
    once per process, so the version check and every trial use the same binary; the version itself is checked
    against PROVIDER_PINS before a recommendation is issued."""
    path = os.pathsep.join(p for p in os.environ.get('PATH', '').split(os.pathsep) if 'node_modules' not in p)
    return shutil.which(binary, path=path)


class ClaudeCode:
    name, binary = 'claude-code', 'claude'

    def register(self, work, home, command, project):
        (home/'.claude').mkdir(parents=True, exist_ok=True)
        add = _cli(work, home, [resolve(self.binary), 'mcp', 'add', '--scope', 'user', SERVER_NAME, '--', *command])
        # Health checks run only in a trusted folder. Trust the disposable project in the disposable config only.
        cfg = home/'.claude'/'.claude.json'
        data = json.loads(cfg.read_text()) if cfg.exists() else {}
        data.setdefault('projects', {}).setdefault(str(project), {})['hasTrustDialogAccepted'] = True
        cfg.write_text(json.dumps(data))
        listed = _cli(work, home, [resolve(self.binary), 'mcp', 'list'], cwd=project)
        line = next((l for l in listed['out'].splitlines() if l.startswith(f'{SERVER_NAME}:')), '')
        connected = line.rstrip().endswith('Connected')
        return dict(add=add, list=listed, handshake_by_provider=connected)

    def read_back(self, work, home):
        cfg = json.loads((home/'.claude'/'.claude.json').read_text())
        server = cfg.get('mcpServers', {}).get(SERVER_NAME) or {}
        return [server.get('command'), *server.get('args', [])] if server else None

    def contain(self, work, home):
        """Deny the native Bash tool so process execution must go through sandbox_exec. Registration of a
        settings rule is all that can be checked without a model: whether the model obeys it is unverified."""
        settings = home/'.claude'/'settings.json'
        hook = work/'deny-bash-hook.py'
        hook.write_text('import json,sys\njson.load(sys.stdin)\nprint(json.dumps({"hookSpecificOutput":'
                        '{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":'
                        '"Run commands with mcp__minsky-sandbox__sandbox_exec"}}))\n')
        settings.write_text(json.dumps({'permissions': {'deny': ['Bash']}, 'hooks': {'PreToolUse': [
            {'matcher': 'Bash', 'hooks': [{'type': 'command', 'command': f'python3 {hook}'}]}]}}))
        payload = json.dumps({'hook_event_name': 'PreToolUse', 'tool_name': 'Bash', 'tool_input': {'command': 'ls'}})
        p = subprocess.run(['python3', str(hook)], input=payload, capture_output=True, text=True, timeout=30)
        decision = json.loads(p.stdout)['hookSpecificOutput']['permissionDecision'] if p.returncode == 0 else None
        return dict(native_shell_denied_by_config=evidence(UNVERIFIED, detail='permissions.deny=[Bash] written; '
                    'enforcement needs a live model session'),
                    hook_command=evidence(MEASURED if decision == 'deny' else UNVERIFIED, decision=decision,
                                          detail='the hook command itself ran on a synthetic PreToolUse payload'))


class Codex:
    name, binary = 'codex', 'codex'

    def register(self, work, home, command, project):
        (home/'.codex').mkdir(parents=True, exist_ok=True)
        add = _cli(work, home, [resolve(self.binary), 'mcp', 'add', SERVER_NAME, '--', *command])
        listed = _cli(work, home, [resolve(self.binary), 'mcp', 'list', '--json'])
        # Codex does not health-check servers from `mcp list`; the probe performs the handshake itself.
        return dict(add=add, list=listed, handshake_by_provider=None)

    def read_back(self, work, home):
        got = _cli(work, home, [resolve(self.binary), 'mcp', 'get', SERVER_NAME, '--json'])
        if got['rc']:
            return None
        t = json.loads(got['out'])['transport']
        return [t['command'], *t.get('args', [])]

    NATIVE_EXEC_FEATURES = ('shell_tool', 'unified_exec')

    def contain(self, work, home):
        """Turn off Codex's native shell features so process execution must go through sandbox_exec, then read the
        feature table back from the CLI. That the CLI resolves them to false is measured; whether a live session
        then offers no native shell to the model is unverified."""
        cfg = home/'.codex'/'config.toml'
        cfg.write_text(cfg.read_text() + '\n[features]\n' + ''.join(f'{f} = false\n' for f in self.NATIVE_EXEC_FEATURES))
        got = _cli(work, home, [resolve(self.binary), 'features', 'list'])
        table = {line.split()[0]: line.split()[-1] for line in got['out'].splitlines() if len(line.split()) >= 3}
        resolved = {f: table.get(f) for f in self.NATIVE_EXEC_FEATURES}
        still_on = sorted(f for f, v in resolved.items() if v == 'true')
        unread = sorted(f for f, v in resolved.items() if v not in ('true', 'false'))
        if got['rc'] != 0:
            status, detail = UNVERIFIED, 'codex features list failed'
        elif unread:
            status, detail = UNVERIFIED, f'{unread} missing or unparseable in `codex features list`'
        elif still_on:
            # Measured refusal: the setting is accepted but the CLI resolves the feature on regardless.
            # By hand on codex-cli 0.179.0 the same holds for `-c features.unified_exec=false`, the global
            # `--disable unified_exec` and `codex features disable unified_exec` (README, "Codex native exec").
            status, detail = UNSUPPORTED, (f'{still_on} resolve true despite `= false` in config.toml, so a native '
                                           'exec tool remains; steering to sandbox_exec then rests on instructions '
                                           "or on Codex's own host sandbox")
        else:
            status, detail = MEASURED, 'all native exec features resolve false; enforcement needs a live session'
        return dict(native_shell_denied_by_config=evidence(status, resolved=resolved, still_on=still_on,
                                                           detail=detail),
                    hook_command=evidence(UNVERIFIED, detail='Codex `hooks` feature is enabled but no hook was '
                                          'exercised without a live session'))


PROVIDERS = (ClaudeCode(), Codex())


def versions() -> dict:
    """`--version` for each signed-in CLI, run inside the same boundary as registration: sandbox-exec with no
    network and no keychain, and a disposable home."""
    out = {}
    with tempfile.TemporaryDirectory(prefix='mt5488-ver-') as td:
        work = Path(td).resolve()
        home = work/'home'
        for d in ('.claude', '.codex'):
            (home/d).mkdir(parents=True)
        for p in PROVIDERS:
            path = resolve(p.binary)
            if path:
                r = _cli(work, home, [path, '--version'])
                out[p.name] = dict(version=r['out'].strip().splitlines()[-1] if r['rc'] == 0 and r['out'].strip()
                                   else None, rc=r['rc'], path=path)
    return out


class McpClient:
    """A scripted client speaking to the registered server exactly as the provider's MCP client would. It stands
    in for the MODEL's tool choice (SIMULATED); the transport, server and tool are real. Every response read has a
    deadline, and close() always reaps the child, killing it if it will not exit."""

    def __init__(self, command: list, cwd: Path, env: dict, timeout_s: float = 150):
        self.p = subprocess.Popen(command, cwd=cwd, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.DEVNULL)
        self.n, self.timeout_s, self.buf = 0, timeout_s, b''

    def _readline(self) -> dict:
        deadline = time.monotonic() + self.timeout_s
        while b'\n' not in self.buf:
            left = deadline - time.monotonic()
            if left <= 0:
                raise TimeoutError(f'MCP server sent no response within {self.timeout_s}s')
            ready, _, _ = select.select([self.p.stdout], [], [], left)
            if ready:
                chunk = os.read(self.p.stdout.fileno(), 65536)
                if not chunk:
                    raise EOFError('MCP server closed its stdout')
                self.buf += chunk
        line, self.buf = self.buf.split(b'\n', 1)
        return json.loads(line)

    def call(self, method, params=None, notify=False):
        self.n += 1
        msg = {'jsonrpc': '2.0', 'method': method, **({} if notify else {'id': self.n}), 'params': params or {}}
        self.p.stdin.write((json.dumps(msg) + '\n').encode()); self.p.stdin.flush()
        return None if notify else self._readline()

    def handshake(self):
        init = self.call('initialize', {'protocolVersion': '2025-06-18', 'capabilities': {},
                                        'clientInfo': {'name': 'mt5488-probe', 'version': '0'}})
        self.call('notifications/initialized', notify=True)
        return init, self.call('tools/list')

    def run(self, argv) -> tuple[int, str]:
        r = self.call('tools/call', {'name': 'sandbox_exec', 'arguments': {'argv': argv}})['result']
        return r.get('structuredContent', {}).get('exit_code', 1 if r.get('isError') else 0), r['content'][0]['text']

    def close(self, grace_s: float = 15) -> int:
        try:
            self.p.stdin.close()
        except OSError:
            pass
        try:
            self.p.wait(timeout=grace_s)
        except subprocess.TimeoutExpired:
            self.p.kill()
            self.p.wait(timeout=grace_s)
        finally:
            self.p.stdout.close()
        return self.p.returncode
