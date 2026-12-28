"""Synthetic owner, journal and driver. No network, engine or account."""
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
import socket
import time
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


def unsafe_readings():
    return (
        ("guest", dict(available_kib=RAM // 1024)), ("guest", dict(swap_bytes=1)),
        ("guest", dict(guest_swap_bytes=1)), ("guest", dict(disk_bytes=50 * wire.GIB - 1)),
        ("checks", dict(demand_covered=True)), ("checks", dict(engine_bounded=True)),
        ("checks", dict(auxiliary_bounded=True)), ("checks", dict(services_healthy=False)),
        ("checks", dict(locks_held=False)), ("monitor", dict(min_available=RAM)),
        ("monitor", dict(since_ns=True)), ("monitor", dict(min_disk=50 * wire.GIB - 1)),
        ("monitor", dict(at_ns=time.monotonic_ns() - 5 * NS)),
        ("monitor", dict(healthy=False)), ("monitor", dict(continuous=False)),
        ("monitor", dict(max_pressure=2)), ("monitor", dict(max_swapouts=12)),
        ("monitor", dict(max_guest_swap=4096)), ("monitor", dict(max_node_swap=4096)),
        ("monitor", dict(event_changes=1)), ("monitor", dict(event_changes=False)),
        ("monitor", dict(max_gap_ns=5 * NS)), ("monitor", dict(subject=USED)),
        ("monitor", dict(cadence_ns=NS)), ("monitor", dict(evidence="")))


class Clock:
    def __init__(self):
        self.ns = time.monotonic_ns()

    def __call__(self):
        self.ns += 1000
        return self.ns

    def transition(self, f):
        start = self()
        f.paging = (1, 11, 13)
        readings = []
        for i in range(1, 4):
            scheduled = f.at + i * 2 * NS
            self.ns = scheduled + i * 1_000_000
            readings.append(dict(scheduled_ns=scheduled, at_ns=self(), pageouts=13,
                                 pressure=1, swapouts=11, compressions=600))
        f.recheck = dict(subject=f.grant.subject, prior=12, current=13, owner=True, isolated=True,
                         flat=3, steady=True, start_ns=start, end_ns=self(), samples=readings,
                         independent="5" * 64, evidence="4" * 64)
        f.issued.append(deepcopy(f.recheck))
        f.gap = max(f.gap, *(b["at_ns"] - a["at_ns"] for a, b in zip(readings, readings[1:])))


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
        self.trusted = True
        self.clearances = []
        self.issued = []
        self.verified = 0
        self.check = lambda sample: None
        self.at = time.monotonic_ns() - NS
        self.gap = NS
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

    def future_point(self, clock, which):
        def advance(row):
            if self.read_count == which:
                # One tick to reader return and another to the old post-validation check.
                row["monitor"]["at_ns"] = clock.ns + 2_000
        self.check = advance

    def omit_low(self, which, field):
        def mismatch(row):
            row["guest"]["available_kib"] += 2
            row["monitor"].update(min_disk=54 * wire.GIB, min_available=RAM + 1025)
            if self.read_count == which:
                if field == "disk":
                    row["guest"]["disk_bytes"] = 51 * wire.GIB
                else:
                    row["guest"]["available_kib"] -= 2
        self.check = mismatch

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
                                 cadence_ns=2 * NS, max_gap_ns=self.gap, continuous=True, healthy=True,
                                 min_available=RAM + 1, min_disk=50 * wire.GIB, settled=True,
                                 max_pressure=1, max_guest_swap=0, max_node_swap=0, event_changes=0,
                                 max_swapouts=self.paging[1], pageouts=self.paging[2],
                                 recheck=deepcopy(self.recheck), evidence=USED,
                                 recovery=phase in wire.RECOVERY_PHASES,
                                 restored=3 if phase == "handback" else 0)
        self.check(record)
        return record

    def postdate(self, index):
        def postdate(phase, reply):
            reply["observed_ns"] = reply["monitor"]["windows"][index]["end"] + 1
        self.mutate = postdate

    def repeat_monitor(self):
        readings = []
        def reuse(sample):
            readings.append(sample["monitor"])
            sample["monitor"] = readings[0].copy()
        self.check = reuse

    def repeat_reply(self):
        def replay(phase, reply):
            proof = reply["monitor"]
            proof["first_ns"] = proof["at_ns"]
        self.mutate = replay

    def understate(self, driver):
        def change(phase, reply):
            reply["monitor"]["early"]["max_gap_ns"] = 2 * NS
            reply["monitor"]["max_gap_ns"] = 2 * NS
        if driver:
            self.mutate = change
        else:
            self.check = lambda row: row["monitor"].update(max_gap_ns=2 * NS)

    def gaps(self, driver, seconds):
        self.at -= 6 * NS
        gaps = iter(seconds)
        def stamp(monitor):
            monitor["max_gap_ns"] = next(gaps) * NS
        def change(phase, reply):
            stamp(reply["monitor"]["early"])
            stamp(reply["monitor"])
        if driver:
            self.mutate = change
        else:
            self.check = lambda row: stamp(row["monitor"])

    def install(self):
        reader = mode.MonitoredObserver(self.owner, self.grant, **self.identity, read=self.read, files=self.files,
                                        paging=lambda deadline: self.paging, clock_ms=lambda: 500,
                                        claim=self.claim, recover=self.recover, verify_pageouts=self.verify_pageouts)
        self.supervisor = mode.MonitoredParent(reader)

    def recover(self, grant, phase, asset, deadline):
        record = dict(receipt=("8" if phase == "cleanup" else "9") * 64, subject=grant.subject,
                      phase=phase, asset=asset, expires_ns=time.monotonic_ns() + 2 * NS)
        self.clearances.append(deepcopy(record))
        return record

    def verify_pageouts(self, grant, review, deadline):
        self.verified += 1
        return (grant == self.grant and time.monotonic_ns() < deadline
                and any(image._encoded(review) == image._encoded(r) for r in self.issued))

    def verify_recovery(self, grant, record, deadline):
        return self.trusted and grant == self.grant and record in self.clearances

    def gate(self, fd):
        fields = {k: getattr(self.run, k) for k in ("run", "owner", "task", "pins", "commit", "tree")}
        return mode.MonitoredGate(fd, grant=self.grant, clock=time.monotonic_ns, **fields,
                                  verify_recovery=self.verify_recovery, verify_pageouts=self.verify_pageouts)

    def serve(self, phases):
        left, right = socket.socketpair()
        statuses = []
        with ThreadPoolExecutor(1) as worker, left, right:
            with self.gate(left.detach()) as self.driver:
                for phase in phases:
                    decision = worker.submit(self.supervisor.serve_one, right)
                    self.step(phase)
                    decision.result(timeout=2)
                    statuses.append(self.driver.events[-1]["status"])
        return statuses

    def connect(self):
        self.install()
        with patch.object(wire, "_private_socket"):
            self.driver = self.gate(7)
        self.driver._exchange = self.exchange
        return self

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
