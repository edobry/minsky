"""The common execution contract for both providers: one stdio MCP server exposing `sandbox_exec`.

A provider registers this server with its own native mechanism (see providers.py) and its model would call the
tool; the server routes the argv into the task environment through feasibility.host_exec.ExecBridge, which syncs
host-side edits first. One server, one tool, one result shape for every provider: a third provider needs only a
registration adapter that launches this command.

Backends:
  --backend fake         feasibility.host_exec.FakeEnvironment (mt#5471's sandbox-exec stand-in). SIMULATED.
  --backend opensandbox  Harbor's OpenSandboxEnvironment against a running OpenSandbox server. Not exercised
                         in mt#5488: see README "Why no live sandbox".

Run: <this project's python> evals/feasibility/opensandbox/exec_mcp.py --root R --checkout C --secret S
[--private P ...]. Runnable as a plain script so a provider CLI can launch it from any directory. Speaks newline-delimited JSON-RPC 2.0 on stdin/stdout.
"""
from __future__ import annotations
from pathlib import Path
import argparse, asyncio, json, sys

if __package__ in (None, ''):
    # Launched by a provider CLI as a plain script: make evals/ importable without inheriting PYTHONPATH.
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

PROTOCOL = '2025-06-18'
TOOL = {
    'name': 'sandbox_exec',
    'description': 'Run a command (argv list) in the task sandbox at /app after syncing your edits. '
                   'Returns exit code and the last 6000 characters of output.',
    'inputSchema': {'type': 'object', 'required': ['argv'], 'additionalProperties': False,
                    'properties': {'argv': {'type': 'array', 'items': {'type': 'string'}, 'minItems': 1}}},
}


class Server:
    def __init__(self, bridge_factory):
        self._factory, self._bridge = bridge_factory, None

    async def bridge(self):
        if self._bridge is None:
            self._bridge = await self._factory()
        return self._bridge

    async def handle(self, msg: dict) -> dict | None:
        method, mid = msg.get('method'), msg.get('id')
        if mid is None:
            return None  # notifications (notifications/initialized, cancellations) need no answer
        if method == 'initialize':
            result = {'protocolVersion': msg.get('params', {}).get('protocolVersion', PROTOCOL),
                      'capabilities': {'tools': {}}, 'serverInfo': {'name': 'minsky-sandbox-exec', 'version': '0.1.0'}}
        elif method == 'tools/list':
            result = {'tools': [TOOL]}
        elif method == 'tools/call':
            params = msg.get('params') or {}
            if params.get('name') != TOOL['name']:
                return _error(mid, -32602, f"Unknown tool {params.get('name')!r}")
            argv = (params.get('arguments') or {}).get('argv')
            try:
                rc, out = await (await self.bridge()).run(argv)
            except ValueError as e:  # ExecBridge refuses bad argv, symlinks and escaping paths
                return {'jsonrpc': '2.0', 'id': mid, 'result': {
                    'content': [{'type': 'text', 'text': f'refused: {e}'}], 'isError': True}}
            result = {'content': [{'type': 'text', 'text': out}], 'structuredContent': {'exit_code': rc},
                      'isError': rc != 0}
        elif method == 'ping':
            result = {}
        else:
            return _error(mid, -32601, f'Method not found: {method}')
        return {'jsonrpc': '2.0', 'id': mid, 'result': result}


def _error(mid, code, message):
    return {'jsonrpc': '2.0', 'id': mid, 'error': {'code': code, 'message': message}}


async def serve(server: Server, reader=sys.stdin, writer=sys.stdout):
    loop = asyncio.get_running_loop()
    while True:
        line = await loop.run_in_executor(None, reader.readline)
        if not line:
            return
        try:
            msg = json.loads(line)
        except ValueError:
            reply = _error(None, -32700, 'Parse error')
        else:
            reply = await server.handle(msg)
        if reply is not None:
            writer.write(json.dumps(reply) + '\n')
            writer.flush()


def fake_bridge_factory(root: Path, checkout: Path, secret: Path, private: tuple[Path, ...]):
    async def make():
        from feasibility import host_exec as hx
        env = hx.FakeEnvironment(root, secret, private)
        return hx.ExecBridge(env, checkout, asyncio.get_running_loop())
    return make


def main(argv=None):
    p = argparse.ArgumentParser()
    p.add_argument('--backend', choices=('fake', 'opensandbox'), default='fake')
    p.add_argument('--root', type=Path, required=True)
    p.add_argument('--checkout', type=Path, required=True)
    p.add_argument('--secret', type=Path, required=True)
    p.add_argument('--private', type=Path, action='append', default=[])
    a = p.parse_args(argv)
    if a.backend == 'opensandbox':
        sys.exit('opensandbox backend not exercised: the Docker runtime publishes an unauthenticated execd (README)')
    asyncio.run(serve(Server(fake_bridge_factory(a.root, a.checkout, a.secret, tuple(a.private)))))


if __name__ == '__main__':
    main()
