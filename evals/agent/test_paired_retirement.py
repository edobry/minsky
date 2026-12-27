"""Synthetic regression tests for pure paired trial retirement checks."""

import copy
import unittest

from agent.paired_retirement import retirement_plan, verify_retired

TRIAL_ID = "trial-42"
OTHER_TRIAL_ID = "trial-other"
RETIREMENT_ORDER = ("provider", "sandbox", "container", "network", "volume", "lease")


def make_item(kind, resource_id, trial_id=TRIAL_ID):
    return {"kind": kind, "id": resource_id, "trial_id": trial_id}


def baseline_before():
    return [
        make_item("container", "base-unlabelled", None),
        make_item("network", "base-other", OTHER_TRIAL_ID),
    ]


def baseline_owned():
    return [
        make_item("lease", "own-lease"),
        make_item("volume", "own-volume"),
        make_item("network", "own-network"),
        make_item("container", "own-container"),
        make_item("sandbox", "own-sandbox"),
        make_item("provider", "own-provider"),
    ]


class DictSubclass(dict):
    pass


class PairedRetirementTest(unittest.TestCase):
    def assert_both_raise_value_error(self, **kwargs):
        with self.assertRaises(ValueError):
            retirement_plan(**kwargs)
        with self.assertRaises(ValueError):
            verify_retired(**kwargs)

    def test_plan_orders_all_kinds_and_excludes_unrelated(self):
        before = baseline_before()
        owned = baseline_owned()
        current = [
            make_item("network", "base-other", OTHER_TRIAL_ID),
            make_item("volume", "own-volume"),
            make_item("provider", "own-provider"),
            make_item("container", "base-unlabelled", None),
            make_item("lease", "own-lease"),
            make_item("container", "own-container"),
            make_item("sandbox", "own-sandbox"),
            make_item("network", "own-network"),
        ]
        before_snap, owned_snap, current_snap = (
            copy.deepcopy(before),
            copy.deepcopy(owned),
            copy.deepcopy(current),
        )
        plan = retirement_plan(
            trial_id=TRIAL_ID, before=before, owned=owned, current=current, revoked=True
        )
        expected = [
            ("provider", "own-provider"),
            ("sandbox", "own-sandbox"),
            ("container", "own-container"),
            ("network", "own-network"),
            ("volume", "own-volume"),
            ("lease", "own-lease"),
        ]
        self.assertEqual(plan, expected)
        self.assertTrue(all(type(entry) is tuple and len(entry) == 2 for entry in plan))
        self.assertEqual([kind for kind, _ in plan], list(RETIREMENT_ORDER))
        self.assertEqual((before, owned, current), (before_snap, owned_snap, current_snap))
        with self.assertRaises(ValueError):
            verify_retired(
                trial_id=TRIAL_ID, before=before, owned=owned, current=current, revoked=True
            )

    def test_interrupted_cleanup_partial_and_complete_retirement(self):
        before = baseline_before()
        owned = baseline_owned()
        partial = [
            make_item("container", "base-unlabelled", None),
            make_item("lease", "own-lease"),
            make_item("network", "base-other", OTHER_TRIAL_ID),
            make_item("container", "own-container"),
        ]
        self.assertEqual(
            retirement_plan(
                trial_id=TRIAL_ID, before=before, owned=owned, current=partial, revoked=True
            ),
            [("container", "own-container"), ("lease", "own-lease")],
        )
        with self.assertRaises(ValueError):
            verify_retired(
                trial_id=TRIAL_ID, before=before, owned=owned, current=partial, revoked=True
            )

        reordered_before = list(reversed(before))
        self.assertEqual(
            retirement_plan(
                trial_id=TRIAL_ID, before=before, owned=owned, current=reordered_before, revoked=True
            ),
            [],
        )
        self.assertIsNone(
            verify_retired(
                trial_id=TRIAL_ID, before=before, owned=owned, current=reordered_before, revoked=True
            )
        )
        self.assertIsNone(
            verify_retired(
                trial_id=TRIAL_ID,
                before=[],
                owned=[make_item("container", "own-only")],
                current=[],
                revoked=True,
            )
        )

    def test_deterministic_ordering_across_reordered_inventories(self):
        before = baseline_before()
        owned = [
            make_item("container", "own-c1"),
            make_item("container", "own-c2"),
            make_item("sandbox", "own-s1"),
        ]
        plan_a = retirement_plan(
            trial_id=TRIAL_ID,
            before=before,
            owned=owned,
            current=before + [owned[2], owned[1], owned[0]],
            revoked=True,
        )
        plan_b = retirement_plan(
            trial_id=TRIAL_ID,
            before=list(reversed(before)),
            owned=owned,
            current=list(reversed(before)) + [owned[0], owned[2], owned[1]],
            revoked=True,
        )
        self.assertEqual(plan_a, plan_b)
        self.assertEqual(
            plan_a, [("sandbox", "own-s1"), ("container", "own-c1"), ("container", "own-c2")]
        )

    def test_requires_keyword_only_arguments(self):
        before = baseline_before()
        owned = [make_item("container", "own-1")]
        with self.assertRaises(TypeError):
            retirement_plan(TRIAL_ID, before, owned, before, True)
        with self.assertRaises(TypeError):
            verify_retired(TRIAL_ID, before, owned, before, True)

    def test_refuses_before_revocation_and_non_literal_true(self):
        before = baseline_before()
        owned = [make_item("container", "own-1")]
        for bad_revoked in (False, None, 1, "true", [True]):
            with self.subTest(revoked=bad_revoked):
                self.assert_both_raise_value_error(
                    trial_id=TRIAL_ID, before=before, owned=owned, current=before, revoked=bad_revoked
                )

    def test_invalid_trial_id_and_inventory_shapes_rejected(self):
        before = baseline_before()
        owned = [make_item("container", "own-1")]
        for bad_trial_id in (None, "", "   ", " trial-42", "trial-42 ", "t\n", 123, True):
            with self.subTest(trial_id=bad_trial_id):
                self.assert_both_raise_value_error(
                    trial_id=bad_trial_id, before=before, owned=owned, current=before, revoked=True
                )

        for field in ("before", "owned", "current"):
            for bad_container in (tuple(before), {"items": before}, None, "bad"):
                kwargs = dict(trial_id=TRIAL_ID, before=before, owned=owned, current=before, revoked=True)
                kwargs[field] = bad_container
                with self.subTest(field=field, bad_container=type(bad_container).__name__):
                    self.assert_both_raise_value_error(**kwargs)

        bad_items = [
            DictSubclass(make_item("container", "own-1")),
            ("container", "own-1", TRIAL_ID),
            {"kind": "container", "id": "own-1"},
            {"kind": "container", "id": "own-1", "trial_id": TRIAL_ID, "extra": "x"},
            make_item("pod", "own-1"),
            make_item("Container", "own-1"),
            make_item(" container", "own-1"),
            make_item("container", ""),
            make_item("container", " own-1"),
            make_item("container", "own-1 "),
            make_item("container", 42),
            make_item("container", "own-1", ""),
            make_item("container", "own-1", " trial-42"),
            make_item("container", "own-1", 123),
        ]
        for bad_item in bad_items:
            with self.subTest(bad_item=bad_item):
                self.assert_both_raise_value_error(
                    trial_id=TRIAL_ID, before=before, owned=[bad_item], current=before, revoked=True
                )

    def test_owned_binding_and_uniqueness_constraints(self):
        before = baseline_before()
        dup_before = [make_item("container", "dup-1", None), make_item("volume", "dup-1", OTHER_TRIAL_ID)]
        cases = [
            ("empty_owned", before, [], before),
            ("unlabelled_owned", before, [make_item("container", "own-1", None)], before),
            ("other_trial_owned", before, [make_item("container", "own-1", OTHER_TRIAL_ID)], before),
            ("owned_present_in_before", before, [make_item("container", "base-unlabelled")], before),
            ("owned_id_reused_diff_kind", before, [make_item("volume", "base-unlabelled")], before),
            ("dup_id_in_before", dup_before, [make_item("container", "own-1")], dup_before),
            ("dup_id_in_owned", before, [make_item("container", "dup"), make_item("volume", "dup")], before),
            (
                "dup_id_in_current",
                before,
                [make_item("container", "own-1")],
                before + [make_item("container", "own-1"), make_item("volume", "own-1")],
            ),
        ]
        for name, b, o, c in cases:
            with self.subTest(case=name):
                self.assert_both_raise_value_error(
                    trial_id=TRIAL_ID, before=b, owned=o, current=c, revoked=True
                )

    def test_forged_labels_id_drift_and_unexpected_changes_rejected(self):
        before = baseline_before()
        owned = [make_item("container", "own-1")]
        cases = [
            ("forged_label_on_before", [make_item("container", "base-unlabelled", TRIAL_ID), before[1]]),
            ("relabelled_before_other", [make_item("container", "base-unlabelled", OTHER_TRIAL_ID), before[1]]),
            ("relabelled_owned_none", before + [make_item("container", "own-1", None)]),
            ("relabelled_owned_other", before + [make_item("container", "own-1", OTHER_TRIAL_ID)]),
            ("unexpected_new_matching_label", before + [make_item("container", "forged-new", TRIAL_ID)]),
            ("unexpected_new_unrelated", before + [make_item("volume", "stray-new", None)]),
            ("owned_id_drift", before + [make_item("container", "own-1-drifted", TRIAL_ID)]),
            ("owned_kind_drift", before + [make_item("volume", "own-1", TRIAL_ID)]),
            ("missing_before_item", [before[0]]),
            ("before_kind_drift", [make_item("volume", "base-unlabelled", None), before[1]]),
        ]
        for name, mutated_current in cases:
            with self.subTest(case=name):
                self.assert_both_raise_value_error(
                    trial_id=TRIAL_ID, before=before, owned=owned, current=mutated_current, revoked=True
                )


if __name__ == "__main__":
    unittest.main()
