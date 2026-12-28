"""Test the separate F1 supervisor with synthetic monitors and no external services."""
from dataclasses import replace
import time
import unittest
from unittest.mock import patch

from agent import paired_monitored as mode
from agent import paired_parent as parent
from agent import paired_supervisor as wire
from agent.paired_monitored_fixture import Clock, Fixture, ENTRY, NS, RAM, USED, unsafe_readings


class TestSeaborn(unittest.TestCase):
    def test_full_exercise_uses_two_snapshots_per_step_and_no_credit(self):
        f = Fixture()
        f.install()
        phases = f.run.phases() + ("cleanup", "handback")
        self.assertEqual(f.serve(phases), ["accepted"] * len(phases))
        self.assertEqual(phases.count("reference"), 2)
        self.assertEqual(phases.count("control_grade"), 5)
        self.assertEqual(f.read_count, len(phases) * 2)
        self.assertTrue(f.supervisor.finished)
        self.assertIsNone(f.supervisor.stopped)
        self.assertEqual(f.claims, {f.grant.execution})
        for event in f.driver.events:
            self.assertEqual(event["mode"], mode.MODE)
            self.assertEqual(event["production_headroom_bytes"], RAM - 8 * wire.GIB)

    def test_ticket_rejects_substituted_grant_fields_even_with_a_matching_echo(self):
        for key, fields in (("monitor", dict(subject="0" * 64)),
                            ("monitor", dict(expires_ns=time.monotonic_ns() + 120 * NS)),
                            ("observation", dict(swapouts=42)), ("observation", dict(pageouts=13))):
            f = Fixture().connect()
            f.mutate = lambda phase, reply: reply[key].update(fields)
            with self.subTest(fields=fields), self.assertRaises(wire.Refused):
                f.step("preflight")

    def test_pageout_count_alone_cannot_replace_three_stable_samples(self):
        f = Fixture().connect()
        f.step("preflight")
        f.paging = (1, 11, 13)
        start = time.monotonic_ns()
        f.recheck = dict(prior=12, current=13, owner=True, isolated=True, flat=3, steady=True,
                         start_ns=start, end_ns=start + 1, independent="5" * 64, evidence="4" * 64)
        with self.assertRaises(wire.Refused):
            f.step("capacity")

    def test_recovery_needs_a_separate_decision_for_the_exact_phase_and_image(self):
        f = Fixture()
        f.recover = lambda *args: None
        f.connect()
        for phase in f.run.phases():
            f.step(phase)
        with self.assertRaises(wire.Refused):
            f.step("cleanup")

    def test_healthy_endpoints_do_not_replace_interval_evidence(self):
        f = Fixture().connect()
        f.check = lambda row: row["monitor"].pop("max_guest_swap", None)
        with self.assertRaises(wire.Refused):
            f.step("preflight")

    def test_no_implicit_host_reader(self):
        f = Fixture()
        with self.assertRaises((TypeError, ValueError)):
            mode.MonitoredObserver(f.owner, f.grant, **f.identity, read=f.read, files=f.files,
                                   claim=f.claim, recover=f.recover, verify_pageouts=f.verify_pageouts)

    def test_unissued_pageout_receipts_are_not_authority(self):
        with patch.object(time, "monotonic_ns", Clock()) as clock:
            f = Fixture().connect()
            f.step("preflight")
            clock.transition(f)
            f.recheck["independent"] = "d" * 64
            with self.assertRaises(wire.Refused):
                f.step("capacity")

    def test_cached_monitor_cannot_fill_a_second_snapshot(self):
        f = Fixture().connect()
        f.repeat_monitor()
        with self.assertRaises(wire.Refused):
            f.step("preflight")

    def test_driver_rejects_one_monitor_reading_for_two_observations(self):
        f = Fixture().connect()
        f.repeat_reply()
        with self.assertRaises(wire.Refused):
            f.step("preflight")

    def test_driver_rejects_windows_before_reported_collection_start(self):
        for index in (0, 1):
            with self.subTest(index=index), patch.object(time, "monotonic_ns", Clock()):
                f = Fixture().connect()
                f.postdate(index)
                with self.assertRaises(wire.Refused):
                    f.step("preflight")
                self.assertEqual(f.read_count, 2)

    def test_max_gap_cannot_shrink_within_or_between_challenges(self):
        for driver in (False, True):
            for between in (False, True):
                with self.subTest(driver=driver, between=between):
                    f = Fixture().connect()
                    f.gaps(driver, [3, 3, 2, 2] if between else [3, 2])
                    if between:
                        f.step("preflight")
                    with self.assertRaises(wire.Refused):
                        f.step("capacity" if between else "preflight")
        f = Fixture().connect()
        f.gaps(False, [2, 2, 3, 3])
        f.step("preflight")
        f.step("capacity")

    def test_recheck_maximum_covers_the_actual_jitter_on_both_sides(self):
        for driver in (False, True):
            with self.subTest(driver=driver), patch.object(time, "monotonic_ns", Clock()) as clock:
                f = Fixture().connect()
                f.step("preflight")
                clock.transition(f)
                f.understate(driver)
                with self.assertRaises(wire.Refused):
                    f.step("capacity")

    def test_driver_rechecks_the_first_interval_and_the_issued_transition(self):
        for field in ("early", "recheck"):
            with self.subTest(field=field), patch.object(time, "monotonic_ns", Clock()) as clock:
                f = Fixture().connect()
                f.step("preflight")
                clock.transition(f)
                changes = {"max_node_swap": 1} if field == "early" else {"evidence": "1" * 64}
                f.mutate = lambda phase, reply: reply["monitor"][field].update(changes)
                with self.assertRaises(wire.Refused):
                    f.step("capacity")

    def test_future_point_cannot_age_into_validity_during_validation(self):
        for which in (1, 2):
            with self.subTest(which=which), patch.object(time, "monotonic_ns", Clock()) as clock:
                f = Fixture().connect()
                f.future_point(clock, which)
                with self.assertRaises(wire.Refused):
                    f.step("preflight")

    def test_minimum_cannot_exclude_a_measured_low_before_a_larger_restore(self):
        for which in (1, 2):
            for field in ("disk", "ram"):
                with self.subTest(which=which, field=field):
                    f = Fixture().connect()
                    f.omit_low(which, field)
                    with self.assertRaises(wire.Refused):
                        f.step("preflight")
                    f.restore = 28 * wire.GIB
                    with self.assertRaises(wire.Refused):
                        f.step("capacity")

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
        f = Fixture().connect()
        f.step("preflight")
        f.connect()
        with self.assertRaises(wire.Refused):
            f.step("preflight")
        f = Fixture().connect()
        f.mutate = lambda phase, reply: reply.pop("monitor")
        with self.assertRaises(wire.Refused):
            f.step("preflight")

    def test_missing_or_contradictory_facts_in_either_read_stop_progress(self):
        for which in (1, 2):
            for key, changes in unsafe_readings():
                with self.subTest(which=which, key=key, changes=changes), self.assertRaises(wire.Refused):
                    f = Fixture().connect()
                    f.check = lambda row: row[key].update(changes) if f.read_count == which else None
                    f.step("preflight")

    def test_transient_violation_during_load_stops_a_healthy_post_load_snapshot(self):
        for field in ("max_guest_swap", "max_node_swap", "max_pressure", "max_swapouts", "event_changes"):
            with self.subTest(field=field):
                f = Fixture().connect()
                for phase in ("preflight", "capacity", "load"):
                    f.step(phase)
                f.check = lambda row: row["monitor"].update({field: 17})
                with self.assertRaises(wire.Refused):
                    f.step("post_load")
                f.check = lambda row: None
                with self.assertRaises(wire.Refused):
                    f.step("measure")

    def test_disk_refresh_and_no_unsettled_import(self):
        for phase, key, changes in (("load", "guest", dict(disk_bytes=ENTRY - 1)),
                                    ("post_load", "monitor", dict(settled=False)),
                                    ("measure", "monitor", dict(recovery=True)),
                                    ("cleanup", "monitor", dict(recovery=False)),
                                    ("handback", "monitor", dict(restored=2))):
            with self.subTest(phase=phase), self.assertRaises(wire.Refused):
                f = Fixture().connect()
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
        f = Fixture().connect()
        f.step("preflight")
        f.at += 1
        with self.assertRaises(wire.Refused):
            f.step("capacity")

        for paging in ((2, 11,12),(1, 12,12),(1, 11,13),(1, 11,11),(1, 11,12)):
            f = Fixture().connect()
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
                        dict(flat=2), dict(evidence=""), dict(flat=True), dict(start_ns=0), dict(samples=[]),
                        dict(end_ns=0), dict(steady=False), dict(independent=""), dict(subject=USED), {}):
            with self.subTest(invalid=invalid), patch.object(time, "monotonic_ns", Clock()) as clock:
                f = Fixture().connect()
                f.step("preflight")
                clock.transition(f)
                f.recheck.update(invalid)
                if invalid:
                    with self.assertRaises(wire.Refused):
                        f.step("capacity")
                else:
                    f.step("capacity")
                    self.assertEqual(f.verified, 2)
                    self.assertEqual(f.driver.events[-1]["pageout_review"], f.recheck)
                    self.assertEqual(f.driver.events[0]["pageouts"], 12)
                    f.recheck = None
                    f.step("load")
                    self.assertEqual(f.driver.events[-1]["pageouts"], 13)

    def test_pageout_readings_cannot_be_bunched_repeated_or_stale(self):
        for bad in ("pressure", "pageouts", "swapouts", "compressions", "scheduled_ns", "at_ns", "short", "stale"):
            with self.subTest(bad=bad), patch.object(time, "monotonic_ns", Clock()) as clock:
                f = Fixture().connect()
                f.step("preflight")
                clock.transition(f)
                rows = f.recheck["samples"]
                if bad == "stale":
                    clock.ns += 5 * NS
                elif bad == "short":
                    rows[-1]["at_ns"] = rows[1]["at_ns"] + 1
                else:
                    rows[1][bad] = rows[0][bad] if bad.endswith("_ns") else 77
                with self.assertRaises(wire.Refused):
                    f.step("capacity")

    def test_bound_recovery_can_outlast_work_but_cannot_resume_it(self):
        with patch.object(time, "monotonic_ns", Clock()) as clock:
            f = Fixture().connect()
            for phase in f.run.phases()[:4]:
                f.step(phase)
            clock.ns = f.grant.expires_ns
            with self.assertRaises(wire.Refused):
                f.step("measure")
            f.step("cleanup")
            f.step("handback")
            self.assertTrue(f.supervisor.stopped)
            with self.assertRaises(wire.Refused):
                f.driver.ensure()

    def test_missing_mismatched_or_expired_clearance_cannot_authorize_cleanup(self):
        for bad in ("asset", "phase", "subject", "expires_ns", "receipt", "verify", "expired_at_use"):
            with self.subTest(bad=bad):
                f = Fixture().connect()
                for phase in f.run.phases():
                    f.step(phase)
                if bad == "verify":
                    f.trusted = False
                elif bad != "expired_at_use":
                    value = 1 if bad == "expires_ns" else "handback" if bad == "phase" else "0" * 64
                    f.mutate = lambda phase, reply: reply["monitor"]["clearance"].update({bad: value})
                if bad == "expired_at_use":
                    f.driver.check("cleanup", asset=f.fields["asset"], overlap=f.run.overlap)
                    end = f.driver.events[-1]["monitor"]["clearance"]["expires_ns"]
                    f.driver._clock = lambda: end
                    with self.assertRaises(wire.Refused):
                        f.driver.consume("cleanup")
                else:
                    with self.assertRaises(wire.Refused):
                        f.step("cleanup")

    def test_reservation_does_not_reach_an_ordinary_endpoint(self):
        f = Fixture().connect()
        with patch.object(wire, "_private_socket"):
            ordinary = wire.Gate(7, **{k: getattr(f.run, k) for k in
                                       ("owner", "run", "task", "commit", "tree", "pins")})
        ordinary._exchange = f.exchange
        with self.assertRaises(wire.Refused):
            ordinary.check("preflight")
        self.assertFalse(f.claims)
        f = Fixture().connect()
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
                f = Fixture().connect()
                f.mutate = lambda phase, reply: reply["observation"].update({field: value})
                f.step("preflight")

    def test_preparation_scope_cannot_open_recovery_or_mask_failure(self):
        f = Fixture().connect()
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
