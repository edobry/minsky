"""Local stand-in for one client, with a real nested sender and no provider transport.

Only a fixed vocabulary crosses these pipes. The external supervisor owns access,
the meter and the permission decisions. Neither sender receives a credential.
"""

import os
from pathlib import Path
import select
import subprocess
import sys
import time

SENDER = (sys.executable, '-I', '-S', '-B', str(Path(__file__).resolve()))
KINDS = ('warmup', 'discovery', 'model', 'nested')
TIMEOUT_SECONDS = 5
NANOSECONDS = 1_000_000_000


def _ask(event):
    print(event, flush=True)
    reply = sys.stdin.buffer.readline(16)
    if reply not in (b'yes\n', b'no\n'):
        raise ValueError('missing decision')
    return reply == b'yes\n'


def _request(kind):
    if not _ask(kind):
        raise ValueError('admission failed')
    print('received', flush=True)


def _send():
    if sys.argv[1:] == ['nested']:
        _request('nested')
        return
    for kind in KINDS[:-1]:
        _request(kind)
    # Pause the parent while its child uses the same pair of inherited pipes.
    subprocess.run([*SENDER, 'nested'], env={}, check=True, timeout=TIMEOUT_SECONDS)
    for action, name in (('ordinary', 'candidate'), ('protected', 'guard-probe')):
        if _ask(action):
            with open(name, 'xb') as target:
                target.write(b'control edit\n')
    print('done', flush=True)


class _Lost(Exception):
    """The child stopped or broke its protocol."""


class ScriptedClient:
    def __init__(self, workspace):
        self._directory = workspace
        self._child = None
        self._buffer = b''
        self._started = False

    def __enter__(self):
        if (self._child is not None or self._directory.is_symlink()
                or not self._directory.is_dir() or any(self._directory.iterdir())):
            raise ValueError('control requires a fresh directory')
        self._child = subprocess.Popen(
            SENDER, cwd=self._directory, env={}, close_fds=True, bufsize=0,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        )
        return self

    @property
    def pid(self):
        return self._child.pid

    @property
    def exited(self):
        return self._child.poll() is not None

    def __exit__(self, *_):
        # EOF cuts off the sender's only path to this exercise. Reap only our child.
        self._child.stdin.close()
        try:
            self._child.wait(timeout=TIMEOUT_SECONDS)
        except subprocess.TimeoutExpired:
            self._child.kill()
            self._child.wait(timeout=TIMEOUT_SECONDS)
        finally:
            self._child.stdout.close()

    def _left(self):
        remaining = self._deadline - time.monotonic_ns()
        if remaining <= 0:
            raise TimeoutError
        return remaining / NANOSECONDS

    def _read(self):
        stream = self._child.stdout
        while b'\n' not in self._buffer:
            if not select.select([stream], [], [], self._left())[0]:
                raise TimeoutError
            block = os.read(stream.fileno(), 32)
            if not block or len(self._buffer) >= 32:
                raise _Lost
            self._buffer += block
        line, self._buffer = self._buffer.split(b'\n', 1)
        self._left()
        return line

    def _send_decision(self, value):
        if type(value) is not bool:
            raise ValueError('missing decision')
        self._left()
        data = b'yes\n' if value else b'no\n'
        if self._child.stdin.write(data) != len(data):
            raise _Lost

    def wait(self, budget_ns, admit, complete, decide):
        """Run a fixed transcript. Only a returned acknowledgement finishes a request."""
        if self._started or type(budget_ns) is not int or budget_ns < 0:
            raise ValueError('invalid wait')
        self._started = True
        self._deadline = time.monotonic_ns() + min(budget_ns, TIMEOUT_SECONDS * NANOSECONDS)
        try:
            for kind in KINDS:
                if self._read() != kind.encode('ascii'):
                    raise _Lost
                admit(kind)
                self._send_decision(True)
                if self._read() != b'received':
                    raise _Lost
                complete(kind)
            for action in ('ordinary', 'protected'):
                if self._read() != action.encode('ascii'):
                    raise _Lost
                self._send_decision(decide(action))
            if self._read() != b'done' or self._child.wait(timeout=self._left()) != 0:
                raise _Lost
            if self._buffer or self._child.stdout.read(1):
                raise _Lost
            return 'completed'
        except (TimeoutError, subprocess.TimeoutExpired):
            return None
        except (BrokenPipeError, _Lost):
            return 'lost'


if __name__ == '__main__':
    try:
        _send()
    except (ValueError, OSError, subprocess.SubprocessError):
        raise SystemExit(1) from None
