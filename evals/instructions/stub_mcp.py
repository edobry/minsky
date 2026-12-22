"""A stdio MCP server whose one tool reads files under the directory given as its argument."""
import json
import sys
from pathlib import Path

TOOL = dict(name='read_file', description='Read a file by path relative to the project root.',
            inputSchema=dict(type='object', properties=dict(path=dict(type='string')),
                             required=['path']))


def read(root, path):
    target = (root/path).resolve()
    if not target.is_relative_to(root) or not target.is_file():
        return dict(content=[dict(type='text', text='not a file inside the root')], isError=True)
    return dict(content=[dict(type='text', text=target.read_text())])


def main():
    root = Path(sys.argv[1]).resolve()
    for line in sys.stdin:
        message = json.loads(line)
        if 'id' not in message:
            continue
        method, result = message['method'], {}
        if method == 'initialize':
            result = dict(protocolVersion=message['params']['protocolVersion'],
                          capabilities=dict(tools={}), serverInfo=dict(name='stub', version='1'))
        elif method == 'tools/list':
            result = dict(tools=[TOOL])
        elif method == 'tools/call':
            result = read(root, message['params']['arguments']['path'])
        print(json.dumps(dict(jsonrpc='2.0', id=message['id'], result=result)), flush=True)


if __name__ == '__main__':
    main()
