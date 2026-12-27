"""Discriminating controls for the private memory experiment. No live clients."""
import unittest
from collections import Counter
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from itertools import permutations

from .pilot import Candidate, Evidence, enroll, orders, view


NOW = datetime(2026, 12, 25, 16, tzinfo=UTC)
BEFORE = NOW - timedelta(seconds=1)
# The checkout and memory must predate the archived request, not just the start.
FROZEN = BEFORE - timedelta(minutes=1)
GOOD = Candidate(1, "incident-a", NOW, BEFORE, FROZEN, FROZEN,
                 "a" * 64, "b" * 40, "c" * 64, "d" * 64)
CORRECTION = Evidence("r1", "v2", BEFORE, "correction", "Use the new tool")


class Selection(unittest.TestCase):
    def test_deduplicates_after_screening_in_draw_order_and_keeps_reserve(self):
        series = [
            replace(GOOD, draw=5, family="incident-c"),
            replace(GOOD, draw=2),
            replace(GOOD, corpus_at=NOW),
            replace(GOOD, draw=3),
            replace(GOOD, draw=4, family="incident-b"),
        ]
        result = enroll(series, target=2)
        self.assertEqual([x.draw for x in result.selected], [2, 4])
        self.assertEqual(result.excluded, {1: "future", 3: "related"})
        self.assertEqual(result.reserve, (5,))

    def test_prevents_silent_substitution_or_incomplete_replay(self):
        result = enroll([replace(GOOD, excluded="development"),
                         replace(GOOD, draw=2, rubric_digest="")])
        self.assertEqual(result.excluded, {1: "development", 2: "incomplete"})
        self.assertEqual(result.selected, ())
        for entry in (replace(GOOD, request_at=NOW), replace(GOOD, checkout_at=NOW),
                      replace(GOOD, corpus_at=NOW + timedelta(days=1))):
            self.assertEqual(enroll([entry]).excluded, {1: "future"})
        with self.assertRaises(ValueError):
            enroll([GOOD, GOOD])
        with self.assertRaises(ValueError):
            enroll([replace(GOOD, at=NOW.replace(tzinfo=None))])
        with self.assertRaises(ValueError):
            orders([GOOD], "claude", "seed")

    def test_enrollment_rejects_evidence_at_or_after_the_archived_request(self):
        earlier = NOW - timedelta(minutes=1)
        for item in [replace(GOOD, request_at=earlier, checkout_at=earlier, corpus_at=BEFORE),
                     replace(GOOD, request_at=earlier, checkout_at=BEFORE, corpus_at=earlier)]:
            with self.subTest(item=item):
                self.assertEqual(enroll([item]).excluded, {1: "future"})

    def test_random_order_is_balanced_and_independent_of_input_order(self):
        families = [replace(GOOD, draw=n, family=f"incident-{n}") for n in range(1, 25)]
        for client, arms, repeats in [("claude", "AEB", 4), ("codex", "AE", 12)]:
            assignment = orders(families, client, "frozen")
            self.assertEqual(assignment, orders(families[::-1], client, "frozen"))
            self.assertEqual(Counter(assignment.values()),
                             {"".join(k): repeats for k in permutations(arms)})
            self.assertNotEqual(assignment, orders(families, client, "another"))
        with self.assertRaises(ValueError):
            orders([GOOD] * 24, "codex", "seed")


class FrozenTools(unittest.TestCase):
    def test_changed_fact_old_revision_and_future_answer_are_inaccessible(self):
        old = replace(CORRECTION, revision="v1", body="Old rule")
        planted = replace(CORRECTION, key="future", body="Answer", as_of=NOW)
        with self.assertRaises(ValueError):
            view("E", NOW, [CORRECTION, planted])
        with self.assertRaises(ValueError):
            view("E", NOW, [old, CORRECTION])
        tool = view("E", NOW, [CORRECTION])
        self.assertEqual(tool.open("r1", "v2"), "Use the new tool")
        for key, rev in [("r1", "v1"), ("future", "v2")]:
            with self.assertRaises(KeyError):
                tool.open(key, rev)

    def test_control_is_empty_and_trial_writes_cannot_reach_another_arm(self):
        first = view("A", NOW, [CORRECTION])
        other = view("E", NOW, [CORRECTION])
        with self.assertRaises(KeyError):
            first.open("r1", "v2")
        first.write("file", "my patch")
        self.assertEqual(first.files, {"file": "my patch"})
        self.assertEqual(other.files, {})
        self.assertEqual(other.open("r1", "v2"), CORRECTION.body)
        self.assertEqual(CORRECTION.body, "Use the new tool")

    def test_direct_and_irrelevant_cues_have_no_extra_search_access(self):
        distractor = replace(CORRECTION, key="past", source="past_work", body="Old handoff")
        for arm, cue in [("G", CORRECTION), ("I", distractor)]:
            env = view(arm, NOW, [CORRECTION, distractor], cue=cue)
            self.assertEqual(env.cue, cue.body)
            with self.assertRaises(KeyError):
                env.open(cue.key, cue.revision)
        with self.assertRaises(ValueError):
            view("A", NOW, [CORRECTION], cue=CORRECTION)
        with self.assertRaises(ValueError):
            view("G", NOW, [CORRECTION], cue=replace(CORRECTION, body="later answer"))
