"""Synthetic unit tests for offline paired timing eligibility."""

import ast
import copy
import inspect
import math
import unittest

from agent import paired_timing
from agent.paired_timing import assess_timing

TRIAL_ID = "trial-1"


def make_sample(
    phase,
    observed_ns,
    *,
    trial_id=TRIAL_ID,
    host_load=0.25,
    docker_load=0.1,
    container_ids=None,
):
    return {
        "trial_id": trial_id,
        "observed_ns": observed_ns,
        "phase": phase,
        "host_load": host_load,
        "docker_load": docker_load,
        "container_ids": [] if container_ids is None else list(container_ids),
    }


def baseline_samples():
    return [
        make_sample("before", 100, container_ids=["base-b", "base-a"]),
        make_sample("active", 200, container_ids=["base-b", "own-1", "base-a"]),
        make_sample("after", 300, container_ids=["base-a", "base-b"]),
    ]


def measure(samples, **overrides):
    defaults = dict(trial_id=TRIAL_ID, owned_ids=["own-1"], max_host_load=0.5,
                    max_docker_load=0.5, max_gap_ns=100)
    return assess_timing(samples, **(defaults | overrides))


class PairedTimingTest(unittest.TestCase):
    def assert_result_shape(self, result):
        self.assertIs(type(result), dict)
        self.assertEqual(set(result.keys()), {"timing_usable", "reasons", "outside_ids"})
        self.assertIs(type(result["timing_usable"]), bool)
        self.assertIs(type(result["reasons"]), list)
        self.assertTrue(all(type(reason) is str and reason for reason in result["reasons"]))
        self.assertIs(type(result["outside_ids"]), list)
        self.assertTrue(all(type(cid) is str and cid for cid in result["outside_ids"]))
        self.assertEqual(result["outside_ids"], sorted(result["outside_ids"]))
        self.assertEqual(result["timing_usable"], len(result["reasons"]) == 0)

    def test_valid_minimal_and_multi_active_with_stable_baseline(self):
        samples = [
            make_sample("before", 0, host_load=0, docker_load=0.0, container_ids=["base-z", "base-a"]),
            make_sample("active", 100, host_load=0.5, docker_load=0.25, container_ids=["base-a", "own-1", "base-z"]),
            make_sample("active", 200, host_load=1, docker_load=1.0, container_ids=["base-z", "own-2", "base-a"]),
            make_sample("after", 300, host_load=0.0, docker_load=0, container_ids=["base-a", "base-z"]),
        ]
        snapshot = copy.deepcopy(samples)
        result = measure(iter(samples), owned_ids=("own-1", "own-2"), max_host_load=1.0, max_docker_load=1)
        self.assert_result_shape(result)
        self.assertEqual(
            result,
            {
                "timing_usable": True,
                "reasons": [],
                "outside_ids": ["base-a", "base-z"],
            },
        )
        self.assertEqual(samples, snapshot)

    def test_inclusive_zero_and_exact_boundary_limits(self):
        samples = [
            make_sample("before", 0, host_load=0.0, docker_load=0, container_ids=[]),
            make_sample("active", 1, host_load=0, docker_load=0.0, container_ids=[]),
            make_sample("after", 2, host_load=0.0, docker_load=0.0, container_ids=[]),
        ]
        result = measure(samples, owned_ids=[], max_host_load=0, max_docker_load=0.0, max_gap_ns=1)
        self.assert_result_shape(result)
        self.assertTrue(result["timing_usable"])
        self.assertEqual(result["outside_ids"], [])

    def test_outside_container_addition_removal_and_turnover_invalidate_timing(self):
        cases = [
            (
                "transient_addition",
                [
                    make_sample("before", 100, container_ids=["base-1"]),
                    make_sample("active", 200, container_ids=["base-1", "intruder", "own-1"]),
                    make_sample("after", 300, container_ids=["base-1"]),
                ],
                ["base-1", "intruder"],
            ),
            (
                "disappearance_in_after",
                [
                    make_sample("before", 100, container_ids=["base-1", "base-2"]),
                    make_sample("active", 200, container_ids=["base-1", "base-2", "own-1"]),
                    make_sample("after", 300, container_ids=["base-1"]),
                ],
                ["base-1", "base-2"],
            ),
            (
                "turnover_same_count",
                [
                    make_sample("before", 100, container_ids=["base-1"]),
                    make_sample("active", 200, container_ids=["base-2", "own-1"]),
                    make_sample("after", 300, container_ids=["base-2"]),
                ],
                ["base-1", "base-2"],
            ),
            (
                "turnover_and_return",
                [
                    make_sample("before", 100, container_ids=["base-1"]),
                    make_sample("active", 200, container_ids=["base-2", "own-1"]),
                    make_sample("after", 300, container_ids=["base-1"]),
                ],
                ["base-1", "base-2"],
            ),
        ]
        for label, samples, expected_outside in cases:
            with self.subTest(label=label):
                result = measure(samples, max_host_load=0.8, max_docker_load=0.8)
                self.assert_result_shape(result)
                self.assertFalse(result["timing_usable"])
                self.assertEqual(result["outside_ids"], expected_outside)
                self.assertIn("outside_containers_changed", result["reasons"])

    def test_owned_containers_forbidden_in_before_and_after(self):
        before_owned = [
            make_sample("before", 100, container_ids=["base-1", "own-1"]),
            make_sample("active", 200, container_ids=["base-1", "own-1"]),
            make_sample("after", 300, container_ids=["base-1"]),
        ]
        after_owned = [
            make_sample("before", 100, container_ids=["base-1"]),
            make_sample("active", 200, container_ids=["base-1", "own-1"]),
            make_sample("after", 300, container_ids=["base-1", "own-1"]),
        ]
        for label, samples, expected_reason in (
            ("before", before_owned, "owned_container_before"),
            ("after", after_owned, "owned_container_after"),
        ):
            with self.subTest(label=label):
                result = measure(samples, owned_ids={"own-1"}, max_host_load=0.8, max_docker_load=0.8)
                self.assert_result_shape(result)
                self.assertFalse(result["timing_usable"])
                self.assertEqual(result["outside_ids"], ["base-1"])
                self.assertIn(expected_reason, result["reasons"])

    def test_load_limits_exceeded(self):
        host_over = baseline_samples()
        host_over[1]["host_load"] = 0.500001
        res_host = measure(host_over)
        self.assert_result_shape(res_host)
        self.assertFalse(res_host["timing_usable"])
        self.assertIn("host_load_exceeded", res_host["reasons"])

        docker_over = baseline_samples()
        docker_over[2]["docker_load"] = 0.500001
        res_docker = measure(docker_over)
        self.assert_result_shape(res_docker)
        self.assertFalse(res_docker["timing_usable"])
        self.assertIn("docker_load_exceeded", res_docker["reasons"])

    def test_malformed_and_nonfinite_loads_and_limits_rejected(self):
        bad_loads = [
            float("nan"),
            float("inf"),
            float("-inf"),
            -0.01,
            1.01,
            True,
            False,
            "0.2",
            None,
            [],
        ]
        for bad in bad_loads:
            for field, reason in (
                ("host_load", "invalid_host_load"),
                ("docker_load", "invalid_docker_load"),
            ):
                with self.subTest(field=field, bad=bad):
                    samples = baseline_samples()
                    samples[1][field] = bad
                    result = measure(samples)
                    self.assert_result_shape(result)
                    self.assertFalse(result["timing_usable"])
                    self.assertIn(reason, result["reasons"])

            for limit_kw, reason in (
                ("max_host_load", "invalid_max_host_load"),
                ("max_docker_load", "invalid_max_docker_load"),
            ):
                with self.subTest(limit_kw=limit_kw, bad=bad):
                    kwargs = {
                        "trial_id": TRIAL_ID,
                        "owned_ids": ["own-1"],
                        "max_host_load": 0.5,
                        "max_docker_load": 0.5,
                        "max_gap_ns": 100,
                    }
                    kwargs[limit_kw] = bad
                    result = assess_timing(baseline_samples(), **kwargs)
                    self.assert_result_shape(result)
                    self.assertFalse(result["timing_usable"])
                    self.assertIn(reason, result["reasons"])

    def test_timing_monotonicity_gap_and_numeric_types(self):
        equal_time = [
            make_sample("before", 100),
            make_sample("active", 100),
            make_sample("after", 200),
        ]
        decreasing_time = [
            make_sample("before", 100),
            make_sample("active", 99),
            make_sample("after", 200),
        ]
        for label, samples in (("equal", equal_time), ("decreasing", decreasing_time)):
            with self.subTest(label=label):
                result = measure(samples, owned_ids=[])
                self.assert_result_shape(result)
                self.assertFalse(result["timing_usable"])
                self.assertIn("non_monotonic_time", result["reasons"])

        gap_exceeded = [
            make_sample("before", 100),
            make_sample("active", 201),
            make_sample("after", 300),
        ]
        result = measure(gap_exceeded, owned_ids=[])
        self.assert_result_shape(result)
        self.assertFalse(result["timing_usable"])
        self.assertIn("sample_gap_exceeded", result["reasons"])

        for bad_ns in (True, False, 100.0, -1, "100", None, math.nan, math.inf):
            with self.subTest(bad_ns=bad_ns):
                samples = baseline_samples()
                samples[1]["observed_ns"] = bad_ns
                result = measure(samples)
                self.assert_result_shape(result)
                self.assertFalse(result["timing_usable"])
                self.assertIn("invalid_observed_ns", result["reasons"])

        for bad_gap in (0, -1, 100.0, True, False, None, "100", math.nan, math.inf):
            with self.subTest(bad_gap=bad_gap):
                result = measure(baseline_samples(), max_gap_ns=bad_gap)
                self.assert_result_shape(result)
                self.assertFalse(result["timing_usable"])
                self.assertIn("invalid_max_gap_ns", result["reasons"])

    def test_phase_ordering_and_missing_evidence(self):
        for bad_samples in ([], None, "before", {"before": 1}, 42):
            with self.subTest(bad_samples=bad_samples):
                result = measure(bad_samples, owned_ids=[])
                self.assert_result_shape(result)
                self.assertFalse(result["timing_usable"])
                self.assertIn("missing_evidence", result["reasons"])

        phase_sequences = [
            ["active", "after"],
            ["before", "after"],
            ["before", "active"],
            ["active", "before", "after"],
            ["before", "after", "active"],
            ["after", "active", "before"],
            ["before", "before", "active", "after"],
            ["before", "active", "after", "after"],
            ["before", "active", "after", "active"],
            ["before", "during", "after"],
            ["before", None, "after"],
        ]
        for seq in phase_sequences:
            with self.subTest(seq=seq):
                samples = [make_sample(phase, (idx + 1) * 10) for idx, phase in enumerate(seq)]
                result = measure(samples, owned_ids=[])
                self.assert_result_shape(result)
                self.assertFalse(result["timing_usable"])
                self.assertTrue(result["reasons"])

    def test_sample_schema_exact_keys_and_type(self):
        for bad_entry in (None, [], "sample", 123):
            with self.subTest(bad_entry=bad_entry):
                samples = baseline_samples()
                samples[1] = bad_entry
                result = measure(samples)
                self.assert_result_shape(result)
                self.assertFalse(result["timing_usable"])
                self.assertIn("invalid_sample", result["reasons"])

        for missing_key in (
            "trial_id",
            "observed_ns",
            "phase",
            "host_load",
            "docker_load",
            "container_ids",
        ):
            with self.subTest(missing_key=missing_key):
                samples = baseline_samples()
                del samples[1][missing_key]
                result = measure(samples)
                self.assert_result_shape(result)
                self.assertFalse(result["timing_usable"])
                self.assertIn("invalid_sample_keys", result["reasons"])

        extra_key = baseline_samples()
        extra_key[0]["extra"] = 1
        result = measure(extra_key)
        self.assert_result_shape(result)
        self.assertFalse(result["timing_usable"])
        self.assertIn("invalid_sample_keys", result["reasons"])

    def test_identity_and_id_validation(self):
        wrong_trial = baseline_samples()
        wrong_trial[1]["trial_id"] = "trial-other"
        res_mismatch = measure(wrong_trial)
        self.assert_result_shape(res_mismatch)
        self.assertFalse(res_mismatch["timing_usable"])
        self.assertIn("trial_id_mismatch", res_mismatch["reasons"])

        for bad_id in ("", "   ", "a\x00b", None, 123, True):
            with self.subTest(bad_trial_id=bad_id):
                result = measure(baseline_samples(), trial_id=bad_id)
                self.assert_result_shape(result)
                self.assertFalse(result["timing_usable"])
                self.assertIn("invalid_trial_id", result["reasons"])

            with self.subTest(bad_owned_element=bad_id):
                result = measure(baseline_samples(), owned_ids=["own-1", bad_id])
                self.assert_result_shape(result)
                self.assertFalse(result["timing_usable"])
                self.assertIn("invalid_owned_id", result["reasons"])

            with self.subTest(bad_container_element=bad_id):
                samples = baseline_samples()
                samples[1]["container_ids"].append(bad_id)
                result = measure(samples)
                self.assert_result_shape(result)
                self.assertFalse(result["timing_usable"])
                self.assertIn("invalid_container_id", result["reasons"])

        for bad_owned_collection in (None, "own-1", b"own-1", {"own-1": True}, 123):
            with self.subTest(bad_owned_collection=bad_owned_collection):
                result = measure(baseline_samples(), owned_ids=bad_owned_collection)
                self.assert_result_shape(result)
                self.assertFalse(result["timing_usable"])
                self.assertIn("invalid_owned_ids", result["reasons"])

        dup_owned = measure(baseline_samples(), owned_ids=["own-1", "own-1"])
        self.assert_result_shape(dup_owned)
        self.assertFalse(dup_owned["timing_usable"])
        self.assertIn("duplicate_owned_id", dup_owned["reasons"])

        for bad_cids in (("base-a",), {"base-a"}, "base-a", None, {}):
            with self.subTest(bad_cids=bad_cids):
                samples = baseline_samples()
                samples[0]["container_ids"] = bad_cids
                result = measure(samples)
                self.assert_result_shape(result)
                self.assertFalse(result["timing_usable"])
                self.assertIn("invalid_container_ids", result["reasons"])

        dup_cids = baseline_samples()
        dup_cids[1]["container_ids"] = ["base-a", "base-b", "base-a", "own-1"]
        res_dup_cids = measure(dup_cids)
        self.assert_result_shape(res_dup_cids)
        self.assertFalse(res_dup_cids["timing_usable"])
        self.assertIn("duplicate_container_id", res_dup_cids["reasons"])

    def test_module_has_no_system_or_io_imports(self):
        tree = ast.parse(inspect.getsource(paired_timing))
        forbidden = {
            "os", "sys", "subprocess", "socket", "pathlib", "time", "shutil", "urllib",
            "http", "ctypes", "multiprocessing", "threading",
        }
        imported = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    imported.add(alias.name.split(".")[0])
            elif isinstance(node, ast.ImportFrom) and node.module:
                imported.add(node.module.split(".")[0])
        self.assertEqual(imported & forbidden, set())


if __name__ == "__main__":
    unittest.main()
