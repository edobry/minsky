"""The one tool surface both CLIs get: a stdio MCP server over the ASP client, confined to the task workspace.

Five tools, no repository knowledge:

| Tool | What it does |
| --- | --- |
| `ws_list(path)` | one directory level |
| `ws_read(path)` | file text (bytes returned as UTF-8 with replacement) |
| `ws_write(path, content)` | create or replace a file |
| `ws_exec(command, timeout_s)` | `sh -c` in the workspace, inside the task container |
| `ws_patch()` | the workspace's changes: `git diff --binary` (intent-to-add for new files) when the image has a checkout, else `diff -ruN` against the baseline snapshot taken at creation |

Paths are workspace-relative. An absolute path or one that normalises outside the workspace is refused here,
before any request leaves the host, so the confinement does not depend on the container. The server holds no
credentials: the descriptor file (bearer token for the loopback ASP endpoint) is read per call and deleted by the
harness when the session ends.

Each call is appended to ASP_ADAPTER_LOG as one JSON line (tool, ok, short detail), which is how the probe tells a
call that reached the container from one a hook stopped.

Run: `python -m feasibility.asp_workspace.edge` (PYTHONPATH=evals).
"""
from __future__ import annotations
import json, os, posixpath, shlex, sys, time
from pathlib import Path
from feasibility.placement.asp_ref.contract import TaskAccessDescriptor
from feasibility.placement.asp_ref.task_client import SyncTaskAccessClient, TaskAccessError

SERVER = 'asp'
MAX_EXEC_S = 600
BASELINE = '/tmp/.asp-base/ws'
# The workspace's change set. Git when the image has a checkout; otherwise a diff against the baseline snapshot the
# workspace layer took at creation (images without git, e.g. the mt#5471 fixture images). Run with cwd = workspace.
PATCH_CMD = ('if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then git add -A -N . >/dev/null 2>&1; '
             'git diff --binary; elif [ -d ' + BASELINE + ' ]; then diff -ruN -x __pycache__ -x node_modules '
             + BASELINE + ' "$PWD" | sed -e "s|^--- ' + BASELINE + '/|--- a/|" -e "s|^+++ $PWD/|+++ b/|"; '
             'else echo "no git checkout and no baseline snapshot" >&2; exit 3; fi')


class Refused(ValueError):
    pass


def _log(rec: dict) -> None:
    path = os.environ.get('ASP_ADAPTER_LOG')
    if path:
        with open(path, 'a') as f:
            f.write(json.dumps({**rec, 't': round(time.time(), 3)}) + '\n')


def descriptor() -> TaskAccessDescriptor:
    return TaskAccessDescriptor.model_validate_json(Path(os.environ['HARBOR_TASK_ACCESS_PATH']).read_text())


def resolve(workspace: str, path: str | None) -> str:
    """Workspace-relative PATH -> absolute container path. Refuses absolute paths and any escape."""
    path = (path or '.').strip()
    if path.startswith('/') or path.startswith('~'):
        raise Refused(f'path must be relative to the workspace: {path}')
    full = posixpath.normpath(posixpath.join(workspace, path))
    root = posixpath.normpath(workspace)
    if full != root and not full.startswith(root.rstrip('/') + '/'):
        raise Refused(f'path escapes the workspace: {path}')
    return full


def _obj(props: dict, required: list) -> dict:
    return dict(type='object', properties=props, required=required)


S = dict(type='string')
TOOLS = [
    dict(name='ws_list', description='List one directory of the task workspace (path relative to the workspace).',
         inputSchema=_obj(dict(path=S), [])),
    dict(name='ws_read', description='Read a text file from the task workspace (path relative to the workspace).',
         inputSchema=_obj(dict(path=S), ['path'])),
    dict(name='ws_write', description='Create or replace a file in the task workspace (path relative to it).',
         inputSchema=_obj(dict(path=S, content=S), ['path', 'content'])),
    dict(name='ws_exec', description='Run a POSIX shell command in the task workspace, inside the task sandbox.',
         inputSchema=_obj(dict(command=S, timeout_s=dict(type='integer')), ['command'])),
    dict(name='ws_patch', description='Show the workspace changes as a git patch.', inputSchema=_obj({}, [])),
]


def call_tool(name: str, args: dict, d: TaskAccessDescriptor | None = None) -> tuple[str, bool]:
    try:
        d = d or descriptor()
        ws = d.workspace or '/'
        # Paths are checked before any client exists, so a refused path never produces a request.
        target = resolve(ws, args.get('path')) if name in ('ws_list', 'ws_read', 'ws_write') else None
        client = SyncTaskAccessClient(d)
        if name == 'ws_list':
            r = client.execute(f'ls -A1p -- {shlex.quote(target)}', cwd=ws)
            out, err = r.stdout + r.stderr, r.exit_code != 0
        elif name == 'ws_read':
            out, err = client.read_bytes(target).decode('utf-8', 'replace'), False
        elif name == 'ws_write':
            data = args['content'].encode()
            client.write_bytes(target, data)
            out, err = f'wrote {len(data)} bytes', False
        elif name == 'ws_exec':
            t = max(1, min(int(args.get('timeout_s') or 120), MAX_EXEC_S))
            r = client.execute(args['command'], cwd=ws, timeout_sec=t)
            out, err = f'exit_code={r.exit_code}\n{r.stdout}{r.stderr}', r.exit_code != 0
        elif name == 'ws_patch':
            r = client.execute(PATCH_CMD, cwd=ws)
            out, err = r.stdout if r.exit_code == 0 else r.stderr, r.exit_code != 0
        else:
            out, err = f'unknown tool {name}', True
    except Refused as exc:
        out, err = f'refused: {exc}', True
    except TaskAccessError as exc:
        out, err = f'ASP error {exc.status_code} {exc.code}: {exc.detail}', True
    except (OSError, KeyError, ValueError) as exc:
        out, err = f'{type(exc).__name__}: {exc}', True
    _log(dict(adapter='edge', tool=name, ok=not err, detail=out[:200],
              command=str(args.get('command', ''))[:120] if name == 'ws_exec' else None))
    return out, err


def serve(stdin=sys.stdin, stdout=sys.stdout) -> int:
    for line in stdin:
        if not line.strip():
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        mid, method, params = msg.get('id'), msg.get('method'), msg.get('params') or {}
        if mid is None:
            continue  # notification
        if method == 'initialize':
            result = dict(protocolVersion=params.get('protocolVersion', '2025-06-18'), capabilities=dict(tools={}),
                          serverInfo=dict(name='asp-workspace', version='0'))
        elif method == 'tools/list':
            _log(dict(adapter='edge', event='tools/list'))
            result = dict(tools=TOOLS)
        elif method == 'tools/call':
            text, is_error = call_tool(params.get('name', ''), params.get('arguments') or {})
            result = dict(content=[dict(type='text', text=text)], isError=is_error)
        elif method == 'ping':
            result = {}
        else:
            stdout.write(json.dumps(dict(jsonrpc='2.0', id=mid, error=dict(code=-32601, message=str(method)))) + '\n')
            stdout.flush()
            continue
        stdout.write(json.dumps(dict(jsonrpc='2.0', id=mid, result=result)) + '\n')
        stdout.flush()
    return 0


if __name__ == '__main__':
    sys.exit(serve())
