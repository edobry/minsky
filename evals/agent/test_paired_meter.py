import sqlite3
import subprocess
import sys
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory

from agent.paired_meter import Meter


class MeterTest(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "requests.sqlite"
        self.trial = "trial-1"

    def meter(self):
        return Meter(self.path, self.trial)

    def test_reopen_preserves_admissions_completions_and_closure(self):
        for kind in ("model", "nested", "warmup", "discovery"):
            self.meter().admit(kind + "-1", kind)
            self.meter().complete(kind + "-1")
        self.meter().close_access()
        self.meter().close_access()

        request_ids = ["model-1", "nested-1", "warmup-1", "discovery-1"]
        self.assertEqual(self.meter().reconcile(reversed(request_ids)), {
            "admitted": request_ids,
            "counts": {"model": 1, "nested": 1, "warmup": 1, "discovery": 1},
            "complete": True,
            "reasons": [],
        })
        with self.assertRaisesRegex(ValueError, "closed"):
            self.meter().admit("late", "model")

    def test_interruption_between_admit_and_complete_stays_pending(self):
        self.meter().admit("r1", "model")

        reopened = self.meter()
        reopened.close_access()
        evidence = reopened.reconcile(["r1"])
        self.assertEqual(evidence["admitted"], ["r1"])
        self.assertEqual(evidence["counts"]["model"], 1)
        self.assertFalse(evidence["complete"])
        self.assertIn("pending_completion", evidence["reasons"])

    def test_interruption_after_close_still_allows_inflight_completion(self):
        meter = self.meter()
        meter.admit("r1", "nested")
        meter.close_access()

        reopened = self.meter()
        reopened.complete("r1")
        self.assertTrue(self.meter().reconcile(["r1"])["complete"])

    def test_reconcile_requires_durable_closure(self):
        with self.assertRaisesRegex(ValueError, "closed"):
            self.meter().reconcile([])
        self.meter().close_access()
        self.assertTrue(self.meter().reconcile([])["complete"])

    def test_ambiguous_receiver_evidence_fails_closed(self):
        meter = self.meter()
        meter.admit("r1", "model")
        meter.complete("r1")
        meter.close_access()

        for receipts, reason in [
            ([], "missing_receiver_id"),
            (["r1", "r1"], "duplicate_receiver_id"),
            (["r1", "another-trial-r1"], "unknown_receiver_id"),
            (["r1", 3], "invalid_receiver_id"),
            ("r1", "invalid_receiver_id"),
            (None, "invalid_receiver_id"),
        ]:
            with self.subTest(receipts=receipts):
                evidence = self.meter().reconcile(receipts)
                self.assertFalse(evidence["complete"])
                self.assertIn(reason, evidence["reasons"])

    def test_rejected_calls_leave_original_intention_intact(self):
        meter = self.meter()
        with self.assertRaisesRegex(ValueError, "kind"):
            meter.admit("r1", "provider")
        with self.assertRaisesRegex(ValueError, "request ID"):
            meter.admit("", "model")
        with self.assertRaisesRegex(ValueError, "unknown"):
            meter.complete("r1")
        meter.admit("r1", "warmup")
        with self.assertRaisesRegex(ValueError, "duplicate"):
            self.meter().admit("r1", "model")
        with self.assertRaisesRegex(ValueError, "trial"):
            Meter(self.path, "trial-2")
        meter.complete("r1")
        with self.assertRaisesRegex(ValueError, "already completed"):
            self.meter().complete("r1")
        meter.close_access()
        self.assertEqual(self.meter().reconcile(["r1"])["counts"]["warmup"], 1)

    def test_concurrent_open_and_admission_share_one_unique_intention(self):
        start = threading.Barrier(2, timeout=5)

        def admit(request_id):
            start.wait()
            try:
                self.meter().admit(request_id, "model")
            except ValueError as exc:
                self.assertIn("duplicate", str(exc))
                return False
            return True

        with ThreadPoolExecutor(max_workers=2) as workers:
            self.assertCountEqual(workers.map(admit, ["shared", "shared"]), [True, False])
            self.assertEqual(list(workers.map(admit, ["first", "second"])), [True, True])

        meter = self.meter()
        for request_id in ("shared", "first", "second"):
            meter.complete(request_id)
        meter.close_access()
        evidence = self.meter().reconcile(["shared", "first", "second"])
        self.assertTrue(evidence["complete"])
        self.assertEqual(evidence["counts"]["model"], 3)

    def test_abrupt_process_exit_at_each_committed_boundary(self):
        child_code = """
import os
import sys

from agent.paired_meter import Meter

path, trial, phase = sys.argv[1:]
meter = Meter(path, trial)
if phase == "admit":
    meter.admit("r1", "discovery")
elif phase == "complete":
    meter.complete("r1")
elif phase == "close":
    meter.close_access()
else:
    raise ValueError("unknown test phase")
os._exit(37)
"""
        for phase in ("admit", "complete", "close"):
            with self.subTest(phase=phase):
                child = subprocess.run(
                    [sys.executable, "-B", "-c", child_code, str(self.path), self.trial, phase],
                    capture_output=True,
                    timeout=5,
                    check=False,
                )
                self.assertEqual(child.returncode, 37, child.stderr.decode())
                reopened = self.meter()
                if phase == "admit":
                    with self.assertRaisesRegex(ValueError, "duplicate"):
                        reopened.admit("r1", "model")
                elif phase == "complete":
                    with self.assertRaisesRegex(ValueError, "already completed"):
                        reopened.complete("r1")
                else:
                    with self.assertRaisesRegex(ValueError, "closed"):
                        reopened.admit("r2", "discovery")
                    self.assertTrue(reopened.reconcile(["r1"])["complete"])

    def test_existing_non_meter_files_are_preserved(self):
        for original in (b"", b"other contents"):
            with self.subTest(original=original):
                self.path.write_bytes(original)
                with self.assertRaises(ValueError):
                    self.meter()
                self.assertEqual(self.path.read_bytes(), original)
                self.path.unlink()

        # The connection context commits its transaction but leaves the file open.
        with closing(sqlite3.connect(self.path)) as unrelated, unrelated:
            unrelated.execute("CREATE TABLE owned_elsewhere (value TEXT)")
            unrelated.execute("INSERT INTO owned_elsewhere VALUES ('keep')")
        original = self.path.read_bytes()
        with self.assertRaises(ValueError):
            self.meter()
        self.assertEqual(self.path.read_bytes(), original)
