"""Full-scale supervision tests. Stand-in client tools, generated files, no server.

The stand-ins check what the real tools check: pg_verifybackup compares every
file with the manifest and pg_waldump needs each segment it reads. The real
tools and a real server are exercised by supervision-docker.py.
"""

import contextlib
import json
import multiprocessing
import os
import shutil
import signal
import subprocess as sp
import sys
import tempfile
import threading
import time
import unittest
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import supervise
from supervise import FLOOR, MAX, SEGMENT, Full

SYSTEM = "7311111111111111111"
BOOT = "1788222222222222"
OWNER = (SYSTEM, 1, BOOT)
GIB = 1024**3
WRITER = 4242

TOOL = r"""
import hashlib, json, os, sys, time, uuid
from pathlib import Path

os.umask(0o077)
here, name, args = Path(sys.argv[0]).parent, Path(sys.argv[0]).name, sys.argv[1:]
state = json.loads((here / "state").read_text())
SEG = 1 << 24


def save():
    fresh = here / f"state.{os.getpid()}"
    fresh.write_text(json.dumps(state))
    fresh.replace(here / "state")


def log(*words):
    with (here / "calls").open("a") as out:
        out.write(" ".join(map(str, words)) + "\n")


def show(n):
    return f"{n >> 32:X}/{n & 0xFFFFFFFF:08X}"


def read(text):
    hi, lo = text.split("/")
    return (int(hi, 16) << 32) + int(lo, 16)


def segment(n):
    return f"00000001{n // 256:08X}{n % 256:08X}"


def grow():
    # The receiver renames a finished partial and only ever adds files.
    wal, last = Path(state["wal"]), state["newest"]
    newest = (state["position"] - 1) // SEG
    if newest == last:
        return
    if last is not None:
        done = wal / (segment(last) + ".partial")
        done.unlink() if state["lose"] else done.rename(wal / segment(last))
    for n in range(state["oldest"] if last is None else last + 1, newest + 1):
        path = wal / (segment(n) + (".partial" if n == newest else ""))
        with path.open("xb") as out:
            out.write(n.to_bytes(8, "little"))
            out.truncate(SEG)
    state["newest"] = newest


if name == "psql":
    log(name)
    print(f"{state['system']}|1|{show(state['position'])}|")
elif name == "pg_receivewal":
    log(name)
    # A failing test may kill the watchdog. Never outlive it.
    parent = os.getppid()
    while os.getppid() == parent:
        time.sleep(0.1)
elif name == "pg_basebackup":
    log(name, os.getpid())
    time.sleep(state["backup"])
    base = Path(args[args.index("-D") + 1])
    files = {"PG_VERSION": b"17\n", "base/1/1259": b"r" * 8192}
    start = state["position"]
    state["position"] += 512
    for path, data in files.items():
        (base / path).parent.mkdir(parents=True, exist_ok=True)
        (base / path).write_bytes(data)
    (base / "backup_manifest").write_text(json.dumps({
        "System-Identifier": int(state["system"]),
        "Files": {p: hashlib.sha256(d).hexdigest() for p, d in files.items()},
        "WAL-Ranges": [{"Timeline": 1, "Start-LSN": show(start), "End-LSN": show(start + 256)}],
    }))
    grow()
    save()
elif name == "pg_verifybackup":
    log(name)
    base = Path(args[-1])
    manifest = json.loads((base / "backup_manifest").read_text())
    for path, digest in manifest["Files"].items():
        if hashlib.sha256((base / path).read_bytes()).hexdigest() != digest:
            sys.exit(1)
    if state["tamper"]:
        (base / "base/1/1259").write_bytes(b"s" * 8192)
elif name == "pg_waldump":
    value = lambda flag: args[args.index(flag) + 1]
    start, end = read(value("-s")), read(value("-e"))
    quiet = "--quiet" in args
    log(name, "quiet" if quiet else "xlog", start // SEG, (end - 1) // SEG)
    for n in range(start // SEG, (end - 1) // SEG + 1):
        with (Path(value("-p")) / segment(n)).open("rb") as f:
            if int.from_bytes(f.read(8), "little") != n:
                sys.exit(1)
    if not quiet:
        for at, label in state["points"]:
            if start <= at < end:
                print(f"rmgr: XLOG len (rec/tot): 114/114, tx: 0, lsn: {show(at)}, prev 0/0, desc: RESTORE_POINT {label}")
elif name == "kubectl":
    command = args[args.index("--") + 1 :]
    action = command[2] if command[1] == "/config/gate.sh" else None
    if action is None:
        log("df")
        print("Filesystem 1024-blocks Used Available Capacity Mounted on")
        print(f"/dev/vda1 0 0 {state['docker'] // 1024} 0% /var/lib/postgresql/data")
    elif action == "challenge":
        log(action)
        nonce = str(uuid.uuid4())
        state["position"] += state["step"]
        state["points"].append([state["position"] - 120, "lease_" + nonce.replace("-", "")])
        # A busy primary keeps writing after the sampled position.
        sampled = state["position"]
        state["position"] += state["ahead"]
        grow()
        state["position"] = sampled
        save()
        print(f"{nonce} {state['system']} 1 {state['boot']} {show(sampled)}")
    else:
        log(action)
"""


def number(name):
    return int(name[8:16], 16) * 256 + int(name[16:24], 16)


class Rig:
    """One private rehearsal directory with stand-in tools."""

    def __init__(self, root, leading=0, **state):
        self.root = root
        self.tools = root / "tools"
        self.path = root / "private" / f"generation-{SYSTEM}-{BOOT}"
        self.wal = self.path / "wal"
        self.base = self.path / "base"
        self.free = FLOOR + 60 * GIB
        clients = root / "private/clients/minsky_backup"
        for directory in (self.tools, clients):
            directory.mkdir(parents=True)
        for name in ("ca.crt", "tls.key", "tls.crt", "pass"):
            (clients / name).touch()
        (root / "private/config").touch()
        for name in (
            "psql",
            "pg_receivewal",
            "pg_basebackup",
            "pg_verifybackup",
            "pg_waldump",
            "kubectl",
        ):
            tool = self.tools / name
            tool.write_text(f"#!{sys.executable} -ISB\n{TOOL}")
            tool.chmod(0o700)
        (self.tools / "calls").touch()
        start = 0x900000028
        self.state = {
            "system": SYSTEM,
            "boot": BOOT,
            "wal": str(self.wal),
            "position": start,
            "oldest": start // SEGMENT - leading,
            "newest": None,
            "points": [],
            "step": 4096,
            "ahead": 0,
            "backup": 0,
            "tamper": False,
            "lose": False,
            "docker": 90 * GIB,
            **state,
        }
        (self.tools / "state").write_text(json.dumps(self.state))

    def calls(self):
        return (self.tools / "calls").read_text().splitlines()

    def grants(self):
        return [c for c in self.calls() if c in ("admit", "renew")]

    def files(self):
        return sorted(p.name for p in self.wal.iterdir())

    def control(self, *mode, cycles=3, between=lambda cycle: None, **patches):
        """Run the real controller. Return the error that ended it.

        EOFError means it was still renewing when the test stopped it.
        """
        self.wal.mkdir(parents=True)
        (self.path / "WRITER").write_text(str(WRITER))
        watchdog, peer = multiprocessing.Pipe()

        def attend():
            with contextlib.suppress(EOFError, OSError), watchdog:
                for cycle in range(cycles):
                    nonce, _ = watchdog.recv()
                    between(cycle)
                    watchdog.send((nonce, WRITER))
                watchdog.recv()

        with (
            contextlib.chdir(self.root),
            contextlib.redirect_stdout(sys.stderr),
            mock.patch.multiple(
                supervise,
                PG=self.tools,
                KUBE=str(self.tools / "kubectl"),
                **{"REFRESH": 0, **patches},
            ),
        ):
            _, pins = supervise.connection()
            mode = [replace(m, free=lambda _: self.free) for m in mode]
            thread = threading.Thread(target=attend)
            thread.start()
            try:
                supervise.controller(
                    self.path, "lease-testtest", OWNER, peer, pins, *mode
                )
            except (ValueError, OSError, EOFError, sp.SubprocessError) as error:
                return error
            finally:
                peer.close()
                thread.join()

    def launch(self, *options, **patches):
        """Start the real command with the stand-ins, in its own process."""
        (self.root / ".local/share/minsky-eval-runs").mkdir(parents=True, exist_ok=True)
        script = self.root / "launch.py"
        lines = [
            "import sys",
            f"sys.path.insert(0, {str(Path(supervise.__file__).parent)!r})",
            "from pathlib import Path",
            "import supervise",
            f"supervise.PG = Path({str(self.tools)!r})",
            f"supervise.KUBE = {str(self.tools / 'kubectl')!r}",
            *(f"supervise.{k} = {v!r}" for k, v in {"REFRESH": 0.1, **patches}.items()),
            "def free(path):",
            f"    return {self.free}",
            'if __name__ == "__main__":',
            "    supervise.main(free)",
        ]
        script.write_text("\n".join(lines))
        return sp.Popen(
            [
                sys.executable,
                "-B",
                script,
                "--execute",
                *options,
                "lease-testtest",
                SYSTEM,
                "1",
                BOOT,
            ],
            cwd=self.root,
            env={"HOME": str(self.root), "PATH": "/usr/bin:/bin"},
            stdout=sp.DEVNULL,
            stderr=sp.PIPE,
        )

    def wait_for(self, predicate, seconds=20):
        deadline = time.monotonic() + seconds
        while not predicate():
            if time.monotonic() > deadline:
                raise AssertionError(f"timed out, calls {self.calls()}")
            time.sleep(0.02)


class Case(unittest.TestCase):
    def rig(self, **options):
        old = os.umask(0o077)
        self.addCleanup(os.umask, old)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        return Rig(Path(folder.name).resolve(), **options)

    def refused(self, error, reason):
        self.assertIsInstance(error, ValueError, "kept renewing")
        self.assertEqual(str(error), reason)


MODE = Full(budget=40 * GIB, evidence=3600)


class SmallProfile(Case):
    """Pins today's behaviour without the new option."""

    def test_command_sequence_is_unchanged(self):
        rig = self.rig()
        self.assertIsInstance(rig.control(cycles=2), EOFError)
        calls = [" ".join(c.split()[: 2 if "waldump" in c else 1]) for c in rig.calls()]
        cycle = [
            "psql",
            "challenge",
            "pg_waldump quiet",
            "pg_waldump xlog",
            "pg_verifybackup",
        ]
        self.assertEqual(
            calls,
            [
                "pg_basebackup",
                "pg_verifybackup",
                *cycle,
                "admit",
                *cycle,
                "renew",
                *cycle,
            ],
        )

    def test_still_refuses_a_ninth_wal_file(self):
        rig = self.rig(leading=MAX)
        self.refused(rig.control(), "refused")
        self.assertEqual(rig.grants(), [])


class SizeLimits(Case):
    def test_full_verification_runs_once_and_before_admission(self):
        rig = self.rig()
        self.assertIsInstance(rig.control(MODE, cycles=4), EOFError)
        self.assertEqual(rig.grants(), ["admit", "renew", "renew", "renew"])
        calls = rig.calls()
        self.assertEqual(calls.count("pg_verifybackup"), 1)
        self.assertLess(calls.index("pg_verifybackup"), calls.index("challenge"))

    def test_accepts_the_measured_22_file_inventory(self):
        rig = self.rig(leading=19, step=SEGMENT)
        self.assertIsInstance(rig.control(MODE, cycles=2, LEASE=0), EOFError)
        self.assertEqual(rig.grants(), ["admit", "renew"])
        self.assertGreaterEqual(len(rig.files()), 22)

    def test_renewal_rereads_only_wal_not_yet_closed_and_proven(self):
        rig = self.rig(step=SEGMENT // 2)
        self.assertIsInstance(rig.control(MODE, cycles=8, LEASE=0), EOFError)
        reads = [c.split()[2:] for c in rig.calls() if c.startswith("pg_waldump quiet")]
        spans = [int(end) - int(start) + 1 for start, end in reads]
        self.assertGreater(int(reads[-1][1]) - int(reads[0][0]), 3)
        self.assertLessEqual(max(spans), 3)

    def test_segment_switch_after_the_sample_is_not_a_failure(self):
        rig = self.rig(step=SEGMENT // 4, ahead=SEGMENT)
        self.assertIsInstance(rig.control(MODE, cycles=4, LEASE=0), EOFError)
        self.assertEqual(len(rig.grants()), 4)


class Refusals(Case):
    def test_stale_evidence(self):
        rig = self.rig()
        mode = Full(MODE.budget, supervise.LEASE + 1)
        error = rig.control(mode, cycles=50, between=lambda _: time.sleep(0.2))
        self.refused(error, "base evidence expired")
        self.assertEqual(rig.grants()[0], "admit")
        self.assertLess(len(rig.grants()), 8)

    def test_replaced_base_even_when_identical(self):
        rig = self.rig()

        def swap(cycle):
            if cycle == 1:
                shutil.copytree(rig.base, rig.path / "copy")
                rig.base.rename(rig.path / "old")
                (rig.path / "copy").rename(rig.base)

        self.refused(
            rig.control(MODE, between=swap), "base changed since its verification"
        )
        self.assertEqual(rig.grants(), ["admit", "renew"])

    def test_altered_base_with_restored_size_and_time(self):
        rig = self.rig()

        def alter(cycle):
            if cycle == 0:
                target = rig.base / "base/1/1259"
                before = target.stat()
                target.write_bytes(b"x" * before.st_size)
                os.utime(target, ns=(before.st_atime_ns, before.st_mtime_ns))

        self.refused(
            rig.control(MODE, between=alter), "base changed since its verification"
        )
        self.assertEqual(rig.grants(), ["admit"])

    def test_base_changed_during_verification(self):
        rig = self.rig(tamper=True)
        self.refused(rig.control(MODE), "base changed during its verification")
        self.assertEqual(rig.grants(), [])

    def test_wal_hole(self):
        rig = self.rig(step=SEGMENT)

        def lose_next(cycle):
            if cycle == 1:
                state = json.loads((rig.tools / "state").read_text())
                (rig.tools / "state").write_text(json.dumps({**state, "lose": True}))

        self.refused(rig.control(MODE, between=lose_next, LEASE=0), "WAL hole")
        self.assertEqual(rig.grants(), ["admit", "renew"])

    def test_missing_segment_between_base_and_position(self):
        from supervise import retained

        sample = SimpleNamespace(timeline=1, position=0x790003CE0)
        start = 0x78E0000D8
        names = [f"0000000100000007{part:08X}" for part in range(0x7B, 0x91)]
        names[-1] += ".partial"
        self.assertEqual(retained(start, sample, names), names[-3:])
        for reason, files in {
            "WAL hole": names[:-2] + names[-1:],
            "WAL does not reach the sampled position": names[:-1],
            "unexpected WAL file": [*names, "other"],
            "duplicate WAL file": [*names, names[-1].removesuffix(".partial")],
        }.items():
            with self.subTest(reason), self.assertRaisesRegex(ValueError, reason):
                retained(start, sample, files)
        with self.assertRaisesRegex(ValueError, "WAL hole"):
            retained(start, sample, names[-2:])
        with self.assertRaisesRegex(ValueError, "replayable WAL limit"):
            retained(start - 6 * SEGMENT, sample, names)

    def test_removed_or_altered_history(self):
        for fault in ("remove", "alter"):
            with self.subTest(fault):
                rig = self.rig(leading=3)

                def lose(cycle, rig=rig, fault=fault):
                    if cycle == 0:
                        oldest = rig.wal / rig.files()[0]
                        if fault == "remove":
                            oldest.unlink()
                        else:
                            with oldest.open("r+b") as out:
                                out.write(b"x")

                self.refused(
                    rig.control(MODE, between=lose), "closed WAL changed or missing"
                )
                self.assertEqual(rig.grants(), ["admit"])

    def test_replayable_limit_stops_without_deleting_anything(self):
        rig = self.rig(step=SEGMENT - 1)
        error = rig.control(MODE, cycles=30, LEASE=0)
        self.refused(error, "replayable WAL limit reached")
        self.assertEqual(len(rig.grants()), MAX - 1)
        numbers = [number(name) for name in rig.files()]
        self.assertEqual(numbers, list(range(numbers[0], numbers[0] + MAX + 1)))

    def test_too_many_files(self):
        rig = self.rig(leading=2048)
        self.refused(rig.control(MODE), "too many WAL files")
        self.assertEqual(rig.grants(), [])

    def test_wal_rate_that_would_outrun_replay_within_one_lease(self):
        rig = self.rig(step=SEGMENT * 2)
        self.refused(rig.control(MODE, cycles=9), "WAL rate outruns the replay limit")

    def test_one_segment_switch_is_not_a_runaway_rate(self):
        rig = self.rig(leading=2)

        def switch(cycle):
            if cycle == 2:
                state = json.loads((rig.tools / "state").read_text())
                state["position"] += 3 * SEGMENT
                (rig.tools / "state").write_text(json.dumps(state))

        self.assertIsInstance(rig.control(MODE, cycles=6, between=switch), EOFError)
        self.assertEqual(len(rig.grants()), 6)

    def test_low_space_stops_before_the_reserve_is_spent(self):
        rig = self.rig()

        def fill(cycle):
            if cycle == 1:
                rig.free = FLOOR + supervise.reserve(0) - 1

        self.refused(
            rig.control(MODE, between=fill), "storage budget is nearly exhausted"
        )
        self.assertEqual(rig.grants(), ["admit"])

    def test_docker_disk_too_small_for_the_offline_copy(self):
        # The Mac has ample space. Docker's own disk does not.
        rig = self.rig(docker=20 * GIB)
        reason = "Docker disk cannot hold the offline copy"
        self.refused(rig.control(MODE), reason)
        self.assertEqual(rig.grants(), [])

        rig = self.rig()

        def fill(cycle):
            if cycle == 1:
                state = json.loads((rig.tools / "state").read_text())
                (rig.tools / "state").write_text(
                    json.dumps({**state, "docker": 20 * GIB + SEGMENT})
                )

        self.refused(rig.control(MODE, between=fill), reason)
        self.assertEqual(rig.grants(), ["admit", "renew"])

    def test_budget_above_the_space_really_available(self):
        rig = self.rig()
        error = rig.control(Full(60 * GIB + 1, 3600))
        self.refused(error, "budget exceeds the space available above the floor")
        self.assertNotIn("pg_basebackup", " ".join(rig.calls()))

    def test_budget_too_small_for_the_plan(self):
        rig = self.rig()
        self.refused(
            rig.control(Full(GIB, 3600)), "budget does not cover the storage plan"
        )
        self.assertEqual(rig.grants(), [])

    def test_late_grant(self):
        # The proof is good. Only the acknowledgement comes too late to use.
        rig = self.rig()
        error = rig.control(MODE, between=lambda _: time.sleep(0.9), BUDGET=0.8)
        self.assertIsInstance(error, ValueError)
        self.assertEqual(rig.grants(), [])


class Processes(Case):
    """The real watchdog, spawned controller, lock and receiver handling."""

    options = ("--full", "40", "--evidence", "600")

    def finish(self, rig, owner, seconds=10):
        try:
            error = owner.communicate(timeout=seconds)[1].decode()
        finally:
            if owner.poll() is None:
                owner.kill()
                owner.wait()
        self.assertEqual(owner.returncode, 1)
        self.assertIn(supervise.ALARM, error)
        self.assertIn(supervise.ALARM, (rig.path / "ALARM").read_text())
        writer = (rig.path / "WRITER").read_text()
        self.assertEqual((rig.path / "REAPED").read_text(), writer)
        with self.assertRaises(ProcessLookupError):
            os.kill(int(writer), 0)
        return error

    def test_competing_owner_stops_the_incumbent(self):
        rig = self.rig()
        owner = rig.launch(*self.options)
        rig.wait_for(lambda: "renew" in rig.calls())
        rival = rig.launch(*self.options)
        rival.communicate(timeout=10)
        self.assertEqual(rival.returncode, 1)
        self.finish(rig, owner)

    def test_receiver_loss_after_admission(self):
        rig = self.rig()
        owner = rig.launch(*self.options)
        rig.wait_for(lambda: "renew" in rig.calls())
        os.kill(int((rig.path / "WRITER").read_text()), signal.SIGKILL)
        self.finish(rig, owner, 5)

    def test_loss_during_a_long_startup_leaves_no_backup_running(self):
        for fault in ("receiver", "terminate", "deadline"):
            with self.subTest(fault):
                rig = self.rig(backup=60)
                patches = {"STARTUP": 2} if fault == "deadline" else {}
                owner = rig.launch(*self.options, **patches)
                rig.wait_for(lambda rig=rig: "pg_basebackup" in " ".join(rig.calls()))
                if fault == "receiver":
                    os.kill(int((rig.path / "WRITER").read_text()), signal.SIGKILL)
                elif fault == "terminate":
                    owner.terminate()
                self.finish(rig, owner, 10)
                self.assertEqual(rig.grants(), [])
                (backup,) = [c for c in rig.calls() if c.startswith("pg_basebackup")]
                with self.assertRaises(ProcessLookupError):
                    os.kill(int(backup.split()[1]), 0)

    def test_startup_may_exceed_the_small_profile_minute(self):
        self.assertGreater(supervise.STARTUP, 60)
        self.assertEqual(supervise.BUDGET, 8)


class RehearsalLimits(unittest.TestCase):
    """The rehearsal shares Docker's machine with the live database."""

    def preview(self, *options):
        script = Path(supervise.__file__).with_name("supervision-docker.py")
        argv = [sys.executable, "-B", script, *options]
        return sp.run(argv, capture_output=True, timeout=30, check=False)

    def test_refuses_to_run_containers_without_real_limits(self):
        for option, values in {
            "--cpus": ("0", "0.0", "-1", "", "nan", "inf", "1e9", "5"),
            "--memory": ("0", "0g", "0m", "-1", "", "1", "511m", "5g", "1t"),
        }.items():
            for value in values:
                with self.subTest(option=option, value=value):
                    done = self.preview(f"{option}={value}")
                    self.assertEqual(done.returncode, 2, done.stdout)
        for options in ((), ("--cpus=4", "--memory=4g"), ("--cpus=0.5",)):
            with self.subTest(options=options):
                self.assertEqual(self.preview(*options).returncode, 0)


if __name__ == "__main__":
    unittest.main()
