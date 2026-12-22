"""Offline foreground service for one disposable protected Minikube trial.

Not part of the installed setup: it closes the database when its backup fails.
BACKUP.md describes the backup that replaced it.
"""

import argparse
import contextlib
import fcntl
import json
import multiprocessing
import os
import re
import shutil
import signal
import stat
import subprocess as sp
import sys
import tempfile
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

PG = Path("/opt/homebrew/opt/postgresql@17/bin")
KUBE = "/usr/local/bin/kubectl"
SLOT = "minsky_receiver"
SEGMENT = 1 << 24
BUDGET = 8
REFRESH = 2
FLOOR = 42 * 1024**3
MAX = 8
ALARM = "Postgres protection lost. Keep clients closed and reconcile writes."
PRIVATE = "private"
ROLE = "minsky_backup"

# Full-scale mode only. The small profile never reads these.
STARTUP = 1800  # Seconds for backup, full verification and the first proof.
EVIDENCE = 3600  # Longest life in seconds of one full base verification.
ENTRIES = 10000  # Base entries. The offline verifier has the same limit.
LEASE = 13  # The pod's 12 s from challenge creation plus its shutdown second.
BURST = 1024**3  # Assumed WAL ceiling in bytes per second. Not measured.
DOCKER_FLOOR = 20 * 1024**3  # Docker's own disk. The pod checks the same floor.
COPIES = 3  # Offline check: ciphertext, extracted copy and container volume.


def check(ok):
    if not ok:
        raise ValueError("refused")


class Refusal(ValueError):
    """A full-scale refusal. Its fixed reason is safe to print."""


def require(ok, reason):
    if not ok:
        raise Refusal(reason)


def lsn(value):
    check(re.fullmatch(r"[0-9A-F]{1,8}/[0-9A-F]{1,8}", value))
    hi, lo = value.split("/")
    return int(hi, 16) * 2**32 + int(lo, 16)


@dataclass(frozen=True)
class Challenge:
    nonce: str
    system: str
    timeline: int
    boot: str
    position: int


@dataclass(frozen=True)
class Evidence:
    system: str
    timeline: int
    boot: str
    start: float
    now: float
    prior: int
    received: int
    watchdog: bool
    receiver: bool
    base: bool
    capacity: bool


@dataclass(frozen=True)
class Decision:
    nonce: str
    position: int


def free_space(path):
    return shutil.disk_usage(path).free


@dataclass(frozen=True)
class Full:
    """The explicitly selected full-scale mode."""

    budget: int  # Bytes this generation and its offline check may use.
    evidence: int  # Seconds before the base verification expires.
    free: Callable = free_space  # Reads the Mac's free bytes. Rehearsals fake it.


def parse(line):
    nonce, system, timeline, boot, end = line.split(" ")
    check(re.fullmatch("[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}", nonce))
    for field in (system, timeline, boot):
        check(re.fullmatch("[1-9][0-9]{0,19}", field))
    return Challenge(nonce, system, int(timeline), boot, lsn(end))


def request(previous, start, now):
    check(0 <= now - start < BUDGET)
    if previous is None:
        return "admit"
    check(previous <= start and now - previous < BUDGET)
    return "renew"


def authorize(sample, proof):
    request(None, proof.start, proof.now)
    check(
        (proof.system, proof.timeline, proof.boot)
        == (sample.system, sample.timeline, sample.boot)
    )
    check(proof.prior < sample.position <= proof.received)
    check(
        all(
            flag is True
            for flag in (proof.watchdog, proof.receiver, proof.base, proof.capacity)
        )
    )
    return Decision(sample.nonce, sample.position)


def wal_inventory_limit(stream):
    # At most one streaming archive worth of pre-checkpoint filenames.
    return (32 * 1024**3 // SEGMENT) if stream else MAX


def chain(start, sample, files, *, stream=False):
    # A stopped stream may end exactly where its last segment does.
    first, last = start // SEGMENT, (sample.position - int(stream)) // SEGMENT
    check(0 <= last - first < MAX)
    names = [
        f"{sample.timeline:08X}{n // 256:08X}{n % 256:08X}"
        for n in range(first, last + 1)
    ]
    # The receiver opens its next file only when more WAL arrives. A stream that
    # stopped before then has a closed last segment. It is still the last one.
    if not (stream and names[-1] in files):
        names[-1] += ".partial"
    # Streaming starts before the checkpoint. Preserve earlier closed files
    # but only replay from the base manifest's first segment.
    check(len(files) <= wal_inventory_limit(stream))
    check(
        sorted(
            n
            for n in files
            if not (
                re.fullmatch(f"{sample.timeline:08X}" + "[0-9A-F]{16}", n)
                and n < names[0][:24]
            )
        )
        == names
    )
    return names


def private(path, directory=False):
    s = path.lstat()
    check(
        (
            stat.S_ISDIR(s.st_mode)
            if directory
            else stat.S_ISREG(s.st_mode) and s.st_nlink == 1
        )
        and s.st_uid == os.getuid()
        and not s.st_mode & 0o077
    )
    return (s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns)


def command(argv, env, timeout=3):
    proc = sp.run(
        argv,
        env=env,
        timeout=timeout,
        stdin=sp.DEVNULL,
        capture_output=True,
        check=False,
    )
    check(proc.returncode == 0)
    return proc.stdout.decode().strip()


def pod(profile, *argv):
    return command(
        [
            KUBE,
            "--kubeconfig",
            "private/config",
            "--context",
            profile,
            "--cache-dir",
            "private/cache-k",
            "--request-timeout=3s",
            "-n",
            "local-minsky",
            "exec",
            "postgres-0",
            "-c",
            "postgres",
            "--",
            *argv,
        ],
        {"PATH": "/usr/bin:/bin", "HOME": str(Path.cwd() / "private")},
        4,
    )


def gate(profile, *args):
    return pod(profile, "/bin/sh", "/config/gate.sh", *args)


def docker_space(profile):
    """Free bytes on Docker's own disk, read through the pod's data volume."""
    _, row = pod(profile, "df", "-Pk", "/var/lib/postgresql/data").splitlines()
    return int(row.split()[3]) * 1024


def connection():
    directory = Path.cwd() / PRIVATE / "clients" / ROLE
    private(directory, True)
    files = {
        k: directory / name
        for k, name in {
            "PGSSLROOTCERT": "ca.crt",
            "PGSSLKEY": "tls.key",
            "PGSSLCERT": "tls.crt",
            "PGPASSFILE": "pass",
        }.items()
    }
    pins = {path: private(path) for path in [Path("private/config"), *files.values()]}
    env = dict(
        PATH=f"{PG}:/usr/bin:/bin",
        LC_ALL="C",
        HOME=str(directory),
        PGUSER=ROLE,
        PGHOST="localhost",
        PGHOSTADDR="127.0.0.1",
        PGPORT="51282",
        PGSSLMODE="verify-full",
        PGCONNECT_TIMEOUT="3",
        PGAPPNAME=SLOT,
        **{k: str(v) for k, v in files.items()},
    )
    return env, pins


def verify_base(base, env, system, timeline):
    command([PG / "pg_verifybackup", base], env, 10)
    return manifest_span(base, system, timeline)


def manifest_span(base, system, timeline):
    manifest = json.loads((base / "backup_manifest").read_bytes())
    check(str(manifest["System-Identifier"]) == system)
    (span,) = manifest["WAL-Ranges"]
    check(span["Timeline"] == timeline)
    return span


def bounded_inventory(root, limit, deadline, clock=time.monotonic):
    pending = [root]
    names = []
    while pending:
        check(clock() < deadline)
        directory = pending.pop()
        private(directory, True)
        # scandir yields lazily even when a single directory is very wide.
        with os.scandir(directory) as entries:
            for entry in entries:
                check(len(names) < limit and clock() < deadline)
                item = directory / entry.name
                names.append(item)
                if entry.is_dir(follow_symlinks=False):
                    pending.append(item)
                else:
                    private(item)
    check(clock() < deadline)
    return sorted(names)


def segment_names(wal, start, sample, *, stream=False, deadline=None):
    names = []
    with os.scandir(wal) as entries:
        for entry in entries:
            check(deadline is None or time.monotonic() < deadline)
            check(len(names) < wal_inventory_limit(stream))
            private(wal / entry.name)
            names.append(entry.name)
    return chain(lsn(start), sample, names, stream=stream)


def read_wal(directory, env, timeline, start, end):
    args = [
        PG / "pg_waldump",
        "-p",
        directory,
        "-t",
        str(timeline),
        "-s",
        start,
        "-e",
        end,
    ]
    command([*args, "--quiet"], env)
    return command([*args, "--rmgr=XLOG"], env).splitlines()


def show(position):
    return f"{position >> 32:X}/{position & 0xFFFFFFFF:X}"


def verify_wal(wal, env, span, sample):
    names = segment_names(wal, span["Start-LSN"], sample)
    with tempfile.TemporaryDirectory(dir=wal.parent) as scratch:
        for name in names:
            src = wal / name
            check(private(src)[2] == SEGMENT)
            shutil.copyfile(src, Path(scratch) / name.removesuffix(".partial"))
        end = show(sample.position)
        lines = read_wal(scratch, env, sample.timeline, span["Start-LSN"], end)
        label = "lease_" + sample.nonce.replace("-", "")
        check(lines[-1].endswith("desc: RESTORE_POINT " + label))
    return sample.position


def segment_number(name):
    return int(name[8:16], 16) * 256 + int(name[16:24], 16)


def retained(start, sample, files):
    """Name the segments from the base through the sampled position, in order.

    A busy primary may already have moved on to later segments, so files past
    the sample are allowed. A gap anywhere in the capture is not.
    """
    first, last = start // SEGMENT, (sample.position - 1) // SEGMENT
    found = {}
    for name in files:
        pattern = f"{sample.timeline:08X}" + r"[0-9A-F]{8}0{6}[0-9A-F]{2}(\.partial)?"
        require(re.fullmatch(pattern, name), "unexpected WAL file")
        number = segment_number(name)
        require(number not in found, "duplicate WAL file")
        found[number] = name
    require(found, "WAL hole")
    oldest, newest = min(found), max(found)
    require(newest >= last, "WAL does not reach the sampled position")
    require(oldest <= first and len(found) == newest - oldest + 1, "WAL hole")
    # Only the newest may be open. None is open while the receiver switches.
    require(
        all(n == newest for n, name in found.items() if name.endswith(".partial")),
        "unfinished WAL inside history",
    )
    # The offline verifier replays at most this many segments. Protection
    # beyond them could not be shown to restore.
    require(newest - first < MAX, "replayable WAL limit reached")
    return [found[n] for n in range(first, last + 1)]


def wal_files(wal, deadline):
    files = {}
    with os.scandir(wal) as entries:
        for entry in entries:
            check(time.monotonic() < deadline)
            require(len(files) < wal_inventory_limit(True), "too many WAL files")
            files[entry.name] = private(wal / entry.name)
    return files


def restore_point(line):
    match = re.search(r"lsn: ([0-9A-F/]+), .*desc: RESTORE_POINT (\S+)$", line)
    require(match, "restore point is missing")
    return lsn(match[1]), match[2]


class History:
    """Proves captured WAL. Never renames, rewrites or deletes any of it.

    Each cycle reads from an anchor, a restore point in a closed segment whose
    contents were read after it closed. Closed files are then held by identity.
    Work depends on WAL since the anchor and not on the length of the capture.
    """

    def __init__(self, wal, start):
        self.wal = wal
        self.start = start
        self.anchor = (start, None)
        self.closed = {}
        self.points = {}
        self.size = 0

    def prove(self, env, sample, deadline):
        begin, known = self.anchor
        with tempfile.TemporaryDirectory(dir=self.wal.parent) as scratch:
            files = self.stage(Path(scratch), sample, deadline)
            end = show(sample.position)
            lines = read_wal(scratch, env, sample.timeline, show(begin), end)
        require(lines, "restore point is missing")
        # Starting on a known record makes the next one prove its link to it.
        require(
            known is None or restore_point(lines[0]) == (begin, known),
            "WAL does not continue from proven history",
        )
        at, label = restore_point(lines[-1])
        require(
            label == "lease_" + sample.nonce.replace("-", "")
            and begin <= at < sample.position,
            "restore point is missing",
        )
        self.closed = {n: s for n, s in files.items() if not n.endswith(".partial")}
        self.size = sum(identity[2] for identity in files.values())
        self.points[at // SEGMENT] = (at, label)
        # Keep the last point of each segment. Advance only into closed ones.
        done = {segment_number(name) for name in self.closed} & self.points.keys()
        if done:
            self.anchor = self.points[max(done)]
            self.points = {n: p for n, p in self.points.items() if n >= max(done)}
        return sample.position

    def stage(self, scratch, sample, deadline):
        for final in (False, False, True):
            try:
                files = wal_files(self.wal, deadline)
                require(
                    self.closed.items() <= files.items(),
                    "closed WAL changed or missing",
                )
                needed = retained(self.start, sample, files)
                skip = self.anchor[0] // SEGMENT - self.start // SEGMENT
                for name in needed[skip:]:
                    source = self.wal / name
                    require(files[name][2] == SEGMENT, "incomplete WAL file")
                    shutil.copyfile(source, scratch / name.removesuffix(".partial"))
                    require(
                        name.endswith(".partial") or private(source) == files[name],
                        "closed WAL changed or missing",
                    )
                return files
            except (FileNotFoundError, Refusal):
                # The receiver renames a finished file before opening the next.
                # Look again from the start. A real fault is still there.
                if final:
                    raise
                time.sleep(0.05)


def fingerprint(base, deadline):
    """Identity, size and change time of every entry. Reads no file contents."""
    return {
        str(item.relative_to(base)): private(item, stat.S_ISDIR(item.lstat().st_mode))
        for item in [base, *bounded_inventory(base, ENTRIES, deadline)]
    }


def reserve(base):
    """Bytes to keep unspent for as long as access is open."""
    replay = MAX * SEGMENT
    return COPIES * (base + replay) + replay + BURST * LEASE


def alarm(path):
    print(ALARM, file=sys.stderr, flush=True)
    with (path / "ALARM").open("a") as out:
        out.write(ALARM + "\n")
        out.flush()
        os.fsync(out.fileno())


def enough_space(free):
    return free >= FLOOR


def healthy(path, free=free_space):
    return enough_space(free(path)) and not (path / "STOP").exists()


def primary(identity, owner):
    system, timeline, position, database = identity.split("|")
    return (system, int(timeline)) == owner[:2] and lsn(position) > 0 and database == ""


def identify(env, owner):
    identity = command(
        [PG / "psql", "-XwAt", "-d", "replication=true", "-c", "IDENTIFY_SYSTEM"], env
    )
    check(primary(identity, owner))
    return lsn(identity.split("|")[2])


@contextlib.contextmanager
def ownership(path):
    # Serialize the transition between generations. A losing contender marks
    # only the inode held by the active supervisor, never a later generation.
    with path.open("a+b") as lock:
        with path.with_suffix(".transition").open("a") as transition:
            fcntl.flock(transition, fcntl.LOCK_EX)
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                os.write(lock.fileno(), b"!")
                raise
            lock.truncate(0)

        def alive():
            return os.fstat(lock.fileno()).st_size == 0

        yield alive


def reaped(writer, stopped):
    return bool(re.fullmatch("[1-9][0-9]*", writer)) and writer == stopped


def record(path, value):
    with path.open("x") as f:
        f.write(str(value))
        f.flush()
        os.fsync(f.fileno())


def supervise(path, profile, owner, alive, mode=None):
    env, pins = connection()
    wal = path / "wal"
    wal.mkdir(mode=0o700)
    identify(env, owner)
    check(alive())

    def launch():
        return sp.Popen(
            [
                PG / "pg_receivewal",
                "--synchronous",
                "--no-loop",
                "--slot",
                SLOT,
                "--directory",
                wal,
                "--no-password",
            ],
            env=env,
            stdin=sp.DEVNULL,
            stdout=sp.DEVNULL,
            stderr=sp.DEVNULL,
        )

    with managed_receiver(path, launch, alive) as (recv, running):
        watch(profile, owner, path, recv, running, pins, mode)


@contextlib.contextmanager
def managed_receiver(path, launch, alive):
    stopping = False

    def stop(signum, frame):
        # Never interrupt spawn or cleanup, even on repeated termination.
        nonlocal stopping
        stopping = True

    with contextlib.ExitStack() as handlers:
        for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP, signal.SIGQUIT):
            handlers.callback(signal.signal, sig, signal.signal(sig, stop))
        with writer_lifetime(path, launch) as recv:
            yield recv, lambda: not stopping and alive()


@contextlib.contextmanager
def writer_lifetime(path, launch):
    recv = launch()
    try:
        record(path / "WRITER", recv.pid)
        yield recv
    finally:
        if recv.poll() is None:
            recv.send_signal(signal.SIGINT)
            try:
                recv.wait(timeout=3)
            except sp.TimeoutExpired:
                recv.kill()
        recv.wait(timeout=2)
        record(path / "REAPED", recv.pid)


def attended(argv, env, deadline, keep):
    """Run a long startup command. End its whole group on any doubt."""
    with sp.Popen(
        argv,
        env=env,
        stdin=sp.DEVNULL,
        stdout=sp.DEVNULL,
        stderr=sp.DEVNULL,
        start_new_session=True,
    ) as proc:
        try:
            while proc.poll() is None:
                require(time.monotonic() < deadline, "startup deadline passed")
                keep()
                time.sleep(0.1)
        finally:
            if proc.poll() is None:
                os.killpg(proc.pid, signal.SIGKILL)
    require(proc.returncode == 0, f"{Path(argv[0]).name} failed")


def backup_command(base):
    return [
        PG / "pg_basebackup",
        "-w",
        "-D",
        base,
        "-Xs",
        "--checkpoint=fast",
        "--manifest-checksums=SHA256",
    ]


class SmallChecks:
    """The small fixture. Verifies the entire base and WAL on every cycle."""

    def __init__(self, path, env, owner):
        self.path, self.env, self.owner = path, env, owner
        self.base = path / "base"

    def prepare(self):
        command(backup_command(self.base), self.env, 45)
        self.span = verify_base(self.base, self.env, *self.owner[:2])
        self.manifest = private(self.base / "backup_manifest")
        return self.span

    def renewal(self, sample, start):
        received = verify_wal(self.path / "wal", self.env, self.span, sample)
        check(private(self.base / "backup_manifest") == self.manifest)
        verified = verify_base(self.base, self.env, *self.owner[:2]) == self.span
        return received, verified

    def capacity(self):
        return healthy(self.path)


class Pace:
    """Largest WAL growth seen in any stretch as long as one lease.

    A single segment switch moves the position by 16 MiB at once. Judging it
    over one short cycle would read as a runaway rate.
    """

    def __init__(self, now, position):
        self.marks = [(now, position)]
        self.worst = 0

    def add(self, now, position):
        old = [mark for mark in self.marks if mark[0] <= now - LEASE]
        then, origin = old[-1] if old else self.marks[0]
        # Only ever average over a longer stretch. Never scale a short one up.
        share = min(1, LEASE / (now - then))
        self.worst = max(self.worst, (position - origin) * share)
        self.marks = [*old[-1:], *self.marks[len(old) :], (now, position)]
        return self.worst


class FullChecks:
    """One full base verification before admission, then bounded work."""

    def __init__(self, path, env, owner, mode, profile):
        self.path, self.env, self.owner, self.mode = path, env, owner, mode
        self.profile = profile
        self.base = path / "base"
        self.deadline = time.monotonic() + STARTUP
        self.watchdog = os.getppid()

    def keep(self):
        require(healthy(self.path, self.mode.free), "free space floor or stop request")
        require(os.getppid() == self.watchdog, "watchdog is gone")

    def attend(self, argv):
        attended(argv, self.env, self.deadline, self.keep)

    def prepare(self):
        self.within_free_space(0)
        self.pace = Pace(time.monotonic(), identify(self.env, self.owner))
        self.attend(backup_command(self.base))
        # Evidence ages from before the first byte is read.
        self.since = time.monotonic()
        self.entries = fingerprint(self.base, self.deadline)
        self.attend([PG / "pg_verifybackup", self.base])
        require(
            fingerprint(self.base, self.deadline) == self.entries,
            "base changed during its verification",
        )
        span = manifest_span(self.base, *self.owner[:2])
        self.size = sum(identity[2] for identity in self.entries.values())
        self.history = History(self.path / "wal", lsn(span["Start-LSN"]))
        self.report(identify(self.env, self.owner))
        return span

    def within_docker_space(self):
        """The replay copy needs room there however much the Mac has."""
        free = docker_space(self.profile)
        require(
            free - self.size - MAX * SEGMENT >= DOCKER_FLOOR,
            "Docker disk cannot hold the offline copy",
        )
        return free

    def within_free_space(self, used):
        free = self.mode.free(self.path)
        require(
            self.mode.budget - used <= free - FLOOR,
            "budget exceeds the space available above the floor",
        )
        return free

    def report(self, position):
        """Print the storage plan. Refuse a budget that cannot hold it."""
        files = wal_files(self.path / "wal", self.deadline)
        wal = sum(identity[2] for identity in files.values())
        replay = MAX * SEGMENT
        free = self.within_free_space(self.size + wal)
        needed = self.size + wal + replay + reserve(self.size)
        now = time.monotonic()
        began, origin = self.pace.marks[0]
        rate = (position - origin) / (now - began)
        left = self.history.start // SEGMENT + MAX - position // SEGMENT
        gib = {
            "budget": self.mode.budget,
            "base": self.size,
            "WAL held": wal,
            "WAL growth": replay,
            f"{COPIES} offline copies": COPIES * (self.size + replay),
            "working copy": replay,
            "burst reserve": BURST * LEASE,
            "needed": needed,
            "free": free,
            "floor": FLOOR,
            "Docker needed": self.size + replay + DOCKER_FLOOR,
            "Docker free": self.within_docker_space(),
        }
        print(
            "Storage plan in GiB:",
            ", ".join(f"{name} {size / 1024**3:.2f}" for name, size in gib.items()),
            flush=True,
        )
        print(
            f"Base of {len(self.entries)} entries verified in {now - self.since:.1f}s, "
            f"evidence limit {self.mode.evidence}s. {len(files)} WAL files, "
            f"{rate / 1024**2:.3f} MiB/s since startup, "
            f"{left} of {MAX} replayable segments left",
            flush=True,
        )
        require(needed <= self.mode.budget, "budget does not cover the storage plan")

    def renewal(self, sample, start):
        deadline = start + BUDGET
        received = self.history.prove(self.env, sample, deadline)
        require(
            fingerprint(self.base, deadline) == self.entries,
            "base changed since its verification",
        )
        self.within_docker_space()
        # Room for one more lease as busy as the worst one seen.
        end = (self.history.start // SEGMENT + MAX) * SEGMENT
        require(
            self.pace.add(start, sample.position) <= end - sample.position,
            "WAL rate outruns the replay limit",
        )
        # No access may outlive the evidence it was granted on.
        require(
            time.monotonic() + LEASE <= self.since + self.mode.evidence,
            "base evidence expired",
        )
        return received, True

    def capacity(self):
        free = self.mode.free(self.path)
        left = min(self.mode.budget - self.size - self.history.size, free - FLOOR)
        require(left >= reserve(self.size), "storage budget is nearly exhausted")
        return healthy(self.path, self.mode.free)


def controller(path, profile, owner, pipe, pins, mode=None):
    env, actual = connection()
    check(pins == actual)
    look = mode.free if mode else free_space
    checks = (
        FullChecks(path, env, owner, mode, profile)
        if mode
        else SmallChecks(path, env, owner)
    )
    prior = lsn(checks.prepare()["End-LSN"])
    prev = None
    while True:
        start = time.monotonic()
        check(healthy(path, look))
        identify(env, owner)
        sample = parse(gate(profile, "challenge"))
        received, verified = checks.renewal(sample, start)
        check(all(private(f) == v for f, v in pins.items()))
        pipe.send((sample.nonce, start))
        check(pipe.poll(1))
        ack, receiver_pid = pipe.recv()
        now = time.monotonic()
        proof = Evidence(
            *owner,
            start,
            now,
            prior,
            received,
            ack == sample.nonce,
            receiver_pid == int((path / "WRITER").read_text()),
            verified,
            checks.capacity(),
        )
        decision = authorize(sample, proof)
        action = request(prev, start, now)
        gate(profile, action, decision.nonce)
        elapsed = time.monotonic() - start
        check(0 <= elapsed < BUDGET)
        print(f"{action} checked in {elapsed:.3f}s", flush=True)
        prior = decision.position
        prev = start
        time.sleep(REFRESH)


def run_controller(path, profile, owner, pipe, pins, mode=None):
    if mode:
        # Unwind on termination, so a long startup command never outlives this.
        signal.signal(signal.SIGTERM, lambda signum, frame: sys.exit(1))
    try:
        controller(path, profile, owner, pipe, pins, mode)
    except (
        OSError,
        ValueError,
        EOFError,
        KeyError,
        TypeError,
        IndexError,
        sp.SubprocessError,
        KeyboardInterrupt,
    ) as error:
        if isinstance(error, Refusal):
            print(f"Refused: {error}", file=sys.stderr, flush=True)
        alarm(path)
        sys.exit(1)


def watch(profile, owner, path, recv, alive, pins, mode=None):
    # Spawn, not fork. No inherited peer endpoint can mask watchdog death.
    ctx = multiprocessing.get_context("spawn")
    watchdog, peer = ctx.Pipe()
    child = ctx.Process(
        target=run_controller, args=(path, profile, owner, peer, pins, mode)
    )
    child.start()
    print(f"controller {child.pid} receiver {recv.pid}", flush=True)
    peer.close()
    timeout = STARTUP if mode else 60
    look = mode.free if mode else free_space
    try:
        deadline = time.monotonic() + timeout
        while alive():
            remaining = deadline - time.monotonic()
            check(remaining > 0)
            if mode:
                # Do not wait for the next request. Startup is long, and this
                # holds the floor even if WAL outruns the assumed burst.
                check(healthy(path, look))
                check(child.is_alive() and recv.poll() is None)
            if not watchdog.poll(min(0.1, remaining)):
                continue
            nonce, start = watchdog.recv()
            check(
                healthy(path, look)
                and child.is_alive()
                and recv.poll() is None
                and alive()
                and time.monotonic() < deadline
            )
            elapsed = time.monotonic() - start
            check(0 <= elapsed < BUDGET)
            # A new eight-second acknowledgement window starts after the
            # pod challenge. Its seven-second acceptance bound expires first.
            watchdog.send((nonce, recv.pid))
            deadline = time.monotonic() + BUDGET
        raise TimeoutError()
    finally:
        watchdog.close()
        try:
            alarm(path)
        finally:
            # The pod owns the cutoff. Never send an unscoped stop to a
            # possibly replaced primary when control or identity was lost.
            child.join(0.1)
            if child.is_alive():
                child.terminate()
                child.join(2)
                if child.is_alive():
                    child.kill()
                    child.join(2)


def selected(gib, seconds, free):
    if gib is None:
        check(seconds is None)
        return None
    seconds = EVIDENCE if seconds is None else seconds
    check(gib > 0 and 0 < seconds <= EVIDENCE)
    return Full(gib * 1024**3, seconds, free)


def main(free=free_space):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--execute", action="store_true")
    parser.add_argument(
        "--full",
        type=int,
        metavar="GIB",
        help="full-scale mode with this storage budget",
    )
    parser.add_argument(
        "--evidence",
        type=int,
        metavar="SECONDS",
        help=f"full-scale mode only, shorten the {EVIDENCE} s base evidence limit",
    )
    parser.add_argument("target", nargs="*", metavar="IDENTITY")
    args = parser.parse_args()
    mode = selected(args.full, args.evidence, free)
    if not args.execute:
        print(
            "Preview: supervise one synthetic primary. Run supervise.py --execute lease-PROFILE SYSTEM TIMELINE BOOT_MICROS. Failure stops access."
        )
        if mode:
            print(
                f"Full-scale mode: budget {args.full} GiB of "
                f"{(free(Path.cwd()) - FLOOR) / 1024**3:.2f} GiB available above the "
                f"{FLOOR // 1024**3} GiB floor. The base is verified once, before "
                f"admission, and that evidence expires after {mode.evidence} s."
            )
        return
    os.umask(0o077)
    profile, system, timeline, boot = args.target
    check(re.fullmatch("lease-[a-z0-9]{8,24}", profile))
    check(
        re.fullmatch("[1-9][0-9]{0,19}", system)
        and timeline == "1"
        and boot.isdecimal()
    )
    root = Path.cwd() / PRIVATE
    private(root, True)
    # Exclusive even between different launch directories for this Mac role.
    with ownership(
        Path.home() / ".local/share/minsky-eval-runs/receiver-trial.lock"
    ) as alive:
        check(healthy(root, free if mode else free_space))
        path = root / ("generation-" + system + "-" + boot)
        path.mkdir(mode=0o700)
        supervise(path, profile, (system, 1, boot), alive, mode)


if __name__ == "__main__":
    try:
        main()
    except (
        OSError,
        ValueError,
        EOFError,
        KeyError,
        TypeError,
        IndexError,
        sp.SubprocessError,
        KeyboardInterrupt,
    ):
        print("Supervision refused or expired. Leave access closed.", file=sys.stderr)
        sys.exit(1)
