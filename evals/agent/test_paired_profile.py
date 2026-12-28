"""Offline admission for the three native clients, separate from synthetic defaults."""
from copy import deepcopy
import unittest

from agent import paired_comparison as comparison
from agent import paired_route as route


def candidate(provider="gemini", arm="stock"):
    runtime, model = {
        "gemini": ("agy", "gemini-test-low"),
        "claude": ("claude", "claude-test"),
        "codex": ("codex", "gpt-test"),
    }[provider]
    entry = dict(provider=provider, runtime=runtime, modelCandidate=model, effort="low",
                 arm=arm, blindId="a" * 32, pair="b" * 32, task="F1")
    observed = dict(provider=provider, runtime=runtime, model=model, effort="low",
                    arm=arm, blindId=entry["blindId"], seconds=3600)
    return entry, dict(observed=observed, seconds=3600, approved_seconds=3600)


class TestProfile(unittest.TestCase):
    def test_each_client_and_arm_requires_the_exact_observed_profile(self):
        for provider in comparison.RUNTIME:
            for arm in ("stock", "minsky"):
                entry, evidence = candidate(provider, arm)
                before = deepcopy(evidence)
                self.assertIsNone(route.require_profile(entry, **evidence))
                self.assertEqual(before, evidence)
                for key, wrong in (("arm", "minsky" if arm == "stock" else "stock"),
                                   ("model", "other-model"), ("effort", "auto"),
                                   ("provider", "other"), ("runtime", "cli"),
                                   ("seconds", 1100), ("blindId", "2" * 32), ("extra", None)):
                    with self.subTest(provider=provider, arm=arm, key=key), self.assertRaises(ValueError):
                        bad = deepcopy(evidence)
                        bad["observed"][key] = wrong
                        route.require_profile(entry, **bad)

    def test_observed_runtime_must_match_provider_even_if_a_bad_entry_agrees(self):
        for key, value in (("runtime", "gemini"), ("blindId", "1" * 31), ("effort", "unknown"),
                           ("effort", "auto"), ("arm", "other")):
            entry, evidence = candidate()
            entry[key] = evidence["observed"][key] = value
            with self.subTest(key=key), self.assertRaises(ValueError):
                route.require_profile(entry, **evidence)

    def test_fixed_gemini_selection_is_not_an_observation_of_low(self):
        entry, evidence = candidate()
        entry["modelCandidate"] = evidence["observed"]["model"] = "gemini-test"
        entry["effort"] = "fixed"
        with self.assertRaises(ValueError):
            route.require_profile(entry, **evidence)
        evidence["observed"]["effort"] = "fixed"
        self.assertIsNone(route.require_profile(entry, **evidence))

    def test_no_implicit_duration_or_change_to_one_arm(self):
        for key in ("seconds", "approved_seconds", "observed"):
            for value in (1100, True, None, 0, -1, 3600.0):
                entry, evidence = candidate()
                if key == "observed":
                    evidence[key]["seconds"] = value
                else:
                    evidence[key] = value
                with self.subTest(field=key, value=value), self.assertRaises(ValueError):
                    route.require_profile(entry, **evidence)

    def test_identical_but_unsupported_model_or_effort_is_rejected(self):
        for provider, model, effort in (
            ("gemini", "auto", "low"), ("gemini", "gemini-test-high", "low"),
            ("gemini", "gpt-test", "low"), ("claude", "claude-test", "fixed"),
            ("codex", "gpt-test", "medium"), ("codex", "gpt-orchestrator-test", "low"),
        ):
            entry, evidence = candidate(provider)
            entry.update(modelCandidate=model, effort=effort)
            evidence["observed"].update(model=model, effort=effort)
            with self.subTest(provider=provider, model=model), self.assertRaises(ValueError):
                route.require_profile(entry, **evidence)

    def test_reject_incomplete_observations_and_unverified_schedule_rows(self):
        for source in ("entry", "observed"):
            entry, evidence = candidate()
            for key in list(entry if source == "entry" else evidence["observed"]):
                a, b = deepcopy(entry), deepcopy(evidence)
                target = a if source == "entry" else b["observed"]
                del target[key]
                with self.subTest(source=source, missing=key), self.assertRaises(ValueError):
                    route.require_profile(a, **b)
