"""Offline synthetic tests for paired outside CPU load reduction (mt#6850)."""

from copy import deepcopy
import math
import unittest

from agent.paired_outside_load import (
    PHASES,
    REFUSAL_REASONS,
    SAMPLE_FIELDS,
    SNAPSHOT_FIELDS,
    reduce_outside_load,
)

SEC = 1_000_000_000
TRIAL = "trial-alpha-01"


def snapshot(phase, observed_ns, *, trial_id=TRIAL, host_busy=0, host_total=0, docker_cpu_cores=4, containers=None):
    return {
        "trial_id": trial_id,
        "phase": phase,
        "observed_ns": observed_ns,
        "host_busy": host_busy,
        "host_total": host_total,
        "docker_cpu_cores": docker_cpu_cores,
        "containers": {} if containers is None else dict(containers),
    }


def valid_stream():
    """Baseline anchor + before, active, and after intervals with exact binary fractions."""
    return [
        snapshot(
            "before",
            10 * SEC,
            host_busy=1_000,
            host_total=10_000,
            docker_cpu_cores=4,
            containers={"out-b": 2_000, "out-a": 1_000},
        ),
        snapshot(
            "before",
            11 * SEC,
            host_busy=1_100,
            host_total=10_400,
            docker_cpu_cores=4,
            containers={"out-a": 1_000 + 250_000_000, "out-b": 2_000},
        ),
        snapshot(
            "active",
            13 * SEC,
            host_busy=1_900,
            host_total=11_400,
            docker_cpu_cores=4,
            containers={
                "out-b": 2_000 + 500_000_000,
                "owned-trial": 6_000_000_000,
                "out-a": 1_000 + 1_250_000_000,
            },
        ),
        snapshot(
            "after",
            14 * SEC,
            host_busy=2_000,
            host_total=12_200,
            docker_cpu_cores=4,
            containers={"out-a": 1_000 + 1_250_000_000, "out-b": 2_000 + 500_000_000},
        ),
    ]


class PairedOutsideLoadTests(unittest.TestCase):
    def test_exact_fractions_owned_lifecycle_idle_outside_and_input_preservation(self):
        snapshots = valid_stream()
        original_snapshots = deepcopy(snapshots)
        owned = ["owned-trial"]
        original_owned = list(owned)

        result = reduce_outside_load(TRIAL, owned, snapshots)

        self.assertTrue(result.usable)
        self.assertIsNone(result.reason)
        self.assertEqual(snapshots, original_snapshots)
        self.assertEqual(owned, original_owned)
        self.assertEqual(len(result.samples), 3)

        expected = (
            {
                "trial_id": TRIAL,
                "observed_ns": 11 * SEC,
                "phase": "before",
                # (1100 - 1000) / (10400 - 10000) = 100 / 400 = 0.25
                "host_load": 0.25,
                # (250_000_000 + 0) / (1_000_000_000 * 4) = 0.0625
                "docker_load": 0.0625,
                "container_ids": ["out-a", "out-b"],
            },
            {
                "trial_id": TRIAL,
                "observed_ns": 13 * SEC,
                "phase": "active",
                # (1900 - 1100) / (11400 - 10400) = 800 / 1000 = 0.8
                "host_load": 0.8,
                # (1_000_000_000 + 500_000_000) / (2_000_000_000 * 4) = 0.1875
                "docker_load": 0.1875,
                # Exclude owned CPU from load but retain all live IDs for the parent.
                "container_ids": ["out-a", "out-b", "owned-trial"],
            },
            {
                "trial_id": TRIAL,
                "observed_ns": 14 * SEC,
                "phase": "after",
                # (2000 - 1900) / (12200 - 11400) = 100 / 800 = 0.125
                "host_load": 0.125,
                # (0 + 0) / (1_000_000_000 * 4) = 0.0
                "docker_load": 0.0,
                "container_ids": ["out-a", "out-b"],
            },
        )
        self.assertEqual(result.samples, expected)
        for sample in result.samples:
            self.assertEqual(set(sample.keys()), SAMPLE_FIELDS)
            self.assertIs(type(sample["observed_ns"]), int)
            self.assertIs(type(sample["host_load"]), float)
            self.assertIs(type(sample["docker_load"]), float)
            # The launcher validates a list at each endpoint before comparing ownership.
            self.assertIs(type(sample["container_ids"]), list)

    def test_excludes_only_exact_owned_ids_and_allows_empty_outside_load(self):
        # Prefix-matching ID "owned-trial-sidecar" is NOT excluded.
        snapshots = [
            snapshot("before", 1 * SEC, host_busy=0, host_total=100, docker_cpu_cores=2,
                     containers={"owned-trial-sidecar": 0}),
            snapshot("before", 2 * SEC, host_busy=50, host_total=200, docker_cpu_cores=2,
                     containers={"owned-trial-sidecar": 500_000_000}),
            snapshot("active", 3 * SEC, host_busy=150, host_total=300, docker_cpu_cores=2,
                     containers={"owned-trial": 1_500_000_000, "owned-trial-sidecar": 1_000_000_000}),
            snapshot("after", 4 * SEC, host_busy=175, host_total=400, docker_cpu_cores=2,
                     containers={"owned-trial-sidecar": 1_000_000_000}),
        ]
        result = reduce_outside_load(TRIAL, ("owned-trial",), snapshots)
        self.assertTrue(result.usable)
        self.assertEqual([s["docker_load"] for s in result.samples], [0.25, 0.25, 0.0])
        self.assertEqual([s["container_ids"] for s in result.samples],
                         [["owned-trial-sidecar"], ["owned-trial", "owned-trial-sidecar"], ["owned-trial-sidecar"]])

        # Completely empty outside inventory (only owned container in active).
        empty_outside = [
            snapshot("before", 1 * SEC, host_busy=10, host_total=100, docker_cpu_cores=2, containers={}),
            snapshot("before", 2 * SEC, host_busy=20, host_total=200, docker_cpu_cores=2, containers={}),
            snapshot("active", 3 * SEC, host_busy=60, host_total=300, docker_cpu_cores=2,
                     containers={"owned-trial": 900_000_000}),
            snapshot("after", 4 * SEC, host_busy=70, host_total=400, docker_cpu_cores=2, containers={}),
        ]
        empty_result = reduce_outside_load(TRIAL, ("owned-trial",), empty_outside)
        self.assertTrue(empty_result.usable)
        self.assertEqual([s["docker_load"] for s in empty_result.samples], [0.0, 0.0, 0.0])
        self.assertEqual([s["container_ids"] for s in empty_result.samples], [[], ["owned-trial"], []])

    def test_supports_multiple_intervals_per_phase_and_fractional_cores(self):
        snapshots = [
            snapshot("before", 0, host_busy=0, host_total=100, docker_cpu_cores=2.5,
                     containers={"out-1": 0}),
            snapshot("before", 2 * SEC, host_busy=100, host_total=300, docker_cpu_cores=2.5,
                     containers={"out-1": 1_250_000_000}),
            snapshot("active", 4 * SEC, host_busy=300, host_total=500, docker_cpu_cores=2.5,
                     containers={"out-1": 3_750_000_000, "owned-1": 1_000_000_000}),
            snapshot("active", 6 * SEC, host_busy=400, host_total=700, docker_cpu_cores=2.5,
                     containers={"out-1": 8_750_000_000, "owned-1": 2_000_000_000}),
            snapshot("after", 8 * SEC, host_busy=450, host_total=900, docker_cpu_cores=2.5,
                     containers={"out-1": 8_750_000_000}),
        ]
        result = reduce_outside_load(TRIAL, ["owned-1"], snapshots)
        self.assertTrue(result.usable)
        self.assertEqual([s["phase"] for s in result.samples], ["before", "active", "active", "after"])
        # 2s * 2.5 cores = 5_000_000_000 ns capacity per interval
        self.assertEqual([s["docker_load"] for s in result.samples], [0.25, 0.5, 1.0, 0.0])
        self.assertEqual([s["host_load"] for s in result.samples], [0.5, 1.0, 0.5, 0.25])

    def test_preserves_short_lived_outside_inventory_change_as_contamination(self):
        # Outside container appears in active and disappears in after, returning to starting set.
        transient_appear = valid_stream()
        transient_appear[2]["containers"]["out-transient"] = 100_000_000

        # Outside container disappears in active and reappears in after.
        transient_disappear = valid_stream()
        del transient_disappear[2]["containers"]["out-b"]

        # Outside container is replaced by a different ID of equal count.
        replaced = valid_stream()
        del replaced[2]["containers"]["out-b"]
        replaced[2]["containers"]["out-c"] = 2_000

        for label, stream in (
            ("transient appear", transient_appear),
            ("transient disappear", transient_disappear),
            ("replaced id", replaced),
        ):
            with self.subTest(case=label):
                result = reduce_outside_load(TRIAL, ["owned-trial"], stream)
                self.assertFalse(result.usable)
                self.assertEqual(result.reason, "outside_inventory_changed")
                self.assertEqual(result.samples, ())

    def test_rejects_counter_resets_capacity_changes_and_impossible_ratios(self):
        host_busy_reset = valid_stream()
        host_busy_reset[2]["host_busy"] = host_busy_reset[1]["host_busy"] - 1

        host_total_stalled = valid_stream()
        host_total_stalled[2]["host_total"] = host_total_stalled[1]["host_total"]

        host_total_reset = valid_stream()
        host_total_reset[2]["host_total"] = host_total_stalled[1]["host_total"] - 1

        outside_cpu_reset = valid_stream()
        outside_cpu_reset[3]["containers"]["out-a"] = outside_cpu_reset[2]["containers"]["out-a"] - 1

        owned_cpu_reset = [
            snapshot("before", 1 * SEC, host_busy=0, host_total=100, docker_cpu_cores=4, containers={"out-a": 0}),
            snapshot("before", 2 * SEC, host_busy=10, host_total=200, docker_cpu_cores=4, containers={"out-a": 0}),
            snapshot("active", 3 * SEC, host_busy=20, host_total=300, docker_cpu_cores=4,
                     containers={"out-a": 0, "owned-trial": 500}),
            snapshot("active", 4 * SEC, host_busy=30, host_total=400, docker_cpu_cores=4,
                     containers={"out-a": 0, "owned-trial": 499}),
            snapshot("after", 5 * SEC, host_busy=40, host_total=500, docker_cpu_cores=4, containers={"out-a": 0}),
        ]

        capacity_changed = valid_stream()
        capacity_changed[2]["docker_cpu_cores"] = 8

        host_ratio_gt_one = valid_stream()
        host_ratio_gt_one[1]["host_busy"] = host_ratio_gt_one[0]["host_busy"] + 401

        anchor_host_gt_total = valid_stream()
        anchor_host_gt_total[0]["host_busy"] = anchor_host_gt_total[0]["host_total"] + 1

        docker_ratio_gt_one = valid_stream()
        # 1s * 4 cores = 4_000_000_000 ns max; exceed by 1 ns.
        docker_ratio_gt_one[1]["containers"]["out-a"] = 1_000 + 4_000_000_001

        cases = (
            ("host busy reset", host_busy_reset, "decreasing_host_counter"),
            ("host total stalled", host_total_stalled, "non_increasing_host_total"),
            ("host total reset", host_total_reset, "non_increasing_host_total"),
            ("outside cpu reset", outside_cpu_reset, "decreasing_container_counter"),
            ("owned cpu reset", owned_cpu_reset, "decreasing_container_counter"),
            ("capacity changed", capacity_changed, "capacity_changed"),
            ("host ratio > 1", host_ratio_gt_one, "impossible_host_ratio"),
            ("anchor busy > total", anchor_host_gt_total, "impossible_host_ratio"),
            ("docker ratio > 1", docker_ratio_gt_one, "impossible_docker_ratio"),
        )
        for label, stream, expected_reason in cases:
            with self.subTest(case=label):
                result = reduce_outside_load(TRIAL, ["owned-trial"], stream)
                self.assertFalse(result.usable)
                self.assertEqual(result.reason, expected_reason)
                self.assertIn(result.reason, REFUSAL_REASONS)
                self.assertEqual(result.samples, ())

    def test_rejects_time_phase_and_trial_violations(self):
        dup_time = valid_stream()
        dup_time[2]["observed_ns"] = dup_time[1]["observed_ns"]

        backwards_time = valid_stream()
        backwards_time[3]["observed_ns"] = backwards_time[2]["observed_ns"] - 1

        swapped_trial = valid_stream()
        swapped_trial[2]["trial_id"] = "trial-beta-02"

        no_before_interval = valid_stream()[1:]
        no_before_interval[0]["phase"] = "before"
        # [before, active, after] -> no before interval!

        no_active_phase = [
            snapshot("before", 1 * SEC, host_busy=0, host_total=100, containers={"out-a": 0}),
            snapshot("before", 2 * SEC, host_busy=10, host_total=200, containers={"out-a": 0}),
            snapshot("after", 3 * SEC, host_busy=20, host_total=300, containers={"out-a": 0}),
        ]

        no_after_phase = valid_stream()[:-1]

        bad_phase_name = valid_stream()
        bad_phase_name[2]["phase"] = "warmup"

        backwards_phase = valid_stream()
        backwards_phase.append(
            snapshot("active", 15 * SEC, host_busy=2_100, host_total=13_000,
                     containers={"out-a": 1_000 + 1_250_000_000, "out-b": 2_000 + 500_000_000})
        )

        anchor_not_before = valid_stream()
        anchor_not_before[0]["phase"] = "active"

        cases = (
            ("duplicate timestamp", dup_time, "non_increasing_time"),
            ("backwards timestamp", backwards_time, "non_increasing_time"),
            ("swapped trial", swapped_trial, "crossed_trial"),
            ("missing before interval", no_before_interval, "missing_before_interval"),
            ("missing active phase", no_active_phase, "missing_active_interval"),
            ("missing after phase", no_after_phase, "missing_after_interval"),
            ("unknown phase", bad_phase_name, "invalid_phase"),
            ("backwards phase", backwards_phase, "invalid_phase_order"),
            ("anchor not before", anchor_not_before, "invalid_phase_order"),
            ("empty snapshots", [], "insufficient_snapshots"),
            ("single snapshot", valid_stream()[:1], "insufficient_snapshots"),
        )
        for label, stream, expected_reason in cases:
            with self.subTest(case=label):
                result = reduce_outside_load(TRIAL, ["owned-trial"], stream)
                self.assertFalse(result.usable)
                self.assertEqual(result.reason, expected_reason)
                self.assertEqual(result.samples, ())

    def test_rejects_booleans_ownership_ambiguity_and_malformed_records(self):
        bool_time = valid_stream()
        bool_time[0]["observed_ns"] = False

        bool_busy = valid_stream()
        bool_busy[1]["host_busy"] = True

        bool_total = valid_stream()
        bool_total[1]["host_total"] = True

        bool_cores = valid_stream()
        bool_cores[0]["docker_cpu_cores"] = True

        bool_container_cpu = valid_stream()
        bool_container_cpu[1]["containers"]["out-a"] = True

        nan_cores = valid_stream()
        nan_cores[0]["docker_cpu_cores"] = math.nan

        inf_cores = valid_stream()
        inf_cores[0]["docker_cpu_cores"] = math.inf

        oversized = valid_stream()
        oversized[0]["docker_cpu_cores"] = 10**400
        zero_cores = valid_stream()
        zero_cores[0]["docker_cpu_cores"] = 0

        missing_key = valid_stream()
        del missing_key[1]["host_busy"]

        extra_key = valid_stream()
        extra_key[1]["unexpected"] = 1

        bad_containers_type = valid_stream()
        bad_containers_type[1]["containers"] = ["out-a"]

        bad_container_id = valid_stream()
        bad_container_id[1]["containers"]["bad id"] = 10

        case_collision = valid_stream()
        case_collision[1]["containers"]["OWNED-TRIAL"] = 10

        for label, trial_id, owned, stream, expected_reason in (
            ("invalid trial id", "", ["owned-trial"], valid_stream(), "invalid_trial_id"),
            ("duplicate ownership", TRIAL, ["owned-trial", "owned-trial"], valid_stream(), "ambiguous_ownership"),
            ("string ownership", TRIAL, "owned-trial", valid_stream(), "ambiguous_ownership"),
            ("case collision ownership", TRIAL, ["owned-trial"], case_collision, "ambiguous_ownership"),
            ("invalid owned id", TRIAL, ["bad id"], valid_stream(), "invalid_container_id"),
            ("non-sequence snapshots", TRIAL, ["owned-trial"], {"not": "a list"}, "invalid_snapshots"),
            ("non-dict snapshot", TRIAL, ["owned-trial"], ["not-a-dict"] * 4, "malformed_snapshot"),
            ("missing snapshot key", TRIAL, ["owned-trial"], missing_key, "malformed_snapshot"),
            ("extra snapshot key", TRIAL, ["owned-trial"], extra_key, "malformed_snapshot"),
            ("non-dict containers", TRIAL, ["owned-trial"], bad_containers_type, "malformed_snapshot"),
            ("invalid container id", TRIAL, ["owned-trial"], bad_container_id, "invalid_container_id"),
            ("bool timestamp", TRIAL, ["owned-trial"], bool_time, "invalid_timestamp"),
            ("bool host_busy", TRIAL, ["owned-trial"], bool_busy, "invalid_counter"),
            ("bool host_total", TRIAL, ["owned-trial"], bool_total, "invalid_counter"),
            ("bool docker_cpu_cores", TRIAL, ["owned-trial"], bool_cores, "invalid_capacity"),
            ("nan docker_cpu_cores", TRIAL, ["owned-trial"], nan_cores, "invalid_capacity"),
            ("inf docker_cpu_cores", TRIAL, ["owned-trial"], inf_cores, "invalid_capacity"),
            ("oversized docker_cpu_cores", TRIAL, ["owned-trial"], oversized, "invalid_capacity"),
            ("zero docker_cpu_cores", TRIAL, ["owned-trial"], zero_cores, "invalid_capacity"),
            ("bool container cpu", TRIAL, ["owned-trial"], bool_container_cpu, "invalid_counter"),
        ):
            with self.subTest(case=label):
                result = reduce_outside_load(trial_id, owned, stream)
                self.assertFalse(result.usable)
                self.assertEqual(result.reason, expected_reason)
                self.assertEqual(result.samples, ())

    def test_exported_constants_match_contract(self):
        self.assertEqual(PHASES, ("before", "active", "after"))
        self.assertEqual(
            SAMPLE_FIELDS,
            frozenset(("trial_id", "observed_ns", "phase", "host_load", "docker_load", "container_ids")),
        )
        self.assertEqual(
            SNAPSHOT_FIELDS,
            frozenset(("trial_id", "phase", "observed_ns", "host_busy", "host_total", "docker_cpu_cores", "containers")),
        )


if __name__ == "__main__":
    unittest.main()
