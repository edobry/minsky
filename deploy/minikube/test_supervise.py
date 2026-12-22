"""Offline decision tests. No service or filesystem access."""

import unittest
from dataclasses import replace

from supervise import Challenge, Decision, Evidence, authorize, parse, request

BOOT = "1788222222222222"
PRIMARY = "7311111111111111111"
CHALLENGE_ID = "00000000-0000-4000-8000-000000000001"
LINE = f"{CHALLENGE_ID} {PRIMARY} 1 {BOOT} 0/4000110"
GOOD = Evidence(
    PRIMARY, 1, BOOT, 100, 101, 0x4000100, 0x4000110, True, True, True, True
)


class Admission(unittest.TestCase):
    def test_requires_fresh_wal_and_verified_receipt(self):
        sample = parse(LINE)
        self.assertEqual(sample, Challenge(CHALLENGE_ID, PRIMARY, 1, BOOT, 0x4000110))
        self.assertEqual(authorize(sample, GOOD), Decision(CHALLENGE_ID, 0x4000110))
        for key, value in {
            "system": "2",
            "timeline": 2,
            "boot": "1",
            "now": 1000,
            "prior": 0x4000110,
            "received": 0x400010F,
            "watchdog": False,
            "receiver": False,
            "base": False,
            "capacity": False,
        }.items():
            with self.subTest(field=key), self.assertRaises(ValueError):
                authorize(sample, replace(GOOD, **{key: value}))
        with self.assertRaises(ValueError):
            authorize(sample, replace(GOOD, now=99))

    def test_untrusted_challenge_cannot_supply_command_arguments(self):
        for item in [
            LINE + " extra",
            LINE.replace(CHALLENGE_ID, "--execute"),
            LINE.lower().replace("0/", "-1/"),
            LINE.replace(" 1 ", " 0 "),
            LINE + "\n" + LINE,
            LINE.replace(CHALLENGE_ID, "a" * 36),
        ]:
            with self.assertRaises(ValueError):
                parse(item)

    def test_cannot_resume_revoked_or_expired_cycle(self):
        self.assertEqual(request(None, 100, 100), "admit")
        self.assertEqual(request(99, 100, 101), "renew")
        for prev, start, now in [(99, 105, 111), (101, 100, 102), (None, 100, 110)]:
            with self.assertRaises(ValueError):
                request(prev, start, now)

    def test_rejects_replacement_base_and_broken_wal_chain(self):
        from supervise import chain

        first = "000000010000000000000003"
        last = "000000010000000000000004.partial"
        sample = parse(LINE)
        self.assertEqual(chain(0x3000010, sample, [last, first]), [first, last])
        self.assertEqual(
            chain(0x3000010, sample, ["000000010000000000000002", first, last]),
            [first, last],
        )
        for names in [
            [first],
            [last],
            [first, last.replace("01", "02")],
            [first, last, "other"],
            [first + ".partial", last],
        ]:
            with self.assertRaises(ValueError):
                chain(0x3000010, sample, names)

    def test_capacity_and_primary_must_be_rechecked_for_each_challenge(self):
        from supervise import enough_space, primary

        self.assertFalse(enough_space(42 * 1024**3 - 1))
        self.assertTrue(enough_space(42 * 1024**3))
        self.assertTrue(primary(f"{PRIMARY}|1|0/4000110|", (PRIMARY, 1, BOOT)))
        self.assertFalse(primary(f"{PRIMARY}|2|0/4000110|", (PRIMARY, 1, BOOT)))
        self.assertFalse(primary("1|1|0/4000110|", (PRIMARY, 1, BOOT)))

    def test_conflict_stops_only_incumbent_generation(self):
        import tempfile
        from pathlib import Path

        from supervise import ownership

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "owner"
            with ownership(path) as alive:
                self.assertTrue(alive())
                with self.assertRaises(BlockingIOError), ownership(path):
                    self.fail("second writer admitted")
                self.assertFalse(alive())
            with ownership(path) as alive:
                self.assertTrue(alive())

    def test_writer_stop_receipt_requires_exact_reaped_owner(self):
        from supervise import reaped

        self.assertTrue(reaped("101", "101"))
        for active, stopped in [
            ("101", ""),
            ("101", "102"),
            ("", ""),
            ("zero", "zero"),
        ]:
            self.assertFalse(reaped(active, stopped))

    def test_termination_reaps_suspended_writer_before_unlock(self):
        import os
        import signal
        import subprocess as sp
        import sys
        import tempfile
        from pathlib import Path

        from supervise import ownership

        program = """
import os, signal, subprocess, sys, time
from pathlib import Path
from supervise import ownership, managed_receiver
d = Path(sys.argv[1])
with ownership(d/'owner') as alive:
    job = "import os,signal,time; signal.signal(signal.SIGINT,signal.SIG_IGN); os.kill(os.getpid(), signal.SIGSTOP); time.sleep(30)"
    with managed_receiver(d, lambda: subprocess.Popen([sys.executable, "-B", "-c", job]), alive) as (writer, running):
        assert os.WIFSTOPPED(os.waitpid(writer.pid, os.WUNTRACED)[1])
        print(writer.pid, flush=True)
        while running():
            time.sleep(.01)
    assert (d/'REAPED').read_text() == str(writer.pid)
    assert writer.returncode == -signal.SIGKILL
    assert alive()
"""
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            with sp.Popen(
                [sys.executable, "-B", "-c", program, tmp], stdout=sp.PIPE
            ) as owner:
                pid = int(owner.stdout.readline())
                try:
                    owner.terminate()
                    self.assertEqual(owner.wait(10), 0)
                    with ownership(d / "owner"):
                        self.assertEqual((d / "REAPED").read_text(), str(pid))
                    with self.assertRaises(ProcessLookupError):
                        os.kill(pid, 0)
                finally:
                    if owner.poll() is None:
                        owner.kill()
                    if not (d / "REAPED").exists():
                        try:
                            os.kill(pid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass

    def test_streaming_skips_only_complete_pre_checkpoint_segments(self):
        from supervise import SEGMENT, chain

        names = [f"0000000100000007{part:08X}" for part in range(0x7B, 0x91)]
        names[-1] += ".partial"
        sample = replace(parse(LINE), position=0x790003CE0)
        start = 0x78E0000D8
        with self.assertRaises(ValueError):
            chain(start, sample, names)
        self.assertEqual(chain(start, sample, names, stream=True), names[-3:])
        for invalid in [
            names[1:] + [names[0] + ".partial"],
            names[:-2] + names[-1:],
            names[:-1],
            names + ["other"],
        ]:
            with self.assertRaises(ValueError):
                chain(start, sample, invalid, stream=True)
        with self.assertRaises(ValueError):
            chain(start - 6 * SEGMENT, sample, names, stream=True)

    def test_stopped_stream_may_end_with_a_closed_segment(self):
        from supervise import SEGMENT, chain

        names = [f"0000000100000007{part:08X}" for part in range(0x8E, 0x91)]
        start = 0x78E0000D8
        # Ended inside the last segment, and exactly at its end after a switch.
        for end in (0x790003CE0, 0x791000000):
            sample = replace(parse(LINE), position=end)
            self.assertEqual(chain(start, sample, names, stream=True), names)
            for later in (names[-1][:-2] + "91", names[-1][:-2] + "91.partial"):
                with self.assertRaises(ValueError):
                    chain(start, sample, [*names, later], stream=True)
            with self.assertRaises(ValueError):
                chain(start, sample, [*names, names[-1] + ".partial"], stream=True)
            # The small profile still requires the open segment.
            with self.assertRaises(ValueError):
                chain(start, sample, names)
        with self.assertRaises(ValueError):
            chain(start, replace(parse(LINE), position=0x792000000), names, stream=True)
        self.assertEqual(SEGMENT, 0x1000000)

    def test_inventory_bounds_even_a_single_wide_directory_before_sorting(self):
        import tempfile
        from pathlib import Path

        from supervise import bounded_inventory

        with tempfile.TemporaryDirectory() as name:
            root = Path(name)
            for entry in ("c", "b", "a"):
                (root / entry).touch(mode=0o600)
            with self.assertRaises(ValueError):
                bounded_inventory(root, 2, 10, lambda: 9)
            self.assertEqual(
                bounded_inventory(root, 3, 10, lambda: 9),
                [root / entry for entry in ("a", "b", "c")],
            )
            ticks = iter([9, 9, 10])
            with self.assertRaises(ValueError):
                bounded_inventory(root, 3, 10, lambda: next(ticks))
