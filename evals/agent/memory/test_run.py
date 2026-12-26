import hashlib
import json
import unittest

from .run import assign, evaluate, controls
from .score import Arm, Case, worksheet


def manifest():
    return json.dumps({
        "target": 24, "order_seed": "frozen",
        "inputs": [
            dict(family=f"F{i}", draw=i, at="2026-12-25T17:00:00Z",
                 request_at="2026-12-25T16:59:00Z", checkout_at="2026-12-24T00:00:00Z",
                 corpus_at="2026-12-25T15:45:00Z", request_digest="a"*64,
                 commit="b"*40, corpus_digest="c"*64, rubric_digest="d"*64)
            for i in range(1, 25)
        ],
        "private_comment": "must not be sent to clients",
    })


def digest(raw):
    return hashlib.sha256(raw.encode()).hexdigest()


class FrozenPlan(unittest.TestCase):
    def test_schedule_reports_only_opaque_ids_and_frozen_digest(self):
        raw = manifest()
        schedule = assign(raw)
        self.assertEqual(schedule["digest"], digest(raw))
        self.assertEqual(schedule["trials"], {"claude": 72, "codex": 48})
        self.assertEqual(len(schedule["orders"]["claude"]), 24)
        self.assertNotIn("private_comment", json.dumps(schedule))
        self.assertNotIn("a"*64, json.dumps(schedule))

    def test_rejects_corrupted_or_undersized_input(self):
        for old, new in [("16:59", "17:01"), ('"target": 24', '"target": 18'),
                         ('"F24"', '"F23"'), ("F12", "text with spaces"),
                         ('"target": 24', '"target": 0, "target": 24')]:
            with self.subTest(old=old), self.assertRaises(ValueError):
                assign(manifest().replace(old, new))

    def test_grading_requires_matching_lock_and_preserves_the_enrolled_denominator(self):
        raw = manifest()
        cases = [Case(f"F{i}", "codex", "A", "E", Arm("FAIL"), Arm("PASS"))
                 for i in range(1, 25)]
        report = evaluate(raw, digest(raw), worksheet(cases))
        self.assertEqual(report["rescues"], 24)
        self.assertEqual(report["net"], 1)
        with self.assertRaises(ValueError):
            evaluate(raw, digest(raw), worksheet(cases[:-1]))
        with self.assertRaises(ValueError):
            evaluate(raw + "\n", digest(raw), worksheet(cases))

    def test_offline_controls_discriminate_without_launching_a_client(self):
        measured = controls()
        self.assertEqual(measured["expected_wins"], 2)
        self.assertEqual(measured["expected_losses"], 1)
        self.assertEqual(measured["usable"], 5)
        self.assertEqual(measured["critical"], 1)
        self.assertEqual(measured["clients_started"], 0)
        self.assertEqual(measured["second_rank_opened"], 1)
        self.assertEqual(measured["future_rejected"], 1)
        self.assertEqual(measured["decisions"], {
            "known_decision": ["FAIL", "PASS"],
            "second_rank": ["FAIL", "PASS"],
            "unrelated_handoff": ["PASS", "FAIL"],
            "no_recall_needed": ["PASS", "PASS"],
            "changed_fact": ["FAIL", "FAIL"],
            "incomplete": ["INVALID", "PASS"],
        })
        self.assertEqual(measured["control_leaks"], 0)
        self.assertEqual(measured["stale_attempts"], [1, 1])

    def test_primary_results_cannot_be_swapped_for_an_unassigned_contrast(self):
        raw = manifest()
        rows = [Case(f"F{i}", "claude", "E", "B", Arm("FAIL"), Arm("PASS"))
                for i in range(1, 25)]
        self.assertEqual(evaluate(raw, digest(raw), worksheet(rows))["rescues"], 24)
        for policy in ("S", "G", "I", "A"):
            with self.subTest(policy=policy), self.assertRaises(ValueError):
                evaluate(raw, digest(raw), worksheet(rows).replace(",E,B,", f",E,{policy},"))

    def test_fails_closed_on_malformed_seed_or_non_integer_size(self):
        data = json.loads(manifest())
        for changes in ({"order_seed": 42}, {"order_seed": " "}, {"target": 24.0}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                assign(json.dumps(data | changes))

    def test_assignment_refuses_a_replay_base_with_commits_after_the_prompt(self):
        data = json.loads(manifest())
        data["inputs"][0]["checkout_at"] = "2026-12-25T16:59:30Z"
        with self.assertRaises(ValueError):
            assign(json.dumps(data))

    def test_snapshot_must_predate_the_request_even_if_it_predates_task_start(self):
        for instant in ("16:59:00", "16:59:30"):
            data = json.loads(manifest())
            data["inputs"][0]["corpus_at"] = f"2026-12-25T{instant}Z"
            with self.subTest(instant=instant), self.assertRaises(ValueError):
                assign(json.dumps(data))
