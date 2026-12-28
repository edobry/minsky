"""Exercise the monitored grant boundary with an in-memory model of exclusive creation."""
from dataclasses import replace
import os
import stat
import time
from types import SimpleNamespace
import unittest

from agent import paired_grant as grants
from agent import paired_supervisor as wire
from agent import paired_monitored as mode
from agent import paired_image as image
from agent.paired_phase_reader import Exit, PostExit
from agent.test_paired_phase_reader import Inputs
from agent.paired_monitored_fixture import Clock, NS


class Memory:
    """The same private directory is visible to independent consumers."""

    def __init__(self):
        self.root = SimpleNamespace(st_mode=stat.S_IFDIR | 0o700, st_dev=8, st_ino=13, st_uid=42)
        self.files = {}
        self.opened = {}
        self.fail = None
        self.after_sync = lambda: None
        self.confirmed = set()

    def geteuid(self):
        return 42

    def get_inheritable(self, fd):
        return False

    def fstat(self, fd):
        if fd == 7:
            return self.root
        record = self.opened[fd]
        return SimpleNamespace(st_mode=stat.S_IFREG | 0o600, st_dev=8, st_uid=42, st_nlink=1,
                               st_ino=record.number, st_size=len(record.data))

    def open(self, name, flags, mode=0o777, *, dir_fd):
        if dir_fd != 7 or "/" in name or not flags & os.O_NOFOLLOW:
            raise PermissionError
        if flags & os.O_CREAT:
            if not flags & os.O_EXCL or mode != 0o600 or name in self.files:
                raise FileExistsError
            self.files[name] = SimpleNamespace(number=20 + len(self.files), data=b"")
        if name not in self.files:
            raise FileNotFoundError
        fd = max([10, *self.opened]) + 1
        self.opened[fd] = self.files[name]
        return fd

    def write(self, fd, data):
        n = 0 if self.fail == "write" else len(data)
        self.opened[fd].data += data[:n]
        return n

    def read(self, fd, length):
        return self.opened[fd].data[:length]

    def fsync(self, fd):
        if self.fail == ("directory" if fd == 7 else "file"):
            raise OSError("simulated persistence failure")
        if fd == 7:
            self.confirmed.update(self.files)
            self.after_sync()

    def close(self, fd):
        del self.opened[fd]


class TestGrant(unittest.TestCase):
    def setUp(self):
        self.inputs = Inputs()
        self.f = self.inputs.fixture
        self.g = self.f.grant
        self.ticket = mode.ticket(self.g)
        self.now = time.monotonic_ns()
        self.end = self.now + NS
        self.fs = Memory()
        self.decision = dict(ticket=self.ticket, execution=self.g.execution, subject=self.g.subject,
                             slot=self.g.slot, purpose=self.g.purpose, accepted_measured_risk=True,
                             expires_ns=self.g.expires_ns, directory=[8, 13])
        self.slot = dict(ticket=self.ticket, subject=self.g.subject, slot=self.g.slot,
                         active=True, until_ns=self.g.expires_ns + 60 * NS)
        self.records = {}
        self.review = {}

    def checks(self, **override):
        params = dict(clock=lambda: self.now,
                      store=grants.ClaimDirectory(7, (8, 13), fs=self.fs),
                      execution=lambda key, end: self.decision if key == self.g.execution else None,
                      reservation=lambda key, end: self.slot if key == self.g.slot else None,
                      recovery=lambda ticket, phase, asset, end: self.records.get((ticket, phase, asset)),
                      owner_review=lambda key, end: self.review.get(("owner", key)),
                      independent_review=lambda key, end: self.review.get(("independent", key)))
        return grants.GrantChecks(self.f.owner, self.g, self.f.identity, **(params | override))

    def test_single_use_survives_fresh_consumer_and_changed_ticket(self):
        first, concurrent = self.checks(), self.checks()
        self.assertIs(first.claim(self.g, self.end), True)
        self.assertTrue(self.fs.confirmed and not self.fs.opened)
        for checks in (first, concurrent, self.checks()):
            with self.assertRaises((ValueError, FileExistsError)):
                checks.claim(self.g, self.end)
        self.g = replace(self.g, slot="1" * 64)
        for record in (self.slot, self.decision):
            record.update(ticket=mode.ticket(self.g), slot=self.g.slot)
        with self.assertRaises((ValueError, FileExistsError)):
            self.checks().claim(self.g, self.end)

    def test_preparation_and_a_reservation_cannot_authorize_execution(self):
        for source, field, value in ((self.decision, "purpose", "prepare"),
                                     (self.decision, "accepted_measured_risk", 1),
                                     (self.decision, "directory", [8, 14]),
                                     (self.slot, "ticket", "0" * 64),
                                     (self.slot, "active", False),
                                     (self.slot, "until_ns", self.g.expires_ns - 1)):
            original = source[field]
            source[field] = value
            with self.subTest(field=field), self.assertRaises(ValueError):
                self.checks().claim(self.g, self.end)
            source[field] = original
        self.assertFalse(self.fs.files)

    def test_late_or_unconfirmed_claim_is_never_retried(self):
        for fault in ("write", "file", "directory", "late", "withdrawn"):
            self.fs = Memory()
            self.fs.fail = fault
            self.slot["active"] = True
            self.end = self.now + NS
            if fault == "late":
                self.fs.after_sync = lambda: setattr(self, "now", self.end)
            if fault == "withdrawn":
                self.fs.after_sync = lambda: self.slot.update(active=False)
            with self.subTest(fault=fault), self.assertRaises((OSError, ValueError)):
                self.checks().claim(self.g, self.end)
            self.assertFalse(self.fs.opened)
            self.fs.fail = None
            self.fs.after_sync = lambda: None
            self.slot["active"] = True
            with self.assertRaises(FileExistsError):
                self.checks().claim(self.g, self.now + NS)

    def test_frozen_inputs_and_preopened_directory_are_checked_at_use(self):
        for key, replacement in (("st_ino", 14), ("st_uid", 43), ("st_mode", stat.S_IFDIR | 0o755)):
            checks = self.checks()
            value = getattr(self.fs.root, key)
            setattr(self.fs.root, key, replacement)
            with self.subTest(key=key), self.assertRaises(ValueError):
                checks.claim(self.g, self.end)
            setattr(self.fs.root, key, value)
        checks = self.checks()
        self.f.owner.before[1].clear()
        with self.assertRaises(ValueError):
            checks.claim(self.g, self.end)
        self.assertFalse(self.fs.files)

    def issue(self, phase, asset):
        row = self.f.recover(self.g, phase, asset, self.end)
        row["expires_ns"] = self.now + NS
        self.records[self.ticket, phase, asset] = row
        return row

    def test_independent_recovery_may_outlive_execution(self):
        c, gate = self.checks(), self.checks()
        asset = self.f.fields["asset"]
        self.issue("cleanup", asset)
        with self.assertRaises((ValueError, FileNotFoundError)):
            c.recover(self.g, "cleanup", asset, self.end)
        c.claim(self.g, self.end)
        self.now = self.g.expires_ns
        self.end = self.now + NS
        with self.assertRaises(ValueError):
            c.claim(self.g, self.end)
        with self.assertRaises(ValueError):
            c.recover(self.g, "cleanup", asset, self.end)
        for phase in ("cleanup", "handback"):
            expected = self.issue(phase, asset)
            record = c.recover(self.g, phase, asset, self.end)
            self.assertEqual(record, expected)
            self.assertIsNot(record, expected)
            self.assertIs(gate.verify_recovery(self.g, record, self.end), True)
            expected["receipt"] = "2" * 64
            with self.assertRaises(ValueError):
                gate.verify_recovery(self.g, record, self.end)
        with self.assertRaises(ValueError):
            c.recover(self.g, "load", asset, self.end)
        self.slot.update(active=False)
        with self.assertRaises(ValueError):
            c.recover(self.g, "cleanup", asset, self.end)

    def test_pageout_review_needs_both_sources_for_the_exact_readings(self):
        c = self.checks()
        c.claim(self.g, self.end)
        clock = Clock()
        clock.transition(self.f)
        self.now = clock()
        self.end = self.now + NS
        row = self.f.recheck
        self.review["owner", row["evidence"]] = (self.ticket, row)
        with self.assertRaises(ValueError):
            c.verify_pageouts(self.g, row, self.end)
        self.review["independent", row["independent"]] = (self.ticket, row)
        self.assertIs(c.verify_pageouts(self.g, row, self.end), True)
        with self.assertRaises(ValueError):
            c.verify_pageouts(self.g, row | {"prior": 11}, self.end)
        self.review["independent", row["independent"]] = ("0" * 64, row)
        with self.assertRaises(ValueError):
            c.verify_pageouts(self.g, row, self.end)

    def test_existing_protocol_validates_both_sides_with_no_command(self):
        f, observer, gate = self.f, self.checks(clock=time.monotonic_ns), self.checks(clock=time.monotonic_ns)
        for phase in ("cleanup", "handback"):
            self.issue(phase, f.fields["asset"])
        f.claim, f.recover = observer.claim, observer.recover
        f.verify_recovery = gate.verify_recovery
        f.connect()
        for phase in f.run.phases() + ("cleanup", "handback"):
            f.step(phase)
        self.assertTrue(f.supervisor.finished)
        self.assertEqual([row["status"] for row in f.driver.events], ["accepted"] * 17)
        self.assertFalse(self.fs.opened)

    def test_failed_handback_acknowledgment_cannot_finish_the_parent(self):
        f, owner, driver = self.f, self.checks(clock=time.monotonic_ns), self.checks(clock=time.monotonic_ns)
        for phase in ("cleanup", "handback"):
            self.issue(phase, f.fields["asset"])
        commits = []

        def validated(phase, proof):
            def commit():
                commits.append(phase)
                return phase != "handback"
            return commit

        f.verify_recovery = driver.verify_recovery
        f.connect()
        observer = mode.MonitoredObserver(
            f.owner, self.g, **f.identity, read=f.read, files=f.files, paging=lambda deadline: f.paging,
            clock_ms=lambda: 500, claim=owner.claim, recover=owner.recover,
            verify_pageouts=owner.verify_pageouts, validated=validated)
        f.supervisor = mode.MonitoredParent(observer)
        for phase in f.run.phases() + ("cleanup",):
            f.step(phase)
        with self.assertRaises(wire.Refused):
            f.step("handback")
        self.assertEqual(commits, list(f.run.phases()) + ["cleanup", "handback"])
        self.assertEqual(f.supervisor.stopped, "invalid")
        self.assertFalse(f.supervisor.finished)

    def test_linked_reader_and_receipts_preserve_actual_exit(self):
        f, inputs = self.f, self.inputs
        inputs.source.update(clock_ns=time.monotonic_ns,
                             monitor=lambda p, d: inputs.row["monitor"] | {"at_ns": time.monotonic_ns()})
        reader = inputs.reader()
        owner, driver = self.checks(clock=time.monotonic_ns), self.checks(clock=time.monotonic_ns)
        for phase in ("cleanup", "handback"):
            self.issue(phase, f.fields["asset"])
        f.verify_recovery, f.verify_pageouts = driver.verify_recovery, driver.verify_pageouts
        f.connect()
        f.supervisor = mode.MonitoredParent(owner.observer(self.g, reader))
        for phase in f.run.phases() + ("cleanup", "handback"):
            f.step(phase)
        self.assertTrue(f.supervisor.finished)
        waited = grants.Wait(123, 456, -9, time.monotonic_ns())
        inputs.exit = replace(inputs.exit, at_ns=time.monotonic_ns(), code=-9)
        proof = reader.post_exit(self.end)
        saved = lambda ticket, end: ((123, 456), proof) if ticket == self.ticket else None
        self.assertEqual(owner.verify_return(self.g, proof, self.end, worker=(123, 456),
                                             waited=waited, saved=saved), -9)
        self.assertEqual(len(inputs.calls), 37)
        with self.assertRaises(ValueError):
            owner.verify_return(self.g, proof, self.end, worker=(123, 456), waited=waited, saved=saved)

    def test_return_rejects_missing_or_crossed_wait_and_incomplete_restoration(self):
        self.checks().claim(self.g, self.end)
        t = self.now - 10
        result = Exit(self.ticket, self.g.subject, 0, t, "2" * 64)
        proof = PostExit(result, (t+1, t+2, t+3), image.digest(self.f.before), t+4, "4" * 64)
        waited = grants.Wait(10, 13, 0, t)
        def verify(change=proof, actual=waited, stored=proof, worker=(10, 13)):
            saved = lambda ticket, end: (worker, stored)
            return self.checks().verify_return(self.g, change, self.end, worker=(10, 13),
                                               waited=actual, saved=saved)
        self.assertEqual(verify(), 0)
        for kwargs in (dict(stored=None), dict(worker=(10, 14)), dict(actual=replace(waited, code=-9)),
                       dict(actual=replace(waited, pid=20)), dict(actual=replace(waited, at_ns=t+2)),
                       dict(actual=replace(waited, code=False)),
                       dict(stored=replace(proof, evidence="7" * 64))):
            with self.subTest(kwargs=kwargs), self.assertRaises(ValueError):
                verify(**kwargs)
        for row in (replace(proof, checked_ns=self.end),
                    replace(proof, inventories_ns=(t+1, t+2, t+2)),
                    replace(proof, inventory_sha256="f" * 64),
                    replace(proof, exit=replace(result, ticket="3" * 64)),
                    replace(proof, exit=replace(result, subject="2" * 64)),
                    replace(proof, exit=replace(result, code=False)),
                    replace(proof, evidence=result.evidence)):
            with self.subTest(row=row), self.assertRaises(ValueError):
                verify(change=row, stored=row)
