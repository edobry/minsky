#!/usr/bin/env python3
"""CLAUDE_CODE_SHELL_PREFIX target: run the command Claude Code hands us inside the lease instead of on the host.

Claude Code invokes the prefix as `<prefix> '<command line>'` for Bash tool calls, hook commands and stdio MCP
server startup (documented; measured here for hooks and MCP startup). This wrapper forwards `$1` to the lease
broker as `/bin/sh -c "$1"` and relays the exit code and output.

Adapter limitation, not a platform one: stdin is forwarded only when it reaches EOF within STDIN_IDLE seconds
(a hook's JSON payload does). A long-lived stdin, which a stdio MCP server needs, is refused with exit 125,
because the broker's op protocol is request/response rather than a byte stream.

The prefix is all-or-nothing in Claude Code, so the one command that must stay on the host, the lease MCP bridge
itself and any control-plane hook, is named exactly in MT5487_HOST_PASSTHROUGH (one command line per line) and
executed locally. Anything else goes to the lease.

Standalone on purpose: it runs under whatever python3 the CLI's PATH provides, from any working directory.
Configuration: MT5487_BROKER (socket path), MT5487_HOST_PASSTHROUGH (optional, exact command lines) and
MT5487_SHELL_LOG (optional, a file that receives one line per invocation: where it ran, then the command).
"""
import base64, json, os, select, socket, sys

STDIN_IDLE = 1.0


def request(path, msg):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
        s.settimeout(180)
        s.connect(path)
        s.sendall((json.dumps(msg) + '\n').encode())
        data = b''
        while not data.endswith(b'\n'):
            chunk = s.recv(65536)
            if not chunk:break
            data += chunk
    return json.loads(data)


def read_finite_stdin():
    data, fd = b'', sys.stdin.fileno()
    while True:
        ready, _, _ = select.select([fd], [], [], STDIN_IDLE)
        if not ready:return None  # still open and idle: a stream, not a payload
        chunk = os.read(fd, 65536)
        if not chunk:return data
        data += chunk


def main(argv):
    if len(argv) != 2:
        sys.stderr.write('lease_shell: expected exactly one argument, the command line\n')
        return 2
    host = argv[1] in os.environ.get('MT5487_HOST_PASSTHROUGH', '').split('\n')
    if os.environ.get('MT5487_SHELL_LOG'):
        with open(os.environ['MT5487_SHELL_LOG'], 'a') as f:
            f.write(f'{"host" if host else "lease"}\t{argv[1]}\n')
    if host:
        os.execv('/bin/sh', ['/bin/sh', '-c', argv[1]])
    stdin = read_finite_stdin()
    if stdin is None:
        sys.stderr.write('lease_shell: refusing a long-lived stdin (stream forwarding not implemented)\n')
        return 125
    try:
        r = request(os.environ['MT5487_BROKER'], dict(op='exec', argv=['/bin/sh', '-c', argv[1]],
                                                          stdin=base64.b64encode(stdin).decode()))
    except (OSError, KeyError) as e:
        sys.stderr.write(f'lease_shell: lease unavailable: {e}\n')
        return 126
    if not r.get('ok'):
        sys.stderr.write(f'lease_shell: lease refused: {r.get("error")}\n')
        return 126
    sys.stdout.write(r['out'])
    return r['rc']


if __name__ == '__main__':
    sys.exit(main(sys.argv))
