"""Synthetic owner, journal and driver. No network, engine or account."""
from copy import deepcopy
from dataclasses import replace
import time
import unittest
from unittest.mock import patch

from agent import paired_host_budget as budget
from agent import paired_image as image
from agent import paired_observations as obs
from agent import paired_parent as parent
from agent import paired_supervisor as wire
from agent.paired_ownership import Ownership
from agent import paired_monitored as mode


RESTORE = 24_536_302_080
ENTRY = 79_753_908_736
RAM = 24_471_801_856
NS = 1_000_000_000
USED = "a" * 64


class Fixture:
    def __init__(self):
        self.run = parent.Binding("12345678-1234-1234-1234-123456789abc", "a" * 32,
                                  "F1", "b" * 40, "c" * 40, "d" * 64, None, 28_195_860_810, False)
        self.layers = tuple("sha256:" + format(i, "064x") for i in range(19))
        self.before = ("engine", {"sha256:" + USED: (("prior",), (), "arm64", (), ())})
        self.owner = Ownership(self.run, self.before, mode.PIN, self.layers)
        self.identity = dict(custody="a" * 64, journal="b" * 64, resources="c" * 64)
        self.grant = mode.Grant(purpose="execute-f1-controls", execution="e" * 64, slot="f" * 64,
                                subject=mode.subject(self.owner, **self.identity),
                                expires_ns=time.monotonic_ns() + 60 * NS,
                                system="pg", minimum_end=100, node=USED, swapouts=11, pageouts=12)
        self.paging = (1, 11, 12)
        self.claims = set()
        self.check = lambda sample: None
        self.at = time.monotonic_ns() - NS
        self.read_count = 0
        tag = "mt5653-" + "1" * 16 + ":probe"
        expected = ((tag,), (), "amd64", self.layers, ())
        plan = [self.before, mode.PIN | dict(tag=tag), expected]
        self.after = (self.before[0], self.before[1] | {mode.PIN["id"]: expected})
        self.fields = dict(asset=image.digest(plan), overlap=self.run.overlap, id=mode.PIN["id"],
                           tag=tag, retirementVerified=False)
        self.plan = self.fields | dict(state="planned", plan=plan)
        self.bound = dict(state="bound", task="F1", run=self.run.run, owner=self.run.owner,
                          pins=self.run.pins, revision=dict(commit=self.run.commit, evalsTree=self.run.tree))
        self.restore = RESTORE
        self.mutate = lambda phase, response: None
        self.recheck = None

    def files(self, phase, deadline):
        status = dict(system="pg", at=400, kept=100, safe=dict(end=100, since=2),
                      unprotected=dict(bytes=0, since=2), warnings=[], problems=[], counts={})
        report = dict(system="pg", at=400, broken=False, tests={"b": dict(ok=True, at=320)},
                      backups=[dict(name="b", start=2, finish=315, end=100, restored=self.restore)])
        fields = self.fields | dict(loaderExit=0, outputBytes=16)
        log = [self.bound, self.plan, self.fields | dict(state="started"), fields | dict(state="exited"),
               fields | dict(state="verified"), fields | dict(state="retirement_verified", retirementVerified=True)]
        count = {"preflight": 0, "capacity": 1, "load": 2, "post_load": 4, "handback": 6}.get(phase, 5)
        return status, report, deepcopy(log[:count])

    def claim(self, grant, deadline):
        if grant.execution in self.claims:
            return False
        self.claims.add(grant.execution)
        return True

    def read(self, phase, deadline):
        self.read_count += 1
        guest = dict(node=USED, available_kib=RAM // 1024 + 1, disk_bytes=ENTRY, cap_bytes=8 * wire.GIB,
                     current_bytes=wire.GIB, anon_bytes=wire.GIB, swap_bytes=0, guest_swap_bytes=0,
                     events=dict.fromkeys(budget.EVENT_FIELDS, 0))
        checks = dict.fromkeys(obs.CHECKS, True)
        checks.update(demand_covered=False, engine_bounded=False, auxiliary_bounded=False)
        before = phase in ("preflight", "capacity", "load", "handback")
        record = dict(at_ns=time.monotonic_ns(), phase=phase, binding=self.run, approval=self.grant,
                      checks=checks, caps=obs.CAPS, held=obs.LOCKS, resources={}, guest=guest,
                      inventory=deepcopy(self.before if before else self.after))
        record["monitor"] = dict(subject=self.grant.subject, since_ns=self.at, at_ns=record["at_ns"],
                                 cadence_ns=2 * NS, max_gap_ns=2 * NS, continuous=True, healthy=True,
                                 min_available=RAM + 1, min_disk=50 * wire.GIB, settled=True,
                                 pageouts=self.paging[2], recheck=deepcopy(self.recheck), evidence=USED,
                                 recovery=phase in wire.RECOVERY_PHASES,
                                 restored=3 if phase == "handback" else 0)
        self.check(record)
        return record

    def connect(self):
        reader = mode.MonitoredObserver(self.owner, self.grant, **self.identity, read=self.read, files=self.files,
                                        paging=lambda deadline: self.paging, clock_ms=lambda: 500, claim=self.claim)
        self.supervisor = mode.MonitoredParent(reader)
        self.driver = self.gate()
        self.driver._exchange = self.exchange

    def gate(self):
        with patch.object(wire, "_private_socket"):
            return mode.MonitoredGate(7, ticket=mode.ticket(self.grant),
                                      **{k: getattr(self.run, k) for k in
                                         ("run", "owner", "task", "pins", "commit", "tree")})

    def exchange(self, req):
        reply = self.supervisor.answer(req)
        self.mutate(req["phase"], reply)
        return reply

    def step(self, phase):
        if phase in wire.ASSET_PHASES:
            self.driver.check(phase, asset=self.fields["asset"], overlap=self.run.overlap)
            self.driver.consume(phase)
        else:
            self.driver.check(phase)

class TestSeaborn(unittest.TestCase):
    def test_full_exercise_uses_two_snapshots_per_step_and_no_credit(self):
        f = Fixture()
        f.connect()
        phases = f.run.phases() + ("cleanup", "handback")
        for phase in phases:
            f.step(phase)
        self.assertEqual(phases.count("reference"), 2)
        self.assertEqual(phases.count("control_grade"), 5)
        self.assertEqual(f.read_count, len(phases) * 2)
        self.assertTrue(f.supervisor.finished)
        self.assertIsNone(f.supervisor.stopped)
        self.assertEqual(f.claims, {f.grant.execution})
        for event in f.driver.events:
            self.assertEqual(event["mode"], mode.MODE)
            self.assertEqual(event["production_headroom_bytes"], RAM - 8 * wire.GIB)

    def test_target_and_grant_cannot_drift(self):
        for change in (dict(task="F2"), dict(clients=True), dict(asset=USED), dict(overlap=1),
                       dict(run="1" * 32), dict(commit="1" * 40), dict(pins=USED), dict(tree="2" * 40)):
            with self.subTest(change=change), self.assertRaises(ValueError):
                f = Fixture()
                f.owner.run = replace(f.run, **change)
                f.connect()
        for change in (dict(purpose="prepare"), dict(slot="e" * 64), dict(subject=USED), dict(expires_ns=0)):
            with self.subTest(change=change), self.assertRaises(ValueError):
                f = Fixture()
                f.grant = replace(f.grant, **change)
                f.connect()
        for field in ("custody", "journal", "resources"):
            with self.assertRaises(ValueError):
                f = Fixture()
                f.identity[field] = "9" * 64
                f.connect()
        for field in ("id", "manifest", "repo"):
            with self.assertRaises(ValueError):
                f = Fixture()
                f.owner.pin[field] += "1"
                f.connect()
        f = Fixture()
        f.owner.layers = f.layers[::-1]
        with self.assertRaises(ValueError):
            f.connect()
        f = Fixture()
        f.owner.before = ("other", f.before[1])
        with self.assertRaises(ValueError):
            f.connect()

    def test_no_reuse_or_unsigned_fallback(self):
        f = Fixture()
        f.connect()
        f.step("preflight")
        f.connect()
        with self.assertRaises(wire.Refused):
            f.step("preflight")
        f = Fixture()
        f.connect()
        f.mutate = lambda phase, reply: reply.pop("monitor")
        with self.assertRaises(wire.Refused):
            f.step("preflight")

    def test_missing_or_contradictory_facts_in_either_read_stop_progress(self):
        for which in (1, 2):
            for key, changes in (
                ("guest", dict(available_kib=RAM // 1024)), ("guest", dict(swap_bytes=1)),
                ("guest", dict(guest_swap_bytes=1)), ("guest", dict(disk_bytes=50 * wire.GIB - 1)),
                ("checks", dict(demand_covered=True)), ("checks", dict(engine_bounded=True)),
                ("checks", dict(auxiliary_bounded=True)), ("checks", dict(services_healthy=False)),
                ("checks", dict(locks_held=False)), ("monitor", dict(min_available=RAM)),
                ("monitor", dict(since_ns=True)), ("monitor", dict(min_disk=50 * wire.GIB - 1)),
                ("monitor", dict(at_ns=time.monotonic_ns() - 5 * NS)),
                ("monitor", dict(healthy=False)), ("monitor", dict(continuous=False)),
                ("monitor", dict(max_gap_ns=5 * NS)), ("monitor", dict(subject=USED)),
                ("monitor", dict(cadence_ns=NS)), ("monitor", dict(evidence=""))):
                with self.subTest(which=which, key=key, changes=changes), self.assertRaises(wire.Refused):
                    f = Fixture()
                    f.connect()
                    f.check = lambda row: row[key].update(changes) if f.read_count == which else None
                    f.step("preflight")

    def test_disk_refresh_and_no_unsettled_import(self):
        for phase, key, changes in (("load", "guest", dict(disk_bytes=ENTRY - 1)),
                                    ("post_load", "monitor", dict(settled=False)),
                                    ("measure", "monitor", dict(recovery=True)),
                                    ("cleanup", "monitor", dict(recovery=False)),
                                    ("handback", "monitor", dict(restored=2))):
            with self.subTest(phase=phase), self.assertRaises(wire.Refused):
                f = Fixture()
                f.connect()
                f.check = lambda row: row[key].update(changes) if row["phase"] == phase else None
                for current in f.run.phases() + ("cleanup", "handback"):
                    f.step(current)
        f = Fixture()
        f.restore += 1
        f.connect()
        f.step("preflight")
        f.step("capacity")
        with self.assertRaises(wire.Refused):
            f.step("load")

    def test_host_and_guest_faults_latch(self):
        f = Fixture()
        f.connect()
        f.step("preflight")
        f.at += 1
        with self.assertRaises(wire.Refused):
            f.step("capacity")

        for paging in ((2, 11,12),(1, 12,12),(1, 11,13),(1, 11,11),(1, 11,12)):
            f = Fixture()
            f.connect()
            f.step("preflight")
            f.paging = paging
            if paging == (1, 11,12):
                f.check = lambda s: s["guest"]["events"].update(max=1)
            with self.subTest(paging=paging), self.assertRaises(wire.Refused):
                f.step("capacity")
            f.paging = (1, 11,12)
            with self.assertRaises(wire.Refused):
                f.step("load")
            self.assertFalse(f.supervisor.finished)

    def test_only_independently_confirmed_pageout_can_resume(self):
        for invalid in (dict(prior=11), dict(current=14), dict(owner=False), dict(isolated=False),
                        dict(flat=2), dict(evidence=""), dict(flat=True), dict(start_ns=0),
                        dict(end_ns=0), dict(steady=False), dict(independent=""), {}):
            f = Fixture()
            f.connect()
            f.step("preflight")
            f.paging = (1, 11,13)
            start = time.monotonic_ns()
            f.recheck = dict(prior=12, current=13, owner=True, isolated=True, flat=3, steady=True,
                             start_ns=start, end_ns=max(start + 1, time.monotonic_ns()),
                             independent="5" * 64, evidence="4" * 64) | invalid
            if invalid:
                with self.subTest(invalid=invalid), self.assertRaises(wire.Refused):
                    f.step("capacity")
            else:
                f.step("capacity")
                self.assertEqual(f.driver.events[-1]["pageout_review"], f.recheck)
                self.assertEqual(f.driver.events[0]["pageouts"], 12)
                f.recheck = None
                f.step("load")
                self.assertEqual(f.driver.events[-1]["pageouts"], 13)

    def test_reservation_does_not_reach_an_ordinary_endpoint(self):
        f = Fixture()
        f.connect()
        with patch.object(wire, "_private_socket"):
            ordinary = wire.Gate(7, **{k: getattr(f.run, k) for k in
                                       ("owner", "run", "task", "commit", "tree", "pins")})
        ordinary._exchange = f.exchange
        with self.assertRaises(wire.Refused):
            ordinary.check("preflight")
        self.assertFalse(f.claims)
        f = Fixture()
        f.connect()
        strict = parent.Parent(f.run, lambda *args: self.fail("unexpected observation"))
        f.driver._exchange = strict.answer
        with self.assertRaises(wire.Refused):
            f.step("preflight")

    def test_scope_binds_each_populated_field_and_refuses_malformed_evidence(self):
        for change in (dict(expires_ns=True), dict(slot=""), dict(execution="approve"),
                       dict(growth_bytes=0), dict(overhead_bytes=-1)):
            with self.subTest(change=change), self.assertRaises(ValueError):
                f = Fixture()
                f.grant = replace(f.grant, **change)
                f.connect()
        f = Fixture()
        f.claim = lambda grant, deadline: "approved"
        f.connect()
        with self.assertRaises(wire.Refused):
            f.step("preflight")

    def test_no_admission_from_a_replayed_or_forged_acknowledgement(self):
        for field, value in (("guest_available_bytes", RAM), ("production_headroom_bytes", 1),
                             ("pressure_level", 2), ("guest_swap_bytes", 1)):
            with self.subTest(field=field), self.assertRaises(wire.Refused):
                f = Fixture()
                f.connect()
                f.mutate = lambda phase, reply: reply["observation"].update({field: value})
                f.step("preflight")

    def test_preparation_scope_cannot_open_recovery_or_mask_failure(self):
        f = Fixture()
        f.connect()
        f.step("preflight")
        f.step("capacity")
        f.step("load")
        f.check = lambda s: s["checks"].update(services_healthy=False)
        with self.assertRaises(wire.Refused):
            f.step("post_load")
        f.check = lambda s: None
        with self.assertRaises(wire.Refused):
            f.step("measure")
        self.assertTrue(f.supervisor.stopped)
        self.assertFalse(f.supervisor.finished)
        with self.assertRaises(wire.Refused):
            f.driver.ensure()

    def test_final_inventory_read_cannot_outlive_the_monitor_or_grant(self):
        for limit in ("sample", "grant"):
            with self.subTest(limit=limit):
                f = Fixture()
                if limit == "grant":
                    f.grant = replace(f.grant, expires_ns=time.monotonic_ns() + 3 * NS)
                f.connect()
                f.step("preflight")
                f.step("capacity")
                f.driver.check("load", asset=f.fields["asset"], overlap=f.run.overlap)
                now = f.driver.events[-1]["monitor"]["at_ns"] + 5 * NS
                if limit == "grant":
                    now = f.grant.expires_ns
                f.driver._clock = lambda: now
                with self.assertRaises(wire.Refused) as refusal:
                    f.driver.consume("load")
                self.assertEqual(refusal.exception.status, "stale")
                self.assertEqual(f.driver.events[-1]["status"], "stale")
                with self.assertRaises(wire.Refused):
                    f.driver.ensure()
