"""Opt-in loss tests. Only for the discarded local-minsky fixture in MIGRATION.md."""

import argparse
import os
import re
import signal
import subprocess as sp
import sys
import time
from pathlib import Path

from supervise import ALARM, KUBE, PG, check, connection, private, reaped


def wait_for(predicate, seconds):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.25)
    raise TimeoutError()


def trial(profile, fault):
    check(re.fullmatch("lease-[a-z0-9]{8,24}", profile))
    root = Path("private")
    private(root, True)
    env, _ = connection()
    args = [
        KUBE,
        "--kubeconfig",
        "private/config",
        "--context",
        profile,
        "--cache-dir",
        "private/cache-k",
        "-n",
        "local-minsky",
        "--request-timeout=75s",
    ]

    def kube(*cmd):
        return (
            sp.run(
                args + list(cmd), env=env, timeout=10, capture_output=True, check=True
            )
            .stdout.decode()
            .strip()
        )

    def query(sql):
        return kube(
            "exec",
            "postgres-0",
            "-c",
            "postgres",
            "--",
            "psql",
            "-XwAtq",
            "-d",
            "minsky",
            "-v",
            "ON_ERROR_STOP=1",
            "-c",
            sql,
        )

    check(
        kube("get", "namespace", "local-minsky", "-o", "jsonpath={.metadata.uid}")
        == (root / "uid").read_text().strip()
    )
    check(
        kube(
            "get",
            "deploy",
            "ops",
            "reviewer",
            "-o",
            "jsonpath={.items[*].spec.replicas}",
        )
        == "0 0"
    )
    check(
        query("SELECT to_regclass('public.minsky_recovery_probe') IS NOT NULL") == "t"
    )
    system, timeline, boot = query(
        "SELECT system_identifier,timeline_id,(extract(epoch from pg_postmaster_start_time())*1000000)::bigint FROM pg_control_system(),pg_control_checkpoint()"
    ).split("|")
    directory = root / f"generation-{system}-{boot}"
    check(not directory.exists())
    client = dict(env, PGDATABASE="minsky", PGUSER="minsky_cli")
    for name in ("PGSSLROOTCERT", "PGSSLKEY", "PGSSLCERT", "PGPASSFILE"):
        client[name] = str(
            Path(env[name]).parent.with_name("minsky_cli") / Path(env[name]).name
        )
        private(Path(client[name]))
    clients = [
        ([PG / "psql", "-XwAtq", "-v", "ON_ERROR_STOP=1", "-c"], client),
        (args + ["exec", "probe-ops", "--", "sh", "/tmp/connect"], env),
    ]

    def denied():
        for argv, settings in clients:
            proc = sp.run(
                [*argv, "SELECT 1"],
                env=settings,
                timeout=12,
                capture_output=True,
                check=False,
            )
            if (
                not proc.returncode
                or b"pg_hba.conf rejects connection" not in proc.stderr
            ):
                return False
        return True

    wait_for(denied, 40)
    print("Both routes denied before startup", flush=True)
    service = [
        sys.executable,
        "-B",
        Path(__file__).with_name("supervise.py"),
        "--execute",
        profile,
        system,
        timeline,
        boot,
    ]
    log = root / f"smoke-{boot}.log"
    with log.open("xb") as out:
        owner = sp.Popen(service, stdout=out, stderr=out)
    live = []
    config = root / "config"
    held = root / f"held-{boot}"
    try:
        wait_for(
            lambda: owner.poll() is not None or "renew checked" in log.read_text(), 80
        )
        check(owner.poll() is None)
        match = re.search(r"controller (\d+) receiver (\d+)", log.read_text())
        check(match is not None)
        ctl, recv = map(int, match.groups())
        for argv, settings in clients:
            live.append(
                sp.Popen(
                    [*argv, "SELECT pg_sleep(60)"],
                    env=settings,
                    stdout=sp.DEVNULL,
                    stderr=sp.DEVNULL,
                )
            )
        wait_for(
            lambda: (
                query(
                    "SELECT count(*) FROM pg_stat_activity WHERE usename IN ('minsky_cli','minsky_ops') AND wait_event='PgSleep'"
                )
                == "2"
            ),
            10,
        )
        check(owner.poll() is None and all(c.poll() is None for c in live))
        print("Admitted both clients, active sleep queries confirmed", flush=True)
        start = time.monotonic()
        if fault == "conflict":
            other = sp.run(service, capture_output=True, timeout=5, check=False)
            check(other.returncode == 1)
        elif fault == "maintenance":
            check(not held.exists())
            config.rename(held)
        elif fault == "watchdog":
            owner.kill()
        else:
            # The controller and receiver are direct children of this watchdog.
            for pid in (ctl, recv):
                parent = sp.run(
                    ["/bin/ps", "-p", str(pid), "-o", "ppid="],
                    capture_output=True,
                    check=True,
                    timeout=2,
                )
                check(int(parent.stdout) == owner.pid)
            os.kill(recv, signal.SIGSTOP)
            if fault == "terminate":
                owner.terminate()
            else:
                os.kill(ctl, signal.SIGKILL)
        for c in live:
            check(c.wait(timeout=22) != 0)
        check(time.monotonic() - start < 24)
        check(owner.wait(timeout=12) != 0)
        wait_for(lambda: (directory / "ALARM").exists(), 10)
        check(ALARM in (directory / "ALARM").read_text() and ALARM in log.read_text())
        if fault != "watchdog":
            check(
                reaped(
                    (directory / "WRITER").read_text(),
                    (directory / "REAPED").read_text(),
                )
            )
        else:
            check(not (directory / "REAPED").exists())
        print("Evicted both clients, owner exited and alarm delivered", flush=True)
    finally:
        if held.exists() and not config.exists():
            held.rename(config)
        if owner.poll() is None:
            owner.terminate()
            owner.wait(10)
        for c in live:
            if c.poll() is None:
                c.kill()
                c.wait(5)
    wait_for(denied, 150)
    check(
        query("SELECT (extract(epoch from pg_postmaster_start_time())*1000000)::bigint")
        != boot
    )
    check(query("SELECT count(*) FROM pg_stat_replication") == "0")
    print("New boot refused both clients, receiver disconnected")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--execute", action="store_true")
    parser.add_argument("profile")
    parser.add_argument(
        "fault",
        choices=["conflict", "maintenance", "watchdog", "controller", "terminate"],
    )
    options = parser.parse_args()
    if options.execute:
        os.umask(0o077)
        trial(options.profile, options.fault)
    else:
        print(
            "Preview: start a synthetic supervisor and two clients, inject",
            options.fault,
            "and verify eviction. Use --execute only on a disposable profile.",
        )
