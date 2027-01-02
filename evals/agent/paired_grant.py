"""Consume an independently issued F1 decision and check the two monitored endpoints.

No issuer, file path, clock, service or driver is selected here. The owner supplies
authenticated lookups and a retained, private directory outside the exercise.
"""
from copy import deepcopy
from dataclasses import asdict, dataclass
import os
import stat

from agent import paired_image as image
from agent import paired_monitored as mode
from agent import paired_supervisor as wire
from agent.paired_observations import require, uint
from agent.paired_phase_reader import Exit, PhaseReader, PostExit


@dataclass(frozen=True)
class Wait:
    """The holder's own wait result for the process bound before launch."""

    pid: int
    birth: int
    code: int
    at_ns: int


class ClaimDirectory:
    """One preopened, issuer-bound directory shared across process restarts.

    Even an empty or partial marker prevents reuse. Never unlink a marker to
    recover from a failed write, sync, lost reply or subsequent denial.
    """

    def __init__(self, fd, identity, *, fs):
        self.fd, self.identity, self.fs = uint(fd), identity, fs
        require(type(identity) is tuple and len(identity) == 2)
        for value in identity:
            uint(value)
        self._check()

    def _check(self):
        root = self.fs.fstat(self.fd)
        require(stat.S_ISDIR(root.st_mode) and stat.S_IMODE(root.st_mode) == 0o700)
        require((root.st_dev, root.st_ino) == self.identity)
        require(root.st_uid == self.fs.geteuid() and self.fs.get_inheritable(self.fd) is False)

    def _file(self, fd):
        info = self.fs.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o600)
        require(info.st_dev == self.identity[0] and info.st_uid == self.fs.geteuid())
        require(info.st_nlink == 1 and self.fs.get_inheritable(fd) is False)
        return info

    def _marker(self, key, data, create):
        self._check()
        require(wire._hex(key, 64))
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL if create else os.O_RDONLY
        flags |= os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
        fd = self.fs.open(key, flags, 0o600, dir_fd=self.fd)
        try:
            before = self._file(fd)
            if create:
                require(before.st_size == 0 and self.fs.write(fd, data) == len(data))
                self.fs.fsync(fd)
            else:
                require(before.st_size == len(data) and self.fs.read(fd, len(data) + 1) == data)
            after = self._file(fd)
            require(before.st_ino == after.st_ino and after.st_size == len(data))
            return after.st_ino
        finally:
            self.fs.close(fd)

    def check(self, grant, *, create=False):
        data = image._encoded([mode.ticket(grant), grant.subject, grant.execution, grant.slot])
        keys = grant.execution, grant.slot
        if create:
            written = tuple(self._marker(key, data, True) for key in keys)
            self.fs.fsync(self.fd)
        observed = tuple(self._marker(key, data, False) for key in keys)
        require(observed[0] != observed[1] and (not create or observed == written))
        self._check()


class GrantChecks:
    """Callbacks for MonitoredObserver and MonitoredGate, bound to one original subject.

    Lookups must authenticate their own records and respect the absolute deadline.
    None receives the response it is supposed to corroborate.
    """

    def __init__(self, ownership, grant, identity, *, store, clock, execution, reservation,
                 recovery, owner_review, independent_review):
        self._ticket = mode.ticket(grant)
        self._owner, self._identity = ownership, deepcopy(identity)
        require(mode.subject(ownership, **self._identity) == grant.subject)
        require(type(store) is ClaimDirectory)
        require(all(callable(f) for f in (clock, execution, reservation, recovery,
                                          owner_review, independent_review)))
        self._store, self._clock = store, clock
        self._execution, self._reservation, self._recovery = execution, reservation, recovery
        self._reviews = (owner_review, independent_review)
        self._last = 0
        self._closed = False

    def _current(self, grant, deadline_ns):
        require(not self._closed and mode.ticket(grant) == self._ticket)
        require(mode.subject(self._owner, **self._identity) == grant.subject)
        now = uint(self._clock())
        require(self._last <= now < uint(deadline_ns))
        self._last = now
        return now

    def _reserved(self, grant, deadline_ns, *, starting=False):
        self._current(grant, deadline_ns)
        slot = self._reservation(grant.slot, deadline_ns)
        require(type(slot) is dict)
        until = uint(slot["until_ns"])
        require(slot == dict(ticket=self._ticket, subject=grant.subject, slot=grant.slot,
                             active=True, until_ns=until) and slot["active"] is True)
        require(not starting or grant.expires_ns <= until)
        self._current(grant, min(deadline_ns, until))

    def claim(self, grant, deadline_ns):
        self._current(grant, deadline_ns)
        require(deadline_ns <= grant.expires_ns)
        self._reserved(grant, deadline_ns, starting=True)
        record = self._execution(grant.execution, deadline_ns)
        expected = dict(ticket=self._ticket, execution=grant.execution, subject=grant.subject,
                        slot=grant.slot, purpose=grant.purpose, accepted_measured_risk=True,
                        expires_ns=grant.expires_ns, directory=list(self._store.identity))
        require(type(record) is dict and image._encoded(record) == image._encoded(expected))
        self._current(grant, deadline_ns)
        self._store.check(grant, create=True)
        self._reserved(grant, deadline_ns, starting=True)
        return True

    def _consumed(self, grant, deadline_ns):
        self._current(grant, deadline_ns)
        self._store.check(grant)
        self._reserved(grant, deadline_ns)

    def recover(self, grant, phase, asset, deadline_ns):
        require(phase in wire.RECOVERY_PHASES and wire._hex(asset, 64))
        self._consumed(grant, deadline_ns)
        record = deepcopy(self._recovery(self._ticket, phase, asset, deadline_ns))
        expires = mode._authority(grant, phase, asset, {"clearance": record}, set())
        self._reserved(grant, min(expires, deadline_ns))
        return record

    def verify_recovery(self, grant, clearance, deadline_ns):
        require(type(clearance) is dict)
        saved = image._encoded(clearance)
        record = self.recover(grant, clearance.get("phase"), clearance.get("asset"), deadline_ns)
        require(saved == image._encoded(clearance) == image._encoded(record))
        self._current(grant, min(record["expires_ns"], deadline_ns))
        return True

    def verify_pageouts(self, grant, review, deadline_ns):
        """The existing series checks the cadence, counters and sample windows on both sides."""
        self._consumed(grant, deadline_ns)
        require(type(review) is dict and review["subject"] == grant.subject)
        keys = review["evidence"], review["independent"]
        require(all(wire._hex(key, 64) for key in keys) and keys[0] != keys[1])
        saved = image._encoded(review)
        for lookup, key in zip(self._reviews, keys):
            self._current(grant, deadline_ns)
            response = lookup(key, deadline_ns)
            require(type(response) is tuple and len(response) == 2)
            ticket, row = response
            require(ticket == self._ticket and type(row) is dict and image._encoded(row) == saved)
        require(image._encoded(review) == saved)
        self._reserved(grant, deadline_ns)
        return True

    def observer(self, grant, reader):
        require(type(reader) is PhaseReader and mode.ticket(grant) == self._ticket)
        return mode.MonitoredObserver(self._owner, grant, **self._identity, **reader.inputs(),
                                      claim=self.claim, recover=self.recover,
                                      verify_pageouts=self.verify_pageouts)

    def verify_return(self, grant, record, deadline_ns, *, worker, waited, saved):
        """Compare the independent terminal record with the original holder's wait.

        saved(ticket, deadline_ns) retrieves the authenticated (worker, PostExit)
        pair. Return the signed exit, never permission to release or a verdict.
        """
        try:
            self._consumed(grant, deadline_ns)
            require(type(worker) is tuple and len(worker) == 2 and all(uint(n) > 0 for n in worker))
            require(type(waited) is Wait and type(waited.code) is int)
            require((uint(waited.pid), uint(waited.birth)) == worker)
            require(type(record) is PostExit and type(record.exit) is Exit)
            result = record.exit
            require(result.ticket == self._ticket and result.subject == grant.subject)
            require(type(result.code) is int and result.code == waited.code)
            require(wire._hex(result.evidence, 64) and wire._hex(record.evidence, 64))
            require(record.evidence != result.evidence)
            require(record.inventory_sha256 == image.digest(self._owner.before))
            require(type(record.inventories_ns) is tuple and len(record.inventories_ns) == 3)
            first, second, third = map(uint, record.inventories_ns)
            require(0 < uint(result.at_ns) < first and 0 < uint(waited.at_ns) < first)
            now = self._current(grant, deadline_ns)
            checked = uint(record.checked_ns)
            require(first < second < third <= checked <= now)
            limit = min(deadline_ns, checked + 5 * mode.NS)
            self._current(grant, limit)
            original = image._encoded(asdict(record))
            receipt = saved(self._ticket, limit)
            require(type(receipt) is tuple and len(receipt) == 2)
            process, independent = receipt
            require(type(process) is tuple and image._encoded(process) == image._encoded(worker))
            require(type(independent) is PostExit and type(independent.exit) is Exit)
            require(original == image._encoded(asdict(independent)) == image._encoded(asdict(record)))
            self._reserved(grant, limit)
            return waited.code
        finally:
            self._closed = True
