"""Only invented readings. No driver, filesystem, kernel, child or service access."""
from dataclasses import replace
from time import monotonic_ns
import unittest

from agent import paired_image as image
from agent import paired_monitored as mode
from agent import paired_supervisor as wire
from agent.paired_monitored_fixture import Fixture, NS
from agent.paired_phase_reader import Exit, PhaseReader


class Inputs:
    def __init__(self):
        f = self.fixture = Fixture()
        self.ns = f.at + NS
        self.deadline = self.ns + 20 * NS
        self.exit = Exit(mode.ticket(f.grant), f.grant.subject, 0, self.ns - 1, "3" * 64)
        self.calls = []
        self.mutate = lambda row: None
        self.source = dict(
            holder=self.holder, checks=lambda p, d: self.row["checks"],
            census=self.census, guest=lambda p, d: self.row["guest"], monitor=self.monitor,
            records=f.files, paging=lambda d: f.paging, clock_ms=lambda: 500,
            clock_ns=self.clock, exit_reader=lambda d: self.exit)

    def clock(self):
        self.ns += 1
        return self.ns

    def holder(self, phase, deadline):
        self.row = self.fixture.read(phase, deadline)
        self.calls.append((phase, deadline))
        self.mutate(self.row)
        return {k: self.row[k] for k in ("binding", "approval", "held", "caps")}

    def census(self, phase, deadline):
        return self.row["inventory"], self.row["resources"]

    def monitor(self, phase, deadline):
        return self.row["monitor"] | {"at_ns": self.clock()}

    def reader(self):
        return PhaseReader(self.fixture.owner, self.fixture.grant, **self.source)

    def monitored(self, *, delayed=None):
        # MonitoredObserver brackets each injected sample on this same clock.
        self.source["clock_ns"] = lambda: max(self.ns, monotonic_ns())
        self.source["monitor"] = lambda p, d: self.row["monitor"] | {"at_ns": monotonic_ns()}
        reader = self.reader()
        f = self.fixture
        ports = reader.inputs()
        if delayed is not None:
            validate = ports["validated"]

            def prepare(phase, proof):
                commit = validate(phase, proof)
                if phase == delayed["phase"]:
                    delayed["commit"] = commit
                    raise ValueError("expired before commit")
                return commit

            ports["validated"] = prepare
        observer = mode.MonitoredObserver(f.owner, f.grant, **f.identity, **ports,
                                          claim=f.claim, recover=f.recover,
                                          verify_pageouts=f.verify_pageouts)
        return reader, observer

    def challenge(self, phase, sequence, *, asset=None):
        f = self.fixture
        fields = {k: getattr(f.run, k) for k in ("owner", "run", "task", "commit", "tree", "pins")}
        return dict(fields, mode=mode.MODE, ticket=mode.ticket(f.grant), phase=phase,
                    sequence=sequence, nonce=format(sequence, "032x"), requested_ns=monotonic_ns(),
                    asset=asset, overlap=f.run.overlap if phase in wire.ASSET_PHASES else 0)

    def started(self):
        reader, observer = self.monitored()
        reply = mode.MonitoredParent(observer).answer(self.challenge("preflight", 1))
        if reply["decision"] != "allow":
            raise AssertionError("the initial observation was refused")
        self.exit = replace(self.exit, at_ns=monotonic_ns())
        self.calls.clear()
        return reader


class TestPhaseReader(unittest.TestCase):
    def test_parent_asset_refusal_survives_later_accepted_handback(self):
        # mt#6056: the observed plan is valid but the load challenge names another asset.
        i = Inputs()
        reader, observer = i.monitored()
        parent = mode.MonitoredParent(observer)
        asset = i.fixture.fields["asset"]
        self.assertEqual(parent.answer(i.challenge("preflight", 1))["decision"], "allow")
        self.assertEqual(parent.answer(i.challenge("capacity", 2))["decision"], "allow")
        refused = parent.answer(i.challenge("load", 3, asset="0" * 64))
        self.assertIsNotNone(refused["monitor"])
        self.assertEqual(refused["decision"], "denied")
        returned = parent.answer(i.challenge("handback", 4, asset=asset))
        self.assertEqual(returned["decision"], "allow")
        self.assertEqual(parent.stopped, "denied")
        i.exit = replace(i.exit, at_ns=monotonic_ns())
        with self.assertRaises(ValueError):
            reader.post_exit(i.deadline)

    def test_observation_alone_does_not_accept_a_phase(self):
        i = Inputs()
        reader, observer = i.monitored()
        observer("preflight", monotonic_ns(), i.deadline)
        i.exit = replace(i.exit, at_ns=monotonic_ns())
        with self.assertRaises(ValueError):
            reader.post_exit(i.deadline)

    def test_cancellation_after_both_readings_keeps_the_pair_pending(self):
        i = Inputs()
        reader, observer = i.monitored()
        parent = mode.MonitoredParent(observer, cancelled=lambda: len(i.calls) == 2)
        reply = parent.answer(i.challenge("preflight", 1))
        self.assertEqual(reply["decision"], "cancelled")
        self.assertIsNotNone(reply["monitor"])
        self.assertEqual(len(i.calls), 2)
        i.exit = replace(i.exit, at_ns=monotonic_ns())
        with self.assertRaises(ValueError):
            reader.post_exit(i.deadline)

    def test_refused_interval_cannot_become_the_post_exit_baseline(self):
        # mt#6056: a refused second challenge used to seed all three return reads.
        for fault in ("unreviewed_pageouts", "discontinuity"):
            with self.subTest(fault=fault):
                i = Inputs()
                reader, observer = i.monitored()
                parent = mode.MonitoredParent(observer)
                request = i.challenge("preflight", 1)
                self.assertEqual(parent.answer(request)["decision"], "allow")
                if fault == "unreviewed_pageouts":
                    i.fixture.paging = (1, 11, 13)
                else:
                    i.mutate = lambda row: row["monitor"].update(continuous=False)
                with self.assertRaises(ValueError):
                    observer("capacity", monotonic_ns(), i.deadline)
                end = request["requested_ns"] + wire.WINDOW_NS
                self.assertEqual(i.calls, [("preflight", end)] * 2 + [("capacity", i.deadline)] * 2)
                i.mutate = lambda row: None
                i.exit = replace(i.exit, at_ns=monotonic_ns())
                with self.assertRaises(ValueError):
                    reader.post_exit(i.deadline)

    def test_prepared_validation_cannot_be_committed_after_an_incomplete_return(self):
        pending = []

        def interrupted(phase, proof):
            pending.append(ports["validated"](phase, proof))
            # A final deadline refusal leaves the prepared commit unused.
            raise ValueError("expired before commit")

        i = Inputs()
        i.source.update(clock_ns=monotonic_ns,
                        monitor=lambda p, d: i.row["monitor"] | {"at_ns": monotonic_ns()})
        reader, f = i.reader(), i.fixture
        ports = reader.inputs()
        observer = mode.MonitoredObserver(f.owner, f.grant, **f.identity,
                                          **(ports | {"validated": interrupted}),
                                          claim=f.claim, recover=f.recover,
                                          verify_pageouts=f.verify_pageouts)
        with self.assertRaisesRegex(ValueError, "expired before commit"):
            observer("preflight", monotonic_ns(), i.deadline)
        i.exit = replace(i.exit, at_ns=monotonic_ns())
        with self.assertRaises(ValueError):
            reader.post_exit(i.deadline)
        with self.assertRaises(ValueError):
            pending[0]()

    def test_late_commit_cannot_erase_a_gap_after_successful_recovery(self):
        i = Inputs()
        delayed = {"phase": "load"}
        reader, observer = i.monitored(delayed=delayed)
        parent = mode.MonitoredParent(observer)
        asset = i.fixture.fields["asset"]
        self.assertEqual(parent.answer(i.challenge("preflight", 1))["decision"], "allow")
        self.assertEqual(parent.answer(i.challenge("capacity", 2))["decision"], "allow")
        self.assertEqual(parent.answer(i.challenge("load", 3, asset=asset))["decision"], "denied")
        self.assertEqual(parent.answer(i.challenge("handback", 4, asset=asset))["decision"], "allow")
        with self.assertRaises(ValueError):
            delayed["commit"]()
        i.exit = replace(i.exit, at_ns=monotonic_ns())
        with self.assertRaises(ValueError):
            reader.post_exit(i.deadline)

    def test_raw_preflight_does_not_establish_a_return_baseline(self):
        i = Inputs()
        reader = i.reader()
        reader.read("preflight", i.deadline)
        i.exit = replace(i.exit, at_ns=i.clock())
        with self.assertRaises(ValueError):
            reader.post_exit(i.deadline)

    def test_original_ownership_accepts_the_full_controls_sequence(self):
        i = Inputs()
        f, d = i.fixture, i.deadline
        ports = i.reader().inputs()
        # The observer now explicitly confirms each fully checked pair.
        self.assertEqual(set(ports), {"read", "files", "paging", "clock_ms", "validated"})
        self.assertEqual(ports["clock_ms"](), 500)
        self.assertEqual(ports["paging"](d), (1, 11, 12))
        for phase in f.run.phases() + ("cleanup", "handback"):
            early = ports["read"](phase, d)
            status, report, journal = ports["files"](phase, d)
            late = ports["read"](phase, d)
            self.assertEqual(early.keys(), mode.MonitoredObserver.fields)
            self.assertIsNot(early["guest"], late["guest"])
            self.assertLess(early["monitor"]["at_ns"], late["at_ns"])
            self.assertEqual(early["inventory"], late["inventory"])
            self.assertEqual((status, report, journal), f.files(phase, d))
            asset = f.owner.check(phase, journal, late["inventory"], late["resources"])
            self.assertEqual(asset, f.fields["asset"] if phase in wire.ASSET_PHASES else None)
        self.assertEqual(len(i.calls), 34)
        self.assertEqual(set(d for _, d in i.calls), {i.deadline})

    def test_each_source_is_required_and_there_is_no_implicit_machine_reader(self):
        i = Inputs()
        for key in i.source:
            with self.subTest(key=key), self.assertRaises(ValueError):
                PhaseReader(i.fixture.owner, i.fixture.grant, **(i.source | {key: None}))

    def test_wrong_incarnation_or_phase_inventory_cannot_be_relabelled(self):
        for phase, mutation in (
            ("preflight", lambda r, f: r.update(inventory=f.after)),
            ("cleanup", lambda r, f: r.update(inventory=f.before)),
            ("load", lambda r, f: r.update(held=r["held"][::-1])),
            ("capacity", lambda r, f: r.update(binding=replace(f.run, run="1" * 32))),
            ("measure", lambda r, f: r.update(approval=replace(f.grant, slot="2" * 64))),
            ("reference", lambda r, f: r.update(resources={"client": "active"})),
            ("control_grade", lambda r, f: r["checks"].update(jobs_clear=False)),
        ):
            i = Inputs()
            i.mutate = lambda row: mutation(row, i.fixture)
            with self.subTest(phase=phase), self.assertRaises(ValueError):
                i.reader().read(phase, i.deadline)

    def test_reused_monitor_and_late_record_return_are_rejected(self):
        i = Inputs()
        i.source["monitor"] = lambda p, d: i.row["monitor"] | {"at_ns": i.fixture.at}
        with self.assertRaises(ValueError):
            i.reader().read("preflight", i.deadline)

        def late(phase, deadline):
            i.ns = deadline
            return i.fixture.files(phase, deadline)

        i.source["records"] = late
        with self.assertRaises(ValueError):
            i.reader().files("preflight", i.deadline)

    def test_post_exit_uses_three_new_inventories_and_preserves_failure(self):
        for code in (0, 1, -9):
            i = Inputs()
            i.exit = replace(i.exit, code=code)
            reader = i.started()
            proof = reader.post_exit(i.deadline)
            self.assertEqual(proof.exit, i.exit)
            self.assertEqual(proof.inventory_sha256, image.digest(i.fixture.before))
            self.assertEqual(len(proof.inventories_ns), 3)
            self.assertEqual(i.calls, [("handback", i.deadline)] * 3)
            times = (proof.exit.at_ns,) + proof.inventories_ns
            self.assertTrue(all(a < b for a, b in zip(times, times[1:])))
            self.assertLessEqual(times[-1], proof.checked_ns)
            self.assertLess(proof.checked_ns, i.deadline)
            with self.assertRaises(ValueError):
                reader.post_exit(i.deadline)

    def test_missing_or_foreign_exit_never_counts_as_return(self):
        for fields in (None, dict(code=True), dict(subject="0" * 64), dict(ticket="1" * 64),
                       dict(at_ns=2**62), dict(evidence="")):
            i = Inputs()
            reader = i.started()
            i.exit = None if fields is None else replace(i.exit, **fields)
            with self.subTest(fields=fields), self.assertRaises(ValueError):
                reader.post_exit(i.deadline)
            self.assertEqual(i.calls, [])

    def test_return_cannot_begin_a_fresh_monitor_after_exit(self):
        i = Inputs()
        with self.assertRaises(ValueError):
            i.reader().post_exit(i.deadline)

    def test_an_overrun_stops_before_the_next_source(self):
        i = Inputs()
        calls = []

        def slow_holder(phase, deadline):
            held = i.holder(phase, deadline)
            i.ns = deadline
            return held

        def checks(phase, deadline):
            calls.append(phase)
            return i.row["checks"]

        i.source.update(holder=slow_holder, checks=checks)
        with self.assertRaises(ValueError):
            i.reader().read("preflight", i.deadline)
        self.assertEqual(calls, [])

    def test_late_exit_read_cannot_start_a_new_census_or_paging_check(self):
        i = Inputs()
        calls = []

        def late(deadline):
            i.ns = deadline
            return i.exit

        i.source.update(exit_reader=late, paging=lambda d: calls.append(d) or i.fixture.paging)
        reader = i.started()
        calls.clear()
        with self.assertRaises(ValueError):
            reader.post_exit(i.deadline)
        self.assertEqual(calls, [])
        self.assertEqual(i.calls, [])

    def test_changed_paging_after_worker_exit_keeps_recovery_unconfirmed(self):
        i = Inputs()
        reader = i.started()
        i.fixture.paging = (1, 11, 13)
        with self.assertRaises(ValueError):
            reader.post_exit(i.deadline)
        self.assertEqual(i.calls, [])

    def test_each_return_read_must_show_original_inventory_health_and_continuity(self):
        for index in (1, 2, 3):
            for change in (lambda r: r.update(inventory=i.fixture.after),
                           lambda r: r["checks"].update(services_healthy=False),
                           lambda r: r["monitor"].update(continuous=False),
                           lambda r: r["monitor"].update(restored=2),
                           lambda r: r["monitor"].update(since_ns=i.fixture.at + index),
                           lambda r: r["guest"].update(swap_bytes=1)):
                i = Inputs()
                reader = i.started()
                i.mutate = lambda row: change(row) if len(i.calls) == index else None
                with self.subTest(index=index), self.assertRaises(ValueError):
                    reader.post_exit(i.deadline)
