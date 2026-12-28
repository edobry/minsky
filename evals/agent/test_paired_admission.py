"""The same child channel stays open. A second operation must still lose access."""

from contextlib import contextmanager
from dataclasses import replace
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from agent.paired_admission import Admission, Delivery, Receipt, Scope, review
from agent.paired_meter import Decision, DecisionMeter, Operation


class AdmissionTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "synthetic.sqlite"
        self.scope = Scope("a" * 32, "b" * 32, "c" * 64)
        self.earlier = Operation(self.scope.trial, "1" * 64, "child", "ws", "nested", "2" * 64, "3" * 64)
        self.later = replace(self.earlier, request="4" * 64)
        self.planned = (self.earlier, self.later)
        self.saved, self.sent = [], []
        self.open = True

    def meter(self):
        return DecisionMeter(self.path, self.scope.trial)

    def witness(self, receipt):
        self.saved.append(receipt)
        return True

    def handoff(self, receipt):
        self.assertIs(self.saved[-1], receipt)
        if not self.open:
            return False
        self.sent.append(receipt.decision.operation)
        return True

    def gate(self, **change):
        args = dict(meter=self.meter(), scope=self.scope, planned=self.planned,
                    authority=lambda _: self.open, witness=self.witness, handoff=self.handoff)
        return Admission(**(args | change))

    def check(self, **change):
        args = dict(meter=self.meter(), scope=self.scope, planned=self.planned,
                    attempts=self.planned, witnesses=tuple(self.saved),
                    deliveries=(Delivery(self.earlier, "5" * 64, 1),))
        return review(**(args | change))

    def test_each_frame_checked_on_the_same_open_connection(self):
        gate = self.gate()
        first = gate.process(self.earlier)
        self.open = False
        second = gate.process(self.later)
        self.assertEqual(first, Receipt(self.scope, Decision(self.earlier, 1, "admit")))
        self.assertEqual(second, Receipt(self.scope, Decision(self.later, 2, "deny")))
        self.assertEqual(self.sent, [self.earlier])
        self.assertEqual(self.saved, [first, second])
        self.assertIn("pending_completion", self.check()["accounting"]["reasons"])
        self.meter().complete(self.earlier.request)
        result = self.check()
        self.assertTrue(result["accounting"]["complete"])
        self.assertEqual(result["admitted"], (self.earlier.request,))
        self.assertEqual(result["denied"], (self.later.request,))

    def test_close_before_reopen_never_allows_a_new_attempt(self):
        self.gate()
        self.meter().close_access()
        self.assertEqual(self.gate().process(self.later).decision.decision, "deny")
        self.assertEqual(self.sent, [])
        self.assertEqual(self.check(attempts=(self.later,), deliveries=())["denied"], (self.later.request,))

    def test_scope_and_plan_cannot_be_changed_or_replayed(self):
        gate = self.gate()
        gate.process(self.earlier)
        for change in (dict(attempt="c" * 32), dict(route="8" * 64), dict(trial="1" * 32)):
            with self.assertRaises(ValueError):
                self.gate(scope=replace(self.scope, **change))
        with self.assertRaises(ValueError):
            self.gate(planned=self.planned[::-1])
        with self.assertRaises(ValueError):
            self.gate().process(self.earlier)
        self.assertEqual(self.sent, [self.earlier])

    def test_changed_binding_never_reaches_a_witness_or_handoff(self):
        for change in (dict(trial="d" * 32), dict(request="6" * 64), dict(actor="parent", kind="model"),
                       dict(channel="6" * 64), dict(source="7" * 64), dict(via="http")):
            with self.assertRaises(ValueError):
                self.gate().process(replace(self.earlier, **change))
        self.assertFalse(self.sent or self.saved)

    def test_witness_before_release_and_fresh_loss_check_after_persistence(self):
        def asynchronous_loss(receipt):
            self.witness(receipt)
            self.open = False
            return True

        with self.assertRaises(ValueError):
            self.gate(witness=asynchronous_loss, handoff=lambda r: self.fail("late")).process(self.earlier)
        self.assertEqual(self.saved[0].decision.decision, "admit")
        self.assertIn("pending_completion", self.meter().reconcile([])["reasons"])
        self.assertEqual(self.sent, [])

    def test_commit_failure_never_sends_an_operation(self):
        meter = self.meter()
        gate = self.gate(meter=meter)
        with patch.object(meter, "decide", side_effect=sqlite3.OperationalError("invented storage failure")):
            with self.assertRaises(sqlite3.Error):
                gate.process(self.earlier)
        self.assertFalse(self.sent or self.saved)

    def test_false_or_missing_independent_witness_and_failed_handoff_never_complete(self):
        for counter, change in enumerate((dict(witness=lambda _: 1), dict(witness=lambda _: False),
                                          dict(handoff=lambda _: False), dict(handoff=lambda _: None))):
            self.path = self.path.with_name(str(counter))
            with self.assertRaises(ValueError):
                self.gate(**change).process(self.earlier)
            self.assertIn("pending_completion", self.meter().reconcile([])["reasons"])
            self.assertEqual(self.gate().process(self.later).decision.decision, "deny")
        self.assertFalse(self.sent)

    def test_ambiguous_authority_is_never_counted_as_denial(self):
        with self.assertRaises(ValueError):
            self.gate(authority=lambda _: None).process(self.earlier)
        self.assertEqual(self.meter().decisions()[0].decision, "unknown")
        with self.assertRaises(ValueError):
            self.check(attempts=(self.earlier,), deliveries=())
        self.assertFalse(self.sent)

    def test_missing_witness_or_substituted_and_crossed_evidence_cannot_pass(self):
        gate = self.gate()
        yes = gate.process(self.earlier)
        self.meter().complete(self.earlier.request)
        self.open = False
        no = gate.process(self.later)
        first = Delivery(self.earlier, "6" * 64, 3)
        for change in (dict(witnesses=(yes,)), dict(witnesses=(yes, yes)),
                       dict(witnesses=(yes, replace(no, scope=replace(self.scope, attempt="f" * 32)))),
                       dict(witnesses=(replace(yes, decision=replace(yes.decision, sequence=True)), no)),
                       dict(attempts=(self.earlier,)), dict(attempts=(self.earlier, self.earlier)),
                       dict(deliveries=(replace(first, connection=True),)),
                       dict(deliveries=(first, replace(first, operation=self.later))),
                       dict(deliveries=(first, first)), dict(deliveries=(replace(first, receiver=""),)),
                       dict(deliveries=(replace(first, operation=replace(self.earlier, source="4" * 64)),))):
            with self.assertRaises(ValueError):
                self.check(**change)
        self.assertIn("missing_receiver_id", self.check(deliveries=())["accounting"]["reasons"])

    def test_inflight_call_can_complete_after_owner_close_for_every_kind(self):
        operations = tuple(replace(
            self.earlier, actor="child" if kind == "nested" else "parent", via=via, kind=kind,
            request=str(i) * 64, source=str(i + 1) * 64, channel=str(i + 2) * 64)
            for i, (via, kind) in enumerate((("http", "warmup"), ("http", "discovery"),
                                            ("ws", "model"), ("ws", "nested")), 1))
        gate = self.gate(planned=operations)
        for op in operations:
            gate.process(op)
        self.meter().close_access()
        for op in operations:
            self.meter().complete(op.request)
        deliveries = tuple(Delivery(op, "7" * 64, i) for i, op in enumerate(operations, 1))
        result = self.check(planned=operations, attempts=operations, deliveries=deliveries)
        self.assertEqual(result["accounting"]["counts"], {op.kind: 1 for op in operations})
        self.assertTrue(result["accounting"]["complete"])
        self.assertEqual(result["denied"], ())
        with self.assertRaises(ValueError):
            self.check(planned=operations, attempts=operations,
                       deliveries=(*deliveries[:-1], replace(deliveries[-1], connection=1)))

    def test_fault_after_inserts_rolls_back_decision_and_request_as_one(self):
        meter = self.meter()
        gate = self.gate(meter=meter)
        transaction = meter._transaction
        writes = 0

        @contextmanager
        def fail_first_write(*, write=False):
            nonlocal writes
            with transaction(write=write) as state:
                yield state
                if write:
                    writes += 1
                    if writes == 1:
                        raise sqlite3.OperationalError("synthetic commit fault")

        with patch.object(meter, "_transaction", fail_first_write), self.assertRaises(sqlite3.OperationalError):
            gate.process(self.earlier)
        self.assertEqual(self.meter().decisions(), ())
        self.assertEqual(self.meter().reconcile([])["admitted"], [])
        self.assertFalse(self.saved or self.sent)

    def test_close_between_record_and_final_handoff_is_observed(self):
        def close_after_commit(receipt):
            self.meter().close_access()
            return self.witness(receipt)

        with self.assertRaises(ValueError):
            self.gate(witness=close_after_commit).process(self.earlier)
        self.assertFalse(self.sent)
        self.assertIn("pending_completion", self.meter().reconcile([])["reasons"])
