"""Synthetic admission-budget tests for the trusted paired benchmark parent."""

import unittest

from agent.paired_host_budget import project
from agent.paired_supervisor import ASSET_PHASES, PHASES

GIB = 2**30
MIB = 2**20
INT64_MAX = 2**63 - 1
NODE = "a" * 64
RESTORE = 24_536_302_080
MINIMUM_MARGIN = GIB + GIB // 2
LOAD_FLOOR = 79_671_643_341
CREDIT_CAP = 1_432_375_296

EVENTS = {
    "low": 0, "high": 0, "max": 66, "oom": 0,
    "oom_kill": 0, "oom_group_kill": 0, "sock_throttled": 0,
}


def sample(**changes):
    return {
        "node": NODE,
        "cap_bytes": 8 * GIB,
        "current_bytes": 3 * GIB,
        "anon_bytes": GIB,
        "swap_bytes": 0,
        "guest_swap_bytes": 0,
        "available_kib": 26 * GIB // 1024,
        "disk_bytes": 90 * GIB,
        "events": dict(EVENTS),
        **changes,
    }


def project_budget(phase="arm", samples=None, **changes):
    return project(
        phase,
        [sample(), sample()] if samples is None else samples,
        **{
            "expected_node": NODE,
            "restore_bytes": RESTORE,
            "overlap_bytes": 12 * GIB if phase in ASSET_PHASES else 0,
            "growth_bytes": MINIMUM_MARGIN,
            "overhead_bytes": MINIMUM_MARGIN,
            "helper_extra_bytes": 0,
            "engine_bytes": 128 * MIB,
            "demand_covered": True,
            **changes,
        },
    )


class HostBudgetTests(unittest.TestCase):
    def test_uses_independent_minima_and_charges_every_reservation(self):
        first = sample(available_kib=26_000_017, disk_bytes=88 * GIB, anon_bytes=800 * MIB)
        second = sample(available_kib=26_081_240, disk_bytes=87 * GIB, anon_bytes=2 * GIB)
        expected = {
            "guest_swap_bytes": 0,
            "guest_available_bytes": 26_624_017_408,
            # 8 + 2.25 + 0.5 GiB, less 800 MiB, plus 16 + 64 + 128 MiB.
            "production_headroom_bytes": 10_921_967_616,
            "docker_free_bytes": 93_415_538_688,
        }

        for readings in ([first, second], [second, first]):
            with self.subTest(first_available=readings[0]["available_kib"]):
                actual = project_budget(samples=readings, helper_extra_bytes=64 * MIB)
                self.assertEqual(actual, expected)
                self.assertTrue(all(type(value) is int for value in actual.values()))

    def test_credit_capped_even_when_both_reads_exceed_historical_floor(self):
        samples = [sample(anon_bytes=2 * GIB), sample(anon_bytes=3 * GIB)]
        expected_headroom = 11_542_724_608 - CREDIT_CAP + 16 * MIB + 128 * MIB

        result = project_budget(samples=samples)

        self.assertEqual(result["production_headroom_bytes"], expected_headroom)

    def test_strict_guest_memory_boundary_for_each_phase(self):
        # Zero anonymous memory leaves the entire 10.75 GiB budget reserved.
        headroom = 11_542_724_608 + 16 * MIB + 128 * MIB
        for phase in sorted(PHASES):
            with self.subTest(phase=phase):
                client_or_setup = phase in {"arm", "client", "native"}
                required = headroom + (14 if client_or_setup else 8) * GIB
                equal = sample(available_kib=required // 1024, anon_bytes=0)
                higher = sample(available_kib=required // 1024 + 1, anon_bytes=0)

                with self.assertRaises(ValueError):
                    project_budget(phase, [equal, higher])

                result = project_budget(phase, [higher, dict(higher, events=dict(EVENTS))])
                self.assertEqual(result["guest_available_bytes"], required + 1024)
                self.assertEqual(result["production_headroom_bytes"], headroom)

    def test_disk_equality_passes_and_one_byte_short_fails(self):
        cases = (
            ("absolute later floor", "arm", RESTORE, 0, 50 * GIB),
            ("larger restore later floor", "post_load", 34 * GIB, 28 * GIB, 57 * GIB + GIB // 2),
            ("absolute load floor", "load", RESTORE, 12 * GIB, LOAD_FLOOR),
            ("larger load reserve", "load", RESTORE, 28 * GIB, RESTORE + 53 * GIB),
        )
        for label, phase, restored, overlap, required in cases:
            with self.subTest(case=label):
                higher = sample(disk_bytes=required + 1)
                exact = sample(disk_bytes=required)
                short = sample(disk_bytes=required - 1)

                result = project_budget(
                    phase, [higher, exact], restore_bytes=restored, overlap_bytes=overlap,
                )
                self.assertEqual(result["docker_free_bytes"], required)
                with self.assertRaises(ValueError):
                    project_budget(
                        phase, [higher, short], restore_bytes=restored, overlap_bytes=overlap,
                    )

    def test_refuses_invalid_phase_overlap_and_independent_demand(self):
        cases = (
            ("unrecognized phase", "unknown", {}),
            ("missing asset overlap", "load", {"overlap_bytes": 0}),
            ("cleanup overlap missing", "cleanup", {"overlap_bytes": 0}),
            ("unexpected overlap", "arm", {"overlap_bytes": 1}),
            ("uncovered demand", "arm", {"demand_covered": False}),
            ("coerced demand", "arm", {"demand_covered": 1}),
            ("zero importer budget", "load", {"engine_bytes": 0}),
            ("zero restore", "arm", {"restore_bytes": 0}),
            ("short growth margin", "arm", {"growth_bytes": MINIMUM_MARGIN - 1}),
            ("short overhead margin", "arm", {"overhead_bytes": MINIMUM_MARGIN - 1}),
        )
        for label, phase, changes in cases:
            with self.subTest(case=label), self.assertRaises(ValueError):
                project_budget(phase, **changes)

    def test_refuses_identity_limit_usage_and_swap_drift(self):
        cases = (
            ("different node", sample(node="b" * 64)),
            ("different cap", sample(cap_bytes=9 * GIB)),
            ("usage exceeds cap", sample(current_bytes=8 * GIB + 1)),
            ("anonymous exceeds usage", sample(current_bytes=GIB - 1)),
            ("node swap", sample(swap_bytes=1)),
            ("guest swap", sample(guest_swap_bytes=1)),
        )
        for label, changed in cases:
            with self.subTest(case=label), self.assertRaises(ValueError):
                project_budget(samples=[sample(), changed])
        for bad_identity in ("a" * 63, "A" * 64, "g" * 64, None):
            with self.subTest(identity=bad_identity), self.assertRaises(ValueError):
                project_budget(
                    samples=[sample(node=bad_identity), sample(node=bad_identity)],
                    expected_node=bad_identity,
                )

    def test_refuses_counter_changes_in_either_direction(self):
        for event, previous in EVENTS.items():
            current = dict(EVENTS, **{event: previous + 1})
            older, newer = sample(), sample(events=current)
            for readings in ([older, newer], [newer, older]):
                with self.subTest(event=event, first=readings[0]["events"][event]):
                    with self.assertRaises(ValueError):
                        project_budget(samples=readings)

    def test_requires_two_complete_plain_records_with_exact_event_fields(self):
        class DictSubclass(dict):
            pass

        class ListSubclass(list):
            pass

        incomplete_record = sample()
        del incomplete_record["current_bytes"]
        incomplete_events = {name: count for name, count in EVENTS.items() if name != "low"}
        unexpected_events = dict(EVENTS, unexpected=0)
        duplicate = sample()
        cases = (
            [],
            [sample()],
            [duplicate, duplicate],
            [sample(), sample(), sample()],
            (sample(), sample()),
            ListSubclass([sample(), sample()]),
            [sample(), DictSubclass(sample())],
            [sample(), incomplete_record],
            [sample(), sample(unexpected=0)],
            [sample(), sample(events=incomplete_events)],
            [sample(), sample(events=unexpected_events)],
            [sample(), sample(events=DictSubclass(EVENTS))],
        )
        for index, readings in enumerate(cases):
            with self.subTest(case=index), self.assertRaises(ValueError):
                project_budget(samples=readings)

    def test_rejects_non_integer_and_out_of_range_values(self):
        class IntSubclass(int):
            pass

        invalid_integers = (False, True, 1.0, "1", None, -1, INT64_MAX + 1, IntSubclass(1))
        sample_fields = (
            "cap_bytes", "current_bytes", "anon_bytes", "swap_bytes",
            "guest_swap_bytes", "available_kib", "disk_bytes",
        )
        input_fields = (
            "restore_bytes", "overlap_bytes", "growth_bytes", "overhead_bytes",
            "helper_extra_bytes", "engine_bytes",
        )
        for value in invalid_integers:
            for field in sample_fields:
                with self.subTest(field=field, value=repr(value)), self.assertRaises(ValueError):
                    project_budget(samples=[sample(), sample(**{field: value})])
            for field in input_fields:
                with self.subTest(field=field, value=repr(value)), self.assertRaises(ValueError):
                    project_budget("load", **{field: value})
            with self.subTest(field="max", value=repr(value)), self.assertRaises(ValueError):
                malformed = dict(EVENTS, max=value)
                project_budget(samples=[sample(events=malformed), sample(events=dict(malformed))])

    def test_rejects_overflow_of_derived_values(self):
        oversized_kib = INT64_MAX // 1024 + 1
        with self.assertRaises(ValueError):
            project_budget(samples=[sample(), sample(available_kib=oversized_kib)])
        for field, phase in (
            ("helper_extra_bytes", "arm"),
            ("engine_bytes", "arm"),
            ("restore_bytes", "arm"),
            ("growth_bytes", "arm"),
            ("overhead_bytes", "load"),
            ("overlap_bytes", "load"),
        ):
            with self.subTest(field=field), self.assertRaises(ValueError):
                project_budget(phase, **{field: INT64_MAX})

    def test_accepts_representable_upper_bounds(self):
        max_kib = INT64_MAX // 1024
        first = sample(available_kib=max_kib, disk_bytes=INT64_MAX)
        second = sample(available_kib=max_kib, disk_bytes=INT64_MAX)

        result = project_budget(samples=[first, second])

        self.assertEqual(result["guest_available_bytes"], max_kib * 1024)
        self.assertEqual(result["docker_free_bytes"], INT64_MAX)


if __name__ == "__main__":
    unittest.main()
