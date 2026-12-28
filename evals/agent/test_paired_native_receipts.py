"""Owner receipts through the real command with a fixed, already closed ledger."""

from collections import Counter
from dataclasses import replace
import unittest
from unittest.mock import patch

from agent import paired_admission as admission
from agent import paired_native_receipts as receipt
from agent import test_paired_native_command as native
from agent.paired_meter import Decision, Operation


class Recorded:
    """Substitute just the meter storage. No file, child, network or live owner."""

    def __init__(self, route, decisions):
        self.trial = route.scope.trial
        self.digest = admission._plan(route.scope, route.planned)[1]
        self.rows = decisions
        self.closed = True

    def require_binding(self, trial, digest):
        if (trial, digest) != (self.trial, self.digest):
            raise ValueError("crossed ledger")

    def decisions(self):
        if not self.closed:
            raise ValueError("unclosed ledger")
        return self.rows

    def reconcile(self, received):
        admitted = [r.operation for r in self.decisions() if r.decision == "admit"]
        ids = [r.request for r in admitted]
        reasons = []
        if set(ids) - set(received):
            reasons.append("missing_receiver_id")
        if set(received) - set(ids):
            reasons.append("unknown_receiver_id")
        return dict(admitted=ids, counts=dict(Counter(r.kind for r in admitted)),
                    reasons=reasons, complete=not reasons)


class NativeReceiptTests(unittest.TestCase):
    def setUp(self):
        client = self.client = native.CommandTests()
        self.addCleanup(client.doCleanups)
        client.setUp()
        self.config = client.inputs("codex", "stock")
        self.controls, self.intervention = client.intervention(self.config)
        self.saved = native.streams.RetainedTests.records(client)
        evidence = self.saved["evidence"]
        evidence.pop("treatment")
        self.ids = tuple(evidence.pop("accounting")["admitted"])
        evidence.pop("received")
        scope = admission.Scope("a" * 32, "b" * 32, "c" * 64)
        kinds = ("warmup", "discovery", "model", "nested")
        ops = tuple(Operation(scope.trial, k, "child" if kind == "nested" else "parent",
                              "ws" if i > 1 else "http", kind, f"{i:064x}", "e" * 64)
                    for i, (k, kind) in enumerate(zip(self.ids, kinds)))
        self.route = receipt.Route(client.key, scope, "sandbox-a", "8" * 64, "9" * 64, ops)
        rows = tuple(Decision(op, i + 1, "admit") for i, op in enumerate(ops))
        witnesses = tuple(admission.Receipt(scope, row) for row in rows)
        deliveries = tuple(admission.Delivery(op, self.route.receiver, 10 + i) for i, op in enumerate(ops))
        attempts = tuple(receipt.Attempt(op, i + 1, i + 20, f"{i+90:064x}") for i, op in enumerate(ops))
        self.meter = Recorded(self.route, rows)
        self.saved = receipt.Export(self.route, native.capture.Retained(**self.saved),
                                    self.meter, attempts, witnesses, deliveries)
        outcomes = tuple(receipt.Outcome(a, r, 11 + i, 12 + i, 50, "completed", "echo")
                         for i, (a, r) in enumerate(zip(attempts, witnesses)))
        self.proof = receipt.Closed(self.route, client.exit, outcomes, self.ids)
        self.actual = client.exit

    def exercise(self):
        c, cfg = self.client, self.config
        inputs = c.args.copy()
        del inputs["execute"], inputs["collect"]

        # Command starts at 10. Independent owner receipts at 11–15 precede the export at 25.
        started = False
        inputs["clock_ns"] = lambda: c.clock() if started else 10

        def complete(command, confirm):
            nonlocal started
            started = True
            self.assertEqual(command.blind_id, c.key)
            self.assertIs(confirm(), True)
            return self.actual

        with patch.object(admission, "DecisionMeter", Recorded):
            return receipt.run_verified(
                c.stage.plan, c.key, **inputs, execute=complete, route=self.route,
                runtime_digest=cfg["runtime_digest"], controls=self.controls["controls"],
                controls_digest=self.controls["digest"], intervention=lambda _: self.intervention,
                inspect=lambda *_: (cfg["runtime"], cfg["worker"], cfg["editor"]),
                export=lambda _: self.saved, verify=lambda _: self.proof)

    def test_matched_receipts_reach_command(self):
        row = self.exercise()
        self.assertEqual(row["observation"]["status"], "completed")
        self.assertEqual(row["patch"], b"fixture")
        self.assertEqual(row["observation"]["admittedIds"], list(self.ids))

    def test_lost_reply_retains_delivery_without_candidate(self):
        first, *rest = self.proof.outcomes
        self.proof = replace(self.proof, outcomes=(replace(first, actor_reply=None), *rest))
        result = self.exercise()
        self.assertIsNone(result["handoff"])
        self.assertEqual(result["observation"]["admittedIds"], list(self.ids))
        self.assertEqual(result["observation"]["observedIds"], list(self.ids))

    def test_authority_before_client_start_is_stale(self):
        first, *rest = self.proof.outcomes
        self.proof = replace(self.proof, outcomes=(replace(first, checked_ns=9), *rest))
        self.assertIsNone(self.exercise()["handoff"])

    def assert_held(self):
        result = self.exercise()
        self.assertIsNone(result["handoff"])
        self.assertIsNone(result["patch"])
        self.assertNotEqual(result["observation"]["status"], "completed")
        return result["observation"]

    def changed_outcome(self, **change):
        first, *rest = self.proof.outcomes
        self.proof = replace(self.proof, outcomes=(replace(first, **change), *rest))

    def test_expiry_at_final_handoff(self):
        self.changed_outcome(expires_ns=12)
        self.assertEqual(self.assert_held()["admittedIds"], list(self.ids))

    def test_unknown_owner_response(self):
        self.changed_outcome(owner_reply=None)
        self.assertEqual(self.assert_held()["observedIds"], list(self.ids))

    def test_actor_denial_cannot_complete_admission(self):
        self.changed_outcome(actor_reply="decision_denied", owner_reply="refused")
        self.assert_held()

    def test_replaced_owner(self):
        self.proof = replace(self.proof, route=replace(self.route, owner="4" * 64))
        self.assert_held()

    def test_different_attempt_same_trial(self):
        scope = replace(self.route.scope, attempt="7" * 32)
        self.proof = replace(self.proof, route=replace(self.route, scope=scope))
        self.assert_held()

    def test_recipient_replaced(self):
        first, *rest = self.saved.deliveries
        self.saved = replace(self.saved, deliveries=(replace(first, receiver="6" * 64), *rest))
        self.assert_held()

    def test_crossed_inbound_connection(self):
        first = self.saved.attempts[0]
        self.changed_outcome(attempt=replace(first, connection=first.connection + 1))
        self.assert_held()

    def test_different_origin(self):
        first = self.saved.attempts[0]
        self.changed_outcome(attempt=replace(first, operation=replace(first.operation, source="1" * 64)))
        self.assert_held()

    def test_unmatched_payload(self):
        self.changed_outcome(attempt=replace(self.saved.attempts[0], payload_sha256="3" * 64))
        self.assert_held()

    def test_seen_reply_without_native_exit(self):
        self.actual = None
        self.assertEqual(self.assert_held()["admittedIds"], list(self.ids))

    def test_unverified_native_process(self):
        self.proof = replace(self.proof, exit=replace(self.client.exit, client="other"))
        self.assert_held()

    def test_replaced_owner_export(self):
        self.proof = replace(self.proof, exit=replace(self.client.exit,
                             retrieval=replace(self.client.exit.retrieval, archive_sha256="1" * 64)))
        self.assert_held()

    def test_open_decisions(self):
        self.meter.closed = False
        self.assert_held()

    def test_unknown_terminal_receipt(self):
        self.proof = None
        row = self.assert_held()
        self.assertEqual(row["admittedIds"], list(self.ids))
        self.assertEqual(row["observedIds"], list(self.ids))

    def test_missing_witness_not_just_a_count_gap(self):
        self.saved = replace(self.saved, witnesses=self.saved.witnesses[1:])
        self.assert_held()

    def test_incomplete_handoff_not_just_a_count_gap(self):
        self.saved = replace(self.saved, deliveries=self.saved.deliveries[1:])
        self.assert_held()

    def test_legacy_totals_cannot_override_export(self):
        self.saved.retained.evidence.update(received=list(self.ids))
        self.assert_held()

    def test_fewer_usage_ids_only(self):
        self.proof = replace(self.proof, usage_ids=self.ids[1:])
        result = self.exercise()
        self.assertEqual(result["patch"], b"fixture")
        row = result["observation"]
        self.assertFalse(row["accountingComplete"])
        self.assertEqual(row["accountingReasons"], ["missing_receiver_id"])

    def test_more_usage_ids_only(self):
        self.proof = replace(self.proof, usage_ids=(*self.ids, "4" * 64))
        result = self.exercise()
        self.assertEqual(result["patch"], b"fixture")
        self.assertEqual(result["observation"]["accountingReasons"], ["unknown_receiver_id"])

    def test_crossed_usage_ids(self):
        self.proof = replace(self.proof, usage_ids=(*self.ids[1:], "4" * 64))
        self.assert_held()

    def test_receipt_order_is_independent_of_usage_totals(self):
        self.saved = replace(self.saved, witnesses=tuple(reversed(self.saved.witnesses)))
        self.assert_held()

    def test_unknown_authority_falls_before_invocation(self):
        self.route = replace(self.route, owner=self.route.receiver)
        with self.assertRaises(ValueError):
            self.exercise()
        self.assertFalse(self.client.calls)

    def test_reusing_inbound_connection_for_other_source(self):
        first, second, *rest = self.saved.attempts
        swapped = replace(second, connection=first.connection)
        self.saved = replace(self.saved, attempts=(first, swapped, *rest))
        one, two, *tail = self.proof.outcomes
        self.proof = replace(self.proof, outcomes=(one, replace(two, attempt=swapped), *tail))
        self.assert_held()

    def test_previously_used_closed_decisions_for_another_attempt(self):
        self.meter.digest = "f" * 64
        self.assertEqual(self.assert_held()["admittedIds"], [])
