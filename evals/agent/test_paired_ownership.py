"""Replay the driver's own receipt using only a synthetic image and engine."""
from copy import deepcopy
from dataclasses import replace
import unittest

from agent import paired_image as image
from agent import paired_ownership as own
from agent import paired_parent as parent
from agent.test_paired_parent import binding


def sha(ch):
    return "sha256:" + ch * 64


class NoCalls:
    def check(self, *args, **kwargs):
        pass

    def consume(self, phase):
        pass

    def poll(self):
        return 0


class Lifecycle:
    def __init__(self, *, clients=True):
        self.run = replace(binding(clients), asset=None)
        self.before = ("engine", {sha("a"): (("old:tag",), (), "amd64", (sha("b"),), ("2" * 64,))})
        self.layers = (sha("d"), sha("e"))
        self.pin = dict(id=sha("c"), manifest=sha("f"), repo="local@" + sha("f"))
        self.wanted = self.pin | {"tag": "mt5653-" + "4" * 16 + ":probe"}
        self.journal = [dict(state="bound", owner=self.run.owner, run=self.run.run, task=self.run.task,
                             revision=dict(commit=self.run.commit, evalsTree=self.run.tree), pins=self.run.pins)]
        self.now = self.before
        self.receipt = image.Receipt(lambda: self.now, self.remove, NoCalls(), self.journal.append)
        self.receipt.plan(self.wanted, self.layers, self.run.overlap)

    def remove(self, item, purge):
        assert item == self.wanted and not purge
        self.now = self.before

    def loaded(self):
        self.receipt.started(NoCalls())
        self.receipt.exited(0, 10)
        self.now = self.receipt.after

    def state(self):
        return own.Ownership(self.run, self.before, self.pin, self.layers)


class InventoryTests(unittest.TestCase):
    def test_exact_plan_and_matching_inventory_through_recovery(self):
        e = Lifecycle()
        ledger = e.state()
        self.assertIsNone(ledger.check("preflight", [], e.now, {}))
        self.assertIsNone(ledger.check("capacity", e.journal[:1], e.now, {}))
        self.assertEqual(ledger.check("load", e.journal, e.now, {}), e.receipt.asset)
        e.loaded()
        self.assertEqual(ledger.check("post_load", e.journal, e.now, {}), e.receipt.asset)
        e.receipt.loaded(e.wanted)
        self.assertIsNone(ledger.check("measure", e.journal, e.now, {}))
        self.assertIsNone(ledger.check("arm", e.journal, e.now, {}))
        self.assertIsNone(ledger.check("client", e.journal, e.now, {}))
        trial = "5" * 32
        e.receipt.trial(trial, None)
        self.assertIsNone(ledger.check("native", e.journal, e.now, {trial: "active"}))
        e.receipt.trial(trial, True)
        retired = {trial: "removed"}
        self.assertIsNone(ledger.check("grade", e.journal, e.now, retired))
        self.assertEqual(ledger.check("cleanup", e.journal, e.now, retired), e.receipt.asset)
        e.receipt.finish(False)
        self.assertEqual(e.journal[-1]["state"], "retired")
        self.assertEqual(ledger.check("handback", e.journal[:-1], e.now, retired), e.receipt.asset)

    def test_never_trust_a_digest_or_rewritten_bound_record_from_the_child(self):
        for change in ("pin", "tag", "layer", "before", "owner", "bytes", "digest", "flag"):
            e = Lifecycle()
            journal = deepcopy(e.journal)
            bound, entry = journal
            plan = entry["plan"]
            if change == "pin":
                plan[1]["id"] = sha("0")
            elif change == "tag":
                plan[1]["tag"] = "other"
            elif change == "layer":
                plan[2] = (plan[2][0], (), "amd64", tuple(reversed(e.layers)), ())
            elif change == "before":
                plan[0] = ("other", e.before[1])
            elif change == "owner":
                bound["owner"] = "other"
            elif change == "bytes":
                entry["overlap"] += 1
            elif change == "flag":
                entry["retirementVerified"] = 0
            entry["asset"] = "2" * 64 if change == "digest" else image.digest(plan)
            with self.subTest(change=change), self.assertRaises(ValueError):
                e.state().check("load", journal, e.now, {})

    def test_no_recovery_on_drift_or_while_importer_state_is_ambiguous(self):
        e = Lifecycle()
        ledger = e.state()
        ledger.check("load", e.journal, e.now, {})
        e.receipt.started(NoCalls())
        with self.assertRaises(ValueError):
            ledger.check("cleanup", e.journal, e.receipt.after, {})
        e.receipt.uncertain()
        with self.assertRaises(ValueError):
            ledger.check("handback", e.journal, e.before, {})

    def test_failed_import_recovers_only_real_owned_tag_or_unchanged_inventory(self):
        e = Lifecycle()
        e.receipt.started(NoCalls())
        e.receipt.exited(1, 0)
        with self.assertRaises(ValueError):
            e.state().check("post_load", e.journal, e.receipt.after, {})
        with self.assertRaises(ValueError):
            e.state().check("cleanup", e.journal, ("other", {}), {})
        self.assertEqual(e.state().check("cleanup", e.journal, e.receipt.after, {}), e.receipt.asset)
        self.assertEqual(e.state().check("handback", e.journal, e.before, {}), e.receipt.asset)

    def test_closed_trial_needs_independent_resource_and_image_checks(self):
        e = Lifecycle()
        e.loaded()
        e.receipt.loaded(e.wanted)
        trial = "4" * 32
        e.receipt.trial(trial, None)
        with self.assertRaises(ValueError):
            e.state().check("cleanup", e.journal, e.now, {})
        e.receipt.trial(trial, True)
        for actual in ({}, {trial: "active"}, {"7" * 32: "removed"}):
            with self.subTest(actual=actual), self.assertRaises(ValueError):
                e.state().check("cleanup", e.journal, e.now, actual)
        with self.assertRaises(ValueError):
            e.state().check("cleanup", e.journal, e.before, {trial: "removed"})

    def test_journal_cannot_shrink_or_change_history(self):
        e = Lifecycle()
        e.loaded()
        ledger = e.state()
        ledger.check("post_load", e.journal, e.now, {})
        e.journal[-1]["outputBytes"] += 1
        with self.assertRaises(ValueError):
            ledger.check("cleanup", e.journal, e.now, {})
        with self.assertRaises(ValueError):
            ledger.check("handback", e.journal[:2], e.before, {})

    def test_controls_cannot_introduce_a_client(self):
        e = Lifecycle(clients=False)
        e.loaded()
        e.receipt.loaded(e.wanted)
        e.receipt.trial("1" * 32, None)
        with self.assertRaises(ValueError):
            e.state().check("native", e.journal, e.now, {"1" * 32: "active"})
