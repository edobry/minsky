"""Independent observations for a locked offline exercise. No discovery or implicit grants."""
from dataclasses import dataclass
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import time

from agent import paired_host_budget as budget
from agent import paired_image as image
from agent import paired_parent as parent
from agent import paired_supervisor as wire


def require(condition):
    if not condition:
        raise ValueError("incomplete or unsafe observation")


def uint(value):
    require(wire._integer(value))
    return value


def backup(status, report, *, system, minimum_end, now_ms):
    """Project the newest tested restore size from freshly acquired status and report records."""
    require(type(system) is str and system and uint(now_ms) and uint(minimum_end))
    for doc in (status, report):
        require(type(doc) is dict and doc.get("system") == system)
        require(0 <= now_ms - uint(doc.get("at")) <= 65_000)
    require(status.get("counts") == {} and status.get("problems") == [] and status.get("warnings") == [])
    safe, tail = status.get("safe"), status.get("unprotected")
    require(type(safe) is dict and type(tail) is dict)
    require(uint(status.get("kept")) == uint(safe.get("end")) >= minimum_end)
    require(uint(safe.get("since")) == uint(tail.get("since")) <= status["at"])
    require(uint(tail.get("bytes")) < 16 << 20)
    require(report.get("broken") is False and not {"bad", "trying", "tries"}.intersection(report))
    backups, tests = report.get("backups"), report.get("tests")
    require(type(backups) is list and backups and type(tests) is dict)
    names, finishes = set(), set()
    for entry in backups:
        require(type(entry) is dict)
        name, finish = entry.get("name"), uint(entry.get("finish"))
        require(type(name) is str and name and name not in names and finish not in finishes)
        require(uint(entry.get("start")) <= finish <= report["at"])
        names.add(name)
        finishes.add(finish)
    latest = max(backups, key=lambda row: row["finish"])
    test = tests.get(latest["name"])
    require(type(test) is dict and test.get("ok") is True and "reason" not in test)
    require(latest["finish"] <= uint(test.get("at")) <= report["at"])
    require(0 < uint(latest.get("end")) <= status["kept"] and uint(latest.get("restored")) > 0)
    return latest["restored"]


def remaining(deadline):
    left = uint(deadline) - time.monotonic_ns()
    require(left > 0)
    return left / 10**9


def counters(level, memory):
    def one(label):
        values = re.findall(r"^" + label + r":[ \t]+([0-9]+)\.[ \t]*$", memory, re.M)
        require(len(values) == 1)
        return uint(int(values[0]))

    require(re.fullmatch("[0-9]+", level.strip()))
    return uint(int(level)), one("Swapouts"), one("Pageouts")


def mac(deadline, *, run=subprocess.run):
    """Read two fixed local kernel projections only. Never run a child-supplied command."""
    def command(*args):
        result = run(args, env={"LC_ALL": "C"}, check=True, text=True, capture_output=True,
                     stdin=subprocess.DEVNULL, timeout=remaining(deadline))
        require(not result.stderr)
        return result.stdout

    level = command("/usr/sbin/sysctl", "-n", "kern.memorystatus_vm_pressure_level")
    memory = command("/usr/bin/vm_stat")
    remaining(deadline)
    return counters(level, memory)


def _json(data):
    value = json.loads(data.decode("utf-8"), object_pairs_hook=wire._object,
                       parse_constant=wire._no_noninteger, parse_float=wire._no_noninteger)
    require(type(value) is dict)
    return value


def _read(path, limit, deadline):
    remaining(deadline)
    require(path.resolve(strict=True) == path)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        before = os.fstat(fd)
        require(stat.S_ISREG(before.st_mode) and before.st_nlink == 1 and 0 < before.st_size <= limit)
        data = stream.read(limit + 1)
        after = os.fstat(fd)
        require(len(data) == before.st_size == after.st_size and before.st_mtime_ns == after.st_mtime_ns)
        require(os.path.samestat(after, path.lstat()))
    remaining(deadline)
    return data


@dataclass(frozen=True)
class Files:
    """Explicit trusted paths on the parent's host. No fallback to stored readings."""

    state: Path
    journal: Path

    def __call__(self, phase, deadline):
        try:
            require(phase in wire.PHASES and self.state.is_absolute() and self.journal.is_absolute())
            status, report = (_json(_read(self.state / name, 1 << 20, deadline))
                              for name in ("status.json", "report.json"))
            if phase == "preflight":
                # The output directory must already exist. Reject broken links too.
                require(self.journal.parent.resolve(strict=True) == self.journal.parent)
                try:
                    self.journal.lstat()
                except FileNotFoundError:
                    return status, report, []
                raise ValueError("unexpected existing journal")
            data = _read(self.journal, image.PLAN_LIMIT + (1 << 20), deadline)
            require(data.endswith(b"\n") and data.count(b"\n") <= 14)
            records = [_json(line) for line in data[:-1].split(b"\n")]
            remaining(deadline)
            return status, report, records
        except (OSError, ValueError, RecursionError):
            raise ValueError("local records unavailable") from None


# A trusted owner must supply evidence of coverage for the whole operation.
# Quiet samples cannot establish a cap, a grant, or an exclusion.
CHECKS = frozenset(wire.BOOLEAN_FIELDS) | {
    "demand_covered", "engine_bounded", "auxiliary_bounded", "identity_verified",
    "cgroup_v2", "active_trial_verified", "backup_caps_verified", "no_service_drift",
}
PROJECTION = {"at_ns", "phase", "binding", "approval", "held", "caps", "guest",
              "checks", "inventory", "resources"}
LOCKS = ("architecture-probes.lock", "hard51-tools.lock")
CAPS = (2 * wire.GIB, wire.GIB // 4, budget.AUDIT_HOLDER_BYTES)


@dataclass(frozen=True)
class Approval:
    """References to independently held grants and bounds, never credentials or defaults."""

    slot: str
    demand: str
    engine: str
    loader: str
    system: str
    minimum_end: int
    node: str
    swapouts: int
    pageouts: int
    growth_bytes: int
    overhead_bytes: int
    engine_bytes: int
    helper_extra_bytes: int

    def __post_init__(self):
        for proof in (self.slot, self.demand, self.engine, self.loader, self.node):
            require(wire._hex(proof, 64))
        require(type(self.system) is str and self.system and uint(self.minimum_end))
        for value in (self.swapouts, self.pageouts, self.helper_extra_bytes):
            uint(value)
        require(uint(self.engine_bytes) > 0)
        require(min(uint(self.growth_bytes), uint(self.overhead_bytes)) >= wire.MINIMUM_MARGIN)


class Observer:
    """Bracket the trusted record reads with two independently timed local observations."""

    approval_type = Approval
    fields = PROJECTION

    def __init__(self, ownership, approval, *, read, files, paging=mac, clock_ms=None):
        require(type(approval) is self.approval_type)
        self.ownership = ownership
        self.approval = approval
        self._read = read
        self._files = files
        self._paging = paging
        self._now = clock_ms or (lambda: time.time_ns() // 1_000_000)
        self._safe = approval.minimum_end
        self._events = None

    def _sample(self, phase, deadline):
        remaining(deadline)
        earliest = time.monotonic_ns()
        sample = self._read(phase, deadline)
        latest = time.monotonic_ns()
        require(type(sample) is dict and sample.keys() == self.fields)
        require(earliest <= uint(sample["at_ns"]) <= latest < deadline)
        require(sample["phase"] == phase)
        for key, expected in (("binding", self.ownership.run), ("approval", self.approval)):
            value = sample[key]
            require(type(value) is type(expected) and image._encoded(vars(value)) == image._encoded(vars(expected)))
        require(sample["held"] == LOCKS and sample["caps"] == CAPS)
        require(all(type(n) is int for n in sample["caps"]))
        self._checks(phase, sample["checks"])
        return sample

    def _checks(self, phase, checks):
        require(type(checks) is dict and checks.keys() == CHECKS)
        require(all(value is True for key, value in checks.items() if key != "loader_approved"))
        require(type(checks["loader_approved"]) is bool)
        if phase in ("preflight", "capacity", "load"):
            require(checks["loader_approved"])

    def _project(self, phase, first, last, size):
        grant = self.approval
        overlap = self.ownership.run.overlap if phase in wire.ASSET_PHASES else 0
        return budget.project(
            phase, [first["guest"], last["guest"]], expected_node=grant.node, restore_bytes=size,
            overlap_bytes=overlap, growth_bytes=grant.growth_bytes, overhead_bytes=grant.overhead_bytes,
            helper_extra_bytes=grant.helper_extra_bytes, engine_bytes=grant.engine_bytes,
            demand_covered=last["checks"]["demand_covered"],
        )

    def _host(self, deadline):
        actual = self._paging(deadline)
        require(type(actual) is tuple and all(type(n) is int for n in actual))
        require(actual == (1, self.approval.swapouts, self.approval.pageouts))
        return actual[2]

    def __call__(self, phase, start, deadline):
        require(phase in wire.PHASES and uint(start) <= time.monotonic_ns() < uint(deadline))
        require(0 < deadline - start <= wire.WINDOW_NS)
        self._host(deadline)
        first = self._sample(phase, deadline)
        # Do not let a reader mutate its first snapshot while collecting the second.
        seal = image.digest({k: first[k] for k in self.fields - {"binding", "approval"}})
        status, report, journal = self._files(phase, deadline)
        last = self._sample(phase, deadline)
        pageouts = self._host(deadline)
        require(first["at_ns"] < last["at_ns"])
        require(seal == image.digest({k: first[k] for k in self.fields - {"binding", "approval"}}))
        for key in ("checks", "inventory", "resources"):
            require(image._encoded(first[key]) == image._encoded(last[key]))
        grant = self.approval
        size = backup(status, report, system=grant.system, minimum_end=self._safe, now_ms=self._now())
        self._safe = status["kept"]
        projection = self._project(phase, first, last, size)
        events = first["guest"]["events"]
        require(self._events is None or self._events == events)
        self._events = events.copy()
        asset = self.ownership.check(phase, journal, last["inventory"], last["resources"])
        readings = {key: last["checks"][key] for key in wire.BOOLEAN_FIELDS}
        readings.update(projection, pressure_level=1, swapouts=grant.swapouts, pageouts=pageouts,
                        restore_bytes=size, growth_bytes=grant.growth_bytes, overhead_bytes=grant.overhead_bytes)
        remaining(deadline)
        return parent.Observed(readings, asset)
