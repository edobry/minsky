"""Rehearse full-scale supervision on a generated database in one container.

The chart's own supervised gate runs as PID 1. The container has no network. The
real Mac client tools reach it through `docker exec` standard streams, behind a
relay on loopback that exists only while this runs. Certificates, passwords and
data are generated here and discarded. Replaced for the rehearsal: the kubectl
command, and the free-space reading in the pressure case.
"""

import argparse
import contextlib
import fcntl
import json
import os
import re
import secrets
import shutil
import signal
import socket
import statistics
import subprocess as sp
import sys
import tempfile
import threading
import time
from pathlib import Path

from supervise import (
    ALARM,
    FLOOR,
    PG,
    ROLE,
    SEGMENT,
    SLOT,
    STARTUP,
    reaped,
    segment_number,
    show,
)

HERE = Path(__file__).resolve().parent
DOCKER = "/usr/local/bin/docker"
IMAGE = "pgvector/pgvector:pg17"
DATA = "/var/lib/postgresql/data"
SOCKET = "/var/run/postgresql"
LABEL = "minsky.task=mt5741"
CLIENT = "minsky_cli"
PORT = 51282
LARGE = 4 * 1024**3  # From this size a run needs the exclusive lab lock.
# Fault name to the reason the supervisor must print. None has no reason line.
FAULTS = {
    "stale": "base evidence expired",
    "base": "base changed since its verification",
    "hole": "closed WAL changed or missing",
    "pressure": "storage budget is nearly exhausted",
    "late": None,
    "receiver": None,
    "competing": None,
    "watchdog": None,
    "tail": None,
    "age": None,
}
OWNER_LOCK = Path.home() / ".local/share/minsky-eval-runs/receiver-trial.lock"
RELAY = """exec 3<>/dev/tcp/127.0.0.1/5432 4<&0
cat <&3 & cat <&4 >&3 & wait -n; kill $(jobs -p) 2>/dev/null"""
# Printed inside the container, so only a gate that really ran can produce it.
# Docker's own failures share exit codes with the gate's refusals.
ANSWER = '"$@"; echo "gate answered $?"'
SHIM = """#!/bin/sh
while [ "$1" != -- ]; do shift; done
shift
c=$(cat "ROOT/container")
if [ -e "ROOT/late" ] && [ "$3" = renew ]; then
  # Deliver the grant after the pod's own cutoff, even if the caller gave up.
  (sleep 7.5; DOCKER exec "$c" /bin/sh -c 'ANSWER' sh "$@") >"ROOT/late.log" 2>&1 &
  wait $!; exit
fi
exec DOCKER exec "$c" "$@"
"""
LAUNCH = """import sys
from pathlib import Path
sys.path.insert(0, HERE)
import supervise
supervise.KUBE = ROOT + "/kubectl"
pressure = Path(ROOT) / "pressure"

def free(path):
    return int(pressure.read_text()) if pressure.exists() else supervise.free_space(path)

if __name__ == "__main__":
    try:
        supervise.main(free)
    except Exception:
        sys.exit("Supervision refused or expired. Leave access closed.")
"""


def need(ok, what):
    if not ok:
        raise RuntimeError(what)


def say(*words):
    print(f"[{time.monotonic() - BEGAN:7.1f}s]", *words, flush=True)


def until(predicate, seconds, what):
    deadline = time.monotonic() + seconds
    while not (value := predicate()):
        need(time.monotonic() < deadline, f"timed out: {what}")
        time.sleep(0.2)
    return value


def run(argv, timeout=60, **options):
    done = sp.run(argv, capture_output=True, timeout=timeout, check=False, **options)
    need(done.returncode == 0, f"{Path(argv[0]).name} {argv[1]} failed")
    return done.stdout.decode().strip()


class Lab:
    def __init__(self, root, options):
        self.root, self.options = root, options
        self.name = "minsky-lab-" + secrets.token_hex(6)
        self.container = None
        self.boots = 0
        self.markers = []
        self.children = []
        self.passwords = {n: secrets.token_hex(16) for n in (ROLE, CLIENT)}

    def docker(self, *args, **options):
        return run([DOCKER, *args], **options)

    def create(self, name, *args, command):
        entry, *rest = command
        return self.docker(
            "run",
            "--detach",
            f"--name={name}",
            f"--label={LABEL}",
            f"--label=minsky.run={self.name}",
            "--pull=never",
            "--network=none",
            f"--cpus={self.options.cpus}",
            f"--memory={self.options.memory}",
            "--user=999:999",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",
            f"--volume={self.name}:{DATA}",
            *args,
            f"--entrypoint={entry}",
            IMAGE,
            *rest,
        )

    def inside(self, *argv, text=None, timeout=60):
        flag = ["-i"] if text is not None else []
        given = {} if text is None else {"input": text.encode()}
        return self.docker(
            "exec", *flag, self.container, *argv, timeout=timeout, **given
        )

    def sql(self, text, database="minsky", timeout=60):
        options = ["-XwAtq", "-v", "ON_ERROR_STOP=1", "-h", SOCKET, "-U", "postgres"]
        return self.inside(
            "psql", *options, "-d", database, "-f", "-", text=text, timeout=timeout
        )

    def certificates(self):
        """Throwaway keys for this run only."""
        ssl, work = "/usr/bin/openssl", self.root / "keys"
        work.mkdir()
        ca = ["-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial"]
        new = [ssl, "req", "-newkey", "rsa:2048", "-nodes"]
        run(
            [
                *new,
                "-x509",
                "-days",
                "2",
                "-subj",
                "/CN=minsky-lab",
                "-keyout",
                "ca.key",
                "-out",
                "ca.crt",
            ],
            cwd=work,
        )
        (work / "san").write_text("subjectAltName=DNS:localhost\n")
        clients = self.root / "private/clients"
        for name, place in {
            "localhost": self.root / "tls",
            ROLE: clients / ROLE,
            CLIENT: clients / CLIENT,
        }.items():
            place.mkdir(parents=True)
            run(
                [
                    *new,
                    "-subj",
                    f"/CN={name}",
                    "-keyout",
                    place / "tls.key",
                    "-out",
                    "csr",
                ],
                cwd=work,
            )
            run(
                [
                    ssl,
                    "x509",
                    "-req",
                    "-days",
                    "2",
                    "-in",
                    "csr",
                    *ca,
                    "-extfile",
                    "san",
                    "-out",
                    place / "tls.crt",
                ],
                cwd=work,
            )
            shutil.copyfile(work / "ca.crt", place / "ca.crt")
            if name in self.passwords:
                line = f"localhost:{PORT}:*:{name}:{self.passwords[name]}\n"
                (place / "pass").write_text(line)

    def render(self):
        """Use the chart's own gate, exactly as the supervised profile gets it."""
        scope = ["--profile", "local-minsky", "--namespace", "local-minsky"]
        images = [
            part
            for role in ("db", "reviewer", "ops")
            for part in (f"--{role}-image", f"docker.io/library/lab-{role}:mt5741")
        ]
        mode = ["--mode", "prepare", *images, "--admission", "supervised"]
        chart = json.loads(run(["bun", "migration.ts", *scope, *mode], cwd=HERE))
        (config,) = [
            item["data"]
            for item in chart["items"]
            if item["metadata"]["name"] == "pg-config"
        ]
        (self.root / "config").mkdir()
        for name, text in config.items():
            (self.root / "config" / name).write_text(text)

    def files(self):
        private = self.root / "private"
        private.mkdir()
        (private / "config").touch()
        shim = self.root / "kubectl"
        text = SHIM.replace("ANSWER", ANSWER)
        text = text.replace("ROOT", str(self.root)).replace("DOCKER", DOCKER)
        shim.write_text(text)
        shim.chmod(0o700)
        launch = f"ROOT, HERE = {str(self.root)!r}, {str(HERE)!r}\n{LAUNCH}"
        (self.root / "launch.py").write_text(launch)

    def provision(self):
        rows = self.options.rows
        self.docker("volume", "create", f"--label={LABEL}", self.name)
        name = self.name + "-setup"
        self.container = self.create(name, command=["sleep", "infinity"])
        self.inside(
            "initdb",
            "--no-locale",
            "--encoding=UTF8",
            "--username=postgres",
            "--data-checksums",
            "--auth-local=trust",
            "--auth-host=reject",
            f"--pgdata={DATA}/pgdata",
        )

        def start(*settings):
            common = ["listen_addresses=''", f"unix_socket_directories={SOCKET}"]
            options = " ".join(f"-c {s}" for s in [*common, *settings])
            place = ["-D", f"{DATA}/pgdata", "-l", "/tmp/setup.log"]
            self.inside("pg_ctl", *place, "-o", options, "-w", "start")

        def stop():
            self.inside("pg_ctl", "-D", f"{DATA}/pgdata", "-w", "stop", timeout=600)

        # Load without WAL. Only generated rows are at risk here.
        start("wal_level=minimal", "max_wal_senders=0", "fsync=off")
        self.sql("CREATE DATABASE minsky", "postgres")
        self.sql(
            f"""BEGIN;
CREATE EXTENSION vector;
CREATE TABLE bulk(id int, payload text);
ALTER TABLE bulk ALTER COLUMN payload SET STORAGE PLAIN;
INSERT INTO bulk SELECT x, repeat(md5(x::text), 237) FROM generate_series(1, {rows}) x;
ALTER TABLE bulk ADD PRIMARY KEY (id);
CREATE TABLE minsky_recovery_probe(marker text PRIMARY KEY);
CREATE SCHEMA drizzle;
CREATE TABLE drizzle.__drizzle_migrations(id int);
CREATE TABLE drizzle.__drizzle_migrations_reviewer(id int);
INSERT INTO drizzle.__drizzle_migrations VALUES (126);
INSERT INTO drizzle.__drizzle_migrations_reviewer VALUES (12);
CREATE ROLE minsky_clients NOLOGIN;
CREATE ROLE {CLIENT} LOGIN PASSWORD '{self.passwords[CLIENT]}' IN ROLE minsky_clients;
CREATE ROLE {ROLE} LOGIN REPLICATION PASSWORD '{self.passwords[ROLE]}';
GRANT INSERT, SELECT ON minsky_recovery_probe TO minsky_clients;
COMMIT;""",
            timeout=3600,
        )
        self.sql((HERE / "protected.sql").read_text())
        # The first vacuum of a loaded table logs an image of every page. Under
        # supervision that alone would pass the replayable WAL limit.
        self.sql("VACUUM (FREEZE, ANALYZE)", timeout=3600)
        self.bulk = int(self.sql("SELECT pg_table_size('bulk')"))
        stop()
        start("wal_level=replica")
        self.sql(f"SELECT pg_create_physical_replication_slot('{SLOT}', true)")
        stop()
        self.inside("sync", timeout=600)
        self.docker("rm", "-f", self.container)

    def boot(self):
        """Start the gate cold, as the kubelet would after a fence."""
        self.boots += 1
        mounts = [
            f"--mount=type=bind,readonly,src={self.root / part},dst=/{part}"
            for part in ("config", "tls")
        ]
        memory = [
            f"--tmpfs={place}:uid=999,gid=999,mode=0755" for place in ("/gate", SOCKET)
        ]
        self.container = self.create(
            f"{self.name}-{self.boots}",
            "--read-only",
            "--tmpfs=/tmp",
            *memory,
            *mounts,
            command=["/bin/sh", "/config/gate.sh", "start"],
        )
        (self.root / "container").write_text(self.container)

        def ready():
            check = [DOCKER, "exec", self.container, "/bin/sh", "/config/gate.sh"]
            done = sp.run([*check, "ready"], capture_output=True, check=False)
            return done.returncode == 0

        until(ready, 300, "gate readiness")
        identity = self.sql(
            "SELECT system_identifier, timeline_id, (extract(epoch FROM"
            " pg_postmaster_start_time()) * 1000000)::bigint"
            " FROM pg_control_system(), pg_control_checkpoint()"
        )
        self.identity = identity.split("|")
        need(self.denied(), "a cold boot admitted a client")

    def relay(self):
        """Carry each loopback connection over one `docker exec`."""
        server = socket.create_server(("127.0.0.1", PORT))
        active = []

        def accept():
            with contextlib.suppress(OSError):
                while True:
                    peer, _ = server.accept()
                    with peer:
                        argv = [DOCKER, "exec", "-i", self.container]
                        active.append(
                            sp.Popen(
                                [*argv, "/bin/bash", "-c", RELAY],
                                stdin=peer,
                                stdout=peer,
                                stderr=sp.DEVNULL,
                            )
                        )
                    active[:] = [p for p in active if p.poll() is None]

        threading.Thread(target=accept, daemon=True).start()
        self.children.append(lambda: ([p.kill() for p in active], server.close()))

    def login(self, role):
        place = self.root / "private/clients" / role
        return {
            "PATH": "/usr/bin:/bin",
            "HOME": str(self.root),
            "PGHOST": "localhost",
            "PGHOSTADDR": "127.0.0.1",
            "PGPORT": str(PORT),
            "PGUSER": role,
            "PGCONNECT_TIMEOUT": "10",
            "PGSSLMODE": "verify-full",
            "PGSSLROOTCERT": str(place / "ca.crt"),
            "PGSSLCERT": str(place / "tls.crt"),
            "PGSSLKEY": str(place / "tls.key"),
            "PGPASSFILE": str(place / "pass"),
        }

    def client(self, statement):
        argv = [PG / "psql", "-XwAtq", "-v", "ON_ERROR_STOP=1", "-c", statement]
        env = {**self.login(CLIENT), "PGDATABASE": "minsky"}
        return sp.Popen(argv, env=env, stdout=sp.PIPE, stderr=sp.PIPE)

    def gate(self, *args):
        """Run one gate operation. Return its own status and its output."""
        inner = ["/bin/sh", "-c", ANSWER, "sh", "/bin/sh", "/config/gate.sh", *args]
        output = self.docker("exec", self.container, *inner, timeout=30)
        return answered(output), output

    def ask(self, statement):
        with self.client(statement) as asked:
            out, error = asked.communicate(timeout=30)
        return asked.returncode, out.decode().strip(), error.decode()

    def mark(self, marker):
        code, _, error = self.ask(
            f"INSERT INTO minsky_recovery_probe VALUES ('{marker}')"
        )
        need(code == 0, f"admitted insert failed: {error}")
        self.markers.append(marker)

    def hold(self):
        """Open one session and prove the server is running its query."""
        held = self.client("SELECT pg_sleep(7200)")
        asleep = (
            "SELECT count(*) FROM pg_stat_activity"
            f" WHERE usename = '{CLIENT}' AND wait_event = 'PgSleep'"
        )
        until(lambda: self.sql(asleep) == "1", 15, "held session")
        need(held.poll() is None, "held session ended early")
        return held

    def denied(self):
        code, _, error = self.ask("SELECT 1")
        return code != 0 and "pg_hba.conf rejects connection" in error

    def supervise(self, evidence):
        system, timeline, boot = self.identity
        self.path = self.root / "private" / f"generation-{system}-{boot}"
        self.log = self.root / f"supervise-{self.boots}.log"
        options = ["--full", str(self.options.budget), "--evidence", str(evidence)]
        target = [f"lease-{self.name[-12:]}", system, timeline, boot]
        with self.log.open("xb") as out:
            owner = sp.Popen(
                [
                    sys.executable,
                    "-B",
                    self.root / "launch.py",
                    "--execute",
                    *options,
                    *target,
                ],
                cwd=self.root,
                stdout=out,
                stderr=out,
            )
        self.children.append(lambda: owner.poll() is None and owner.terminate())
        return owner

    def renewals(self):
        text = self.log.read_text()
        return [float(t) for t in re.findall(r"renew checked in ([0-9.]+)s", text)]

    def renewed(self, owner, count, seconds):
        until(
            lambda: owner.poll() is not None or len(self.renewals()) >= count,
            seconds,
            f"{count} renewals",
        )
        need(owner.poll() is None, f"supervisor stopped:\n{self.log.read_text()}")

    def fenced(self):
        state = "{{.State.Status}} {{.State.ExitCode}}"
        return self.docker("inspect", "--format", state, self.container) == "exited 78"

    def closed(self, owner, held, began, receipt=True):
        """The pod ended access by itself and the local evidence is truthful."""
        lost(held)
        evicted = time.monotonic() - began
        until(self.fenced, 24, "pod fence")
        need(owner.wait(timeout=12) != 0, "supervisor reported success")
        until(lambda: (self.path / "ALARM").exists(), 10, "alarm")
        log = self.log.read_text()
        need(ALARM in log and ALARM in (self.path / "ALARM").read_text(), "no alarm")
        writer = (self.path / "WRITER").read_text()
        if receipt:
            need(reaped(writer, (self.path / "REAPED").read_text()), "bad receipt")
        else:
            need(not (self.path / "REAPED").exists(), "receipt without a watchdog")
        until(lambda: not alive(int(writer)), 15, "receiver exit")
        self.docker("rm", self.container)
        return evicted

    def discard_generation(self):
        for part in ("base", "wal"):
            shutil.rmtree(self.path / part)

    def close(self):
        for stop in reversed(self.children):
            with contextlib.suppress(OSError):
                stop()
        mine = f"--filter=label=minsky.run={self.name}"
        for found in self.docker("ps", "-aq", mine).split():
            self.docker("rm", "-f", found)
        if self.docker("volume", "ls", "-q", f"--filter=name=^{self.name}$"):
            self.docker("volume", "rm", self.name)


def answered(output):
    found = re.search(r"^gate answered ([0-9]+)$", output, re.MULTILINE)
    return int(found[1]) if found else None


def lost(held):
    """The session was running, so require a lost connection and not a refusal."""
    _, error = held.communicate(timeout=24)
    signs = (b"server closed the connection", b"terminating connection")
    need(
        held.returncode != 0 and any(sign in error for sign in signs),
        f"client query: {error.decode()}",
    )


def alive(pid):
    state = sp.run(
        ["/bin/ps", "-o", "stat=", "-p", str(pid)], capture_output=True, check=False
    )
    return state.returncode == 0 and not state.stdout.startswith(b"Z")


def captured_end(lab, start):
    """Find where the captured WAL really ends, from the stopped files alone."""
    wal = lab.path / "wal"
    newest = max(p.name for p in wal.iterdir())
    with tempfile.TemporaryDirectory(dir=lab.root) as view:
        for item in wal.iterdir():
            (Path(view) / item.name.removesuffix(".partial")).symlink_to(item)
        dump = sp.run(
            [PG / "pg_waldump", "-q", "-p", view, "-t", "1", "-s", start],
            capture_output=True,
            timeout=60,
            check=False,
        )
    error = dump.stderr.decode()
    found = re.search(r"in WAL record at [0-9A-F/]+: .* at ([0-9A-F/]+)", error)
    if found:
        return found[1]
    # After a segment switch the end is where the next segment would begin.
    need("could not find file" in error and not newest.endswith(".partial"), error)
    return show((segment_number(newest) + 1) * SEGMENT)


def proof(lab, point, flush):
    """The offline check of the stopped files, with pins taken from them."""
    manifest = json.loads((lab.path / "base/backup_manifest").read_bytes())
    (span,) = manifest["WAL-Ranges"]
    end = captured_end(lab, span["Start-LSN"])
    system, _, boot = lab.identity
    pins = [system, boot, point, flush, end, ",".join(sorted(lab.markers))]
    scale = ["minsky", "126", "12", str(lab.options.rows)]
    verify = [sys.executable, "-B", HERE / "verify-generation.py", "--execute"]
    return [*verify, "--stream", *pins, *scale], end


def refuses(lab, argv):
    done = sp.run(argv, cwd=lab.root, capture_output=True, timeout=7300, check=False)
    return done.returncode == 1 and b"Verification refused" in done.stderr


def restore(lab, point, flush):
    """Replay the stopped files in a new container and compare the markers."""
    argv, end = proof(lab, point, flush)
    began = time.monotonic()
    print(run(argv, timeout=7300, cwd=lab.root))
    say(f"restored through {end} in {time.monotonic() - began:.1f}s")
    # Nothing differs now but the receipt of the writer's exit.
    receipt = lab.path / "REAPED"
    kept = receipt.read_text()
    receipt.unlink()
    need(refuses(lab, argv), "a missing exit receipt was trusted")
    receipt.write_text(str(int(kept) + 1))
    need(refuses(lab, argv), "another writer's exit receipt was trusted")
    receipt.write_text(kept)
    say("same files and pins refused without the writer's own exit receipt")


def healthy_run(lab):
    """Admit, renew under load, stop, then restore from the stopped files."""
    lab.boot()
    say("cold boot refused the client")
    owner = lab.supervise(3600)
    lab.renewed(owner, 1, STARTUP + 30)
    for line in lab.log.read_text().splitlines():
        say("supervisor:", line)
    held = lab.hold()
    goal = lab.options.renewals
    for step in range(1, 5):
        lab.mark(f"m{step:04}")
        if step == 2:
            # Close a segment under supervision and name the recovery point.
            lab.sql("SELECT pg_switch_wal()")
            lab.sql("SELECT pg_create_restore_point('rehearsal')")
        lab.renewed(owner, goal * step // 5, goal * 20)
    flush = lab.sql("SELECT pg_current_wal_flush_lsn()")
    lab.renewed(owner, goal, goal * 20)
    times = lab.renewals()
    say(
        f"{len(times)} renewals, seconds each: median {statistics.median(times):.2f},"
        f" max {max(times):.2f}, limit 8"
    )
    began = time.monotonic()
    (lab.path / "STOP").touch()
    evicted = lab.closed(owner, held, began)
    say(f"stop request: running query lost after {evicted:.1f}s, pod fenced")
    files = list((lab.path / "wal").iterdir())
    size = sum(p.stat().st_size for p in (lab.path / "base").rglob("*") if p.is_file())
    say(f"base {size} bytes, bulk {lab.bulk} bytes, {len(files)} WAL files")
    restore(lab, "rehearsal", flush)
    lab.discard_generation()


def lose_receiver_after_switch(lab, owner, receiver):
    """Stop the receiver while its last segment is closed and none is open."""

    def closed_tail():
        return not any(p.suffix for p in (lab.path / "wal").iterdir())

    for _ in range(3):
        lab.renewed(owner, len(lab.renewals()) + 1, 60)
        lab.sql("SELECT pg_switch_wal()")
        deadline = time.monotonic() + 1
        while time.monotonic() < deadline:
            if closed_tail():
                os.kill(receiver, signal.SIGKILL)
                return
            time.sleep(0.01)
    raise RuntimeError("the last segment never stayed closed")


def fault_run(lab, fault):
    lab.boot()
    owner = lab.supervise(lab.options.stale if fault == "stale" else 3600)
    lab.renewed(owner, 1, STARTUP + 30)
    held = lab.hold()
    lab.sql(f"SELECT pg_create_restore_point('point_{fault}')")
    lab.mark(f"f_{fault}")
    flush = lab.sql("SELECT pg_current_wal_flush_lsn()")
    receiver = int((lab.path / "WRITER").read_text())
    pressure, late = lab.root / "pressure", lab.root / "late"
    need(held.poll() is None, "held session ended before the fault")
    began = None
    if fault == "stale":
        until(lambda: owner.poll() is not None, lab.options.stale + 30, "expiry")
    elif fault == "base":
        os.utime(lab.path / "base/PG_VERSION")
    elif fault == "hole":
        lab.sql("SELECT pg_switch_wal()")
        lab.renewed(owner, len(lab.renewals()) + 2, 60)
        closed = sorted(p for p in (lab.path / "wal").iterdir() if not p.suffix)
        closed[-1].rename(lab.root / "taken")
    elif fault == "pressure":
        pressure.write_text(str(FLOOR + SEGMENT))
    elif fault == "late":
        # This case is about the supervisor. It gives up on the stalled grant.
        # The grant still reaches the gate, which refuses it while running. The
        # age case shows the pod's own cutoff.
        began = time.monotonic()
        late.touch()
        heard = lab.root / "late.log"
        until(lambda: heard.exists() and answered(heard.read_text()), 30, "answer")
        status = answered(heard.read_text())
        need(status == 78, f"late grant: {heard.read_text()}")
        say(f"late: the stalled grant reached the gate, which answered {status}")
    elif fault == "receiver":
        os.kill(receiver, signal.SIGKILL)
    elif fault == "competing":
        rival = sp.run(
            owner.args, cwd=lab.root, capture_output=True, timeout=30, check=False
        )
        need(rival.returncode == 1, "a second owner started")
        need(OWNER_LOCK.stat().st_size > 0, "the rival did not mark the lock")
    elif fault == "tail":
        lose_receiver_after_switch(lab, owner, receiver)
    else:
        owner.kill()
    # Count from when the fault took effect, not from its preparation.
    began = began or time.monotonic()
    evicted = lab.closed(owner, held, began, receipt=fault != "watchdog")
    reason = FAULTS[fault]
    reasons = re.findall(r"Refused: (.*)", lab.log.read_text())
    need(reasons == ([reason] if reason else []), f"wrong reason: {reasons}")
    if fault == "watchdog":
        # restore() shows that these files would pass with a receipt.
        argv, _ = proof(lab, "point_watchdog", flush)
        need(refuses(lab, argv), "an unconfirmed exit was trusted")
    for item in (pressure, late):
        item.unlink(missing_ok=True)
    say(
        f"{fault}: closed, running query lost after {evicted:.1f}s,"
        f" {reason or 'no reason line'}"
    )
    if fault == "tail":
        names = [p.name for p in (lab.path / "wal").iterdir()]
        need(not any(n.endswith(".partial") for n in names), "the tail is open")
        restore(lab, "point_tail", flush)
    lab.discard_generation()


def age_run(lab, _):
    """Show the pod's own cutoff. Between grants only their age differs."""
    lab.boot()
    folder = lab.root / "age"
    folder.mkdir()
    options = ["--synchronous", "--no-loop", "--no-password", "--slot", SLOT]
    receiver = sp.Popen(
        [PG / "pg_receivewal", *options, "--directory", folder],
        env={**lab.login(ROLE), "PGAPPNAME": SLOT},
        stdout=sp.DEVNULL,
        stderr=sp.DEVNULL,
    )
    lab.children.append(lambda: receiver.poll() is None and receiver.terminate())
    streaming = (
        "SELECT count(*) FROM pg_stat_replication WHERE sync_state = 'sync'"
        f" AND state = 'streaming' AND application_name = '{SLOT}'"
    )
    until(lambda: lab.sql(streaming) == "1", 30, "streaming receiver")

    def grant(action, age):
        began = time.monotonic()
        status, output = lab.gate("challenge")
        need(status == 0, "challenge refused")
        nonce = output.split()[0]
        time.sleep(max(0, began + age - time.monotonic()))
        need(lab.sql(streaming) == "1", "receiver lost before the grant")
        status, _ = lab.gate(action, nonce)
        need(receiver.poll() is None, "receiver lost during the grant")
        return status

    need(grant("admit", 0) == 0, "prompt admission refused")
    held = lab.hold()
    need(grant("renew", 5) == 0, "renewal after 5 s refused")
    need(grant("renew", 0) == 0, "prompt renewal refused")
    # The lease just granted still runs. A failed prerequisite would answer 78.
    status = grant("renew", 8)
    need(status == 1 and held.poll() is None, f"renewal after 8 s answered {status}")
    lost(held)
    until(lab.fenced, 24, "pod fence")
    until(lambda: receiver.poll() is not None, 15, "receiver exit")
    lab.docker("rm", lab.container)
    shutil.rmtree(folder)
    say("age: pod renewed after 0 s and 5 s, refused after 8 s, then fenced")


def cpu_limit(text):
    """Docker reads 0 as no limit. Never take more than the full-size run used."""
    if not re.fullmatch(r"[0-9]+(\.[0-9]+)?", text) or not 0 < float(text) <= 4:
        raise argparse.ArgumentTypeError("needs more than 0 and at most 4 CPUs")
    return text


def memory_limit(text):
    match = re.fullmatch(r"([0-9]+)([mg])", text)
    size = int(match[1]) * {"m": 1, "g": 1024}[match[2]] if match else 0
    if not 512 <= size <= 4096:
        raise argparse.ArgumentTypeError("needs 512m to 4g of memory")
    return text


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--execute", action="store_true")
    parser.add_argument("--rows", type=int, default=65536, help="8 KiB each")
    parser.add_argument("--budget", type=int, default=20, help="GiB for --full")
    parser.add_argument("--renewals", type=int, default=20)
    parser.add_argument("--stale", type=int, default=45, help="evidence seconds")
    parser.add_argument("--faults", default=",".join(FAULTS))
    parser.add_argument("--cpus", type=cpu_limit, default="2")
    parser.add_argument("--memory", type=memory_limit, default="1g")
    options = parser.parse_args()
    faults = [f for f in options.faults.split(",") if f]
    need(set(faults) <= FAULTS.keys(), "unknown fault")
    free = shutil.disk_usage("/private/tmp").free
    print(
        f"Preview: generate {options.rows * 8192 / 1024**3:.2f} GiB in one container"
        f" ({options.cpus} CPUs, {options.memory}, no network), supervise it with a"
        f" {options.budget} GiB budget for {options.renewals} renewals, restore the"
        f" stopped files, then run: {', '.join(faults) or 'no faults'}."
        f" Free {free / 1024**3:.1f} GiB."
    )
    if not options.execute:
        return
    os.umask(0o077)
    signal.signal(signal.SIGTERM, lambda signum, frame: sys.exit(1))
    lock = Path.home() / ".local/share/minsky-eval-runs/architecture-probes.lock"
    with lock.open("a") as held:
        # Large runs share disk and load with the live database's virtual machine.
        if options.rows * 8192 >= LARGE:
            fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with tempfile.TemporaryDirectory(dir="/private/tmp", prefix="minsky-lab-") as d:
            lab = Lab(Path(d), options)
            try:
                lab.files()
                lab.certificates()
                lab.render()
                lab.provision()
                say(f"generated {lab.bulk} bytes")
                lab.relay()
                healthy_run(lab)
                for fault in faults:
                    (age_run if fault == "age" else fault_run)(lab, fault)
                lab.boot()
                say("final cold boot refused the client")
            except BaseException:
                for log in sorted(lab.root.glob("supervise-*.log"))[-1:]:
                    print(log.read_text(), file=sys.stderr)
                raise
            finally:
                lab.close()
    say("passed, containers, volume and private files removed")


BEGAN = time.monotonic()
if __name__ == "__main__":
    main()
