"""Independent, synthetic receiver. Private pipes carry only identifiers and request kinds."""

import os
from pathlib import Path
import re
import select
import subprocess
import sys
import time

# This protocol is for the local control only. Nothing here can forward a request.
TRIAL = re.compile(r'[0-9a-f]{32}')
REQUEST = re.compile(r'[0-9a-f]{64}')
KINDS = ('model', 'nested', 'warmup', 'discovery')
FRAME_LIMIT = 128
IO_TIMEOUT = 5


class ReceiverError(RuntimeError):
    """The supervisor must withhold any result lacking a complete receiver receipt."""


def _read():
    line = sys.stdin.buffer.readline(FRAME_LIMIT + 1)
    if not line.endswith(b'\n') or len(line) > FRAME_LIMIT:
        raise ReceiverError('incomplete or oversized input')
    return line[:-1].decode('ascii')


def _serve():
    trial = _read()
    if not TRIAL.fullmatch(trial):
        return 1
    seen = {}
    print('ready', flush=True)
    while True:
        frame = _read()
        if frame == 'end':
            for key in seen:
                print(key)
            print('closed', flush=True)
            return 0
        owner, key, kind = frame.split(' ')
        if owner != trial or key in seen or not REQUEST.fullmatch(key) or kind not in KINDS:
            return 1
        seen[key] = kind
        print('seen ' + key, flush=True)


class Receiver:
    """Run the observer in a fresh interpreter with no inherited project environment."""

    def __init__(self, trial):
        if type(trial) is not str or not TRIAL.fullmatch(trial):
            raise ValueError('invalid trial identifier')
        self._trial = trial
        self._child = None
        self._receipt = None
        self._pending = b''
        self._count = 0

    @property
    def pid(self):
        return self._child.pid

    @property
    def exited(self):
        return self._child is not None and self._child.poll() is not None

    def __enter__(self):
        if self._child is not None:
            raise ReceiverError('cannot reopen receiver')
        self._child = subprocess.Popen(
            [sys.executable, '-I', '-S', '-B', str(Path(__file__).resolve())],
            cwd='/', env={}, close_fds=True, bufsize=0,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        )
        try:
            self._send(self._trial)
            if self._reply(time.monotonic() + IO_TIMEOUT) != 'ready':
                raise ReceiverError('missing receiver handshake')
        except BaseException:
            self._abort()
            raise
        return self

    def _abort(self):
        child = self._child
        if child is None:
            return
        try:
            if child.poll() is None:
                child.kill()
            child.wait(timeout=IO_TIMEOUT)
        finally:
            child.stdin.close()
            child.stdout.close()

    def __exit__(self, *_):
        if self._receipt is None:
            self._abort()

    def _send(self, frame):
        if self._child is None or self.exited or self._receipt is not None:
            raise ReceiverError('receiver unavailable')
        # A single outstanding frame fits an empty pipe and is shorter than PIPE_BUF.
        data = (frame + '\n').encode('ascii')
        if len(data) > FRAME_LIMIT or self._child.stdin.write(data) != len(data):
            raise ReceiverError('receiver write incomplete')

    def _reply(self, deadline):
        stream = self._child.stdout
        while b'\n' not in self._pending:
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not select.select([stream], [], [], remaining)[0]:
                raise ReceiverError('receiver deadline')
            part = os.read(stream.fileno(), FRAME_LIMIT)
            if not part or len(self._pending) >= FRAME_LIMIT:
                raise ReceiverError('incomplete receiver reply')
            self._pending += part
        line, self._pending = self._pending.split(b'\n', 1)
        if len(line) >= FRAME_LIMIT:
            raise ReceiverError('oversized receiver reply')
        return line.decode('ascii')

    def deliver(self, trial, key, kind):
        try:
            if (type(trial) is not str or not TRIAL.fullmatch(trial)
                    or type(key) is not str or not REQUEST.fullmatch(key)
                    or type(kind) is not str or kind not in KINDS):
                raise ReceiverError('invalid request')
            self._send(f'{trial} {key} {kind}')
            if self._reply(time.monotonic() + IO_TIMEOUT) != 'seen ' + key:
                raise ReceiverError('receiver acknowledgement mismatch')
            self._count += 1
        except (ReceiverError, OSError, ValueError) as error:
            self._abort()
            raise ReceiverError('delivery failed') from error

    def close(self):
        """Return the child's ordered transcript only after its own confirmed exit."""
        if self._receipt is not None:
            return list(self._receipt)
        try:
            self._send('end')
            self._child.stdin.close()
            deadline = time.monotonic() + IO_TIMEOUT
            ids = tuple(self._reply(deadline) for _ in range(self._count))
            if (any(not REQUEST.fullmatch(key) for key in ids) or len(set(ids)) != self._count
                    or self._reply(deadline) != 'closed' or self._pending):
                raise ReceiverError('malformed receiver receipt')
            if (self._child.wait(timeout=max(0, deadline - time.monotonic())) != 0
                    or self._child.stdout.read(1)):
                raise ReceiverError('unclean receiver exit')
            self._child.stdout.close()
        except (ReceiverError, OSError, ValueError, subprocess.TimeoutExpired) as error:
            self._abort()
            raise ReceiverError('receiver transcript unavailable') from error
        self._receipt = ids
        return list(ids)


if __name__ == '__main__':
    try:
        raise SystemExit(_serve())
    except (OSError, ValueError, ReceiverError):
        # Malformed inputs produce no usable receipt and no reflection of their bytes.
        raise SystemExit(1) from None
