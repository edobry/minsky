"""Synthetic local channel. No live observers or exercise invoked."""
import json
import socket
import threading
import time
import unittest

from agent import paired_parent as parent
from agent import paired_supervisor as wire


IDENTITY = dict(owner="00000000-0000-0000-0000-000000000001", run="2" * 32,
                task="F1", commit="3" * 40, tree="4" * 40, pins="5" * 64)
ASSET = dict(asset="6" * 64, overlap=27 * wire.GIB)
CONTROLS = ("preflight", "capacity", "load", "post_load", "measure", "measure",
            "prepare", "reference", "reference", "control_grade", "control_grade",
            "control_grade", "prepare", "control_grade", "control_grade")


def binding(clients=False, task="F1"):
    return parent.Binding(**{**IDENTITY, "task": task}, **ASSET, clients=clients)


def readings(phase, start, end):
    return dict.fromkeys(wire.BOOLEAN_FIELDS, True) | dict(
        pressure_level=1, swapouts=3, pageouts=5, guest_swap_bytes=0,
        guest_available_bytes=27 * wire.GIB, production_headroom_bytes=11 * wire.GIB,
        docker_free_bytes=88 * wire.GIB, restore_bytes=23 * wire.GIB,
        growth_bytes=2 * wire.GIB, overhead_bytes=2 * wire.GIB)


def good(phase, start, end, **changes):
    # Stand in for the verified local observer, including its independent journal binding.
    digest = ASSET["asset"] if phase in wire.ASSET_PHASES else None
    return parent.Observed(readings(phase, start, end) | changes, digest)


def request(phase="preflight", n=1, **replace):
    asset = ASSET if phase in wire.ASSET_PHASES else dict(asset=None, overlap=0)
    values = dict(**IDENTITY, **asset, phase=phase, sequence=n, requested_ns=time.monotonic_ns(),
                  nonce=f"{n:032x}")
    return values | replace


class ParentTests(unittest.TestCase):
    def test_fixed_digest_does_not_authorize_plain_measurements(self):
        for unverified in ("preflight", "load", "post_load", "cleanup", "handback"):
            with self.subTest(unverified=unverified):
                def observe(phase, start, end):
                    source = readings if phase == unverified else good
                    return source(phase, start, end)

                ctx = parent.Parent(binding(), observe)
                for n, phase in enumerate((*CONTROLS[:4], "cleanup", "handback"), 1):
                    decision = ctx.answer(request(phase, n))["decision"]
                    if phase == unverified:
                        self.assertEqual(decision, "denied")
                        self.assertFalse(ctx.finished)
                        break
                    self.assertEqual(decision, "allow")

    def test_full_round_over_real_socket_without_operator_data(self):
        for task, clients in (("F1", True), ("F1", False), ("F6", False)):
            with self.subTest(task=task, clients=clients):
                seen = []

                def observe(phase, start, end):
                    seen.append(phase)
                    return good(phase, start, end)

                phases = CONTROLS
                if task == "F6":
                    phases = phases[:9] + ("prepare", "control_grade") + phases[9:]
                if clients:
                    phases += ("arm", "client", "native", "grade") * 4
                phases += ("cleanup", "handback")
                ctx = parent.Parent(binding(clients, task), observe)
                left, right = socket.socketpair()

                def serve():
                    with right:
                        for _ in phases:
                            ctx.serve_one(right)

                service = threading.Thread(target=serve, daemon=True)
                service.start()
                with wire.Gate(left.detach(), **{**IDENTITY, "task": task}) as gate:
                    for phase in phases:
                        gate.check(phase, **(ASSET if phase in wire.ASSET_PHASES else {}))
                        if phase in wire.ASSET_PHASES or phase == "native":
                            gate.consume(phase)
                    gate.ensure()
                service.join(1)
                self.assertFalse(service.is_alive())
                self.assertEqual(seen, list(phases))
                self.assertTrue(ctx.finished)
                self.assertIsNone(ctx.stopped)

    def test_unknown_or_crosswired_challenges_do_not_invoke_the_source(self):
        seen = []
        for change in (dict(owner="7" * 36), dict(task="F8"), dict(run="a" * 32),
                       dict(commit="b" * 40), dict(tree="c" * 40), dict(pins="d" * 64),
                       dict(sequence=True), dict(sequence=2), dict(nonce="a"), dict(phase="measure"),
                       dict(extra="private"), dict(asset="9" * 64), dict(overlap=False)):
            with self.subTest(change=change):
                ctx = parent.Parent(binding(), lambda *args: seen.append(args))
                with self.assertRaises(wire.Refused):
                    ctx.answer(request(**change))
        self.assertEqual(seen, [])

    def test_replay_and_wrong_asset_or_size(self):
        for update in (dict(nonce=f"{1:032x}"), dict(asset="7" * 64), dict(overlap=1)):
            ctx = parent.Parent(binding(), good)
            ctx.answer(request())
            ctx.answer(request("capacity", 2))
            with self.assertRaises(wire.Refused):
                ctx.answer(request("load", 3, **update))

    def test_refused_observation_does_not_forward_raw_material(self):
        def broken(*_):
            raise OSError("private")
        for sensor in (broken, lambda *a: good(*a, secret="private"),
                       lambda *a: good(*a, owner_current=1),
                       lambda *a: good(*a, locks_held=False),
                       lambda *a: good(*a, docker_free_bytes=1)):
            ctx = parent.Parent(binding(), sensor)
            result = ctx.answer(request())
            self.assertEqual(result["decision"], "denied")
            self.assertNotIn("private", json.dumps(result))
            self.assertEqual(set(result), wire.REPLY_FIELDS)
            self.assertEqual(set(result["observation"]), wire.OBSERVATION_FIELDS)
            self.assertIsNotNone(ctx.stopped)

    def test_cancel_after_sampling_latches_but_allows_recovery_checks(self):
        cancel = threading.Event()

        def observe(phase, start, end):
            if phase == "post_load":
                cancel.set()
            return good(phase, start, end)

        ctx = parent.Parent(binding(), observe, cancelled=cancel.is_set)
        for n, phase in enumerate(CONTROLS[:3], 1):
            self.assertEqual(ctx.answer(request(phase, n))["decision"], "allow")
        self.assertEqual(ctx.answer(request("post_load", 4))["decision"], "cancelled")
        for n, phase in enumerate(("cleanup", "handback"), 5):
            self.assertEqual(ctx.answer(request(phase, n))["decision"], "allow")
        self.assertEqual(ctx.stopped, "cancelled")
        self.assertTrue(ctx.finished)

    def test_denial_is_not_a_retry_token(self):
        ctx = parent.Parent(binding(), lambda *a: good(*a, slot_approved=False))
        self.assertEqual(ctx.answer(request())["decision"], "denied")
        with self.assertRaises(wire.Refused):
            ctx.answer(request("capacity", 2))

    def test_recovery_needs_fresh_checks_and_cannot_restart_the_run(self):
        ctx = parent.Parent(binding(), lambda *a: good(*a, import_idle=a[0] != "cleanup"))
        for n, phase in enumerate(CONTROLS[:3], 1):
            ctx.answer(request(phase, n))
        self.assertEqual(ctx.answer(request("cleanup", 4))["decision"], "denied")
        with self.assertRaises(wire.Refused):
            ctx.answer(request("post_load", 5))

    def test_missing_or_expired_start_cannot_acquire_a_new_window(self):
        called = []
        for ts in (0, False, time.monotonic_ns() + wire.WINDOW_NS):
            ctx = parent.Parent(binding(), lambda *a: called.append(a))
            with self.assertRaises(wire.Refused):
                ctx.answer(request(requested_ns=ts))
        self.assertFalse(called)

    def test_stalled_reader_gets_only_the_remaining_budget(self):
        finished = threading.Event()
        ctx = parent.Parent(binding(), lambda *a: finished.wait(4))
        started = time.monotonic()
        try:
            with self.assertRaises(wire.Refused) as problem:
                ctx.answer(request(requested_ns=time.monotonic_ns() - wire.WINDOW_NS + 100_000_000))
            self.assertEqual(problem.exception.status, "stale")
            self.assertLess(time.monotonic() - started, 2)
        finally:
            finished.set()

    def test_frame_rejects_overflow_duplicates_and_trailing_data(self):
        raw = json.dumps(request()).encode()
        for line in (b"x" * wire.FRAME_LIMIT, b'{"task":"F1",' + raw[1:] + b"\n", raw + b"\n{}\n"):
            left, right = socket.socketpair()
            with left, right:
                left.sendall(line)
                with self.assertRaises(wire.Refused):
                    parent.Parent(binding(), good).serve_one(right)
