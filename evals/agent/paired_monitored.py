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
           "settled", "min_available", "min_disk", "max_pressure", "max_swapouts",
           "max_guest_swap", "max_node_swap", "event_changes", "pageouts", "recheck",
           "evidence", "recovery", "restored"}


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


def _review(data, grant, previous, last_at):
    review, current = data["recheck"], uint(data["pageouts"])
    if current == previous:
        require(review is None)
        return
    require(current > previous and type(review) is dict)
    require(review.keys() == {"prior", "current", "flat", "isolated", "steady", "owner", "subject",
                              "start_ns", "end_ns", "evidence", "independent", "samples"})
    require(review["subject"] == grant.subject)
    require(uint(review["prior"]) == previous and uint(review["current"]) == current)
    require(all(review[k] is True for k in ("owner", "isolated", "steady")))
    require(all(wire._hex(review[k], 64) for k in ("evidence", "independent")))
    require(review["evidence"] != review["independent"])
    origin, until = uint(data["since_ns"]), uint(data["at_ns"])
    start, end = uint(review["start_ns"]), uint(review["end_ns"])
    require(max(origin, last_at) <= start < end <= until)
    rows = review["samples"]
    require(type(rows) is list and len(rows) == uint(review["flat"]) == 3)
    prior = prior_at = compressed = None
    for row in rows:
        require(type(row) is dict and row.keys() == {"scheduled_ns", "at_ns", "pageouts", "swapouts",
                                                    "pressure", "compressions"})
        slot, at = uint(row["scheduled_ns"]), uint(row["at_ns"])
        require(start <= slot <= at <= end and at < slot + 2 * NS)
        require((slot - origin) % (2 * NS) == 0 and (prior is None or slot == prior + 2 * NS))
        require(prior_at is None or at - prior_at <= data["max_gap_ns"])
        require(uint(row["pressure"]) == 1 and uint(row["swapouts"]) == grant.swapouts)
        require(uint(row["pageouts"]) == current)
        value = uint(row["compressions"])
        require(compressed is None or value == compressed)
        prior, prior_at, compressed = slot, at, value
    require(until - rows[-1]["at_ns"] < 5 * NS)


def _authority(grant, phase, asset, proof, used):
    clearance = proof["clearance"]
    if phase not in wire.RECOVERY_PHASES:
        require(clearance is None)
        return grant.expires_ns
    require(type(clearance) is dict and clearance.keys() == {"subject", "asset", "phase", "receipt", "expires_ns"})
    require(clearance["subject"] == grant.subject and clearance["phase"] == phase)
    require(wire._hex(asset, 64) and clearance["asset"] == asset)
    receipt = clearance["receipt"]
    require(wire._hex(receipt, 64) and receipt not in used | {grant.execution, grant.slot})
    return uint(clearance["expires_ns"])


def _cutoff(proof, expires):
    end = min(proof["first_ns"] + 5 * NS, expires)
    if proof["recheck"] is not None:
        end = min(end, proof["recheck"]["samples"][-1]["at_ns"] + 5 * NS)
    return end


class _Series:
    """Independent state for each endpoint, including both samples of every challenge."""

    def __init__(self, grant, verify):
        require(callable(verify))
        self.grant, self.verify = grant, verify
        self.previous, self.last_at, self.since = grant.pageouts, 0, None
        self.extremes = (wire.MAX_INTEGER, wire.MAX_INTEGER, 0)

    def check(self, phase, data, floor, now, pageouts, extremes):
        require(type(data) is dict and data.keys() == MONITOR)
        require(data["subject"] == self.grant.subject and wire._hex(data["evidence"], 64))
        at = uint(data["at_ns"])
        require(uint(data["since_ns"]) == self.since and self.last_at < at <= now < at + 5 * NS)
        require(uint(data["cadence_ns"]) == 2 * NS and extremes[2] <= uint(data["max_gap_ns"]) < 5 * NS)
        require(data["continuous"] is True and data["healthy"] is True and data["settled"] is True)
        require(data["recovery"] is (phase in wire.RECOVERY_PHASES))
        count = uint(data["restored"])
        require(count >= 3 if phase == "handback" else count == 0)
        require(uint(data["pageouts"]) == pageouts)
        ram, disk = uint(data["min_available"]), uint(data["min_disk"])
        require(RAM < ram <= extremes[0] and floor <= disk <= extremes[1])
        require(uint(data["max_pressure"]) == 1 and uint(data["max_swapouts"]) == self.grant.swapouts)
        require(all(uint(data[k]) == 0 for k in ("max_guest_swap", "max_node_swap", "event_changes")))
        _review(data, self.grant, self.previous, self.last_at)
        return ram, disk, data["max_gap_ns"]

    def validate(self, phase, proof, floor, readings, start, now, deadline):
        pageouts = readings["pageouts"]
        if self.since is None:
            require(phase == "preflight" and pageouts == self.grant.pageouts)
            self.since = uint(proof["since_ns"])
            require(0 < self.since <= start)
        early, windows = proof["early"], proof["windows"]
        require(type(early) is dict and early.keys() == MONITOR - {"recheck"})
        require(type(windows) is list and len(windows) == 2)
        require(uint(proof["first_ns"]) == early["at_ns"] < uint(proof["at_ns"]))
        extremes, previous_end = self.extremes, start
        for data, window in zip((early | {"recheck": proof["recheck"]}, {k: proof[k] for k in MONITOR}), windows):
            require(type(window) is dict and window.keys() == {"begin", "read", "end", "ram", "disk"})
            require(previous_end <= uint(window["begin"]) <= uint(window["read"]) <= uint(data["at_ns"])
                    <= uint(window["end"]) <= now)
            previous_end = window["end"]
            extremes = self.check(phase, data, floor, now, pageouts, extremes)
            require(extremes[0] <= uint(window["ram"]) and extremes[1] <= uint(window["disk"]))
        require(early["at_ns"] < windows[1]["read"])
        require(min(w["ram"] for w in windows) == readings["guest_available_bytes"])
        require(min(w["disk"] for w in windows) == readings["docker_free_bytes"])
        if proof["recheck"] is not None:
            review = deepcopy(proof["recheck"])
            limit = _cutoff(proof, deadline)
            require(now < limit and self.verify(self.grant, review, limit) is True)
            require(image._encoded(review) == image._encoded(proof["recheck"]))
        self.extremes, self.previous, self.last_at = extremes, pageouts, proof["at_ns"]


@dataclass(frozen=True)
class Measurement:
    # An ordinary Parent accepts only exact parent.Observed values.
    observed: parent.Observed
    proof: dict
    acknowledge: object = None


class MonitoredObserver(obs.Observer):
    approval_type = Grant
    fields = obs.PROJECTION | {"monitor"}

    def __init__(self, ownership, approval, *, custody, journal, resources, claim, recover,
                 paging, verify_pageouts, read, validated=None, **kwargs):
        require(callable(paging) and callable(read))
        require(validated is None or callable(validated))
        self._validated = validated
        self._reader = read
        super().__init__(ownership, approval, paging=paging, read=self._timed_read, **kwargs)
        self._identity = dict(custody=custody, journal=journal, resources=resources)
        require(approval.subject == subject(ownership, **self._identity) and callable(claim))
        require(callable(recover))
        self._claim, self._recover = claim, recover
        self._used = set()
        self._claimed = self._attempted = False
        self._series = _Series(approval, verify_pageouts)

    def _checks(self, phase, checks):
        require(type(checks) is dict and checks.keys() == obs.CHECKS)
        require(all(value is (key not in UNBOUNDED) for key, value in checks.items()))

    def _host(self, deadline):
        actual = self._paging(deadline)
        require(type(actual) is tuple and len(actual) == 3 and all(wire._integer(n) for n in actual))
        require(actual[:2] == (1, self.approval.swapouts))
        if self._current is None:
            self._current = actual[2]
        require(self._current == actual[2])
        return self._current

    def _timed_read(self, phase, deadline):
        begin = time.monotonic_ns()
        sample = self._reader(phase, deadline)
        end = time.monotonic_ns()
        data = sample["monitor"]
        require(type(data) is dict and data.keys() == MONITOR)
        require(begin <= uint(sample["at_ns"]) <= uint(data["at_ns"]) <= end < deadline)
        self._windows.append(dict(begin=begin, read=sample["at_ns"], end=end))
        return sample

    def _project(self, phase, first, last, size):
        grant = self.approval
        floor, entry = _floors(phase, size, grant.growth_bytes, grant.overhead_bytes)
        rows = first["guest"], last["guest"]
        require(rows[0] is not rows[1])
        for window, row in zip(self._windows, rows):
            window.update(ram=budget._reading(row, grant.node), disk=row["disk_bytes"])
        available = min(window["ram"] for window in self._windows)
        free = min(window["disk"] for window in self._windows)
        require(rows[0]["events"] == rows[1]["events"] and available > RAM and free >= entry)
        early, late = first["monitor"], last["monitor"]
        # The review is identical for both observations. Send it once in the bounded frame.
        require(image._encoded(early["recheck"]) == image._encoded(late["recheck"]))
        self._proof = deepcopy(late) | dict(
            windows=self._windows, first_ns=early["at_ns"],
            early={k: deepcopy(early[k]) for k in MONITOR - {"recheck"}}, expires_ns=grant.expires_ns)
        result = dict(guest_swap_bytes=0, guest_available_bytes=available,
                      production_headroom_bytes=HEADROOM, docker_free_bytes=free)
        self._series.validate(phase, self._proof, floor, dict(result, pageouts=self._current),
                              self._start, time.monotonic_ns(), self._deadline)
        return result

    def __call__(self, phase, start, deadline):
        grant = self.approval
        require(subject(self.ownership, **self._identity) == grant.subject)
        recovery = phase in wire.RECOVERY_PHASES
        if not recovery:
            deadline = min(deadline, grant.expires_ns)
        obs.remaining(deadline)
        if phase == "preflight":
            require(not self._attempted)
            self._attempted = True
            require(self._claim(grant, deadline) is True)
            self._claimed = True
        require(self._claimed)
        self._current, self._windows = None, []
        self._start, self._deadline = start, deadline
        result = super().__call__(phase, start, deadline)
        require(phase != "preflight" or self._current == grant.pageouts)
        limit = _cutoff(self._proof, deadline)
        obs.remaining(limit)
        self._proof["clearance"] = None
        if recovery:
            self._proof["clearance"] = deepcopy(self._recover(grant, phase, result.asset, limit))
        expires = _authority(grant, phase, result.asset, self._proof, self._used)
        obs.remaining(min(limit, expires))
        if recovery:
            self._used.add(self._proof["clearance"]["receipt"])
        acknowledge = None
        if self._validated is not None:
            commit = self._validated(phase, deepcopy(self._proof))
            require(callable(commit))

            def acknowledge():
                obs.remaining(min(limit, expires))
                require(commit() is True)

        return Measurement(result, self._proof, acknowledge)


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
        self._proof, self._acknowledge = sample.proof, sample.acknowledge
        return super()._check_observation(req, sample.observed)

    def _same_paging(self, paging):
        # Retain the baseline even when both authorities approved a change.
        return paging == (self._paging[0], self._proof["pageouts"])

    def answer(self, challenge):
        self._proof = self._acknowledge = None
        reply = super().answer(challenge)
        # Parent checks cancellation, assets, admissibility and deadline after
        # observing. A denied pair must stay unresolved through later recovery.
        if reply["decision"] == "allow" and self._acknowledge is not None:
            try:
                self._acknowledge()
            except Exception:
                self._stop("invalid")
        return reply | {"monitor": self._proof}


class MonitoredGate(wire.Gate):
    """Explicit driver injection only. A strict peer cannot answer a measured challenge."""

    def __init__(self, fd, *, grant, verify_recovery, verify_pageouts, **kwargs):
        super().__init__(fd, **kwargs)
        if (type(grant) is not Grant or self._binding["task"] != "F1"
                or not callable(verify_recovery) or not callable(verify_pageouts)):
            self.close()
            raise wire.Refused("invalid")
        self._grant, self._verify = grant, verify_recovery
        self._used = set()
        self._series = _Series(grant, verify_pageouts)
        self._binding.update(mode=MODE, ticket=ticket(grant))
        self._proof = None

    def _timeout(self, requested):
        # Gate.consume rechecks after the final inventory read, right at launch.
        remaining = super()._timeout(requested)
        if self._proof is not None:
            end = self._end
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
            extra = {"early", "first_ns", "windows", "expires_ns", "clearance"}
            require(type(proof) is dict and proof.keys() == MONITOR | extra)
            grant = self._grant
            require(proof["subject"] == grant.subject and uint(proof["expires_ns"]) == grant.expires_ns)
            require(readings["swapouts"] == grant.swapouts and readings["growth_bytes"] == grant.growth_bytes)
            require(readings["overhead_bytes"] == grant.overhead_bytes)
            phase = request["phase"]
            floor, entry = _floors(phase, readings["restore_bytes"], readings["growth_bytes"],
                                   readings["overhead_bytes"])
            require(readings["production_headroom_bytes"] == HEADROOM and readings["docker_free_bytes"] >= entry)
            expires = _authority(grant, phase, request["asset"], proof, self._used)
            require(uint(proof["since_ns"]) <= request["requested_ns"])
            deadline = min(expires, request["requested_ns"] + wire.WINDOW_NS)
            self._series.validate(phase, proof, floor, readings, reply["observed_ns"], self._now(), deadline)
            self._end = _cutoff(proof, deadline)
            require(self._now() < self._end)
            if phase in wire.RECOVERY_PHASES:
                clearance = deepcopy(proof["clearance"])
                require(self._verify(grant, clearance, self._end) is True)
                require(image._encoded(clearance) == image._encoded(proof["clearance"]))
                require(self._now() < self._end)
                self._used.add(clearance["receipt"])
        except Exception:
            # An unavailable issuer cannot authorize a restart or recovery.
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
        finally:
            if len(self.events) > before:
                event = self.events[-1]
                event.update(mode=MODE, ticket=self._binding["ticket"])
                if self._proof is not None:
                    event.update(monitor=self._proof, pageout_review=self._proof["recheck"])
