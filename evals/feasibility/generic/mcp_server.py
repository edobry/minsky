"""Stdio MCP server exposing the generic task interface: task_exec, task_read_file, task_write_file.

Launched by a CLI as `python -m feasibility.generic.mcp_server`. It forwards each call to the bridge named by
GENERIC_BRIDGE_URL with the bearer token in GENERIC_BRIDGE_TOKEN. It has no other capability: no host file access,
no host commands. The same server is registered with Claude Code and Codex.
"""
from __future__ import annotations
import json, os, sys, urllib.request

TOOLS = [
    dict(name='task_exec', description='Run a shell command in the task workspace (the task container). Returns '
                                       'exit code and combined output.',
         inputSchema=dict(type='object', properties=dict(command=dict(type='string'), cwd=dict(type='string')),
                          required=['command'])),
    dict(name='task_read_file', description='Read a text file from the task workspace. Relative paths are taken '
                                            'from the workspace directory.',
         inputSchema=dict(type='object', properties=dict(path=dict(type='string')), required=['path'])),
    dict(name='task_write_file', description='Create or overwrite a text file in the task workspace.',
         inputSchema=dict(type='object', properties=dict(path=dict(type='string'), content=dict(type='string')),
                          required=['path', 'content'])),
]
OPS = dict(task_exec='exec', task_read_file='read', task_write_file='write')


def call_bridge(op: str, args: dict, url: str | None = None, token: str | None = None) -> dict:
    url = url or os.environ['GENERIC_BRIDGE_URL']
    token = token if token is not None else os.environ.get('GENERIC_BRIDGE_TOKEN', '')
    req = urllib.request.Request(f'{url}/{op}', data=json.dumps(args).encode(), method='POST',
                                 headers={'content-type': 'application/json', 'authorization': f'Bearer {token}'})
    try:
        with urllib.request.urlopen(req, timeout=900) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as exc:
        return dict(error=f'{exc.code}: {exc.read().decode(errors="replace")[:300]}')


def render(name: str, res: dict) -> tuple[str, bool]:
    if 'error' in res:
        return res['error'], True
    if name == 'task_exec':
        return f"exit_code={res['exit_code']}\n{res['output']}", res['exit_code'] != 0
    if name == 'task_read_file':
        return res['content'], False
    return f"wrote {res['written']}", False


def handle(msg: dict, bridge=call_bridge) -> dict | None:
    mid, method = msg.get('id'), msg.get('method')
    if mid is None:
        return None  # notification
    if method == 'initialize':
        ver = (msg.get('params') or {}).get('protocolVersion') or '2025-06-18'
        result = dict(protocolVersion=ver, capabilities=dict(tools={}),
                      serverInfo=dict(name='generic-task', version='0.1.0'))
    elif method == 'tools/list':
        result = dict(tools=TOOLS)
    elif method == 'tools/call':
        p = msg.get('params') or {}
        name, args = p.get('name'), p.get('arguments') or {}
        if name not in OPS:
            return dict(jsonrpc='2.0', id=mid, error=dict(code=-32602, message=f'unknown tool {name}'))
        text, err = render(name, bridge(OPS[name], args))
        result = dict(content=[dict(type='text', text=text)], isError=err)
    elif method == 'ping':
        result = {}
    else:
        return dict(jsonrpc='2.0', id=mid, error=dict(code=-32601, message=f'unsupported {method}'))
    return dict(jsonrpc='2.0', id=mid, result=result)


def main() -> int:
    for line in sys.stdin:
        if not line.strip():
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        out = handle(msg)
        if out is not None:
            sys.stdout.write(json.dumps(out) + '\n')
            sys.stdout.flush()
    return 0


if __name__ == '__main__':
    sys.exit(main())
