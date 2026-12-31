"""Local, synthetic evidence only. Never read a production file, process or service."""
from copy import deepcopy
from dataclasses import replace
import json
from pathlib import Path
import tempfile
import socket
import threading
import time
import unittest

from agent import paired_observations as obs
from agent import paired_supervisor as wire
from agent import paired_parent as parent
from agent import paired_image as image
from agent.test_paired_ownership import Lifecycle, NoCalls
from agent.test_paired_parent import CONTROLS, request


NOW = 9_000_000
SYSTEM = "0123456789"
GIB = 1 << 30


def backup_data(now=NOW):
    def entry(name, finish, size):
        return dict(name=name, timeline=1, start=finish - 20, finish=finish, end=450,
                    stored=10, restored=size)
    latest = entry("new", now - 90_000, 24 * GIB)
    old = entry("old", now - 200_000, 22 * GIB)
    status = dict(system=SYSTEM, at=now - 100, problems=[], warnings=[], counts={}, marks=[],
                  kept=500, safe=dict(end=500, since=now - 1000),
                  unprotected=dict(bytes=200, since=now - 1000))
    report = dict(system=SYSTEM, at=now - 200, broken=False, backups=[latest, old],
                  tests={b["name"]: dict(at=b["finish"] + 50, ok=True) for b in (latest, old)})
    return status, report


class BackupTests(unittest.TestCase):
    def verify(self, status, report):
        return obs.backup(status, report, system=SYSTEM, minimum_end=500, now_ms=NOW)

    def test_latest_tested_bytes_and_edge_of_freshness(self):
        status, report = backup_data()
        report["at"] = NOW - 65_000
        self.assertEqual(self.verify(status, report), 24 * GIB)
        report["backups"][0]["restored"] += 1
        self.assertEqual(self.verify(status, report), 24 * GIB + 1)

    def test_active_broken_behind_or_unknown_is_never_clear(self):
        status, report = backup_data()
        for change in (dict(kept=501), dict(at=NOW + 1), dict(at=NOW - 65_001),
                       dict(system="other"), dict(warnings=["stop"]), dict(problems=["space"]),
                       dict(counts={"old": 1}), dict(safe=None), dict(unprotected=None),
                       dict(unprotected=dict(bytes=16 << 20, since=NOW - 1000)),
                       dict(unprotected=dict(bytes=2, since=NOW + 1)),
                       dict(kept=499, safe=dict(end=499, since=NOW - 1000))):
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.verify(status | change, report)
        for change in (dict(broken=True), dict(broken=0), dict(trying={}), dict(tries=None),
                       dict(bad="old"), dict(system="other"), dict(at=NOW - 65_001), dict(at=NOW + 1),
                       dict(tests={"old": report["tests"]["old"]}), dict(backups=[])):
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.verify(status, report | change)

    def test_no_fallback_to_previous_good_restore(self):
        status, report = backup_data()
        latest, old = report["backups"]
        for change in (dict(name="old"), dict(end=501), dict(start=NOW), dict(finish=old["finish"]),
                       dict(finish=NOW + 1), dict(restored=True), dict(restored="99"), dict(restored=0)):
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.verify(status, report | dict(backups=[old, latest | change]))
        for change in (dict(ok=1), dict(ok=False), dict(at=latest["finish"] - 1), dict(at=NOW + 1)):
            with self.subTest(change=change), self.assertRaises(ValueError):
                tests = report["tests"] | {"new": report["tests"]["new"] | change}
                self.verify(status, report | dict(tests=tests))


class FileTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.directory = Path(scratch.name).resolve()
        status, report = backup_data()
        (self.directory / "status.json").write_text(json.dumps(status))
        (self.directory / "report.json").write_text(json.dumps(report))
        self.journal = self.directory / "ownership.jsonl"
        self.read = obs.Files(self.directory, self.journal)

    def test_fixed_files_and_only_an_absent_initial_journal(self):
        deadline = time.monotonic_ns() + 10**9
        self.assertEqual(self.read("preflight", deadline), (*backup_data(), []))
        with self.assertRaises(ValueError):
            self.read("load", deadline)
        self.journal.write_text('{"state":"bound"}\n')
        self.assertEqual(self.read("capacity", deadline), (*backup_data(), [{"state": "bound"}]))
        with self.assertRaises(ValueError):
            self.read("preflight", deadline)
        with self.assertRaises(ValueError):
            self.read("load", 1)

    def test_truncation_repeated_field_link_and_noninteger_never_pass(self):
        deadline = time.monotonic_ns() + 10**9
        for raw in (b"{}", b"", b"\xff\n", b"[]\n", b'{"a":1,"a":2}\n',
                    b'{"value":1.1}\n', b'{"value":NaN}\n', b"{}\n" * 15):
            self.journal.write_bytes(raw)
            with self.subTest(raw=raw), self.assertRaises(ValueError):
                self.read("capacity", deadline)
        self.journal.unlink()
        self.journal.symlink_to(self.directory / "status.json")
        with self.assertRaises(ValueError):
            self.read("capacity", deadline)

    def test_mac_counter_projection_needs_two_distinct_fields(self):
        sample = "Pages wired down:   250.\nPageouts:     21.\nSwapouts:  55.\n"
        self.assertEqual(obs.counters("1\n", sample), (1, 55, 21))
        for bad in (sample + "Swapouts: 3.\n", "Pageouts: 3.", sample.replace("21.", "-2.")):
            with self.assertRaises(ValueError):
                obs.counters("1", bad)


class Window:
    def __init__(self):
        self.exercise = Lifecycle()
        self.calls = 0
        self.approval = obs.Approval(
            slot="a" * 64, demand="b" * 64, engine="c" * 64, loader="d" * 64,
            system=SYSTEM, minimum_end=500, node="0" * 64, swapouts=10, pageouts=4,
            growth_bytes=2 * GIB, overhead_bytes=2 * GIB, engine_bytes=GIB, helper_extra_bytes=0,
        )
        self.status, self.report = backup_data()
        self.records = []
        self.change = lambda x: None

    def read(self, phase, deadline):
        self.calls += 1
        row = dict(
            at_ns=time.monotonic_ns(), phase=phase, binding=self.exercise.run,
            approval=self.approval, held=("architecture-probes.lock", "hard51-tools.lock"),
            caps=(2 * GIB, GIB // 4, 16 << 20),
            guest=dict(node=self.approval.node, cap_bytes=8 * GIB, current_bytes=4 * GIB,
                       anon_bytes=GIB, swap_bytes=0, guest_swap_bytes=0, disk_bytes=90 * GIB,
                       available_kib=27 * GIB // 1024,
                       events=dict(low=0, high=0, max=5, oom=0, oom_kill=0,
                                   oom_group_kill=0, sock_throttled=0)),
            checks=dict.fromkeys(obs.CHECKS, True), inventory=deepcopy(self.exercise.now),
            resources={},
        )
        self.change(row)
        return row

    def make(self, *, paging=None):
        return obs.Observer(
            self.exercise.state(), self.approval, read=self.read,
            files=lambda *_: deepcopy((self.status, self.report, self.records)),
            clock_ms=lambda: NOW, paging=paging or (lambda _: (1, 10, 4)),
        )

    def advance(self):
        self.records = self.exercise.journal[:1]


class Observations(unittest.TestCase):
    def test_fixed_digest_requires_a_verified_journal_and_recovery(self):
        for change in ("planned", "history", "inventory", "trial", "clean"):
            with self.subTest(change=change):
                env = Window()
                e = env.exercise
                asset = e.receipt.asset
                e.run = replace(e.run, asset=asset)
                ctx = parent.Parent(e.run, env.make())
                self.assertEqual(ctx.answer(request())["decision"], "allow")
                env.advance()
                self.assertEqual(ctx.answer(request("capacity", 2))["decision"], "allow")
                env.records = e.journal
                if change == "planned":
                    env.records[1]["tag"] = "unrelated"
                    self.assertEqual(ctx.answer(request("load", 3, asset=asset))["decision"], "denied")
                    continue
                self.assertEqual(ctx.answer(request("load", 3, asset=asset))["decision"], "allow")
                e.loaded()
                if change == "history":
                    env.records[0]["task"] = "F2"
                if change == "inventory":
                    e.now = e.before
                if change == "trial":
                    env.change = lambda row: row.update(resources={"x" * 32: "active"})
                decision = ctx.answer(request("cleanup", 4, asset=asset))["decision"]
                if change != "clean":
                    self.assertEqual(decision, "denied")
                    self.assertFalse(ctx.finished)
                    continue
                self.assertEqual(decision, "allow")
                self.assertEqual(e.receipt.finish(False)["state"], "retired")
                env.records = e.journal[:-1]  # The driver writes its final state only after handback.
                self.assertEqual(ctx.answer(request("handback", 5, asset=asset))["decision"], "allow")
                self.assertTrue(ctx.finished)

    def test_bracket_actual_local_records_and_bind_the_generated_tag(self):
        env = Window()
        ctx = parent.Parent(env.exercise.run, env.make())
        self.assertEqual(ctx.answer(request())["decision"], "allow")
        env.advance()
        self.assertEqual(ctx.answer(request("capacity", 2))["decision"], "allow")
        env.records = env.exercise.journal
        asset = env.exercise.receipt.asset
        allowed = ctx.answer(request("load", 3, asset=asset))
        self.assertEqual(allowed["decision"], "allow")
        self.assertEqual(allowed["observation"]["restore_bytes"], 24 * GIB)
        self.assertEqual(env.calls, 6)
        env.exercise.loaded()
        self.assertEqual(ctx.answer(request("post_load", 4, asset=asset))["decision"], "allow")
        env.exercise.receipt.loaded(env.exercise.wanted)
        self.assertEqual(ctx.answer(request("measure", 5))["decision"], "allow")

    def test_never_acknowledge_an_unverified_approval_or_altered_read(self):
        for key in obs.CHECKS:
            env = Window()
            env.change = lambda row: row["checks"].update({key: False})
            with self.subTest(check=key):
                self.assertEqual(parent.Parent(env.exercise.run, env.make()).answer(request())["decision"], "denied")
        for update in (dict(at_ns=0), dict(at_ns=2**63 - 1), dict(held=("hard51-tools.lock",)),
                       dict(phase="prepare"), dict(binding=None), dict(approval=None),
                       dict(caps=(2 * GIB, GIB // 4, 0)), dict(inventory=None), dict(resources={"1": "active"})):
            env = Window()
            env.change = lambda row: row.update(update)
            with self.subTest(update=update):
                self.assertEqual(parent.Parent(env.exercise.run, env.make()).answer(request())["decision"], "denied")

    def test_missing_or_changed_signoff_before_second_step(self):
        env = Window()
        ctx = parent.Parent(env.exercise.run, env.make())
        self.assertEqual(ctx.answer(request())["decision"], "allow")
        env.advance()
        env.change = lambda row: row["guest"]["events"].update(max=6)
        self.assertEqual(ctx.answer(request("capacity", 2))["decision"], "denied")

    def test_counter_growth_or_change_in_demand_at_right_edge(self):
        for field in ("pressure", "pageouts", "swapouts", "service", "unknown"):
            env = Window()
            paging = iter([(1, 10, 4), {"pressure": (2, 10, 4), "pageouts": (1, 10, 5),
                                      "swapouts": (1, 11, 4)}.get(field, (1, 10, 4))])
            if field == "service":
                env.change = lambda row: row["checks"].update(demand_covered=env.calls == 1)
            if field == "unknown":
                env.change = lambda row: row["guest"].pop("available_kib") if env.calls == 2 else None
            with self.subTest(field=field):
                ctx = parent.Parent(env.exercise.run, env.make(paging=lambda _: next(paging)))
                self.assertEqual(ctx.answer(request())["decision"], "denied")

    def test_larger_restore_recomputed_and_unsafe_recovery_withheld(self):
        env = Window()
        ctx = parent.Parent(env.exercise.run, env.make())
        ctx.answer(request())
        env.advance()
        ctx.answer(request("capacity", 2))
        env.records = env.exercise.journal
        asset = env.exercise.receipt.asset
        env.report["backups"][0]["restored"] = 45 * GIB
        self.assertEqual(ctx.answer(request("load", 3, asset=asset))["decision"], "denied")
        env.change = lambda row: row["checks"].update(import_idle=False)
        self.assertEqual(ctx.answer(request("handback", 4, asset=asset))["decision"], "denied")

    def test_wrong_digest_does_not_allow_current_action(self):
        env = Window()
        ctx = parent.Parent(env.exercise.run, env.make())
        ctx.answer(request())
        env.advance()
        ctx.answer(request("capacity", 2))
        env.records = env.exercise.journal
        self.assertEqual(ctx.answer(request("load", 3))["decision"], "denied")

    def test_fixed_commands_have_only_the_remaining_window(self):
        class Result:
            def __init__(self, stdout):
                self.stdout = stdout
                self.stderr = ""

        seen = []

        def run(command, **kwargs):
            seen.append(command)
            self.assertTrue(0 < kwargs["timeout"] <= 1)
            self.assertEqual(kwargs["env"], {"LC_ALL": "C"})
            return Result("1" if len(seen) == 1 else "Swapouts: 10.\nPageouts: 4.")

        self.assertEqual(obs.mac(time.monotonic_ns() + 10**9, run=run), (1, 10, 4))
        self.assertEqual(seen, [("/usr/sbin/sysctl", "-n", "kern.memorystatus_vm_pressure_level"),
                                ("/usr/bin/vm_stat",)])


class ReceiverIntegration(unittest.TestCase):
    def test_all_four_arms_verify_the_receipt_against_actual_synthetic_records(self):
        env = Window()
        e = env.exercise
        r = e.run
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            journal = root / "ownership.jsonl"
            (root / "status.json").write_text(json.dumps(env.status))
            (root / "report.json").write_text(json.dumps(env.report))

            def record(row):
                with journal.open("a", encoding="ascii") as out:
                    out.write(json.dumps(row) + "\n")

            resources = {}
            env.change = lambda row: row.update(resources=resources.copy())
            observe = obs.Observer(e.state(), env.approval, read=env.read, files=obs.Files(root, journal),
                                   paging=lambda _: (1, 10, 4), clock_ms=lambda: NOW)
            ctx = parent.Parent(r, observe)
            left, right = socket.socketpair()
            expected = len(CONTROLS) + 4 * 4 + 2  # Four client phases per arm, then cleanup and handback.
            seen = []

            def serve():
                with right:
                    for _ in range(expected):
                        ctx.serve_one(right)
                        seen.append(ctx.stopped)

            thread = threading.Thread(target=serve, daemon=True)
            thread.start()
            with wire.Gate(left.detach(), owner=r.owner, run=r.run, task=r.task,
                           tree=r.tree, commit=r.commit, pins=r.pins) as gate:
                gate.check("preflight")
                record(e.journal[0])
                gate.check("capacity")
                receipt = image.Receipt(lambda: e.now, e.remove, gate, record)
                receipt.plan(e.wanted, e.layers, r.overlap)
                receipt.started(NoCalls())
                receipt.exited(0, 22)
                e.now = receipt.after
                receipt.loaded(e.wanted)
                for phase in CONTROLS[4:]:
                    gate.check(phase)
                for i in range(4):
                    gate.check("arm")
                    gate.check("client")
                    trial = f"{i:032x}"
                    receipt.trial(trial, None)
                    resources[trial] = "active"
                    gate.check("native")
                    gate.consume("native")
                    resources[trial] = "removed"
                    receipt.trial(trial, True)
                    gate.check("grade")
                self.assertEqual(receipt.finish(False)["state"], "retired")
                gate.ensure()
                self.assertEqual([event["status"] for event in gate.events], ["accepted"] * expected)
            thread.join(1)
            self.assertFalse(thread.is_alive())
            self.assertTrue(ctx.finished)
            self.assertEqual(seen, [None] * expected)
            self.assertEqual(env.calls, 2 * expected)
            self.assertEqual(e.now, e.before)

    def test_refusal_after_import_retains_reason_after_verified_cleanup(self):
        env = Window()
        e = env.exercise
        ctx = parent.Parent(e.run, env.make())
        left, right = socket.socketpair()
        seen = []

        def serve():
            with right:
                for _ in range(6):
                    ctx.serve_one(right)
                    seen.append(ctx.stopped)

        thread = threading.Thread(target=serve, daemon=True)
        thread.start()
        r = e.run
        with wire.Gate(left.detach(), owner=r.owner, run=r.run, task=r.task,
                       tree=r.tree, commit=r.commit, pins=r.pins) as gate:
            gate.check("preflight")
            env.advance()
            gate.check("capacity")
            receipt = image.Receipt(lambda: e.now, e.remove, gate, env.records.append)
            receipt.plan(e.wanted, e.layers, r.overlap)
            receipt.started(NoCalls())
            receipt.exited(0, 22)
            e.now = receipt.after
            env.change = lambda row: row["guest"].update(guest_swap_bytes=1)
            with self.assertRaises(wire.Refused) as failed:
                receipt.loaded(e.wanted)
            self.assertEqual(failed.exception.status, "denied")
            env.change = lambda row: None
            self.assertEqual(receipt.finish(False)["state"], "retired")
            with self.assertRaises(wire.Refused) as latched:
                gate.ensure()
            self.assertEqual(latched.exception.status, "denied")
            self.assertEqual([row["status"] for row in gate.events],
                             ["accepted"] * 3 + ["denied", "accepted", "accepted"])
        thread.join(1)
        self.assertFalse(thread.is_alive())
        self.assertTrue(ctx.finished)
        self.assertEqual(seen, [None] * 3 + ["denied"] * 3)
        self.assertEqual(e.now, e.before)
