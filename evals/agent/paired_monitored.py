"""A single, independently authorized F1 exercise. No source of grants or live probes here."""
from copy import deepcopy
from dataclasses import dataclass
import time

from agent import paired_host_budget as budget
from agent import paired_image as image
from agent import paired_observations as obs
from agent import paired_parent as parent
from agent import paired_supervisor as wire
from agent.paired_observations import require, uint
from agent.paired_ownership import Ownership


MODE = "measured-f1-controls-v1"
MANIFEST = "sha256:fe27a1a5205fa0939453e79d0f40c74cb402bad8ea1d42fff7de5e2106e77ce1"
PIN = dict(id="sha256:7e784ba1565a6df3e15f0c47b26629e1f2654ef9fa5f7a7a023039c993fca670",
           manifest=MANIFEST, repo="libercoders/featurebench-specs_seaborn-instance_52738fbb@" + MANIFEST)
OVERLAP = 28_195_860_810
PEAK_DISK = 28_374_061_056
ENTRY = 79_753_908_736
HEADROOM = budget.PRODUCTION_BYTES + budget.AUDIT_HOLDER_BYTES + 4_322_365_440
RAM = HEADROOM + 8 * wire.GIB
NS = 1_000_000_000
UNBOUNDED = {"demand_covered", "engine_bounded", "auxiliary_bounded"}
MONITOR = {"subject", "at_ns", "since_ns", "cadence_ns", "max_gap_ns", "continuous", "healthy",
           "settled", "min_available", "min_disk", "pageouts", "recheck", "evidence", "recovery", "restored"}


def subject(ownership, *, custody, journal, resources):
    """Commit the independently checked baseline and ordered config layers to the grant."""
    require(type(ownership) is Ownership)
    run = ownership.run
    require(type(run) is parent.Binding and run.task == "F1" and run.clients is False)
    require(run.asset is None and run.overlap == OVERLAP)
    require(ownership.pin == PIN and len(ownership.layers) == 19)
    require(all(wire._hex(value, 64) for value in (custody, journal, resources)))
    return image.digest([MODE, vars(run), ownership.before, ownership.pin, ownership.layers,
                         custody, journal, resources])


@dataclass(frozen=True)
class Grant:
    """The owner must independently authenticate and consume the execution and host grants."""
    purpose: str
    execution: str
    slot: str
    subject: str
    expires_ns: int
    system: str
    minimum_end: int
    node: str
    swapouts: int
    pageouts: int
    growth_bytes: int = wire.MINIMUM_MARGIN
    overhead_bytes: int = wire.MINIMUM_MARGIN

    def __post_init__(self):
        require(self.purpose == "execute-f1-controls" and self.execution != self.slot)
        for key in (self.subject, self.execution, self.slot, self.node):
            require(wire._hex(key, 64))
        require(type(self.system) is str and self.system and uint(self.minimum_end))
        require(uint(self.expires_ns) > time.monotonic_ns())
        require(uint(self.growth_bytes) >= wire.MINIMUM_MARGIN and uint(self.overhead_bytes) >= wire.MINIMUM_MARGIN)
        uint(self.swapouts)
        uint(self.pageouts)


def ticket(grant):
    require(type(grant) is Grant)
    return image.digest([MODE, vars(grant)])


def _floors(phase, restore, growth, overhead):
    reserve = uint(restore + wire.RESTORE_RESERVE + growth)
    protected = max(restore + 25 * wire.GIB, reserve)
    continuous = max(wire.DISK_FLOOR, protected)
    if phase == "load":
        return continuous, max(ENTRY, protected + PEAK_DISK, reserve + overhead + OVERLAP)
    return continuous, continuous


def _review(review, previous, current, since, until):
    if current == previous:
        require(review is None)
        return
    require(current > previous and type(review) is dict)
    require(review.keys() == {"prior", "current", "flat", "isolated", "steady", "owner",
                              "start_ns", "end_ns", "evidence", "independent"})
    require(uint(review["prior"]) == previous and uint(review["current"]) == current)
    require(since <= uint(review["start_ns"]) < uint(review["end_ns"]) <= until)
    require(uint(review["flat"]) >= 3 and all(review[k] is True for k in ("owner", "isolated", "steady")))
    require(all(wire._hex(review[k], 64) for k in ("evidence", "independent")))
    require(review["evidence"] != review["independent"])


@dataclass(frozen=True)
class Measurement:
    # An ordinary Parent accepts only exact parent.Observed values.
    observed: parent.Observed
    proof: dict


class MonitoredObserver(obs.Observer):
    approval_type = Grant
    fields = obs.PROJECTION | {"monitor"}

    def __init__(self, ownership, approval, *, custody, journal, resources, claim, **kwargs):
        super().__init__(ownership, approval, **kwargs)
        self._identity = dict(custody=custody, journal=journal, resources=resources)
        require(approval.subject == subject(ownership, **self._identity) and callable(claim))
        self._claim = claim
        self._claimed = False
        self._attempted = False
        self._since = None
        self._last_at = 0
        self._previous = approval.pageouts
        self._last_min = (wire.MAX_INTEGER, wire.MAX_INTEGER)

    def _checks(self, phase, checks):
        require(type(checks) is dict and checks.keys() == obs.CHECKS)
        for key, value in checks.items():
            require(value is (key not in UNBOUNDED))

    def _host(self, deadline):
        actual = self._paging(deadline)
        require(type(actual) is tuple and len(actual) == 3 and all(wire._integer(n) for n in actual))
        require(actual[:2] == (1, self.approval.swapouts))
        if self._current is None:
            self._current = actual[2]
        require(self._current == actual[2])
        return self._current

    def _monitor(self, phase, data, floor, now):
        require(type(data) is dict and data.keys() == MONITOR)
        require(data["subject"] == self.approval.subject and wire._hex(data["evidence"], 64))
        start, at = uint(data["since_ns"]), uint(data["at_ns"])
        if self._since is None:
            require(0 < start <= self._first_request)
            self._since = start
        require(start == self._since and max(start, self._last_at) <= at <= now < at + 5 * NS)
        require(uint(data["cadence_ns"]) == 2 * NS and uint(data["max_gap_ns"]) < 5 * NS)
        require(data["continuous"] is True and data["healthy"] is True and data["settled"] is True)
        require(data["recovery"] is (phase in wire.RECOVERY_PHASES))
        count = uint(data["restored"])
        require(count >= 3 if phase == "handback" else count == 0)
        require(uint(data["pageouts"]) == self._current)
        minimum = uint(data["min_available"]), uint(data["min_disk"])
        require(RAM < minimum[0] <= self._last_min[0] and floor <= minimum[1] <= self._last_min[1])
        _review(data["recheck"], self._previous, self._current, max(start, self._last_at), at)
        return minimum

    def _project(self, phase, first, last, size):
        grant = self.approval
        floor, entry = _floors(phase, size, grant.growth_bytes, grant.overhead_bytes)
        rows = first["guest"], last["guest"]
        require(rows[0] is not rows[1])
        available = min(budget._reading(row, grant.node) for row in rows)
        free = min(row["disk_bytes"] for row in rows)
        require(rows[0]["events"] == rows[1]["events"] and available > RAM and free >= entry)
        early, late = first["monitor"], last["monitor"]
        now = time.monotonic_ns()
        for sample in (early, late):
            self._last_min = self._monitor(phase, sample, floor, now)
        require(early["at_ns"] <= late["at_ns"])
        require(image._encoded(early["recheck"]) == image._encoded(late["recheck"]))
        self._proof = deepcopy(late) | dict(first_ns=early["at_ns"], expires_ns=grant.expires_ns)
        return dict(guest_swap_bytes=0, guest_available_bytes=available,
                    production_headroom_bytes=HEADROOM, docker_free_bytes=free)

    def __call__(self, phase, start, deadline):
        grant = self.approval
        require(subject(self.ownership, **self._identity) == grant.subject)
        deadline = min(deadline, grant.expires_ns)
        obs.remaining(deadline)
        if phase == "preflight":
            require(not self._attempted)
            self._attempted = True
            self._first_request = start
            require(self._claim(grant, deadline) is True)
            self._claimed = True
        require(self._claimed)
        self._current = None
        result = super().__call__(phase, start, deadline)
        require(phase != "preflight" or self._current == grant.pageouts)
        require(time.monotonic_ns() < min(grant.expires_ns, self._proof["first_ns"] + 5 * NS))
        self._previous = self._current
        self._last_at = self._proof["at_ns"]
        return Measurement(result, self._proof)


class MonitoredParent(parent.Parent):
    def __init__(self, observer, *, cancelled=lambda: False):
        require(type(observer) is MonitoredObserver)
        super().__init__(observer.ownership.run, observer, cancelled=cancelled)
        self._ticket = ticket(observer.approval)
        self._proof = None

    def _validate(self, req):
        parent._require(req.get("mode") == MODE and req.get("ticket") == self._ticket)
        return super()._validate({k: v for k, v in req.items() if k not in ("mode", "ticket")})

    def _check_observation(self, req, sample):
        if type(sample) is not Measurement:
            return None
        self._proof = sample.proof
        return super()._check_observation(req, sample.observed)

    def _same_paging(self, paging):
        # The observer checked the transition and both independent receipts.
        # Keep the original baseline in the parent for the entire exercise.
        return paging == (self._paging[0], self._proof["pageouts"])

    def answer(self, challenge):
        self._proof = None
        reply = super().answer(challenge)
        return reply | {"monitor": self._proof}


class MonitoredGate(wire.Gate):
    """Explicit driver injection only. A strict peer cannot answer a measured challenge."""

    def __init__(self, fd, *, ticket, **kwargs):
        super().__init__(fd, **kwargs)
        if not wire._hex(ticket, 64) or self._binding["task"] != "F1":
            self.close()
            raise wire.Refused("invalid")
        self._binding.update(mode=MODE, ticket=ticket)
        self._last_at = 0
        self._since = None
        self._previous = None
        self._proof = None

    def _timeout(self, requested):
        # Gate.consume rechecks after the final inventory read, right at launch.
        remaining = super()._timeout(requested)
        if self._proof is not None:
            end = min(self._proof["first_ns"] + 5 * NS, self._proof["expires_ns"])
            now = self._now()
            if not self._proof["at_ns"] <= now < end:
                raise wire.Refused("stale")
            return min(remaining, (end - now) / NS)
        return remaining

    def _challenge(self, phase, asset, overlap, named):
        if phase in wire.CLIENT_PHASES or phase == "grade" or (phase in wire.ASSET_PHASES and overlap != OVERLAP):
            raise wire.Refused("invalid")
        return super()._challenge(phase, asset, overlap, named)

    def _observation(self, request, reply):
        if type(reply) is not dict or reply.keys() != wire.REPLY_FIELDS | {"monitor"}:
            raise wire.Refused("invalid")
        readings = super()._observation(request, {key: reply[key] for key in wire.REPLY_FIELDS})
        if reply["decision"] != "allow":
            return readings
        proof = reply["monitor"]
        try:
            require(type(proof) is dict and proof.keys() == MONITOR | {"first_ns", "expires_ns"})
            phase = request["phase"]
            floor, entry = _floors(phase, readings["restore_bytes"], readings["growth_bytes"],
                                   readings["overhead_bytes"])
            require(readings["production_headroom_bytes"] == HEADROOM and readings["docker_free_bytes"] >= entry)
            require(readings["pageouts"] == uint(proof["pageouts"]))
            require(uint(proof["min_available"]) > RAM and uint(proof["min_disk"]) >= floor)
            require(all(proof[k] is True for k in ("continuous", "settled", "healthy")))
            require(proof["recovery"] is (phase in wire.RECOVERY_PHASES))
            require(phase != "handback" or uint(proof["restored"]) >= 3)
            start, at = uint(proof["since_ns"]), uint(proof["at_ns"])
            require(uint(proof["cadence_ns"]) == 2 * NS and uint(proof["max_gap_ns"]) < 5 * NS)
            require(wire._hex(proof["evidence"], 64) and wire._hex(proof["subject"], 64))
            if self._since is None:
                self._since = start, proof["subject"]
                self._previous = readings["pageouts"]
            require((start, proof["subject"]) == self._since)
            first = uint(proof["first_ns"])
            require(max(start, self._last_at) <= first <= at <= self._now())
            require(self._now() < min(uint(proof["expires_ns"]), first + 5 * NS))
            _review(proof["recheck"], self._previous, readings["pageouts"], max(start, self._last_at), at)
        except ValueError:
            raise wire.Refused("denied") from None
        self._proof = deepcopy(proof)
        return readings

    def _same_paging(self, paging):
        return paging == (self._paging[0], self._proof["pageouts"])

    def check(self, phase, **kwargs):
        before = len(self.events)
        self._proof = None
        try:
            super().check(phase, **kwargs)
            self._last_at = self._proof["at_ns"]
            self._previous = self._proof["pageouts"]
        finally:
            if len(self.events) > before:
                event = self.events[-1]
                event.update(mode=MODE, ticket=self._binding["ticket"])
                if self._proof is not None:
                    event.update(monitor=self._proof, pageout_review=self._proof["recheck"])
