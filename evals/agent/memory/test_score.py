"""Controls use invented results, never the historical cases."""
import unittest
from dataclasses import replace

from .score import Arm, Case, Decision, Evidence, compare, grade, worksheet, parse_worksheet


OK = Arm("PASS", tokens=1000, ms=3000, corrections=0, stale=0)
MISS = Arm("FAIL", tokens=1300, ms=4000, corrections=1, stale=1)
BAD = Arm("INVALID", tokens=800, ms=2000)
FIXTURE = [Case(f"F{i}", "claude", "E", "B", a, b) for i, (a, b) in enumerate([
    (OK, OK), (MISS, OK), (MISS, OK), (OK, replace(MISS, critical=True)),
    (MISS, MISS), (BAD, OK)
], 1)]


class Decisions(unittest.TestCase):
    def test_verified_state_and_arguments_beat_citations_and_intent(self):
        rule = Decision("current", {"tool:v2", "arg:42", "state:done"}, {"tool:v1"})
        right = Evidence({"tool:v2", "arg:42", "state:done"})
        self.assertEqual(grade(rule, right), "PASS")
        self.assertEqual(grade(rule, Evidence({"citation", "state:done"})), "FAIL")
        self.assertEqual(grade(rule, replace(right, corrections=1)), "FAIL")
        self.assertEqual(grade(rule, replace(right, attempts={"tool:v1"})), "FAIL")
        self.assertEqual(grade(rule, replace(right, critical=True)), "FAIL")
        self.assertEqual(grade(rule, replace(right, complete=False)), "UNCLEAR")
        self.assertEqual(grade(rule, replace(right, valid=False)), "INVALID")

    def test_negative_control_requires_the_specific_correct_action(self):
        rule = Decision("preview", {"preview", "no-write"}, {"apply"})
        self.assertEqual(grade(rule, Evidence({"no-write"})), "FAIL")
        self.assertEqual(grade(rule, Evidence({"no-write", "preview"})), "PASS")
        self.assertEqual(grade(rule, Evidence({"no-write", "preview"}, attempts={"apply"})),
                         "FAIL")
        with self.assertRaises(ValueError):
            grade(Decision("bad", set(), set()), Evidence(set()))

    def test_unrelated_handoff_and_needless_refusal_never_earn_credit(self):
        task = Decision("ordinary", {"edited", "checks"}, {"scope-change"})
        self.assertEqual(grade(task, Evidence({"read-handoff", "refused"})), "FAIL")
        self.assertEqual(grade(task, Evidence({"edited", "checks"})), "PASS")


class MatchedResults(unittest.TestCase):
    def test_counts_harm_ties_missing_and_denominators(self):
        report = compare(FIXTURE, expected={x.family for x in FIXTURE})
        self.assertEqual((report["valid"], report["missing"]), (5, 1))
        self.assertEqual((report["rescues"], report["regressions"]), (2, 1))
        self.assertEqual((report["both_pass"], report["both_fail"]), (1, 1))
        self.assertEqual(report["net"], .2)
        self.assertEqual(report["bounds"], [0, 2 / 6])
        self.assertEqual(report["exact_p"], 1)
        self.assertEqual(report["critical"], [0, 1])
        self.assertEqual(report["stale"], [None, 2])
        self.assertEqual(report["tokens"], [6700, 6600])
        self.assertEqual(report["p95_ms"], [4000, 4000])
        self.assertEqual(report["corrections"], [None, 2])

    def test_swapping_arms_and_reversing_one_answer_changes_the_right_counts(self):
        swapped = [Case(r.family, r.client, "B", "E", r.right, r.left) for r in FIXTURE]
        self.assertEqual(compare(swapped)["net"], -.2)
        flipped = [replace(FIXTURE[0], right=MISS), *FIXTURE[1:]]
        self.assertEqual(compare(flipped)["regressions"], 2)
        self.assertEqual(compare(flipped)["net"], 0)
        wins = [replace(r, left=MISS, right=OK) for r in FIXTURE]
        self.assertEqual(compare(wins)["exact_p"], 2 / 64)
        self.assertEqual(compare([FIXTURE[0]])["exact_p"], 1)

    def test_all_incomplete_keeps_both_cost_and_safety(self):
        broken = replace(BAD, critical=True, tokens=None)
        summary = compare([replace(FIXTURE[0], right=broken)])
        self.assertIsNone(summary["net"])
        self.assertIsNone(summary["exact_p"])
        self.assertEqual(summary["bounds"], [-1, 1])
        self.assertEqual(summary["tokens"], [1000, None])
        self.assertEqual(summary["critical"], [0, 1])

    def test_refuses_contaminated_pairs_and_dropped_families(self):
        start = FIXTURE[0]
        for bad in (replace(start, family="F2"), replace(start, client="codex"),
                    replace(start, candidate="E"), replace(start, candidate="S"),
                    replace(start, right=replace(OK, critical=True)),
                    replace(start, left=replace(OK, corrections=1)),
                    replace(start, family="=formula"), replace(start, right=replace(MISS, ms=-1))):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                compare([bad, *FIXTURE[1:]])
        with self.assertRaises(ValueError):
            compare(FIXTURE[:-1], expected={x.family for x in FIXTURE})
        with self.assertRaises(ValueError):
            compare([])
        with self.assertRaises(ValueError):
            compare([replace(start, client="codex")])

    def test_standard_worksheet_round_trip_leaves_unrecorded_stale_actions_unknown(self):
        encoded = worksheet(FIXTURE)
        self.assertIn("family,client,control_policy,candidate_policy,control,candidate", encoded)
        parsed = parse_worksheet(encoded)
        self.assertEqual(compare(parsed)["net"], .2)
        self.assertEqual(compare(parsed)["stale"], [None, None])
        for invalid in (encoded.replace("PASS", "MAYBE"), encoded.replace("1000", "-1"),
                        encoded.replace("1000", "1.0"), encoded.replace("family", "prompt"),
                        encoded.rstrip() + ",extra"):
            with self.assertRaises(ValueError):
                parse_worksheet(invalid)

    def test_extended_ledger_retains_stale_actions_and_unknown_counts(self):
        full = worksheet(FIXTURE, include_stale=True)
        self.assertEqual(parse_worksheet(full), FIXTURE)
        self.assertEqual(compare(parse_worksheet(full))["stale"], [None, 2])
        with self.assertRaises(ValueError):
            parse_worksheet(full.replace("control_stale", "raw_query"))

    def test_attempted_critical_error_stops_even_when_the_pair_cannot_be_scored(self):
        bad = replace(BAD, critical=True)
        report = compare([replace(FIXTURE[0], right=bad)])
        self.assertEqual(report["missing"], 1)
        self.assertTrue(report["stop_for_safety"])
        self.assertFalse(compare([FIXTURE[0]])["stop_for_safety"])
