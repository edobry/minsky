"""Exercise the cache and bounded importer with ordinary files and an undrained local pipe."""
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import tarfile
import tempfile
import unittest
from types import SimpleNamespace

from agent import paired_image as images
from agent.paired_supervisor import Refused

NEW = "sha256:" + "2" * 64
LAYER = "sha256:" + "3" * 64
LAYERS = (LAYER,)


def sha(value):
    return "sha256:" + hashlib.sha256(value).hexdigest()


class CachedImport(unittest.TestCase):
    """Exercise the real archive writer against a pipe stand-in, never Docker."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.cache = self.root / "cache"
        self.cache.mkdir()
        self.layer = b"synthetic layer"
        self.blob = self.cache / sha(self.layer)[7:]
        self.blob.write_bytes(self.layer)
        config = json.dumps(dict(architecture="amd64", rootfs=dict(diff_ids=[LAYER]))).encode()
        self.id = sha(config)
        manifest = json.dumps(dict(config=dict(digest=self.id),
                                   layers=[dict(digest=sha(self.layer), size=len(self.layer))])).encode()
        self.repo = "fake@" + sha(manifest)
        (self.root / "config").write_bytes(config)
        (self.root / "manifest").write_bytes(manifest)
        (self.root / "measured.json").write_text(json.dumps(dict(raw=130, layers=[self.blob.name])))
        record = dict(rank=1, image=self.repo, bytes=len(self.layer))
        (self.root / "freeze.json").write_text(json.dumps(dict(tasks=[record])))
        self.calls, self.plan_record = [], None
        self.close_fails = False
        self.process = SimpleNamespace(wait=self.wait, returncode=0)
        self.gate = self
        self.cancel = False
        self.trial = SimpleNamespace(source=lambda rank: self.root, disk=self.disk, G=1 << 30)

    def check(self, phase):
        self.calls.append(phase)
        if self.cancel:
            raise Refused("cancelled")

    def disk(self):
        self.calls.append("disk")
        return 100 << 30

    def plan(self, image, layers, overlap):
        self.plan_record = image
        self.assertEqual((image["id"], image["repo"], tuple(layers), overlap),
                         (self.id, self.repo, LAYERS, 130 + len(self.layer)))
        self.calls.append("plan")

    def started(self, process):
        self.assertIs(process, self.process)
        self.calls.append("started")

    def exited(self, result, size):
        self.loader_status = result, size

    def wait(self, *, timeout):
        # Time spent streaming now consumes the same 1,800 second importer allowance.
        self.assertGreater(timeout, 0)
        self.assertLessEqual(timeout, 1800)
        self.calls.append("wait")
        return self.process.returncode

    def popen(self, argv, **kw):
        self.assertEqual(argv, ["docker", "image", "load", "-q"])
        self.assertEqual(kw["stdin"], subprocess.PIPE)
        self.assertEqual(kw["bufsize"], 0)
        self.assertNotEqual(kw["stdout"], subprocess.PIPE)
        self.assertTrue(hasattr(kw["stdout"], "fileno"))
        kw["stdout"].write(b"sensitive loader output")
        self.calls.append("launch")
        stream = tempfile.TemporaryFile(buffering=0)

        def close():
            stream.seek(0)
            self.written = stream.read()
            stream.close()
            self.calls.append("close")
            if self.close_fails:
                raise BrokenPipeError("closed")

        self.process.stdin = SimpleNamespace(fileno=stream.fileno, close=close)
        return self.process

    def load(self, repo=None):
        return images.load_cached(self.root, self.trial, 1, self, repo or self.repo, popen=self.popen)

    def uncertain(self):
        self.calls.append("uncertain")

    def test_a_live_reader_that_does_not_drain_the_pipe_cannot_hold_the_locks(self):
        read_end, write_end = os.pipe()
        self.addCleanup(os.close, read_end)
        stream = os.fdopen(write_end, "wb", buffering=0)
        self.addCleanup(stream.close)
        os.set_blocking(write_end, False)
        with self.assertRaises(BlockingIOError):
            while True:
                os.write(write_end, b"x" * 65536)

        def launch(argv, **kwargs):
            self.assertEqual(kwargs["bufsize"], 0)
            self.calls.append("launch")
            self.process.stdin = stream
            return self.process

        def clock():
            return 1799.99 if "started" in self.calls else 0

        with self.assertRaises(TimeoutError):
            images.load_cached(self.root, self.trial, 1, self, self.repo, popen=launch, clock=clock)
        self.assertTrue(stream.closed)
        self.assertEqual(self.calls, ["capacity", "disk", "plan", "launch", "started", "uncertain"])
        self.assertEqual(os.read(read_end, 1), b"x")

    def test_wait_expiry_marks_the_completed_transfer_uncertain(self):
        def late_exit(*, timeout):
            self.assertGreater(timeout, 0)
            self.calls.append("wait")
            raise subprocess.TimeoutExpired("fixture", timeout)
        self.process.wait = late_exit
        with self.assertRaises(subprocess.TimeoutExpired):
            self.load()
        self.assertEqual(self.calls[-3:], ["close", "wait", "uncertain"])
        self.assertEqual(self.calls.count("launch"), 1)

    def test_cancellation_after_hashing_prevents_even_the_disk_probe(self):
        self.cancel = True
        with self.assertRaises(Refused):
            self.load()
        self.assertEqual(self.calls, ["capacity"])

    def test_streams_the_pinned_archive_only_after_registration(self):
        result = self.load()
        self.assertEqual(self.calls, ["capacity", "disk", "plan", "launch", "started", "close", "wait"])
        self.assertEqual(result, self.plan_record)
        self.assertEqual(self.loader_status, (0, len(b"sensitive loader output")))
        with tarfile.open(fileobj=io.BytesIO(self.written)) as archive:
            record, = json.load(archive.extractfile("manifest.json"))
            self.assertEqual(record, dict(Config=self.id[7:] + ".json", RepoTags=[result["tag"]],
                                          Layers=[self.blob.name + "/layer.tar"]))
            self.assertEqual(archive.extractfile(record["Layers"][0]).read(), self.layer)
            self.assertEqual(sha(archive.extractfile(record["Config"]).read()), self.id)
        self.assertEqual(self.blob.read_bytes(), self.layer)

    def test_rejects_a_changed_binding_or_layer_before_start(self):
        with self.assertRaises(RuntimeError):
            self.load("fake@" + NEW)
        self.blob.write_bytes(b"x" * len(self.layer))
        with self.assertRaises(RuntimeError):
            self.load()
        self.blob.unlink()
        with self.assertRaises(FileNotFoundError):
            self.load()
        self.assertEqual(self.calls, [])

    def test_waits_even_when_the_pipe_cannot_close(self):
        self.close_fails = True
        with self.assertRaises(BrokenPipeError):
            self.load()
        self.assertEqual(self.calls, ["capacity", "disk", "plan", "launch", "started", "close", "wait"])

    def test_loader_nonzero_exit_is_never_success(self):
        self.process.returncode = 1
        with self.assertRaises(RuntimeError):
            self.load()
        self.assertEqual(self.calls.count("launch"), 1)
        self.assertEqual(self.calls[-1], "wait")


if __name__ == "__main__":
    unittest.main()
