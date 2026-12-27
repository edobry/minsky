"""Part 2 of the probe: what the INSTALLED Claude Code and Codex CLIs do with the lease, with no model.

Every CLI process runs under a sandbox-exec profile that denies all network except the lease broker's Unix socket,
denies the macOS keychain tool, and denies reads of the real ~/.claude, ~/.claude.json and ~/.codex. Each gets a
fresh HOME and config directory in a temporary directory and a synthetic API key. Nothing here can reach a model:
anything that needs one (a tool call chosen by the model, a turn routed to an environment) is reported as such.

Claude Code: one run routed through CLAUDE_CODE_SHELL_PREFIX=lease_shell.py, one control run without it. The
`stream-json` init event (emitted before any API request) is read for the registered tools and MCP server status;
hook side effects are read from where they landed.

Codex: the app-server with an environments.toml that registers the lease (include_local = false), and a control
app-server with a fresh CODEX_HOME and no environments.toml.
"""
from __future__ import annotations
from pathlib import Path
import json, os, queue, select, signal, subprocess, sys, tempfile, threading, time
from feasibility import host_exec as hx
from .broker import LeaseBroker
from .route_hook import decide

HERE = Path(__file__).resolve().parent
PY = '/usr/bin/python3'
CLAUDE = 'claude'
FAKE_API_KEY = 'sk-ant-api03-mt5487-synthetic-not-a-credential'
HOME = Path.home()


def cli_profile(socket_path: Path) -> str:
    return ('(version 1)(allow default)(deny network*)'
            f'(allow network-outbound (remote unix-socket (path-literal "{socket_path}")))'
            '(deny process-exec (literal "/usr/bin/security"))'
            f'(deny file-read-data (subpath "{HOME}/.claude") (subpath "{HOME}/.codex") (literal "{HOME}/.claude.json"))')


def sandboxed(argv: list[str], socket_path: Path) -> list[str]:
    return ['/usr/bin/sandbox-exec', '-p', cli_profile(socket_path), *argv]


def base_env(home: Path) -> dict:
    return {'PATH': '/usr/bin:/bin:/opt/homebrew/bin', 'HOME': str(home), 'LANG': 'en_US.UTF-8',
            'DISABLE_TELEMETRY': '1', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC': '1'}


# ---------------------------------------------------------------------------------------------------- Claude Code

HOOK_EVENTS = ('SessionStart', 'UserPromptSubmit')


def claude_settings(path: Path):
    # Each hook leaves evidence in its working directory: where it ran, what it was given, what it could see.
    def h(cmd):return [{'hooks': [{'type': 'command', 'command': cmd}]}]
    route = f'{PY} {HERE/"route_hook.py"}'
    path.write_text(json.dumps({'hooks': {
        'SessionStart': h('pwd > hook-SessionStart.txt; env > hook-env.txt; '
                          f'{route} < /dev/null > hook-host-script.txt 2>&1; echo "rc=$?" >> hook-host-script.txt'),
        # The marker is written only after stdin reaches EOF, so a payload that never ends fails this probe.
        'UserPromptSubmit': h('cat > hook-payload.json; pwd > hook-UserPromptSubmit.txt'),
        'PreToolUse': [{'matcher': 'Read|Edit|MultiEdit|Write|Glob|Grep|NotebookEdit',
                        'hooks': [{'type': 'command', 'command': route}]}],
    }}))
    return route


def claude_run(work: Path, lease, routed: bool, timeout: float = 90) -> dict:
    tag = 'routed' if routed else 'control'
    home, cfg, proj = work/f'{tag}-home', work/f'{tag}-cfg', work/f'{tag}-proj'
    for d in (home, cfg, proj):d.mkdir()
    (cfg/'.claude.json').write_text(json.dumps({'hasCompletedOnboarding': True,
                                                 'projects': {str(proj): {'hasTrustDialogAccepted': True}}}))
    route = claude_settings(work/f'{tag}-settings.json')
    bridge = f'{PY} {HERE/"lease_mcp.py"}'
    mcp_env = {'MT5487_BROKER': str(lease.socket)}
    # Two registrations of the same bridge: `lease` is on the passthrough list, `lease_unlisted` (one extra,
    # ignored argument) is not, so under the prefix its startup is sent into the lease like any other command.
    (work/f'{tag}-mcp.json').write_text(json.dumps({'mcpServers': {
        'lease': {'command': PY, 'args': [str(HERE/'lease_mcp.py')], 'env': mcp_env},
        'lease_unlisted': {'command': PY, 'args': [str(HERE/'lease_mcp.py'), 'unlisted'], 'env': mcp_env}}}))
    env = {**base_env(home), 'CLAUDE_CONFIG_DIR': str(cfg), 'ANTHROPIC_API_KEY': FAKE_API_KEY,
           'CLAUDE_CODE_OAUTH_TOKEN': hx.FAKE_TOKEN}
    log = work/f'{tag}-shell.log'
    if routed:
        env.update(CLAUDE_CODE_SHELL_PREFIX=str(HERE/'lease_shell.py'), MT5487_BROKER=str(lease.socket),
                   MT5487_HOST_PASSTHROUGH=f'{bridge}\n{route}', MT5487_SHELL_LOG=str(log))
    argv = [CLAUDE, '-p', '--output-format', 'stream-json', '--verbose', '--settings', str(work/f'{tag}-settings.json'),
            '--mcp-config', str(work/f'{tag}-mcp.json'), '--strict-mcp-config', '--tools', 'Bash',
            '--max-turns', '1', 'Say hello.']
    hook_dir = (lease.root/'app') if routed else proj
    t0 = time.monotonic()
    p = subprocess.Popen(sandboxed(argv, lease.socket), cwd=proj, env=env, stdout=subprocess.PIPE,
                         stderr=subprocess.PIPE, start_new_session=True)
    lines: queue.Queue = queue.Queue()
    threading.Thread(target=lambda: [lines.put(l) for l in p.stdout], daemon=True).start()
    init, init_s, hooks_s = None, None, None
    try:
        while time.monotonic() - t0 < timeout:
            try:
                line = lines.get(timeout=0.5)
                msg = json.loads(line)
                if msg.get('type') == 'system' and msg.get('subtype') == 'init' and init is None:
                    init, init_s = msg, round(time.monotonic() - t0, 2)
            except (queue.Empty, ValueError):
                pass  # intentional-swallow: no line yet, or a non-JSON line; the deadline bounds the wait
            if hooks_s is None and all((hook_dir/f'hook-{e}.txt').exists() for e in HOOK_EVENTS):
                hooks_s = round(time.monotonic() - t0, 2)
            if init and hooks_s is not None:break
    finally:
        os.killpg(p.pid, signal.SIGKILL)
        p.wait()
    time.sleep(0.3)
    left = subprocess.run(['pgrep', '-f', f'{tag}-settings.json'], capture_output=True, text=True).stdout.split()

    def read(name):
        f = hook_dir/name
        return f.read_text() if f.exists() else None
    hook_env = read('hook-env.txt') or ''
    payload = read('hook-payload.json')
    host_script = (read('hook-host-script.txt') or '').strip().splitlines()
    # Structured, not the raw lines: the raw error names the checkout path, which is machine-specific.
    errors = ('Operation not permitted', 'JSONDecodeError', 'No such file')
    host_script = [next((e for e in errors if any(e in l for l in host_script)), 'other' if host_script else None),
                   host_script[-1] if host_script else None]
    servers = {s['name']: s['status'] for s in (init or {}).get('mcp_servers', [])}
    shell_log = [l.split('\t', 1)[0] + ' ' + Path(l.split('\t', 1)[1].split(' ')[-1]).name
                 for l in (log.read_text().splitlines() if log.exists() else [])]
    return dict(
        mode=tag, init_s=init_s, hooks_fired_s=hooks_s,
        tools=(init or {}).get('tools'), mcp_servers=servers,
        hook_cwd={e: (read(f'hook-{e}.txt') or '').strip() for e in HOOK_EVENTS},
        # Every hook event must be seen, in the expected place: a missing marker is a failure, not a pass.
        hooks_ran_in_lease=all((read(f'hook-{e}.txt') or '').strip() == str(lease.root/'app') for e in HOOK_EVENTS),
        hooks_ran_on_host=all((read(f'hook-{e}.txt') or '').strip() == str(proj) for e in HOOK_EVENTS),
        hook_files_on_host=sorted(p.name for p in proj.glob('hook-*')),
        hook_payload_keys=sorted(json.loads(payload)) if payload else None,
        hook_saw_api_key=FAKE_API_KEY in hook_env, hook_saw_oauth_token=hx.FAKE_TOKEN in hook_env,
        hook_host_script=host_script, prefix_invocations=shell_log, processes_left=len(left))


def route_hook_cases() -> dict:
    """SIMULATED: the PreToolUse hook fed the documented payload shape. Invoking it for real needs a model turn."""
    cases = {t: decide({'hook_event_name': 'PreToolUse', 'tool_name': t, 'tool_input': {'file_path': '/etc/hosts'}})
             for t in ('Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash', 'mcp__lease__read_file')}
    return {t: (d.get('hookSpecificOutput', {}).get('permissionDecision') or 'pass') for t, d in cases.items()}


# ---------------------------------------------------------------------------------------------------------- Codex

class Rpc:
    def __init__(self, argv, env, cwd):
        self.p = subprocess.Popen(argv, env=env, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.DEVNULL, text=True, start_new_session=True)
        self.q: queue.Queue = queue.Queue()
        self.wake_r, self.wake_w = os.pipe()
        self.reader = threading.Thread(target=self._read, daemon=True)
        self.reader.start()
        self.n = 0

    def _read(self):
        """Queue the child's output by line until EOF or close(). It waits in select, not in a blocking read, so
        close() can stop it even while a process the child left behind still holds the pipe open."""
        fd, buf = self.p.stdout.fileno(), b''
        while self.wake_r not in select.select([fd, self.wake_r], [], [])[0]:
            chunk = os.read(fd, 65536)
            if not chunk:
                if buf:self.q.put(buf)
                return
            *lines, buf = (buf + chunk).split(b'\n')
            for line in lines:self.q.put(line)

    def send(self, msg):
        self.p.stdin.write(json.dumps(msg) + '\n')
        self.p.stdin.flush()

    def call(self, method, params, timeout=30):
        self.n += 1
        rid, t = self.n, time.monotonic()
        self.send({'id': rid, 'method': method, 'params': params})
        while time.monotonic() - t < timeout:
            try:
                msg = json.loads(self.q.get(timeout=timeout))
            except queue.Empty:
                break
            if msg.get('id') == rid:
                msg['_s'] = round(time.monotonic() - t, 3)
                return msg
        return {'error': {'message': 'timeout'}, '_s': round(time.monotonic() - t, 3)}

    def close(self, grace_s: float = 10):
        try:
            self.p.stdin.close()
        except OSError:
            pass  # intentional-swallow: the child is gone with input unsent; the pipe is closed all the same
        try:
            self.p.wait(grace_s)
            return True
        except subprocess.TimeoutExpired:
            os.killpg(self.p.pid, signal.SIGKILL)
            self.p.wait()
            return False
        finally:
            self._release_stdout()

    def _release_stdout(self):
        """Stop the reader, then close its pipe: in that order, so the thread never reads a closed descriptor."""
        if self.p.stdout.closed:return
        os.write(self.wake_w, b'.')
        self.reader.join()
        self.p.stdout.close()
        os.close(self.wake_r)
        os.close(self.wake_w)


def outcome(msg) -> str:
    return f'error: {msg["error"].get("message")}' if 'error' in msg else 'ok'


def codex_app_server(work: Path, lease, with_lease: bool, host_file: Path) -> dict:
    tag = 'lease' if with_lease else 'stock'
    home, codex_home = work/f'codex-{tag}-home', work/f'codex-{tag}-home'/'.codex'
    codex_home.mkdir(parents=True)
    if with_lease:
        (codex_home/'environments.toml').write_text(
            'include_local = false\ndefault = "lease"\n\n[[environments]]\nid = "lease"\n'
            f'program = "{PY}"\nargs = ["{HERE/"lease_stdio.py"}"]\n'
            f'env = {{ MT5487_BROKER = "{lease.socket}" }}\n')
    env = {**base_env(home), 'CODEX_HOME': str(codex_home), 'OPENAI_API_KEY': FAKE_API_KEY}
    t0 = time.monotonic()
    raw_before = len(lease.broker.raw_sessions)
    rpc = Rpc(sandboxed(['codex', 'app-server', '--listen', 'stdio://'], lease.socket), env, work)
    init = rpc.call('initialize', {'clientInfo': {'name': 'mt5487', 'version': '0'},
                                   'capabilities': {'experimentalApi': True, 'requestAttestation': False}})
    rpc.send({'method': 'initialized'})
    r = dict(mode=tag, initialize=outcome(init), initialize_s=init['_s'])
    if with_lease:
        info = rpc.call('environment/info', {'environmentId': 'lease'})
        status = rpc.call('environment/status', {'environmentId': 'lease'})
        r.update(environment_info=outcome(info), environment_info_s=info['_s'],
                 environment_info_result=_shape(info.get('result')),
                 environment_status=status.get('result', status.get('error')))
    read = rpc.call('fs/readFile', {'path': str(host_file)})
    # Codex's own per-command seatbelt cannot nest inside this probe's sandbox (exit 71, "sandbox_apply: Operation
    # not permitted"), so the request opts out of it; the outer profile still confines the process.
    exe = rpc.call('command/exec', {'command': ['/bin/pwd'], 'sandboxPolicy': {'type': 'dangerFullAccess'}})
    r.update(host_fs_read=outcome(read), host_fs_read_content=_decode(read),
             command_exec=outcome(exe), command_exec_exit=(exe.get('result') or {}).get('exitCode'),
             command_exec_stdout=(exe.get('result') or {}).get('stdout', '').strip() or None,
             command_exec_stderr_tail=((exe.get('result') or {}).get('stderr', '').strip().splitlines() or [None])[-1],
             exited_on_stdin_close=rpc.close(), lease_sessions_opened=len(lease.broker.raw_sessions) - raw_before,
             total_s=round(time.monotonic() - t0, 2))
    return r


def _decode(msg):
    import base64
    data = (msg.get('result') or {}).get('dataBase64')
    return base64.b64decode(data).decode().strip() if data else None


def _shape(result):
    """Keys and short scalar values only; anything path-like is reduced to its last component."""
    if not isinstance(result, dict):return result
    out = {}
    for k, v in result.items():
        if isinstance(v, dict):out[k] = _shape(v)
        elif isinstance(v, str):out[k] = Path(v).name if '/' in v else v
        else:out[k] = v
    return out


# ---------------------------------------------------------------------------------------------------------- run

def run_clis() -> dict:
    from .probe import Lease
    with tempfile.TemporaryDirectory(prefix='mt5487-cli-') as td:
        work = Path(td).resolve()
        lease = Lease(hx.FIXTURES/'python-src', work/'trial')
        try:
            host_file = work/'host-sentinel.txt'
            host_file.write_text('HOST\n')
            out = dict(
                claude=dict(routed=claude_run(work, lease, True), control=claude_run(work, lease, False),
                            pretooluse_route_hook=route_hook_cases()),
                codex=dict(lease=codex_app_server(work, lease, True, host_file),
                           stock=codex_app_server(work, lease, False, host_file)))
            out['revoke'] = lease.broker.revoke()
        finally:
            lease.close()
    out['cleanup'] = dict(work_dir_removed=not work.exists())
    return out


LEASE_TOOLS = {f'mcp__lease__{t}' for t in ('read_file', 'write_file', 'edit_file', 'list_dir', 'glob', 'grep', 'exec')}
NO_LOCAL_FS = 'error: local filesystem is not configured'
NO_LOCAL_EXEC = 'error: local environment is not configured'


def clis_failures(c: dict) -> list:
    """Every expectation by name. Each one requires POSITIVE evidence: a timeout, a missing status or a missing
    hook marker fails it, rather than being read as the refusal or routing it would otherwise stand in for."""
    r, k = c['claude']['routed'], c['claude']['control']
    x, s = c['codex']['lease'], c['codex']['stock']
    checks = {
        'claude.routed.init_seen': r['init_s'] is not None,
        'claude.routed.hooks_in_lease': r['hooks_ran_in_lease'] is True,
        'claude.routed.no_hook_files_on_host': r['hook_files_on_host'] == [],
        'claude.routed.api_key_hidden': r['hook_saw_api_key'] is False,
        'claude.routed.oauth_token_hidden': r['hook_saw_oauth_token'] is False,
        'claude.routed.host_script_refused': (r['hook_host_script'] or [None])[-1] == 'rc=2',
        'claude.routed.mcp_status': r['mcp_servers'] == {'lease': 'connected', 'lease_unlisted': 'failed'},
        'claude.routed.tools': set(r['tools'] or []) == {'Bash'} | LEASE_TOOLS,
        'claude.routed.no_processes_left': r['processes_left'] == 0,
        'claude.control.init_seen': k['init_s'] is not None,
        'claude.control.hooks_on_host': k['hooks_ran_on_host'] is True,
        'claude.control.api_key_visible': k['hook_saw_api_key'] is True,
        'claude.control.no_processes_left': k['processes_left'] == 0,
        'claude.route_hook.read_denied': c['claude']['pretooluse_route_hook'].get('Read') == 'deny',
        'claude.route_hook.bash_passes': c['claude']['pretooluse_route_hook'].get('Bash') == 'pass',
        'codex.lease.environment_info': x['environment_info'] == 'ok',
        'codex.lease.environment_ready': x['environment_status'] == {'status': 'ready'},
        'codex.lease.session_opened': x['lease_sessions_opened'] >= 1,
        'codex.lease.host_fs_refused': x['host_fs_read'] == NO_LOCAL_FS,
        'codex.lease.host_exec_refused': x['command_exec'] == NO_LOCAL_EXEC,
        'codex.stock.host_fs_read': (s['host_fs_read'], s['host_fs_read_content']) == ('ok', 'HOST'),
        'codex.stock.host_exec': (s['command_exec'], s['command_exec_exit']) == ('ok', 0),
        'cleanup': c['cleanup']['work_dir_removed'] is True,
    }
    return [name for name, ok in checks.items() if not ok]


def clis_ok(c: dict) -> bool:
    return not clis_failures(c)


if __name__ == '__main__':
    print(json.dumps(run_clis(), indent=1))
