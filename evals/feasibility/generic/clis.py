"""Run the signed-in Mac Claude Code and Codex binaries offline against a scripted loopback model.

Each run gets: an empty host working directory (no source copy), an isolated HOME / CLAUDE_CONFIG_DIR / CODEX_HOME,
a synthetic provider key, an `env -i` style environment, and a `sandbox-exec` profile that denies all network
except outbound loopback to the scripted model port and the bridge port, denies reads of the real ~/.claude,
~/.claude.json, ~/.codex and the keychain, and confines writes to the run directory and temp. The only route into
the task is the `task` MCP server (feasibility.generic.mcp_server).

Origin: the isolation recipe is the one mt#5489 measured (placement/clis.py); this is an independent copy so this
study imports no other study.
"""
from __future__ import annotations
import asyncio, functools, json, os, shutil, subprocess as sp, sys, time
from pathlib import Path

EVALS = Path(__file__).resolve().parents[2]
PY = sys.executable
SYNTH_KEY = 'sk-synthetic-mt5494-provider-not-a-credential'
CODEX = shutil.which('codex') or '/opt/homebrew/bin/codex'
NO_CLIENT = 'claude-not-on-PATH-install-Claude-Code'
HOME = Path(os.path.expanduser('~')).resolve()
CLAUDE_NATIVE = 'Bash,Edit,Write,MultiEdit,NotebookEdit,Read,Glob,Grep,WebFetch,WebSearch'


def claude_path() -> str:
    """The Claude Code client found by name on PATH, as an absolute path: the child runs from another directory.

    With none, a name that cannot run: building an argv needs no installed client. `run_cli` refuses before a run."""
    found = shutil.which('claude')
    return os.path.abspath(found) if found else NO_CLIENT


def claude_binary() -> str:
    """The client about to be started."""
    found = claude_path()
    if found == NO_CLIENT:
        raise RuntimeError('Claude Code client not found. Install Claude Code so that `claude` is on PATH.')
    return found


def __getattr__(name: str):
    """`clis.CLAUDE`, as other studies spell it: looked up when read, and never an error."""
    if name == 'CLAUDE':
        return claude_path()
    raise AttributeError(f'module {__name__!r} has no attribute {name!r}')


@functools.lru_cache(maxsize=None)
def client_version(binary: str) -> str:
    """`version`, asked once per process for each client file. This one call runs OUTSIDE the sandbox, with the
    caller's environment; it only asks `--version`. A directory or link name is no proof of the version."""
    return version(binary)


def version(binary: str) -> str:
    try:
        return sp.run([binary, '--version'], capture_output=True, text=True, timeout=30).stdout.strip()
    except (OSError, sp.TimeoutExpired) as exc:
        return f'unavailable: {exc}'


def sandbox_profile(run_dir: Path, ports: list[int]) -> str:
    q = lambda p: json.dumps(str(p))
    real = [HOME/'.claude', HOME/'.codex', HOME/'Library/Keychains']
    return ''.join(['(version 1)', '(allow default)', '(deny network*)',
                    *[f'(allow network-outbound (remote ip "localhost:{p}"))' for p in ports],
                    '(deny file-read* ' + ' '.join([*(f'(subpath {q(p)})' for p in real),
                                                   f'(literal {q(HOME/".claude.json")})']) + ')',
                    '(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd"))',
                    '(deny file-write* (require-not (require-any ' + ' '.join(
                        f'(subpath {q(p)})' for p in [run_dir.resolve(), '/dev', '/private/tmp',
                                                       '/private/var/folders']) + ')))'])


def mcp_env(bridge_url: str, token: str) -> dict:
    return dict(PYTHONPATH=str(EVALS), GENERIC_BRIDGE_URL=bridge_url, GENERIC_BRIDGE_TOKEN=token)


def _toml(v) -> str:
    if isinstance(v, dict):
        return '{' + ', '.join(f'{k} = {_toml(x)}' for k, x in v.items()) + '}'
    if isinstance(v, list):
        return '[' + ', '.join(_toml(x) for x in v) + ']'
    return json.dumps(v)


def claude_argv(root: Path, model_port: int, server_env: dict, prompt: str, settings: dict | None) -> tuple[list, dict]:
    home = root/'home'
    mcp = {'mcpServers': {'task': {'type': 'stdio', 'command': PY, 'args': ['-m', 'feasibility.generic.mcp_server'],
                                   'env': server_env}}}
    argv = [claude_path(), '-p', prompt, '--output-format', 'stream-json', '--verbose', '--model', 'claude-sonnet-4-5',
            '--strict-mcp-config', '--mcp-config', json.dumps(mcp), '--disallowedTools', CLAUDE_NATIVE,
            '--allowedTools', 'mcp__task__task_exec,mcp__task__task_read_file,mcp__task__task_write_file']
    if settings is not None:
        argv += ['--settings', json.dumps(settings), '--include-hook-events']
    env = dict(HOME=str(home), CLAUDE_CONFIG_DIR=str(home/'.claude'), ANTHROPIC_API_KEY=SYNTH_KEY,
               ANTHROPIC_BASE_URL=f'http://127.0.0.1:{model_port}', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC='1',
               DISABLE_AUTOUPDATER='1', DISABLE_TELEMETRY='1', DISABLE_ERROR_REPORTING='1')
    return argv, env


def codex_argv(root: Path, model_port: int, server_env: dict, prompt: str, hooks: dict | None) -> tuple[list, dict]:
    home = root/'home'
    (home/'.codex').mkdir(parents=True, exist_ok=True)
    provider = dict(name='scripted', base_url=f'http://127.0.0.1:{model_port}/v1', env_key='MT5494_PROVIDER_KEY',
                    wire_api='responses')
    # Codex asks before every MCP call unless the server's tools are pre-approved; with approval_policy=never an
    # unapproved call fails. Pre-approving this one server keeps Codex's own sandbox at read-only.
    server = dict(command=PY, args=['-m', 'feasibility.generic.mcp_server'], env=server_env,
                  default_tools_approval_mode='approve')
    argv = [CODEX, 'exec', '--skip-git-repo-check', '--json', '-s', 'read-only', '-m', 'scripted-model',
            '-c', 'approval_policy="never"', '-c', 'model_provider="scripted"',
            '-c', f'model_providers.scripted={_toml(provider)}', '-c', f'mcp_servers.task={_toml(server)}', prompt]
    if hooks is not None:  # same trust bypass agent/client.py uses for its Minsky arm
        (home/'.codex'/'hooks.json').write_text(json.dumps(hooks))
        argv.insert(2, '--dangerously-bypass-hook-trust')
    env = dict(HOME=str(home), CODEX_HOME=str(home/'.codex'), MT5494_PROVIDER_KEY=SYNTH_KEY)
    return argv, env


async def run_cli(provider: str, root: Path, model_port: int, bridge_port: int, server_env: dict, prompt: str,
                  config: dict | None = None, timeout_s: int = 600, extra_ports: tuple = ()) -> dict:
    root = root.resolve()
    work = root/'work'  # empty: the CLI never sees a source copy
    work.mkdir(parents=True, exist_ok=True)
    if provider == 'claude':
        claude_binary()
    build = claude_argv if provider == 'claude' else codex_argv
    argv, env = build(root, model_port, server_env, prompt, config)
    if provider == 'claude':
        print(f'claude client: {argv[0]} ({client_version(os.path.realpath(argv[0]))})', file=sys.stderr, flush=True)
    env = dict(PATH='/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin', TERM='dumb', **env)
    profile = sandbox_profile(root, [model_port, bridge_port, *extra_ports])
    t0 = time.monotonic()
    proc = await asyncio.create_subprocess_exec('/usr/bin/sandbox-exec', '-p', profile, *argv, cwd=work, env=env,
                                                stdin=sp.DEVNULL, stdout=sp.PIPE, stderr=sp.PIPE)
    try:
        out, err = await asyncio.wait_for(proc.communicate(), timeout=timeout_s)
        timed_out = False
    except TimeoutError:
        proc.kill()
        out, err = await proc.communicate()
        timed_out = True
    (root/f'{provider}.stdout.jsonl').write_bytes(out)
    (root/f'{provider}.stderr.txt').write_bytes(err)
    events = []
    for line in out.decode(errors='replace').splitlines():
        try:
            events.append(json.loads(line))
        except ValueError:
            pass
    return dict(provider=provider, exit_code=proc.returncode, timed_out=timed_out,
                wall_s=round(time.monotonic()-t0, 2), events=events, stderr_tail=err.decode(errors='replace')[-600:],
                host_work_files=sorted(p.name for p in work.iterdir()))


def tool_calls(provider: str, events: list) -> list[dict]:
    """(tool, is_error) for each executed call, as the CLI's own stream reports it."""
    out = []
    if provider == 'claude':
        names = {}
        for e in events:
            msg = e.get('message')
            for c in (msg.get('content') if isinstance(msg, dict) else None) or []:
                if isinstance(c, dict) and c.get('type') == 'tool_use':
                    names[c['id']] = c['name']
                elif isinstance(c, dict) and c.get('type') == 'tool_result':
                    out.append(dict(tool=names.get(c.get('tool_use_id')), is_error=bool(c.get('is_error'))))
    else:
        for e in events:
            item = e.get('item') or {}
            if e.get('type') != 'item.completed':
                continue
            if item.get('type') == 'mcp_tool_call':
                out.append(dict(tool=f"{item.get('server')}/{item.get('tool')}",
                                is_error=item.get('status') != 'completed' or bool(item.get('error'))))
            elif item.get('type') == 'command_execution':
                out.append(dict(tool='exec_command', is_error=item.get('exit_code') not in (0, None)))
    return out


def hook_stream_events(provider: str, events: list) -> list[dict]:
    """Hook activity the CLI itself reports in its JSON stream (Claude: system/hook_* messages)."""
    out = []
    for e in events:
        sub = str(e.get('subtype') or '')
        if e.get('type') == 'system' and sub.startswith('hook'):
            out.append(dict(subtype=sub, event=e.get('hook_event') or e.get('hook_event_name'),
                            name=e.get('hook_name'), exit_code=e.get('exit_code')))
        elif 'hook' in str(e.get('type') or ''):
            out.append(dict(type=e.get('type')))
    return out
