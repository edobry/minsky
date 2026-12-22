"""Offline foreground service for one disposable protected Minikube trial."""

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
import time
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


def check(ok):
    if not ok:
        raise ValueError("refused")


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
    first, last = start // SEGMENT, sample.position // SEGMENT
    check(0 <= last - first < MAX)
    names = [
        f"{sample.timeline:08X}{n // 256:08X}{n % 256:08X}"
        for n in range(first, last + 1)
    ]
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


def gate(profile, *args):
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
            "/bin/sh",
            "/config/gate.sh",
            *args,
        ],
        {"PATH": "/usr/bin:/bin", "HOME": str(Path.cwd() / "private")},
        4,
    )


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


def verify_wal(wal, env, span, sample):
    import tempfile

    names = segment_names(wal, span["Start-LSN"], sample)
    with tempfile.TemporaryDirectory(dir=wal.parent) as scratch:
        for name in names:
            src = wal / name
            check(private(src)[2] == SEGMENT)
            shutil.copyfile(src, Path(scratch) / name.removesuffix(".partial"))
        end = f"{sample.position >> 32:X}/{sample.position & 0xFFFFFFFF:X}"
        args = [
            PG / "pg_waldump",
            "-p",
            scratch,
            "-t",
            str(sample.timeline),
            "-s",
            span["Start-LSN"],
            "-e",
            end,
        ]
        command([*args, "--quiet"], env)
        lines = command([*args, "--rmgr=XLOG"], env).splitlines()
        label = "lease_" + sample.nonce.replace("-", "")
        check(lines[-1].endswith("desc: RESTORE_POINT " + label))
    return sample.position


def alarm(path):
    print(ALARM, file=sys.stderr, flush=True)
    with (path / "ALARM").open("a") as out:
        out.write(ALARM + "\n")
        out.flush()
        os.fsync(out.fileno())


def enough_space(free):
    return free >= FLOOR


def healthy(path):
    return enough_space(shutil.disk_usage(path).free) and not (path / "STOP").exists()


def primary(identity, owner):
    system, timeline, position, database = identity.split("|")
    return (system, int(timeline)) == owner[:2] and lsn(position) > 0 and database == ""


def identify(env, owner):
    identity = command(
        [PG / "psql", "-XwAt", "-d", "replication=true", "-c", "IDENTIFY_SYSTEM"], env
    )
    check(primary(identity, owner))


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


def supervise(path, profile, owner, alive):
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
        watch(profile, owner, path, recv, running, pins)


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


def controller(path, profile, owner, pipe, pins):
    env, actual = connection()
    check(pins == actual)
    wal = path / "wal"
    base = path / "base"
    command(
        [
            PG / "pg_basebackup",
            "-w",
            "-D",
            base,
            "-Xs",
            "--checkpoint=fast",
            "--manifest-checksums=SHA256",
        ],
        env,
        45,
    )
    span = verify_base(base, env, *owner[:2])
    manifest = private(base / "backup_manifest")
    prior = lsn(span["End-LSN"])
    prev = None
    while True:
        start = time.monotonic()
        check(healthy(path))
        identify(env, owner)
        sample = parse(gate(profile, "challenge"))
        received = verify_wal(wal, env, span, sample)
        check(private(base / "backup_manifest") == manifest)
        verified = verify_base(base, env, *owner[:2]) == span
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
            healthy(path),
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


def run_controller(path, profile, owner, pipe, pins):
    try:
        controller(path, profile, owner, pipe, pins)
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
        alarm(path)
        sys.exit(1)


def watch(profile, owner, path, recv, alive, pins):
    # Spawn, not fork. No inherited peer endpoint can mask watchdog death.
    ctx = multiprocessing.get_context("spawn")
    watchdog, peer = ctx.Pipe()
    child = ctx.Process(target=run_controller, args=(path, profile, owner, peer, pins))
    child.start()
    print(f"controller {child.pid} receiver {recv.pid}", flush=True)
    peer.close()
    timeout = 60
    try:
        deadline = time.monotonic() + timeout
        while alive():
            remaining = deadline - time.monotonic()
            check(remaining > 0)
            if not watchdog.poll(min(0.1, remaining)):
                continue
            nonce, start = watchdog.recv()
            check(
                healthy(path)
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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--execute", action="store_true")
    parser.add_argument("target", nargs="*", metavar="IDENTITY")
    args = parser.parse_args()
    if not args.execute:
        print(
            "Preview: supervise one synthetic primary. Run supervise.py --execute lease-PROFILE SYSTEM TIMELINE BOOT_MICROS. Failure stops access."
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
        check(healthy(root))
        path = root / ("generation-" + system + "-" + boot)
        path.mkdir(mode=0o700)
        supervise(path, profile, (system, 1, boot), alive)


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
