"""Check the per-operation evidence together with the unmodified connection inspector."""

from copy import deepcopy
from dataclasses import replace
import hashlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from agent.paired_admission import Admission, Delivery, Scope
from agent.paired_cutoff_evidence import Evidence, review_cutoff
from agent.paired_meter import DecisionMeter, Operation


class CutoffEvidenceTest(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.key = "a" * 32
        self.make_trial()

    def make_trial(self, *, denials=6, attempt=None, offset=0):
        key = self.key
        route = dict(trial_id=key, client="codex", arm="stock", model="fixture", effort="high",
                     plan_digest="1"*64, sandbox_digest="2"*64, image_digest="3"*64)
        digest = hashlib.sha256(json.dumps(route, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
        scope = Scope(key, attempt or "b" * 32, digest)
        plan = dict(trial=key, cause="controller", provider="4"*64, revision="5"*64, receipt="6"*64,
                    resource="7"*64, observer="8"*64, expires=[500, 501])
        for field in ("provider", "resource", "receipt"):
            plan[field] = hashlib.sha256((key+field).encode()).hexdigest()
        target = dict(trial=key, cause=plan["cause"], owned=[plan["resource"]], prior=[],
                      original=dict(resource=plan["resource"], observer=plan["observer"]))
        self.binding = {key: dict(target=target, plan=plan, route=route)}
        ops = tuple(Operation(key, format(i+offset, "064x"), "child", "ws", "nested", "9"*64, "a"*64)
                    for i in range(1, 2+denials))
        meter = DecisionMeter(self.root / f"meter-{key}-{denials}", key)
        witness, events, sent = [], [], []
        gate = Admission(meter, scope, ops, authority=lambda op: op == ops[0],
                         witness=lambda r: witness.append(r) is None, handoff=lambda r: sent.append(r) is None)
        authority = []
        for i, op in enumerate(ops):
            if i == 1:
                events.append(dict(event="loss", scope=scope, interval=(7, 9)))
                meter.close_access()
            t = 1 + 10*i
            row = dict(scope=scope, operation=op, connection=17)
            events.append(dict(row, event="attempt", interval=(t, t+1)))
            receipt = gate.process(op)
            events.append(dict(row, event="refusal" if i else "handoff", receipt=receipt, interval=(t+2, t+3)))
            authority.append(dict(request=op.request, decision=receipt.decision.decision))
        self.assertEqual([r.decision.operation for r in sent], [ops[0]])
        # Completion of a message handed off before loss remains legitimate.
        meter.complete(ops[0].request)
        deliveries = (Delivery(ops[0], "f"*64, 31),)
        self.proof = Evidence(scope=scope, planned=ops, meter=meter, trace=tuple(events),
                              witnesses=tuple(witness), deliveries=deliveries)
        self.capture = {key: dict(route=deepcopy(route), installed=deepcopy(plan), channels=[{} for _ in range(4)],
                                  log=dict(trial=key, authority=authority),
                                  final=[dict(trial=key, request=ops[0].request)])}
        self.report = dict(trial=key, cause="controller", evidence_complete=True, cutoff_witness=True,
                           receiver_ids=[ops[0].request], independent=2, positive_before=1, denied_after=6,
                           late_ack=0, idle_streams=4, latest_end_after_cut=[13, 15], usage=None, scoreable=False)
        self.inspector = SimpleNamespace(conflicts=lambda rows: set(),
                                         inspect_connections=lambda *args: deepcopy(self.report))

    def check(self, **change):
        return review_cutoff(self.binding, self.capture, inspector=self.inspector,
                             evidence={self.key: replace(self.proof, **change)})[self.key]

    def test_same_inbound_connection_and_separate_receiver_preserve_denials(self):
        result = self.check()
        self.assertEqual(result["denied_after"], 6)
        self.assertEqual(result["receiver_ids"], [self.proof.planned[0].request])
        self.assertEqual(result["latest_end_after_cut"], [13, 15])
        self.assertIs(result["launch"], False)
        self.assertIs(result["scoreable"], False)
        self.assertIsNone(result["usage"])

    def test_six_reported_but_only_five_real_refusals(self):
        self.make_trial(denials=5)
        with self.assertRaises(ValueError):
            self.check()

    def test_missing_independent_record_or_denied_delivery(self):
        p = self.proof
        for change in (dict(witnesses=p.witnesses[:-1]), dict(witnesses=(*p.witnesses[:-1], p.witnesses[0])),
                       dict(deliveries=()), dict(deliveries=(*p.deliveries, Delivery(p.planned[1], "f"*64, 31))),
                       dict(trace=p.trace[:-1]), dict(trace=p.trace[1:]),
                       dict(trace=p.trace[:2]+p.trace[3:]), dict(trace=p.trace+(p.trace[-1],))):
            with self.subTest(keys=tuple(change)), self.assertRaises(ValueError):
                self.check(**change)

    def test_changed_identity_connection_event_or_receipt(self):
        t, p = self.proof.trace, self.proof
        other = replace(p.scope, attempt="c"*32)
        changes = ((0, dict(scope=other)), (1, dict(connection=True)), (3, dict(connection=18)),
                   (4, dict(receipt=p.witnesses[-1])), (4, dict(event="handoff")),
                   (2, dict(event="refusal")), (2, dict(operation=p.planned[0])),
                   (4, dict(operation=replace(t[4]["operation"], source="d"*64))),
                   (4, dict(receipt=replace(t[4]["receipt"], scope=other))))
        for index, values in changes:
            with self.subTest(index=index, keys=tuple(values)), self.assertRaises(ValueError):
                self.check(trace=(*t[:index], t[index] | values, *t[index+1:]))
        # A new operation cannot claim the same open stream with a different connection.
        with self.assertRaises(ValueError):
            self.check(trace=tuple(row | dict(connection=99) if i in (3, 4) else row for i, row in enumerate(t)))

    def test_boundaries_and_reordering_do_not_establish_cutoff(self):
        rows = self.proof.trace
        for index, interval in ((0, (True, 2)), (1, (2, 7)), (2, (9, 8)), (2, (-2, 3)),
                                (3, (9, 10)), (3, (8, 12)), (4, (10, 11)), (1, (0, 1))):
            with self.subTest(index=index, interval=interval), self.assertRaises(ValueError):
                self.check(trace=(*rows[:index], rows[index] | dict(interval=interval), *rows[index+1:]))
        with self.assertRaises(ValueError):
            self.check(trace=(rows[0], rows[2], rows[1], *rows[3:]))

    def test_crossed_route_decision_or_attempt(self):
        p = self.proof
        with self.assertRaises(ValueError):
            self.check(scope=replace(p.scope, attempt="d"*32))
        with patch.dict(self.capture[self.key]["route"], model="other"), \
             patch.dict(self.binding[self.key]["route"], model="other"), self.assertRaises(ValueError):
            self.check()
        authority = self.capture[self.key]["log"]["authority"]
        for changed in (authority[:-1], [*authority[:-1], authority[-1] | dict(request="d"*64)],
                        [*authority[:-1], authority[-1] | dict(decision="admit")]):
            with patch.dict(self.capture[self.key]["log"], authority=changed), self.assertRaises(ValueError):
                self.check()

    def test_original_inspector_and_all_raw_inputs_are_required(self):
        p = {self.key: self.proof}
        for change in ({"late_ack": 1}, {"independent": 1}, {"cutoff_witness": False}, {"scoreable": True}):
            with patch.dict(self.report, change), self.assertRaises(ValueError):
                self.check()
        for evidence in ({}, None, p | {"d"*32: self.proof}):
            with self.assertRaises(ValueError):
                review_cutoff(self.binding, self.capture, inspector=self.inspector, evidence=evidence)

    def test_overlapping_steps_of_one_operation_do_not_imply_a_loss_race(self):
        rows = self.proof.trace
        for interval in ((1, 4), (2, 4)):
            result = self.check(trace=(rows[0], rows[1] | dict(interval=interval), *rows[2:]))
            self.assertEqual(result["denied_after"], 6)

    def test_loss_during_persistence_and_incomplete_handoff_never_qualify(self):
        rows = self.proof.trace
        interrupted = (*rows[:2], rows[3] | dict(interval=(5, 6)), rows[2], *rows[4:])
        for trace in (interrupted, rows[:1]+rows[2:], rows[:2]+rows[3:], rows[:-2]+rows[-1:]):
            with self.assertRaises(ValueError):
                self.check(trace=trace)

    def test_independent_trial_ids_cannot_hide_reused_attempt_or_operation(self):
        originals = self.binding, self.capture, {self.key: self.proof}
        reports = {self.key: self.report}
        for suffix, attempt, offset, valid in (("c", "d", 100, True), ("e", "b", 100, False),
                                                ("f", "d", 0, False)):
            self.key = suffix * 32
            self.make_trial(attempt=attempt*32, offset=offset)
            reports[self.key] = self.report
            self.inspector.inspect_connections = lambda target, *_: deepcopy(reports[target["trial"]])

            def both():
                return review_cutoff(originals[0] | self.binding, originals[1] | self.capture,
                                     inspector=self.inspector, evidence=originals[2] | {self.key: self.proof})

            if valid:
                self.assertEqual(len(both()), 2)
            else:
                with self.assertRaises(ValueError):
                    both()
