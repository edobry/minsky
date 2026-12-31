"""Synthetic fault controls for the inherited paired exercise admission socket."""
import copy
import json
import os
import socket
import threading
import unittest
from contextlib import contextmanager

from agent.paired_supervisor import Gate, Refused

GIB = 1 << 30
STUDY = {
    "owner": "b2b43361-73dd-4339-92f5-1ff4cacb8750",
    "run": "a" * 32,
    "task": "F1",
    "commit": "b" * 40,
    "tree": "c" * 40,
    "pins": "d" * 64,
}
PLAN = {"asset": "e" * 64, "overlap": 26 * GIB}
START_NS = 100 * 10**9


def receipt(challenge):
    """A full healthy receipt from a synthetic supervising parent."""
    return {
        "challenge": copy.copy(challenge),
        "decision": "allow",
        "observed_ns": challenge["requested_ns"] + 1,
        "observation": {
            "owner_current": True,
            "locks_held": True,
            "slot_approved": True,
            "jobs_clear": True,
            "import_idle": True,
            "backup_idle": True,
            "restore_idle": True,
            "services_healthy": True,
            "pins_current": True,
            "loader_approved": True,
            "pressure_level": 1,
            "swapouts": 47,
            "pageouts": 13,
            "guest_swap_bytes": 0,
            "guest_available_bytes": 24 * GIB,
            "production_headroom_bytes": 2 * GIB,
            "docker_free_bytes": 80 * GIB,
            "restore_bytes": 23 * GIB,
            "growth_bytes": 2 * GIB,
            "overhead_bytes": 2 * GIB,
        },
    }


def with_observation(**values):
    def respond(challenge):
        result = receipt(challenge)
        result["observation"].update(values)
        return result
    return respond


def with_receipt(**values):
    return lambda challenge: {**receipt(challenge), **values}


class GateTests(unittest.TestCase):
    @contextmanager
    def exchange(self, *replies, elapsed_ns=10, clock=None):
        driver, supervisor = socket.socketpair()
        supervisor.settimeout(1)
        self.requests = []
        errors = []
        now = START_NS
        nonces = iter(f"{index:032x}" for index in range(1, len(replies) + 2))

        def serve():
            nonlocal now
            try:
                with supervisor, supervisor.makefile("rb") as incoming:
                    for respond in replies:
                        challenge = json.loads(incoming.readline(4096))
                        self.requests.append(challenge)
                        result = respond(challenge)
                        now += elapsed_ns
                        if result is None:
                            return
                        if isinstance(result, bytes):
                            supervisor.sendall(result)
                        else:
                            supervisor.sendall(json.dumps(result).encode() + b"\n")
            except Exception as error:
                errors.append(error)

        fd = driver.detach()
        os.set_inheritable(fd, True)
        with Gate(fd, **STUDY, clock=clock or (lambda: now), nonce=lambda: next(nonces)) as gate:
            self.assertFalse(os.get_inheritable(fd))
            thread = threading.Thread(target=serve)
            thread.start()
            yield gate
        thread.join(2)
        self.assertFalse(thread.is_alive())
        self.assertEqual(errors, [])
        with self.assertRaises(OSError):
            os.fstat(fd)

    def assert_refused(self, status, action):
        with self.assertRaises(Refused) as caught:
            action()
        self.assertEqual(caught.exception.status, status)
        self.assertEqual(str(caught.exception), status)

    def test_accepts_fresh_bound_steps_and_redacts_evidence(self):
        with self.exchange(receipt, receipt, receipt, receipt) as gate:
            gate.check("preflight")
            gate.check("load", **PLAN)
            gate.check("post_load", **PLAN)
            gate.check("arm")
            gate.ensure()
            journal = json.dumps(gate.events)
        self.assertEqual([request["sequence"] for request in self.requests], [1, 2, 3, 4])
        self.assertEqual(len({request["nonce"] for request in self.requests}), 4)
        self.assertEqual(self.requests[0], {
            **STUDY, "phase": "preflight", "sequence": 1, "asset": None, "overlap": 0,
            "requested_ns": START_NS, "nonce": "0" * 31 + "1",
        })
        self.assertEqual([self.requests[2][key] for key in PLAN], list(PLAN.values()))
        self.assertEqual([event["status"] for event in gate.events], ["accepted"] * 4)
        for binding in (*STUDY.values(), PLAN["asset"], "nonce", "requested_ns"):
            self.assertNotIn(binding, journal)

    def test_rejects_missing_stale_and_future_receipts(self):
        for status, reply in (
            ("missing", lambda _: None),
            ("stale", with_receipt(observed_ns=START_NS)),
            ("invalid", with_receipt(observed_ns=START_NS + 11)),
        ):
            with self.subTest(status=status), self.exchange(reply) as gate:
                self.assert_refused(status, lambda: gate.check("preflight"))
                self.assert_refused(status, gate.ensure)
        with self.exchange(receipt, elapsed_ns=30 * 10**9 + 2) as gate:
            self.assert_refused("stale", lambda: gate.check("preflight"))

    def test_rejects_unknown_and_malformed_fields(self):
        def corrupt_echo(**changes):
            return lambda challenge: {
                **receipt(challenge), "challenge": {**challenge, **changes},
            }

        for reply in (
            with_receipt(extra="untrusted"),
            with_receipt(observed_ns=True),
            with_receipt(decision="allow\0"),
            with_observation(pressure_level=True),
            with_observation(swapouts=1.0),
            with_observation(docker_free_bytes=2**63),
            with_observation(guest_available_bytes=float("nan")),
            with_observation(owner_current=1),
            with_observation(unknown=0),
            corrupt_echo(sequence=True),
            corrupt_echo(overlap=False),
            corrupt_echo(owner=STUDY["owner"] + "\0"),
            corrupt_echo(pins="0" * 64),
            corrupt_echo(asset="0" * 64),
        ):
            with self.subTest(reply=reply), self.exchange(reply) as gate:
                self.assert_refused("invalid", lambda: gate.check("preflight"))

    def test_rejects_duplicates_and_loses_unframed_channel(self):
        def duplicate(challenge):
            valid = json.dumps(receipt(challenge)).encode()
            return valid.replace(b'"swapouts": 47', b'"swapouts": 47, "swapouts": 47') + b"\n"

        for reply in (duplicate, lambda _: b"{}\n{}\n", lambda _: b"x" * 4096,
                      lambda _: b"\xff\n"):
            with self.subTest(reply=reply), self.exchange(reply) as gate:
                self.assert_refused("invalid", lambda: gate.check("preflight"))
                self.assert_refused("missing", lambda: gate.check("cleanup", **PLAN))
                self.assert_refused("invalid", gate.ensure)
                self.assertEqual(len(self.requests), 1)

    def test_denial_does_not_grant_cleanup_or_reset_first_latch(self):
        with self.exchange(receipt, with_receipt(decision="cancelled"),
                           with_receipt(decision="denied"), receipt) as gate:
            gate.check("preflight")
            self.assert_refused("cancelled", lambda: gate.check("arm"))
            self.assert_refused("cancelled", lambda: gate.check("grade"))
            self.assert_refused("denied", lambda: gate.check("cleanup", **PLAN))
            gate.check("handback", **PLAN)
            self.assert_refused("cancelled", gate.ensure)
            self.assert_refused("cancelled", lambda: gate.check("arm"))
        self.assertEqual([request["phase"] for request in self.requests],
                         ["preflight", "arm", "cleanup", "handback"])

    def test_replayed_decision_cannot_release_another_stage(self):
        previous = []

        def save(challenge):
            previous.append(receipt(challenge))
            return previous[0]

        with self.exchange(save, lambda _: previous[0]) as gate:
            gate.check("preflight")
            self.assert_refused("invalid", lambda: gate.check("arm"))

    def test_resource_and_authority_checks_fail_closed(self):
        for changes in (
            {"owner_current": False}, {"locks_held": False}, {"slot_approved": False},
            {"jobs_clear": False}, {"import_idle": False}, {"backup_idle": False},
            {"restore_idle": False}, {"services_healthy": False}, {"pins_current": False},
            {"pressure_level": 2}, {"guest_swap_bytes": 1}, {"docker_free_bytes": 50 * GIB - 1},
            {"restore_bytes": 0}, {"restore_bytes": 60 * GIB},
            {"growth_bytes": 3 * GIB // 2 - 1}, {"overhead_bytes": 3 * GIB // 2 - 1},
            {"production_headroom_bytes": 0}, {"guest_available_bytes": 10 * GIB},
        ):
            with self.subTest(changes=changes), self.exchange(with_observation(**changes)) as gate:
                self.assert_refused("denied", lambda: gate.check("preflight"))

    def test_a_bulk_cache_read_and_disk_probe_both_require_loader_clearance(self):
        for phase in ("preflight", "capacity"):
            with self.subTest(phase=phase), self.exchange(with_observation(loader_approved=False)) as gate:
                self.assert_refused("denied", lambda: gate.check(phase))

    def test_client_headroom_is_strict(self):
        with self.exchange(receipt, with_observation(guest_available_bytes=16 * GIB)) as gate:
            gate.check("preflight")
            self.assert_refused("denied", lambda: gate.check("client"))

    def test_native_start_needs_full_headroom_and_a_current_single_use_decision(self):
        with self.exchange(with_observation(guest_available_bytes=16 * GIB)) as gate:
            self.assert_refused("denied", lambda: gate.check("native"))
        with self.exchange(receipt) as gate:
            gate.check("native")
            gate.consume("native")
            self.assert_refused("invalid", lambda: gate.consume("native"))

    def test_load_space_and_independent_approval(self):
        for changes in (
            {"loader_approved": False},
            {"docker_free_bytes": 79_671_643_340},
            {"docker_free_bytes": 75 * GIB - 1},
            {"growth_bytes": 5 * GIB, "overhead_bytes": 5 * GIB},
        ):
            with self.subTest(changes=changes), self.exchange(receipt, with_observation(**changes)) as gate:
                gate.check("preflight")
                self.assert_refused("denied", lambda: gate.check("load", **PLAN))

    def test_counter_change_cannot_reset_baseline_for_recovery(self):
        for status, change in (("denied", {"swapouts": 48}), ("invalid", {"pageouts": 12})):
            with self.subTest(change=change), self.exchange(
                receipt, with_observation(**change), with_observation(**change),
            ) as gate:
                gate.check("preflight")
                self.assert_refused(status, lambda: gate.check("arm"))
                self.assert_refused(status, lambda: gate.check("cleanup", **PLAN))
                self.assert_refused(status, gate.ensure)

    def test_loader_and_recovery_phases_require_the_asset_plan(self):
        for phase in ("load", "post_load", "cleanup", "handback"):
            with self.subTest(phase=phase), self.exchange() as gate:
                self.assert_refused("invalid", lambda: gate.check(phase))
                self.assertEqual(self.requests, [])

    def test_whole_deadline_covers_a_fragmented_reply(self):
        ticks = iter((START_NS, START_NS, START_NS, START_NS + 30 * 10**9))
        with self.exchange(lambda _: b'{"challenge":', clock=lambda: next(ticks)) as gate:
            self.assert_refused("stale", lambda: gate.check("preflight"))
            self.assert_refused("missing", lambda: gate.check("handback", **PLAN))

    def test_rejects_and_closes_nonstream_descriptor(self):
        datagram = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
        fd = datagram.detach()
        self.assert_refused("invalid", lambda: Gate(fd, **STUDY))
        with self.assertRaises(OSError):
            os.fstat(fd)

    def test_load_can_use_exact_reserve_when_it_is_the_larger_floor(self):
        readings = {"growth_bytes": 4 * GIB, "overhead_bytes": 3 * GIB,
                    "docker_free_bytes": 78 * GIB}
        with self.exchange(receipt, with_observation(**readings)) as gate:
            gate.check("preflight")
            gate.check("load", **PLAN)
            self.assertEqual(gate.events[-1]["status"], "accepted")

    def test_permission_expires_during_the_final_inventory_read(self):
        now = START_NS

        def respond(request):
            nonlocal now
            now += 5
            return receipt(request)

        with self.exchange(respond, clock=lambda: now) as gate:
            gate.check("load", **PLAN)
            now += 31 * 10**9
            self.assert_refused("stale", lambda: gate.consume("load"))
            self.assert_refused("stale", gate.ensure)
            self.assertEqual(gate.events[-1]["status"], "stale")

    def test_one_decision_cannot_admit_two_removals(self):
        with self.exchange(receipt) as gate:
            gate.check("cleanup", **PLAN)
            gate.consume("cleanup")
            self.assert_refused("invalid", lambda: gate.consume("cleanup"))

    def test_out_of_range_descriptor_has_a_safe_refusal(self):
        self.assert_refused("invalid", lambda: Gate(2**31, **STUDY))
