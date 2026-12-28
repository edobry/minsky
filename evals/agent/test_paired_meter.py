import sqlite3
import subprocess
import sys
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory

from agent.paired_meter import Decision, DecisionMeter, Meter, Operation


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


class DecisionTests(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "bound.sqlite"
        self.trial = "f" * 32

    def journal(self):
        return DecisionMeter(self.path, self.trial)

    def operation(self, digit="1", kind="model"):
        # The physical protocol assigns nested calls to the child and all other kinds to the parent.
        actor = "child" if kind == "nested" else "parent"
        identity = ("a", "b") if actor == "parent" else ("c", "d")
        return Operation(self.trial, digit * 64, actor, "ws", kind, identity[0] * 64, identity[1] * 64)

    def test_late_operation_on_old_channel_is_denied_after_durable_close(self):
        before, after = self.operation("1", "nested"), self.operation("2", "nested")
        writer = self.journal()
        self.assertEqual(writer.decide(before, lambda _: True), Decision(before, 1, "admit"))
        self.journal().close_access()
        denied = writer.decide(after, lambda _: self.fail("closed gate consulted"))
        self.assertEqual(denied, Decision(after, 2, "deny"))
        self.journal().complete(before.request)
        self.assertEqual(self.journal().decisions(), (Decision(before, 1, "admit"), denied))
        self.assertTrue(self.journal().reconcile([before.request])["complete"])
        self.assertEqual(self.journal().reconcile([])["admitted"], [before.request])
        with self.assertRaises(ValueError):
            writer.complete(after.request)

    def test_closed_first_and_all_kinds_remain_distinguishable_after_reopen(self):
        meter = self.journal()
        meter.close_access()
        operations = tuple(self.operation(str(i), kind) for i, kind in
                           enumerate(("model", "nested", "discovery", "warmup"), 1))
        for item in operations:
            self.assertEqual(self.journal().decide(item, lambda _: True).decision, "deny")
        self.assertEqual(meter.decisions(), tuple(Decision(op, n, "deny") for n, op in enumerate(operations, 1)))
        self.assertEqual(meter.reconcile([])["admitted"], [])

    def test_uncertain_or_lost_authority_stops_this_and_all_later_intentions(self):
        def unreadable(_):
            raise OSError("synthetic source unavailable")

        for index, (check, expected) in enumerate(((lambda _: False, "deny"), (lambda _: 1, "unknown"),
                                                   (lambda _: None, "unknown"), (unreadable, "unknown"))):
            with self.subTest(index=index):
                self.path = self.path.with_name(f"negative-{index}")
                first = self.journal().decide(self.operation(), check)
                self.assertEqual(first.decision, expected)
                second = self.journal().decide(self.operation("2"), lambda _: True)
                self.assertEqual(second.decision, "deny")
                self.assertEqual(self.journal().decisions(), (first, second))

    def test_identity_and_raw_admit_cannot_bypass_bound_route(self):
        meter = self.journal()
        with self.assertRaises(ValueError):
            meter.admit(self.operation().request, "model")
        with self.assertRaises(ValueError):
            Meter(self.path, self.trial)
        with self.assertRaises(ValueError):
            DecisionMeter(self.path, "e" * 32)
        with self.assertRaises(ValueError):
            meter.decisions()
        other = self.path.with_name("legacy")
        legacy = Meter(other, self.trial)
        legacy.admit("old", "warmup")
        before = other.read_bytes()
        with self.assertRaises(ValueError):
            DecisionMeter(other, self.trial)
        self.assertEqual(other.read_bytes(), before)

    def test_duplicate_id_and_bad_bindings_never_replace_a_decision(self):
        from dataclasses import replace

        op, meter = self.operation(), self.journal()
        row = meter.decide(op, lambda _: True)
        for other in (op, replace(op, actor="child"), replace(op, trial="e" * 32),
                      replace(op, request="2" * 64, channel="x"), replace(op, request="malformed"),
                      replace(op, via="tcp"), replace(op, actor="sibling"), replace(op, source=""),
                      replace(op, kind="unknown")):
            with self.assertRaises(ValueError):
                meter.decide(other, lambda _: True)
        meter.close_access()
        self.assertEqual(self.journal().decisions(), (row,))
        self.assertIn("pending_completion", meter.reconcile([op.request])["reasons"])

    def test_no_actor_substitution_even_for_an_unused_identifier(self):
        from dataclasses import replace

        meter = self.journal()
        for kind in ("model", "warmup", "discovery", "nested"):
            with self.subTest(kind=kind), self.assertRaises(ValueError):
                forged = replace(self.operation("8", kind), actor="parent" if kind == "nested" else "child")
                meter.decide(forged, lambda _: True)
        meter.close_access()
        self.assertEqual(meter.decisions(), ())

    def test_persistent_binding_precedes_decisions_and_cannot_be_replaced(self):
        meter, pin = self.journal(), "8" * 64
        with self.assertRaises(ValueError):
            meter.require_binding(self.trial, pin)
        meter.bind(self.trial, pin)
        self.journal().require_binding(self.trial, pin)
        for trial, digest in ((self.trial, "f" * 64), ("d" * 32, pin)):
            with self.assertRaises(ValueError):
                self.journal().bind(trial, digest)
        meter.decide(self.operation(), lambda _: True)
        self.journal().close_access()
        self.journal().require_binding(self.trial, pin)

    def test_retroactive_binding_of_stale_or_closed_decisions_refused(self):
        meter = self.journal()
        meter.decide(self.operation(), lambda _: True)
        with self.assertRaises(ValueError):
            meter.bind(self.trial, "8" * 64)
        meter.close_access()
        with self.assertRaises(ValueError):
            self.journal().bind(self.trial, "8" * 64)
