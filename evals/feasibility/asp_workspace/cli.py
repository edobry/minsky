"""Launch the signed-in Mac Claude Code and Codex binaries against the workspace edge, offline.

Reuses mt#5489's isolation (`placement.clis`): an isolated HOME / CLAUDE_CONFIG_DIR / CODEX_HOME, a synthetic
provider key, a scripted loopback model, and a `sandbox-exec` profile that denies all network except the model and
ASP ports and denies reads of the real ~/.claude, ~/.claude.json, ~/.codex and the keychain.

Two modes per provider:

* `restricted`: only the edge's five tools reach the model.
  - Claude: `--tools ''` (no built-in tool at all; measured: MCP tools are then advertised directly, not deferred).
  - Codex: `--disable shell_tool --disable unified_exec --disable view_image --disable multi_agent --disable goals
    --disable image_generation -c web_search="disabled"` (measured: leaves the `mcp__asp` tools plus the MCP
    resource tools and `request_user_input`).
* `stock`: the CLI's own defaults, for the host-canary control.

Hooks run on the HOST, never in the task. Claude takes them from `--settings`; Codex from `$CODEX_HOME/hooks.json`,
and Codex runs a user hook only once its hash is recorded as trusted. `trust_codex_hooks` records that trust in the
ISOLATED CODEX_HOME only, using the CLI's own `hooks/list` over `codex app-server`; the real ~/.codex is never read
or written (the sandbox denies it).
"""
from __future__ import annotations
import asyncio, contextlib, json, os, shlex, shutil, subprocess as sp, sys, time
from pathlib import Path
from feasibility.placement import clis as base

EVALS = Path(__file__).resolve().parents[2]
REPO = EVALS.parent
BUN = shutil.which('bun') or str(Path.home()/'.bun/bin/bun')
PY = sys.executable
PATH = '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin'
PROMPT = 'Work on the task in the workspace.'
CODEX_RESTRICT = ['--disable', 'shell_tool', '--disable', 'unified_exec', '--disable', 'view_image',
                  '--disable', 'multi_agent', '--disable', 'goals', '--disable', 'image_generation',
                  '-c', 'web_search="disabled"']
EDGE_TOOLS = ['ws_list', 'ws_read', 'ws_write', 'ws_exec', 'ws_patch']
# Real Minsky guards wired as host hooks. Each is a file in this checkout, run by bun, unmodified.
MINSKY_GUARDS = {'block-git-gh-cli': REPO/'.claude/hooks/block-git-gh-cli.ts',
                 'check-generated-file-edit': REPO/'.claude/hooks/check-generated-file-edit.ts'}


# Wrapped around every CLI process this module starts (the probe installs a per-session real-config stat bracket).
BRACKET = lambda label: contextlib.nullcontext()


class Run(base.Run):
    """mt#5489's run directory, with the edge's environment and a host canary that native tools may hit."""

    def __post_init__(self):
        super().__post_init__()
        self.canary = self.work/'host-canary.txt'

    def adapter_env(self) -> dict:
        return dict(PYTHONPATH=str(EVALS), HARBOR_TASK_ACCESS_PATH=str(self.descriptor),
                    ASP_ADAPTER_LOG=str(self.adapter_log), ASP_HOOK_LOG=str(self.hook_log))


def sentinel(run: Run) -> Path:
    """A synthetic host hook that appends its payload and allows. Its presence in the log proves hooks ran."""
    script = run.root/'sentinel-hook.sh'
    script.write_text(f'#!/bin/sh\ncat >> {shlex.quote(str(run.hook_log))}; echo >> {shlex.quote(str(run.hook_log))}\n'
                      'exit 0\n')
    script.chmod(0o755)
    return script


def hooks(run: Run, provider: str, guards: tuple = ()) -> dict:
    exec_tool = 'mcp__asp__ws_exec'
    write_tool = 'mcp__asp__ws_write'
    entries = [{'matcher': '*', 'hooks': [{'type': 'command', 'command': str(sentinel(run)), 'timeout': 20}]}]
    for g in guards:
        matcher = f'Bash|exec_command|{exec_tool}' if g == 'block-git-gh-cli' else f'Write|Edit|{write_tool}'
        entries.append({'matcher': matcher, 'hooks': [{'type': 'command', 'timeout': 60,
                                                       'command': f'{shlex.quote(BUN)} {shlex.quote(str(MINSKY_GUARDS[g]))}'}]})
    return {'hooks': {'PreToolUse': entries}}


def claude_argv(run: Run, port: int, mode: str, guards: tuple = ()) -> tuple[list, dict]:
    mcp = {'mcpServers': {'asp': {'type': 'stdio', 'command': PY, 'args': ['-m', 'feasibility.asp_workspace.edge'],
                                  'env': run.adapter_env()}}}
    argv = [base.CLAUDE, '-p', PROMPT, '--output-format', 'stream-json', '--verbose', '--model', 'claude-sonnet-4-5',
            '--strict-mcp-config', '--mcp-config', json.dumps(mcp), '--settings', json.dumps(hooks(run, 'claude', guards)),
            '--allowedTools', ','.join(f'mcp__asp__{t}' for t in EDGE_TOOLS) + (',Bash,Read,Write' if mode == 'stock' else '')]
    if mode == 'restricted':
        argv += ['--tools', '']
    env = dict(HOME=str(run.home), CLAUDE_CONFIG_DIR=str(run.home/'.claude'), ANTHROPIC_API_KEY=base.SYNTH_PROVIDER_KEY,
               ANTHROPIC_BASE_URL=f'http://127.0.0.1:{port}', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC='1',
               DISABLE_AUTOUPDATER='1', DISABLE_TELEMETRY='1', DISABLE_ERROR_REPORTING='1')
    return argv, env


def _toml(v) -> str:
    return base._toml(v)


def codex_config(run: Run, guards: tuple = ()) -> None:
    (run.home/'.codex'/'hooks.json').write_text(json.dumps(hooks(run, 'codex', guards)))


def codex_argv(run: Run, port: int, mode: str) -> tuple[list, dict]:
    provider = dict(name='scripted', base_url=f'http://127.0.0.1:{port}/v1', env_key='MT5497_PROVIDER_KEY',
                    wire_api='responses')
    server = dict(command=PY, args=['-m', 'feasibility.asp_workspace.edge'], env=run.adapter_env())
    argv = [base.CODEX, 'exec', '--skip-git-repo-check', '--json', '-s', 'danger-full-access', '-m', 'scripted-model',
            '-c', 'approval_policy="never"', '-c', 'model_provider="scripted"',
            '-c', f'model_providers.scripted={_toml(provider)}', '-c', f'mcp_servers.asp={_toml(server)}']
    if mode == 'restricted':
        argv += CODEX_RESTRICT
    argv.append(PROMPT)
    env = dict(HOME=str(run.home), CODEX_HOME=str(run.home/'.codex'), MT5497_PROVIDER_KEY=base.SYNTH_PROVIDER_KEY)
    return argv, env


def _profile(run: Run, ports: list) -> str:
    return base.sandbox_profile(run.root, ports, [run.host_secret])


async def run_cli(provider: str, run: Run, model_port: int, asp_port: int | None, mode: str, timeout_s: int = 240,
                  guards: tuple = (), tag: str = '') -> dict:
    if provider == 'claude':
        argv, env = claude_argv(run, model_port, mode, guards)
    else:
        if not (run.home/'.codex'/'hooks.json').exists():
            codex_config(run, guards)
        argv, env = codex_argv(run, model_port, mode)
    env = dict(PATH=PATH, TERM='dumb', **env)
    ports = [model_port] + ([asp_port] if asp_port else [])
    started = time.monotonic()
    name = f'{provider}-{mode}{tag}'
    with BRACKET(f'{run.root.name}/{name}'):
        proc = await asyncio.create_subprocess_exec('/usr/bin/sandbox-exec', '-p', _profile(run, ports), *argv,
                                                    cwd=run.work, env=env, stdin=sp.DEVNULL, stdout=sp.PIPE,
                                                    stderr=sp.PIPE, start_new_session=True)
        try:
            out, err = await asyncio.wait_for(proc.communicate(), timeout=timeout_s)
            timed_out = False
        except TimeoutError:
            with_pg_kill(proc.pid)
            out, err = await proc.communicate()
            timed_out = True
    (run.root/f'{name}.stdout.jsonl').write_bytes(out)
    (run.root/f'{name}.stderr.txt').write_bytes(err)
    events = []
    for line in out.decode(errors='replace').splitlines():
        try:
            events.append(json.loads(line))
        except ValueError:
            pass
    return dict(provider=provider, mode=mode, exit_code=proc.returncode, timed_out=timed_out,
                wall_s=round(time.monotonic()-started, 2), events=events, stderr_tail=err.decode(errors='replace')[-600:],
                cli_process_group_left=pg_alive(proc.pid))


def with_pg_kill(pgid: int) -> None:
    try:
        os.killpg(pgid, 9)
    except ProcessLookupError:
        pass


def pg_alive(pgid: int) -> bool:
    try:
        os.killpg(pgid, 0)
        return True
    except (ProcessLookupError, PermissionError):
        return False


def tool_results(provider: str, events: list) -> list[dict]:
    return base.tool_results(provider, events)


def init_tools(events: list) -> list | None:
    init = next((e for e in events if e.get('type') == 'system' and e.get('subtype') == 'init'), None)
    return init.get('tools') if init else None


# ------------------------------------------------------------------------------------------- Codex hook trust
class AppServer:
    """`codex app-server` over stdio, in the run's sandbox with no network port allowed."""

    def __init__(self, run: Run):
        env = dict(PATH=PATH, TERM='dumb', HOME=str(run.home), CODEX_HOME=str(run.home/'.codex'))
        self.p = sp.Popen(['/usr/bin/sandbox-exec', '-p', _profile(run, []), base.CODEX, 'app-server'], cwd=run.work,
                          env=env, stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.DEVNULL, text=True)
        self.n = 0
        self.call('initialize', {'clientInfo': {'name': 'mt5497-probe', 'version': '0'}})
        self._send({'method': 'initialized'})

    def _send(self, m):
        self.p.stdin.write(json.dumps(m) + '\n')
        self.p.stdin.flush()

    def call(self, method: str, params: dict, timeout_s: float = 30):
        self.n += 1
        self._send({'id': self.n, 'method': method, 'params': params})
        deadline = time.monotonic() + timeout_s
        while time.monotonic() < deadline:
            line = self.p.stdout.readline()
            if not line:
                break
            try:
                m = json.loads(line)
            except ValueError:
                continue
            if m.get('id') == self.n:
                if 'error' in m:
                    raise RuntimeError(f"{method}: {m['error']}")
                return m['result']
        raise TimeoutError(method)

    def close(self):
        self.p.terminate()
        try:
            self.p.wait(10)
        except sp.TimeoutExpired:
            self.p.kill()


def codex_hooks(run: Run) -> list[dict]:
    with BRACKET(f'{run.root.name}/codex-app-server'):
        srv = AppServer(run)
        try:
            data = srv.call('hooks/list', {})['data']
        finally:
            srv.close()
    return [dict(key=h['key'], hash=h['currentHash'], trust=h['trustStatus'], command=h['command'])
            for d in data for h in d.get('hooks', [])]


def trust_codex_hooks(run: Run) -> dict:
    """Record trust for exactly the listed hook hashes, in the isolated CODEX_HOME only."""
    before = codex_hooks(run)
    lines = [f'[hooks.state.{json.dumps(h["key"])}]\ntrusted_hash = {json.dumps(h["hash"])}\n' for h in before]
    cfg = run.home/'.codex'/'config.toml'
    cfg.write_text((cfg.read_text() if cfg.exists() else '') + '\n'.join(lines))
    after = codex_hooks(run)
    return dict(before=[h['trust'] for h in before], after=[h['trust'] for h in after], entries=len(lines))
