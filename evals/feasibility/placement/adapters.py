"""The two thin provider adapters onto the one shared contract (an ASP descriptor plus its HTTP binding).

Both run as subprocesses of a real CLI on the host and talk to the task only through the vendored ASP client.

* `shell` (Claude Code): the value of CLAUDE_CODE_SHELL_PREFIX. Claude invokes it with ONE argument, its own
  shell wrapper around the model's command. The reference relay (`asp_ref.task_shell`) forwards that string with
  `cwd=os.getcwd()`, which is a HOST path; it works in the reference only because FUSE mounts the task workspace
  at the same path inside the agent container. Without FUSE the host cwd does not exist in the task, so this
  adapter maps ASP_HOST_ROOT (the agent's working directory) onto the descriptor's workspace. That mapping is
  the only change from the reference relay.
* `mcp` (Codex, and Claude as a second route): a minimal stdio MCP server exposing task_exec, task_read_file and
  task_write_file. Codex has no shell-prefix hook (its exec_command runs `/bin/zsh -lc` on the host, measured),
  so a registered tool is the only route into the task that needs no change to the CLI.

Every call is appended to ASP_ADAPTER_LOG as one JSON line, so the probe can tell a relayed call from a host one.
"""
from __future__ import annotations
import json, os, sys, time
from pathlib import Path
from feasibility.placement.asp_ref.contract import TaskAccessDescriptor
from feasibility.placement.asp_ref.task_client import SyncTaskAccessClient, TaskAccessError


def _log(rec: dict) -> None:
    path = os.environ.get('ASP_ADAPTER_LOG')
    if path:
        with open(path, 'a') as f:f.write(json.dumps({**rec, 't': time.time()}) + '\n')


def descriptor() -> TaskAccessDescriptor:
    return TaskAccessDescriptor.model_validate_json(Path(os.environ['HARBOR_TASK_ACCESS_PATH']).read_text())


def map_cwd(cwd: str, workspace: str, host_root: str | None) -> str:
    """Host cwd -> task path. Only paths at or under HOST_ROOT map; anything else is refused, not guessed."""
    if not host_root:
        return cwd
    root = os.path.realpath(host_root)
    real = os.path.realpath(cwd)
    if real != root and not real.startswith(root + os.sep):
        raise ValueError(f'cwd {cwd} is outside the mapped workspace')
    rel = os.path.relpath(real, root)
    return workspace if rel == '.' else f"{workspace.rstrip('/')}/{rel}"


def shell(argv: list[str]) -> int:
    if len(argv) < 1:
        print('Task shell requires a shell invocation', file=sys.stderr)
        return 125
    d = descriptor()
    command = argv[0] if len(argv) == 1 else ' '.join(argv)
    try:
        cwd = map_cwd(os.getcwd(), d.workspace or '/', os.environ.get('ASP_HOST_ROOT'))
        result = SyncTaskAccessClient(d).execute(command, cwd=cwd)
    except (TaskAccessError, ValueError) as exc:
        code = getattr(exc, 'code', None)
        _log(dict(adapter='shell', ok=False, code=code, detail=str(exc)[:300]))
        print(f'Task shell failed: {code or ""} {exc}', file=sys.stderr)
        return 125
    _log(dict(adapter='shell', ok=True, cwd=cwd, exit_code=result.exit_code, command=command[-300:]))
    sys.stdout.write(result.stdout)
    sys.stderr.write(result.stderr)
    return result.exit_code


TOOLS = [
    dict(name='task_exec', description='Run a POSIX shell command in the task sandbox.',
         inputSchema=dict(type='object', properties=dict(command=dict(type='string'), cwd=dict(type='string')),
                          required=['command'])),
    dict(name='task_read_file', description='Read a UTF-8 file from the task sandbox (absolute path).',
         inputSchema=dict(type='object', properties=dict(path=dict(type='string')), required=['path'])),
    dict(name='task_write_file', description='Write a UTF-8 file in the task sandbox (absolute path).',
         inputSchema=dict(type='object', properties=dict(path=dict(type='string'), content=dict(type='string')),
                          required=['path', 'content'])),
]


def call_tool(name: str, args: dict) -> tuple[str, bool]:
    d = descriptor()
    client = SyncTaskAccessClient(d)
    try:
        if name == 'task_exec':
            r = client.execute(args['command'], cwd=args.get('cwd') or d.workspace)
            out, err = f'exit_code={r.exit_code}\n{r.stdout}{r.stderr}', r.exit_code != 0
        elif name == 'task_read_file':
            out, err = client.read_bytes(args['path']).decode('utf-8', 'replace'), False
        elif name == 'task_write_file':
            client.write_bytes(args['path'], args['content'].encode())
            out, err = f"wrote {len(args['content'].encode())} bytes", False
        else:
            out, err = f'unknown tool {name}', True
    except TaskAccessError as exc:
        out, err = f'ASP error {exc.status_code} {exc.code}: {exc.detail}', True
    _log(dict(adapter='mcp', tool=name, ok=not err, detail=out[:300]))
    return out, err


def mcp() -> int:
    for line in sys.stdin:
        if not line.strip():
            continue
        msg = json.loads(line)
        mid, method, params = msg.get('id'), msg.get('method'), msg.get('params') or {}
        if mid is None:
            continue  # notification
        if method == 'initialize':
            result = dict(protocolVersion=params.get('protocolVersion', '2025-06-18'), capabilities=dict(tools={}),
                          serverInfo=dict(name='asp-relay', version='0'))
        elif method == 'tools/list':
            _log(dict(adapter='mcp', event='tools/list'))
            result = dict(tools=TOOLS)
        elif method == 'tools/call':
            text, is_error = call_tool(params.get('name', ''), params.get('arguments') or {})
            result = dict(content=[dict(type='text', text=text)], isError=is_error)
        elif method == 'ping':
            result = {}
        else:
            sys.stdout.write(json.dumps(dict(jsonrpc='2.0', id=mid, error=dict(code=-32601, message=method))) + '\n')
            sys.stdout.flush()
            continue
        sys.stdout.write(json.dumps(dict(jsonrpc='2.0', id=mid, result=result)) + '\n')
        sys.stdout.flush()
    return 0


if __name__ == '__main__':
    mode = sys.argv[1]
    sys.exit(shell(sys.argv[2:]) if mode == 'shell' else mcp())
