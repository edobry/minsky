"""Offline checks for the historical grader's private process collector."""

import errno
import hashlib
import fcntl
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest

from agent.paired_minsky_process import observe


class ProcessObservationTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.tree = Path(directory.name)

    def observe_child(self, code, *, timeout=5, limit=200_000, marker_limit=200_000):
        def build(fd):
            return [sys.executable, "-B", "-c", code, str(fd)]

        return observe(build, self.tree, {}, timeout=timeout, limit=limit,
                       marker_limit=marker_limit)

    def test_drains_both_pipes_even_when_they_fill_without_newlines(self):
        result = self.observe_child("""
import os
import sys
fd = int(sys.argv[1])
os.write(fd, b"m" * 100_000)
os.write(1, b"o" * 100_000)
os.write(2, b"e" * 100_000)
os.close(fd)
sys.exit(7)
""", limit=200_000, marker_limit=100_000)
        self.assertEqual(result.code, 7)
        self.assertEqual(result.log, "o" * 100_000 + "e" * 100_000)
        self.assertEqual(result.marks, b"m" * 100_000)
        self.assertFalse(result.timed_out)

    def test_log_overflow_raises_with_output_limit(self):
        with self.assertRaisesRegex(ValueError, "output limit"):
            self.observe_child("import os; os.write(2, b'x' * 1025)", limit=1024)

    def test_marker_overflow_raises_separately(self):
        with self.assertRaisesRegex(ValueError, "marker"):
            self.observe_child("import os, sys; os.write(int(sys.argv[1]), b'x' * 17)",
                               marker_limit=16)

    def test_invalid_log_encoding_raises(self):
        with self.assertRaises(ValueError):
            self.observe_child("import os; os.write(1, bytes([255]))")

    def test_observed_non_utf8_and_partial_character_preserve_original_bytes(self):
        for raw, stall in ((b"bad\xff", False), (b"partial\xe2\x82", True)):
            with self.subTest(stall=stall):
                result = self.observe_child(f"""
import os, sys, time
os.write(int(sys.argv[1]), b"S")
os.write(1, {raw!r})
if {stall}:
    time.sleep(10)
""", timeout=1)
                self.assertEqual(result.marks, b"S")
                self.assertEqual(result.timed_out, stall)
                self.assertEqual(result.log, "")
                self.assertEqual(result.undecodable_sha256, hashlib.sha256(raw).hexdigest())

    def test_timeout_returns_evidence_from_both_pipes(self):
        result = self.observe_child("""
import os
import sys
import time
os.write(1, b"partial log")
os.write(int(sys.argv[1]), b"partial markers")
time.sleep(60)
""", timeout=1)
        self.assertTrue(result.timed_out)
        self.assertEqual(result.code, -signal.SIGKILL)
        self.assertEqual(result.log, "partial log")
        self.assertEqual(result.marks, b"partial markers")

    def test_deadline_still_applies_after_all_writer_descriptors_close(self):
        result = self.observe_child("""
import os
import sys
import time
os.close(int(sys.argv[1]))
os.close(1)
os.close(2)
time.sleep(60)
""", timeout=1)
        self.assertTrue(result.timed_out)
        self.assertEqual(result.code, -signal.SIGKILL)
        self.assertEqual((result.log, result.marks), ("", b""))

    def test_cleanup_includes_descendants_that_inherit_output(self):
        grandchild = """
import fcntl
import os
import time
with open("descendant.lock", "w") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    with open("descendant.lock", "r+") as contender:
        try:
            fcntl.flock(contender, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            os.write(1, b"contender refused")
        else:
            raise AssertionError("lock allowed a separate open file")
    time.sleep(10)
"""
        result = self.observe_child(f"""
import subprocess
import sys
subprocess.Popen([sys.executable, "-B", "-c", {grandchild!r}])
""", timeout=1)
        self.assertTrue(result.timed_out)
        self.assertEqual(result.code, 0)
        self.assertEqual(result.log, "contender refused")
        with (self.tree / "descendant.lock").open("r+") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def test_descendant_with_no_capture_fds_is_gone_at_return(self):
        grandchild = """
import fcntl, os, sys, time
with open("detached.lock", "w") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    os.write(int(sys.argv[1]), b"ready")
    time.sleep(10)
"""
        result = self.observe_child(f"""
import os, subprocess, sys
reader, writer = os.pipe()
subprocess.Popen([sys.executable, "-B", "-c", {grandchild!r}, str(writer)],
                 stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                 stderr=subprocess.DEVNULL, pass_fds=(writer,))
os.close(writer)
assert os.read(reader, 5) == b"ready"
print(os.getpgrp(), flush=True)
""")
        self.assertEqual(result.code, 0)
        self.assertFalse(result.timed_out)
        with (self.tree / "detached.lock").open("r+") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with self.assertRaises(ProcessLookupError):
            os.killpg(int(result.log), 0)

    def test_failed_build_closes_marker_writer(self):
        descriptor = None

        def build(fd):
            nonlocal descriptor
            descriptor = fd
            raise ValueError("synthetic builder failure")

        with self.assertRaisesRegex(ValueError, "synthetic builder failure"):
            observe(build, self.tree, {}, timeout=1, limit=1, marker_limit=1)
        with self.assertRaises(OSError) as caught:
            os.fstat(descriptor)
        self.assertEqual(caught.exception.errno, errno.EBADF)

    def test_failed_launch_closes_marker_writer(self):
        descriptor = None

        def build(fd):
            nonlocal descriptor
            descriptor = fd
            return [str(self.tree / "missing-program")]

        with self.assertRaises((OSError, subprocess.SubprocessError)):
            observe(build, self.tree, {}, timeout=1, limit=1, marker_limit=1)
        with self.assertRaises(OSError) as caught:
            os.fstat(descriptor)
        self.assertEqual(caught.exception.errno, errno.EBADF)
