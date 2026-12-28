"""Connect independent F1 observations to MonitoredObserver. No execution or grants."""
from copy import deepcopy
from dataclasses import dataclass

from agent import paired_host_budget as budget
from agent import paired_image as image
from agent import paired_monitored as mode
from agent import paired_observations as obs
from agent import paired_supervisor as wire
from agent.paired_observations import require, uint
from agent.paired_ownership import Ownership


@dataclass(frozen=True)
class Exit:
    """An independently authenticated wait for the original worker, including signals."""

    ticket: str
    subject: str
    code: int
    at_ns: int
    evidence: str


@dataclass(frozen=True)
class PostExit:
    """Evidence for comparison with the holder's wait. This cannot authorize release."""

    exit: Exit
    inventories_ns: tuple[int, int, int]
    inventory_sha256: str
    checked_ns: int
    evidence: str


class PhaseReader:
    """One observer's explicit sources for a controls-only exercise.

    All physical readers are supplied by the independent observer. Each takes
    (phase, absolute_deadline_ns), except paging and exit_reader (deadline only)
    and the two clocks (no arguments). Every call must reacquire its evidence.
    The holder supplies the observed binding, approval, held names and caps.
    The census supplies (full inventory, resources), never an expected view.
    The monitor covers the entire interval, including failed observations.
    records is the trusted Files interface, including the absent-journal check.
    """

    def __init__(self, owner, grant, *, holder, checks, census, guest, monitor, records,
                 paging, clock_ms, clock_ns, exit_reader):
        require(type(owner) is Ownership and type(grant) is mode.Grant)
        require(owner.run.task == "F1" and owner.run.clients is False and owner.pin == mode.PIN)
        require(all(callable(f) for f in (holder, checks, census, guest, monitor,
                                          records, paging, clock_ms, clock_ns, exit_reader)))
        self._owner, self._grant = owner, grant
        self._ticket = mode.ticket(grant)
        self._binding = image.digest(vars(owner.run))
        self._before = image.digest(owner.before)
        self._holder, self._checks, self._census = holder, checks, census
        self._guest, self._monitor, self._records = guest, monitor, records
        self._paging, self._exit = paging, exit_reader
        self._ms, self._ns = clock_ms, clock_ns
        self._raw = self._validated = self._events = None
        self._pending = []
        self._minimum_end = grant.minimum_end
        self._closed = False

    def inputs(self):
        return dict(read=self.read, files=self.files, paging=self._paging, clock_ms=self._ms,
                    validated=self._prepare_validation)

    def _now(self, deadline):
        now = uint(self._ns())
        require(now < uint(deadline))
        return now

    def _acquire(self, source, phase, deadline):
        begin = self._now(deadline)
        value = deepcopy(source(phase, deadline))
        require(begin <= self._now(deadline))
        return value

    def _begin(self, phase, deadline):
        require(phase in self._owner.run.phases() or phase in wire.RECOVERY_PHASES)
        require(mode.ticket(self._grant) == self._ticket)
        require(image.digest(vars(self._owner.run)) == self._binding)
        require(image.digest(self._owner.before) == self._before)
        if phase not in wire.RECOVERY_PHASES:
            require(deadline <= self._grant.expires_ns)
        return self._now(deadline)

    def files(self, phase, deadline_ns):
        require(not self._closed)
        self._begin(phase, deadline_ns)
        records = self._acquire(self._records, phase, deadline_ns)
        require(type(records) is tuple and len(records) == 3)
        status, report, journal = records
        require(type(journal) is list and (not journal) == (phase == "preflight"))
        # Ownership checks the journal prefix and exact loaded plan after both reads.
        self._backup(status, report)
        self._now(deadline_ns)
        return records

    def _backup(self, status, report):
        restore = obs.backup(status, report, system=self._grant.system,
                             minimum_end=self._minimum_end, now_ms=self._ms())
        self._minimum_end = status["kept"]
        return restore

    def read(self, phase, deadline_ns):
        require(not self._closed)
        # Retain incomplete and refused intervals, even if a later recovery
        # challenge succeeds. Only the observer can confirm a complete pair.
        self._pending.append(None)
        row = self._read(phase, deadline_ns)
        self._pending[-1] = (phase, row["at_ns"], self._raw)
        return row

    def _prepare_validation(self, phase, proof):
        """Bind the observer's checked proof before its final deadline check."""
        require(not self._closed and len(self._pending) >= 2)
        early, late = self._pending[-2:]
        require(early is not None and late is not None and late[2] is self._raw)
        first, last = proof["windows"]
        checked = ((phase, first["read"], proof["early"] | {"recheck": proof["recheck"]}),
                   (phase, last["read"], {k: proof[k] for k in mode.MONITOR}))
        require(image._encoded((early, late)) == image._encoded(checked))

        def commit():
            # No further source calls. A stale, repeated or abandoned commit
            # cannot promote another pair or erase an earlier failure.
            require(not self._closed and len(self._pending) >= 2)
            require(self._pending[-2] is early and self._pending[-1] is late)
            require(self._raw is late[2])
            self._validated = late[2]
            del self._pending[-2:]
            return True

        return commit

    def _read(self, phase, deadline):
        start = self._begin(phase, deadline)
        held = self._acquire(self._holder, phase, deadline)
        require(type(held) is dict and held.keys() == {"binding", "approval", "held", "caps"})
        require(type(held["binding"]) is type(self._owner.run))
        require(image.digest(vars(held["binding"])) == self._binding)
        require(mode.ticket(held["approval"]) == self._ticket)
        require(held["held"] == obs.LOCKS and held["caps"] == obs.CAPS)
        require(all(type(n) is int for n in held["caps"]))
        checks = self._acquire(self._checks, phase, deadline)
        require(type(checks) is dict and checks.keys() == obs.CHECKS)
        require(all(v is (k not in mode.UNBOUNDED) for k, v in checks.items()))
        inventory, resources = self._acquire(self._census, phase, deadline)
        at = self._now(deadline)
        require(type(resources) is dict and not resources)
        if phase in ("preflight", "capacity", "load", "handback"):
            require(image.digest(inventory) == self._before)
        else:
            # Ownership checks every layer, tag and user against the actual journal.
            require(inventory[0] == self._owner.before[0] and mode.PIN["id"] in inventory[1])
        guest = self._acquire(self._guest, phase, deadline)
        budget._reading(guest, self._grant.node)
        require(self._events is None or self._events == guest["events"])
        point = self._acquire(self._monitor, phase, deadline)
        end = self._now(deadline)
        require(type(point) is dict and point.keys() == mode.MONITOR)
        require(start <= at <= uint(point["at_ns"]) <= end)
        require(point["subject"] == self._grant.subject and uint(point["since_ns"]) <= start)
        require(point["recovery"] is (phase in wire.RECOVERY_PHASES))
        if self._raw is not None:
            require(point["since_ns"] == self._raw["since_ns"] and self._raw["at_ns"] < at)
        self._raw = deepcopy(point)
        self._events = guest["events"].copy()
        return dict(held, phase=phase, at_ns=at, checks=checks, inventory=inventory,
                    resources=resources, guest=guest, monitor=point)

    def post_exit(self, deadline_ns):
        """One terminal comparison. A failed check stays unresolved, even on a zero exit."""
        require(not self._closed)
        self._closed = True
        last = self._validated
        require(last is not None and not self._pending)
        self._now(deadline_ns)
        result = self._exit(deadline_ns)
        require(type(result) is Exit and result.ticket == self._ticket)
        require(result.subject == self._grant.subject and type(result.code) is int)
        require(wire._hex(result.evidence, 64))
        require(last["at_ns"] < uint(result.at_ns) <= self._now(deadline_ns))

        # No new pageout decision here. A changed counter needs independent review.
        grant = self._grant
        series = mode._Series(grant, lambda *_: False)
        series.since, series.last_at = last["since_ns"], last["at_ns"]
        series.previous = uint(last["pageouts"])
        series.extremes = last["min_available"], last["min_disk"], last["max_gap_ns"]
        def paging():
            self._now(deadline_ns)
            actual = self._paging(deadline_ns)
            require(type(actual) is tuple and all(wire._integer(n) for n in actual))
            require(actual == (1, grant.swapouts, series.previous))

        times = []
        for _ in range(3):
            paging()
            sample = self._read("handback", deadline_ns)
            times.append(sample["at_ns"])
            require(result.at_ns < times[-1])
            status, report, journal = self._acquire(self._records, "handback", deadline_ns)
            self._owner.check("handback", journal, sample["inventory"], sample["resources"])
            floor, _ = mode._floors("handback", self._backup(status, report),
                                    grant.growth_bytes, grant.overhead_bytes)
            point, guest = sample["monitor"], sample["guest"]
            series.extremes = series.check("handback", point, floor, self._now(deadline_ns),
                                           series.previous, series.extremes)
            require(series.extremes[0] <= guest["available_kib"] * 1024)
            require(series.extremes[1] <= guest["disk_bytes"])
            series.last_at = point["at_ns"]
        paging()
        checked = self._now(deadline_ns)
        require(series.last_at <= checked < series.last_at + 5 * mode.NS)
        return PostExit(result, tuple(times), self._before, checked, point["evidence"])
