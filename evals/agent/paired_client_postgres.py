"""A single-use Postgres inside the trusted Linux container, with the same contract as paired_client_service.database.

It refuses to start anywhere else: no server may run natively on the operator's Mac."""
from contextlib import contextmanager
import os
import shutil
import socket
import subprocess as sp
import sys

from paired_client_boundary import require


@contextmanager
def database(root, secret, evidence):
    # Keep this first. The exemption for this file in tests/architecture/no-native-postgres-start.test.ts rests on it:
    # nothing below may run on the operator's Mac.
    require(sys.platform == "linux", "this database runs only inside the trusted container")
    home = root / "db"
    home.mkdir(mode=0o700)
    data, password = home / "data", home / "init"
    env = dict(PATH=os.environ["PATH"], HOME=str(home), LC_ALL="C")

    def call(*cmd):
        p = sp.run(cmd, cwd=home, env=env, stdin=sp.DEVNULL, capture_output=True, text=True, timeout=45)
        require(p.returncode == 0, f"database {cmd[0]} failed")
        return p.stdout.strip()

    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    try:
        password.write_text(secret + "\n")  # a file, so the password never appears in a process list
        call("initdb", "-U", "postgres", "-D", str(data), "--auth-host=scram-sha-256", "--auth-local=trust",
             f"--pwfile={password}", "--no-locale", "--encoding=UTF8")
        password.unlink()
        call("pg_ctl", "-D", str(data), "-l", str(home / "server.log"), "-w", "-t", "30", "-o",
             f"-k {home} -h 127.0.0.1 -p {port} -c shared_buffers=32MB", "start")

        def sql(query):  # through the socket in our private folder
            return call("psql", "-XAt", "-h", str(home), "-p", str(port), "-U", "postgres", "-d", "postgres",
                        "-v", "ON_ERROR_STOP=1", "-c", query)
        require(sql("select count(*) from pg_tables where schemaname='public'") == "0", "dirty database")
        require(sql("select count(*) from pg_available_extensions where name='vector'") == "1", "missing pgvector")
        yield port, sql
    finally:
        if (data / "postmaster.pid").exists():
            call("pg_ctl", "-D", str(data), "-m", "immediate", "-t", "20", "-w", "stop")
        shutil.rmtree(home)
        evidence["database_removed"] = not home.exists()
