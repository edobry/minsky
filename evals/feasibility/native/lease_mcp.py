#!/usr/bin/env python3
"""Custom MCP server (stdio) exposing the lease's file and process operations as tools for Claude Code.

This is adapter code, not a native Claude mechanism: Claude Code's built-in Read/Edit/Write/Glob/Grep run inside
the Claude process on the host, and nothing documented redirects them. The native pieces are the MCP client that
registers and calls these tools, `--disallowedTools`/`--tools` to withdraw the built-ins, and PreToolUse hooks to
refuse them. Every tool forwards to the lease broker; nothing here touches the host filesystem.

Standalone (runs under the CLI's python3, any cwd). Configuration: MT5487_BROKER, the broker's socket path.
"""
import base64, json, os, socket, sys

ENCODING = dict(type='string', enum=['utf-8', 'base64'], default='utf-8')

TOOLS = [
    dict(name='read_file', description='Read a file in the leased workspace (encoding: utf-8 or base64)',
         inputSchema=dict(type='object', properties=dict(path=dict(type='string'), encoding=ENCODING),
                          required=['path'])),
    dict(name='write_file', description='Write a file in the leased workspace (encoding: utf-8 or base64)',
         inputSchema=dict(type='object', properties=dict(path=dict(type='string'), content=dict(type='string'),
                                                         encoding=ENCODING), required=['path', 'content'])),
    dict(name='edit_file', description='Replace exactly one occurrence of old with new in a workspace file',
         inputSchema=dict(type='object', properties=dict(path=dict(type='string'), old=dict(type='string'),
                                                         new=dict(type='string')), required=['path', 'old', 'new'])),
    dict(name='list_dir', description='List a directory in the leased workspace',
         inputSchema=dict(type='object', properties=dict(path=dict(type='string')), required=['path'])),
    dict(name='glob', description='Find workspace files whose name matches a shell pattern',
         inputSchema=dict(type='object', properties=dict(pattern=dict(type='string')), required=['pattern'])),
    dict(name='grep', description='Search workspace files for a regular expression',
         inputSchema=dict(type='object', properties=dict(pattern=dict(type='string')), required=['pattern'])),
    dict(name='exec', description='Run an argument vector in the leased workspace',
         inputSchema=dict(type='object', properties=dict(argv=dict(type='array', items=dict(type='string')),
                                                         timeout=dict(type='number'),
                                                         env=dict(type='object', additionalProperties=dict(type='string'))),
                          required=['argv'])),
]


def request(msg):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
        s.settimeout(180)
        s.connect(os.environ['MT5487_BROKER'])
        s.sendall((json.dumps(msg) + '\n').encode())
        data = b''
        while not data.endswith(b'\n'):
            chunk = s.recv(65536)
            if not chunk:break
            data += chunk
    if not data:raise ConnectionError('lease broker closed the connection')
    r = json.loads(data)
    if not r.get('ok'):raise PermissionError(r.get('error'))
    return r


def run(argv, timeout=120, env=None):
    r = request(dict(op='exec', argv=argv, timeout=timeout, env=env))
    return r['rc'], r['out']


def call(name, a):
    if name == 'read_file':
        data = request(dict(op='read_file', path=a['path']))['data']
        return data if a.get('encoding') == 'base64' else base64.b64decode(data).decode()
    if name == 'write_file':
        raw = a['content'] if a.get('encoding') == 'base64' else base64.b64encode(a['content'].encode()).decode()
        request(dict(op='write_file', path=a['path'], data=raw))
        return 'ok'
    if name == 'edit_file':
        text = base64.b64decode(request(dict(op='read_file', path=a['path']))['data']).decode()
        if text.count(a['old']) != 1:raise ValueError(f'expected one occurrence, found {text.count(a["old"])}')
        new = text.replace(a['old'], a['new'], 1)
        request(dict(op='write_file', path=a['path'], data=base64.b64encode(new.encode()).decode()))
        return 'ok'
    if name == 'list_dir':
        return json.dumps(request(dict(op='list_dir', path=a['path']))['entries'])
    if name == 'glob':
        rc, out = run(['find', '.', '-path', './.git', '-prune', '-o', '-name', a['pattern'], '-print'])
        return out
    if name == 'grep':
        rc, out = run(['grep', '-rnE', '--exclude-dir=.git', a['pattern'], '.'])
        return out
    if name == 'exec':
        rc, out = run(a['argv'], a.get('timeout', 120), a.get('env'))
        return json.dumps(dict(rc=rc, out=out))
    raise KeyError(name)


def main():
    for line in sys.stdin:
        m = json.loads(line)
        if 'id' not in m:continue
        method, rid = m.get('method'), m['id']
        if method == 'initialize':
            res = dict(protocolVersion=m['params'].get('protocolVersion', '2025-06-18'),
                       capabilities=dict(tools={}), serverInfo=dict(name='lease', version='0'))
        elif method == 'tools/list':
            res = dict(tools=TOOLS)
        elif method == 'tools/call':
            try:
                res = dict(content=[dict(type='text', text=call(m['params']['name'], m['params'].get('arguments', {})))])
            except (OSError, ValueError, KeyError, PermissionError) as e:
                res = dict(content=[dict(type='text', text=f'{type(e).__name__}: {e}')], isError=True)
        else:
            print(json.dumps(dict(jsonrpc='2.0', id=rid, error=dict(code=-32601, message=method))), flush=True)
            continue
        print(json.dumps(dict(jsonrpc='2.0', id=rid, result=res)), flush=True)


if __name__ == '__main__':
    main()
