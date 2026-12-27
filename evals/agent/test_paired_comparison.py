"""Synthetic contracts for the disabled three-client comparison proposal."""

from collections import Counter, defaultdict
from copy import deepcopy
import hashlib
from itertools import product
import json
from pathlib import Path
import unittest
from unittest.mock import patch

from agent import paired_client
from agent import paired_controller


TASKS = ("F1", "F2", "F3", "F4", "F6", "F8")
ARMS = ("stock", "minsky")
CONFIG_FIELDS = ("provider", "runtime", "modelCandidate", "effort")
RUNTIMES = {"claude": "claude", "codex": "codex", "gemini": "agy"}


def configuration(row):
    return tuple(row[field] for field in CONFIG_FIELDS)


def coverage(schedule):
    return Counter((row["task"], configuration(row), row["arm"]) for row in schedule)


def canonical_digest(value):
    encoded = json.dumps(value, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def gemini_configuration(rows):
    return next(row for row in rows if row["provider"] == "gemini")


class ComparisonPlanTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # The existing launcher guard tests are independent of the proposal module.
        from agent import paired_comparison

        cls.comparison = paired_comparison

    def verify(self, proposal, digest):
        self.comparison.verify_plan(proposal, digest, original_profiles=self.comparison.example_originals())

    def test_originals_must_be_an_independent_exact_set(self):
        for bad in ('incomplete', 'gemini', 'repeated', 'wrong effort', 'additional field'):
            with self.subTest(bad=bad):
                args = self.comparison.example_inputs()
                originals = args['original_profiles']
                if bad == 'incomplete':
                    originals.pop()
                elif bad == 'gemini':
                    originals[0] = gemini_configuration(args['participants'])
                elif bad == 'repeated':
                    originals[1] = originals[0]
                elif bad == 'wrong effort':
                    originals[2]['effort'] = 'high'
                elif bad == 'additional field':
                    originals[3]['tier'] = 1
                with self.assertRaises(paired_controller.Rejected):
                    self.comparison.build_plan(**args)

    def test_each_configuration_covers_every_case_in_both_arms_once(self):
        original_coverage = []
        for two_gemini, entries, pairs in ((False, 60, 30), (True, 72, 36)):
            with self.subTest(two_gemini=two_gemini):
                inputs = self.comparison.example_inputs(two_gemini=two_gemini)
                plan = self.comparison.build_plan(**inputs)
                self.assertIs(plan["launch"], False)
                self.assertEqual(set(plan["cases"]), set(TASKS))
                self.assertEqual(plan["cases"], inputs["cases"])
                for pins in plan["cases"].values():
                    for field in ("promptSha256", "graderSha256"):
                        self.assertRegex(pins[field], r"\A[0-9a-f]{64}\Z")
                self.assertEqual(plan["seconds"], inputs["seconds"])
                participants = [configuration(row) for row in plan["participants"]]
                self.assertCountEqual(participants, map(configuration, inputs["participants"]))
                self.assertEqual(Counter(item[0] for item in participants),
                                 {"claude": 2, "codex": 2, "gemini": 1 + two_gemini})
                self.assertTrue(all(runtime == RUNTIMES[provider]
                                    for provider, runtime, _, _ in participants))
                schedule = plan["schedule"]
                self.assertEqual(len(schedule), entries)
                expected = Counter(product(TASKS, participants, ARMS))
                self.assertEqual(coverage(schedule), expected)
                self.assertEqual(coverage(reversed(schedule)), expected)

                blind_ids = {row["blindId"] for row in schedule}
                self.assertEqual(len(blind_ids), entries)
                for blind_id in blind_ids:
                    self.assertRegex(blind_id, r"\A[0-9a-f]{32}\Z")
                grouped = defaultdict(list)
                for row in schedule:
                    grouped[row["pair"]].append(row)
                self.assertEqual(len(grouped), pairs)
                for pair in grouped.values():
                    self.assertCountEqual([row["arm"] for row in pair], ARMS)
                    self.assertEqual({(row["task"], configuration(row)) for row in pair},
                                     {(pair[0]["task"], configuration(pair[0]))})

                originals = [row for row in schedule if row["provider"] in ("claude", "codex")]
                self.assertEqual(len(originals), 48)
                original_coverage.append(coverage(originals))
                self.assertEqual(plan["scheduleSha256"], canonical_digest(schedule))
                commitment = self.comparison.commitment(plan)
                self.assertRegex(commitment, r"\A[0-9a-f]{64}\Z")
                self.verify(json.loads(json.dumps(plan)), commitment)
        self.assertEqual(original_coverage[0], original_coverage[1])

    def test_two_plausible_substitutes_do_not_preserve_the_original_tiers(self):
        for provider, prefix in (("claude", "claude"), ("codex", "gpt")):
            with self.subTest(provider=provider):
                args = self.comparison.example_inputs()
                for n, row in enumerate(args["participants"]):
                    if row["provider"] == provider:
                        row.update(modelCandidate=f"{prefix}-substitute-{n}")
                with self.assertRaises(paired_controller.Rejected):
                    self.comparison.build_plan(**args)

    def test_recommitted_substitution_still_conflicts_with_the_originals(self):
        args = self.comparison.example_inputs()
        plan = self.comparison.build_plan(**args)
        old = plan["participants"][0]["modelCandidate"]
        for row in plan["schedule"] + plan["participants"]:
            if row["modelCandidate"] == old:
                row.update(modelCandidate="claude-substitute")
        plan["scheduleSha256"] = canonical_digest(plan["schedule"])
        with self.assertRaises(paired_controller.Rejected):
            self.verify(plan, self.comparison.commitment(plan))

    def test_distinct_cases_and_consistent_settings(self):
        for mutate in (
            lambda args: args["cases"].update(F8=deepcopy(args["cases"]["F1"])),
            lambda args: gemini_configuration(args["participants"]).update(modelCandidate="gpt-6-sol"),
            lambda args: gemini_configuration(args["participants"]).update(
                modelCandidate="gemini-4-neon-high", effort="low"),
            lambda args: gemini_configuration(args["participants"]).update(effort=""),
        ):
            with self.subTest(case=mutate):
                args = self.comparison.example_inputs()
                mutate(args)
                with self.assertRaises(paired_controller.Rejected):
                    self.comparison.build_plan(**args)

    def test_no_implied_effort_and_arm_order_is_balanced_per_profile(self):
        args = self.comparison.example_inputs(two_gemini=False)
        gemini_configuration(args["participants"]).update(modelCandidate="gemini-fixture", effort="fixed")
        plan = self.comparison.build_plan(**args)
        self.assertEqual(gemini_configuration(plan["schedule"])["effort"], "fixed")
        rows = plan["schedule"]
        self.assertTrue(all(a["pair"] == b["pair"] for a, b in zip(rows[::2], rows[1::2])))
        self.assertEqual(Counter((configuration(r), r["arm"]) for r in rows[::2]),
                         {(configuration(p), arm): 3 for p in args["participants"] for arm in ARMS})

    def test_even_new_commitments_cannot_admit_structurally_invalid_plans(self):
        for mutate in (
            lambda rows: rows[1].update(pair=rows[2]["pair"]),
            lambda rows: rows[0].update(blindId=rows[1]["blindId"]),
            lambda rows: rows[1].update(arm=rows[0]["arm"]),
            lambda rows: rows[0].update(runtime="wrong"),
            lambda rows: rows[1].update(pair=[]),
            lambda rows: rows[0].update(launch=True),
            lambda rows: rows[0].update(blindId=rows[0]["pair"]),
        ):
            with self.subTest(case=mutate):
                plan = self.comparison.build_plan(**self.comparison.example_inputs())
                mutate(plan["schedule"])
                plan["scheduleSha256"] = canonical_digest(plan["schedule"])
                with self.assertRaises(paired_controller.Rejected):
                    self.verify(plan, self.comparison.commitment(plan))

    def test_disabled_offline_examples_identify_coverage_and_blockers(self):
        first, second = list(self.comparison.example())
        for sample, gemini in ((first, 12), (second, 24)):
            self.assertIs(sample["synthetic"], True)
            self.assertIs(sample["launch"], False)
            self.assertEqual(sample["byClient"], {"claude": 24, "codex": 24, "gemini": gemini})
            self.assertEqual(sample["attempts"], 48 + gemini)
            self.assertEqual(sample["pairs"] * 2, sample["attempts"])
            self.assertIn("no launch approval", sample["blockers"])

    def test_build_does_not_mutate_or_alias_nested_inputs(self):
        inputs = self.comparison.example_inputs()
        original = deepcopy(inputs)
        plan = self.comparison.build_plan(**inputs)
        self.assertEqual(inputs, original)
        before = deepcopy(plan)
        inputs["cases"]["F1"]["promptSha256"] = "1" * 64
        inputs["participants"][0]["modelCandidate"] = "replaced-fixture-model"
        self.assertEqual(plan, before)
        plan["cases"]["F1"]["graderSha256"] = "2" * 64
        plan["participants"][0]["modelCandidate"] = "another-fixture-model"
        self.assertNotEqual(inputs["cases"]["F1"]["graderSha256"], "2" * 64)
        self.assertEqual(inputs["participants"][0]["modelCandidate"], "replaced-fixture-model")
        self.assertEqual(self.comparison.example_inputs(), original)

    def test_invalid_inputs_are_rejected(self):
        def add_duplicate(inputs):
            inputs["participants"].append(deepcopy(inputs["participants"][0]))

        def substitute_archived(inputs):
            inputs["cases"]["F5"] = inputs["cases"].pop("F1")

        for name, change in (
            ("missing case", lambda inputs: inputs["cases"].pop("F1")),
            ("historical case", substitute_archived),
            ("duplicate participant", add_duplicate),
            ("wrong runtime", lambda inputs: gemini_configuration(inputs["participants"])
             .update(runtime="codex")),
            ("malformed pin", lambda inputs: inputs["cases"]["F1"].update(promptSha256="bad")),
            ("empty model", lambda inputs: inputs["participants"][0].update(modelCandidate="")),
            ("zero seconds", lambda inputs: inputs.update(seconds=0)),
            ("boolean seconds", lambda inputs: inputs.update(seconds=True)),
        ):
            with self.subTest(name=name):
                inputs = self.comparison.example_inputs(two_gemini=False)
                change(inputs)
                with self.assertRaises(paired_controller.Rejected):
                    self.comparison.build_plan(**inputs)

    def test_plan_commitment_binds_inputs_and_constraints(self):
        plan = self.comparison.build_plan(**self.comparison.example_inputs())
        expected = self.comparison.commitment(plan)
        for name, change in (
            ("launch", lambda altered: altered.update(launch=True)),
            ("version", lambda altered: altered.update(version="different-fixture-version")),
            ("time limit", lambda altered: altered.update(seconds=plan["seconds"] + 1)),
            ("prompt pin", lambda altered: altered["cases"]["F1"].update(promptSha256="3" * 64)),
            ("grader pin", lambda altered: altered["cases"]["F1"].update(graderSha256="4" * 64)),
            ("participant model", lambda altered: altered["participants"][0]
             .update(modelCandidate="different-fixture-model")),
        ):
            with self.subTest(name=name):
                altered = deepcopy(plan)
                change(altered)
                with self.assertRaises(paired_controller.Rejected):
                    self.verify(altered, expected)
        with self.assertRaises(paired_controller.Rejected):
            self.verify(plan, "f" * 64)

    def test_recomputing_the_schedule_digest_cannot_reuse_the_original_commitment(self):
        plan = self.comparison.build_plan(**self.comparison.example_inputs())
        expected = self.comparison.commitment(plan)
        for name, change in (
            ("reorder", lambda rows: rows.reverse()),
            ("reuse blind id", lambda rows: rows[1].update(blindId=rows[0]["blindId"])),
            ("relabel model", lambda rows: rows[0].update(modelCandidate="different-fixture-model")),
            ("substitute runtime", lambda rows: gemini_configuration(rows).update(runtime="codex")),
            ("missing attempt", lambda rows: rows.pop()),
        ):
            with self.subTest(name=name):
                altered = deepcopy(plan)
                change(altered["schedule"])
                altered["scheduleSha256"] = canonical_digest(altered["schedule"])
                self.assertNotEqual(altered["scheduleSha256"], plan["scheduleSha256"])
                with self.assertRaises(paired_controller.Rejected):
                    self.verify(altered, expected)


class ExistingClientGuardTests(unittest.TestCase):
    def test_gemini_probe_cannot_call_either_backend(self):
        self.assert_guard_denies("gemini", "probe", "provider")

    def test_live_mode_cannot_call_either_backend(self):
        for provider in ("claude", "codex", "gemini"):
            with self.subTest(provider=provider):
                self.assert_guard_denies(provider, "live", "mode")

    def assert_guard_denies(self, provider, mode, reason):
        with (
            patch.object(paired_client, "execute", side_effect=AssertionError("host backend")) as host,
            patch.object(paired_client.paired_client_container, "run",
                         side_effect=AssertionError("container backend")) as container,
        ):
            for arm in ARMS:
                with self.subTest(arm=arm):
                    result = paired_client.run_client(
                        workspace=Path("/synthetic/comparison-case"),
                        root=Path("/synthetic/comparison-operator"),
                        prompt="Synthetic fixture instruction",
                        dev=False,
                        provider=provider,
                        model="fixture-model",
                        effort="medium",
                        arm=arm,
                        mode=mode,
                    )
                    self.assertEqual(result["status"], "invalid")
                    self.assertIn(reason, result["reason"])
            host.assert_not_called()
            container.assert_not_called()
