"""Disposable native smoke test for the Bun verifier. Requires PostgreSQL 17 and cryptography."""

import hashlib
import json
import os
import secrets
import shutil
import signal
import struct
import subprocess as sp
import sys
import tempfile
import time
from pathlib import Path

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

if not __debug__:
    raise RuntimeError("assertions required")
os.umask(0o077)
minsky = sys.argv[1:] == ["--execute", "minsky"]
if not minsky and sys.argv[1:] != ["--execute"]:
    print(
        "Preview: create private socket-only synthetic PG17 and receiver, crash source, package stopped copy and remove synthetic source."
    )
    sys.exit()
with tempfile.TemporaryDirectory(dir="/private/tmp") as root:
    r = Path(root)
    assert root.startswith("/private/tmp/")
    env = {
        "PATH": "/opt/homebrew/opt/postgresql@17/bin:/usr/bin:/bin",
        "HOME": root,
        "PGHOST": root,
        "PGUSER": "postgres",
        "PGDATABASE": "postgres",
        "LC_ALL": "C",
    }

    def run(*a):
        p = sp.run(a, env=env, check=False, capture_output=True, timeout=45)
        if p.returncode:
            raise RuntimeError(a[0])
        return p.stdout.decode().strip()

    def sql(q):
        return run("psql", "-XwAtq", "-v", "ON_ERROR_STOP=1", "-c", q)

    def wait(q):
        for _ in range(100):
            if sql(q) == "t":
                return
            time.sleep(0.1)
        raise RuntimeError("condition failed")

    src = r / "source"
    base = r / "base"
    wal = r / "wal"
    wal.mkdir()
    run(
        "initdb",
        "--no-locale",
        "-E",
        "UTF8",
        "-U",
        "postgres",
        "--data-checksums",
        "-A",
        "trust",
        "-D",
        src,
    )
    recv = None
    try:
        run(
            "pg_ctl",
            "-D",
            src,
            "-l",
            r / "src.log",
            "-o",
            f"-c listen_addresses='' -c unix_socket_directories={r} -c autovacuum=off",
            "-w",
            "start",
        )
        if minsky:
            sql("create database minsky")
            env["PGDATABASE"] = "minsky"
        sql("create table public.minsky_recovery_probe(marker text primary key)")
        run("pg_receivewal", "-D", wal, "--slot=fixture", "--create-slot", "-w")
        recv = sp.Popen(
            [
                "pg_receivewal",
                "-D",
                wal,
                "--slot=fixture",
                "--synchronous",
                "--no-loop",
                "-w",
            ],
            env=env,
            stderr=sp.DEVNULL,
        )
        wait("select count(*)=1 from pg_stat_replication")
        run(
            "pg_basebackup",
            "-D",
            base,
            "-Xs",
            "--checkpoint=fast",
            "-w",
            "--manifest-checksums=SHA256",
        )
        sql("alter system set synchronous_standby_names='pg_receivewal'")
        sql("select pg_reload_conf()")
        wait("select sync_state='sync' from pg_stat_replication")
        sql("insert into minsky_recovery_probe values ('first')")
        sql("select pg_switch_wal()")
        flush = sql("select pg_create_restore_point('before_crash')")
        sql("insert into minsky_recovery_probe values ('second')")
        end = sql("select pg_current_wal_flush_lsn()")
        wait(f"select flush_lsn='{end}'::pg_lsn from pg_stat_replication")
        system = sql("select system_identifier from pg_control_system()")
        run("pg_ctl", "-D", src, "-w", "stop", "-m", "immediate")
        recv.wait(timeout=10)
        manifest = json.loads((base / "backup_manifest").read_text())
        start = manifest["WAL-Ranges"][0]["Start-LSN"]
        print(
            "confirmed",
            start,
            flush,
            end,
            "stopped",
            sorted(p.name for p in wal.iterdir()),
        )
        pin = {
            "system": system,
            "timeline": 1,
            "segmentBytes": 16777216,
            "start": start,
            "flush": flush,
            "end": end,
            "point": "before_crash",
            "markers": ["first", "second"],
            "source": "fixture",
            "generation": "gen1",
        }
        first = int(start.split("/")[1], 16) // 16777216
        out = r / "synthetic"
        out.mkdir()
        shutil.copytree(base, out / "base")
        (out / "wal").mkdir()
        for p in wal.iterdir():
            if int(p.name[16:24], 16) >= first:
                shutil.copyfile(p, out / "wal" / p.name)
        (out / "pin.json").write_text(json.dumps(pin))
    finally:
        if recv and recv.poll() is None:
            recv.send_signal(signal.SIGINT)
            recv.wait(timeout=10)
        if (src / "postmaster.pid").exists():
            run("pg_ctl", "-D", src, "-m", "immediate", "stop")
    src = out
    key = secrets.token_bytes(32)
    cmd = str(Path(__file__).resolve().with_name("verify-recovery.ts"))

    def make(variant):
        ledger = json.loads((src / "pin.json").read_text())
        if variant == "system":
            ledger["system"] = "1"
        if variant == "timeline":
            ledger["timeline"] = 2
        if variant == "marker":
            ledger["markers"] = ["first"]
        if variant == "missing":
            ledger["point"] = "absent"
        if variant == "uncertain":
            ledger["uncertain"] = True
        entries = []
        data = bytearray()
        for folder in ["base", "wal"]:
            for p in sorted((src / folder).rglob("*")):
                assert not p.is_symlink()
                name = p.relative_to(src).as_posix()
                if variant == "closed" and name.endswith(".partial"):
                    continue
                if variant == "gap" and name.startswith("wal/") and name.endswith("3"):
                    continue
                if p.is_dir():
                    entries.append([name, None])
                    continue
                b = p.read_bytes()
                if variant == "corrupt" and name.endswith(".partial"):
                    b = b[:160] + bytes([b[160] ^ 1]) + b[161:]
                if variant == "tail" and name.endswith(".partial"):
                    b = b[:-1] + b"x"
                if variant == "unsafe" and name == "base/PG_VERSION":
                    name = f"base/../../{outside.name}/escape"
                if variant == "manifest" and name == "base/backup_manifest":
                    b = b[:-20]
                entries.append([name, len(b)])
                data.extend(b)
        header = json.dumps({"ledger": ledger, "entries": entries}).encode()
        if variant == "torn":
            header = header[:-2]
        nonce = os.urandom(12)
        buf = nonce + AESGCM(key).encrypt(
            nonce, struct.pack(">I", len(header)) + header + data, None
        )
        return buf

    pin = json.loads((src / "pin.json").read_text())
    expected = [
        str(pin[x])
        for x in ["source", "generation", "system", "timeline", "point", "flush", "end"]
    ] + [",".join(pin["markers"])]

    def case(path, variant, sha):
        if variant in ("fifo", "unlinked"):
            fifo = path.parent / "named"
            os.mkfifo(fifo, 0o600)
            r = os.open(fifo, os.O_RDONLY | os.O_NONBLOCK)
            w = os.open(fifo, os.O_WRONLY)
            os.set_blocking(r, True)
            if variant == "unlinked":
                fifo.unlink()
        else:
            r, w = os.pipe()
        assert r == 3
        os.write(
            w, (key if variant != "wrong" else os.urandom(32)).hex().encode() + b"\n"
        )
        os.close(w)
        try:
            evidence = expected.copy()
            if variant == "marker":
                evidence[-1] = "first"
            if variant == "missing":
                evidence[4] = "absent"
            if minsky:
                evidence.append("minsky")
            p = sp.run(
                ["bun", cmd, "--execute", str(path), sha, *evidence],
                check=False,
                capture_output=True,
                pass_fds=(r,) if variant != "no-key" else (),
                timeout=70,
            )
        finally:
            os.close(r)
            if variant == "fifo":
                fifo.unlink()
        assert list(outside.iterdir()) == [sentinel]
        assert sentinel.read_bytes() == b"unchanged"
        assert snapshot() == before
        print(variant, p.returncode, flush=True)
        if variant == "ok":
            assert p.returncode == 0
            v = json.loads(p.stdout)
            assert v["database"] == env["PGDATABASE"]
            assert v["verified"] and v["markers"] == 2 and v["sha256"] == sha
        else:
            assert p.returncode == 1 and not p.stdout

    with tempfile.TemporaryDirectory(dir="/private/tmp") as d:
        outside = Path(d)
        sentinel = outside / "escape"
        sentinel.write_bytes(b"unchanged")

        def snapshot():
            return [
                (f.stat().st_ino, f.stat().st_mtime_ns, f.stat().st_ctime_ns)
                for f in (outside, sentinel)
            ]

        before = snapshot()
        path = src / "archive"
        path.write_bytes(make("ok"))
        h = hashlib.sha256(path.read_bytes()).hexdigest()
        case(path, "ok", h)
        for v in ["wrong", "no-key", "stale", "fifo", "unlinked"]:
            case(path, v, h if v != "stale" else "a" * 64)
        for v in [
            "closed",
            "gap",
            "system",
            "timeline",
            "unsafe",
            "uncertain",
            "corrupt",
            "tail",
            "manifest",
            "torn",
            "missing",
            "marker",
        ]:
            bad = src / v
            bad.write_bytes(make(v))
            case(bad, v, hashlib.sha256(bad.read_bytes()).hexdigest())
            bad.unlink()
        assert hashlib.sha256(path.read_bytes()).hexdigest() == h
        case(path, "ok", h)
