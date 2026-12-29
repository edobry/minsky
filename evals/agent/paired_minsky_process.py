"""Bounded observation of a historical grader process and its marker pipe."""

from dataclasses import dataclass
import hashlib
import math
import os
import selectors
import signal
import subprocess
import time


@dataclass(frozen=True)
class Observation:
    code: int
    log: str
    marks: bytes
    timed_out: bool
    undecodable_sha256: str | None = None


def _collect(child, marker_read, deadline, log, marks, limit, marker_limit):
    with selectors.DefaultSelector() as selector:
        selector.register(child.stdout, selectors.EVENT_READ, (log, limit, "output"))
        selector.register(marker_read, selectors.EVENT_READ, (marks, marker_limit, "marker"))
        while selector.get_map():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return False
            ready = selector.select(remaining)
            for channel, _ in ready:
                buffer, cap, name = channel.data
                block = os.read(channel.fd, min(65536, cap + 1 - len(buffer)))
                if not block:
                    selector.unregister(channel.fileobj)
                    continue
                buffer.extend(block)
                if len(buffer) > cap:
                    raise ValueError(f"grader {name} limit exceeded")
    # Keep the group leader's PID reserved until the caller signals the group.
    while (remaining := deadline - time.monotonic()) > 0:
        status = os.waitid(os.P_PID, child.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)
        if status is not None and status.si_pid == child.pid:
            return True
        time.sleep(min(0.01, remaining))
    return False


# Grace for the OS to reap the killed process group. Never extends the test deadline.
RETIRE_SECONDS = 2.0


def _retire_group(child):
    deadline = time.monotonic() + RETIRE_SECONDS
    try:
        # The unreaped leader still reserves this PGID. Never signal it again
        # after reaping, even if the OS reuses the number.
        os.killpg(child.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass  # The leader may already be waiting to be reaped.
    except PermissionError:
        # macOS can report EPERM for an unreaped leader with no living members.
        if child.poll() is None:
            raise
    child.wait(timeout=max(0, deadline - time.monotonic()))
    while True:
        try:
            os.killpg(child.pid, 0)
        except ProcessLookupError:
            return
        except PermissionError:
            pass  # A group we cannot inspect is not confirmed gone.
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise ValueError("grader process group retirement unverified")
        time.sleep(min(0.01, remaining))


def observe(build, tree, env, *, timeout, limit, marker_limit) -> Observation:
    """Collect combined process output and bytes from one inherited write descriptor."""
    if not math.isfinite(timeout) or timeout < 0:
        raise ValueError("grader timeout must be finite and nonnegative")
    if limit < 0 or marker_limit < 0:
        raise ValueError("grader limits must be nonnegative")

    deadline = time.monotonic() + timeout
    log, marks = bytearray(), bytearray()
    marker_read, marker_write = os.pipe()
    try:
        args = build(marker_write)
        try:
            child = subprocess.Popen(
                args, cwd=tree, env=env, start_new_session=True, pass_fds=(marker_write,),
                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            )
        except OSError as error:
            raise OSError(error.errno, "grader process launch failed") from None

        with child.stdout:
            try:
                os.close(marker_write)
                marker_write = None
                completed = _collect(child, marker_read, deadline, log, marks, limit, marker_limit)
            finally:
                _retire_group(child)
    finally:
        try:
            if marker_write is not None:
                os.close(marker_write)
        finally:
            os.close(marker_read)

    try:
        decoded = log.decode()
    except UnicodeDecodeError:
        if not marks.startswith((b"S", b"C", b"P")):
            raise ValueError("grader output before test start is not valid UTF-8") from None
        return Observation(child.returncode, "", bytes(marks), not completed, hashlib.sha256(log).hexdigest())
    return Observation(child.returncode, decoded, bytes(marks), not completed)
