"""Round-trip a stopped synthetic generation with a disposable key, never a serving copy."""

import fcntl
import hashlib
import json
import os
import re
import secrets
import struct
import subprocess as sp
import sys
import tempfile
import time
from pathlib import Path

from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

from supervise import (
    SEGMENT,
    Challenge,
    bounded_inventory,
    check,
    lsn,
    private,
    reaped,
    segment_names,
)

CHUNK = 1024**2


def checksum(path, deadline):
    digest = hashlib.sha256()
    with path.open("rb") as f:
        while block := f.read(CHUNK):
            check(time.monotonic() < deadline)
            digest.update(block)
    return digest.hexdigest()


def seal(src, pin, key, archive, stream, deadline):
    sample = Challenge("", pin["system"], 1, "", lsn(pin["end"]))
    wal = src / "wal"
    private(wal, True)
    selected = segment_names(wal, pin["start"], sample, stream=stream, deadline=deadline)
    entries = []
    files = []
    size = 0
    for item in [
        *bounded_inventory(src / "base", 10000 - len(selected), deadline),
        *(wal / name for name in selected),
    ]:
        name = item.relative_to(src).as_posix()
        check(time.monotonic() < deadline and len(entries) < 10000)
        if item.is_dir():
            private(item, True)
            entries.append([name, None])
        else:
            before = private(item)
            size += before[2]
            check(size <= (32 * 1024**3 if stream else 191 * CHUNK))
            files.append((item, before))
            entries.append([name, before[2]])
    header = json.dumps({"ledger": pin, "entries": entries}).encode()
    check(len(header) <= CHUNK)
    check(size + len(header) + 32 <= (32 * 1024**3 if stream else 192 * CHUNK))
    nonce = secrets.token_bytes(12)
    cipher = Cipher(algorithms.AES(key), modes.GCM(nonce)).encryptor()
    digest = hashlib.sha256()
    with archive.open("xb") as output:

        def emit(data):
            check(time.monotonic() < deadline)
            digest.update(data)
            check(output.write(data) == len(data))

        emit(nonce)
        emit(cipher.update(struct.pack(">I", len(header)) + header))
        for item, before in files:
            check(before == private(item))
            with item.open("rb") as f:
                left = before[2]
                while left:
                    block = f.read(min(left, CHUNK))
                    check(block)
                    emit(cipher.update(block))
                    left -= len(block)
            check(before == private(item))
        emit(cipher.finalize())
        emit(cipher.tag)
    return digest.hexdigest()


def exercise(args, folder):
    stream = args[:1] == ["--stream"]
    database, pins = "minsky", []
    if stream:
        system, boot, point, flush, end, csv, database, *pins = args[1:]
        check(database in ("minsky", "postgres"))
        check(len(pins) == 3 and all(re.fullmatch("[1-9][0-9]{0,14}", p) for p in pins))
    else:
        system, boot, point, flush, end, csv = args
    check(
        re.fullmatch("[1-9][0-9]{0,19}", system)
        and re.fullmatch("[1-9][0-9]{0,19}", boot)
    )
    check(
        all(re.fullmatch("[a-z][a-z0-9_]{0,47}", x) for x in [point, *csv.split(",")])
    )
    check(lsn(end) > lsn(flush))
    src = Path("private") / f"generation-{system}-{boot}"
    for d in [src.parent, src, src / "base"]:
        private(d, True)
    for receipt in ("WRITER", "REAPED"):
        check(private(src / receipt)[2] < 24)
    check(reaped((src / "WRITER").read_text(), (src / "REAPED").read_text()))
    manifest = src / "base" / "backup_manifest"
    check(private(manifest)[2] < 16 * 1024**2)
    (span,) = json.loads(manifest.read_bytes())["WAL-Ranges"]
    generation = "g" + boot
    pin = {
        "system": system,
        "timeline": 1,
        "segmentBytes": SEGMENT,
        "start": span["Start-LSN"],
        "flush": flush,
        "end": end,
        "point": point,
        "markers": csv.split(","),
        "source": "lease",
        "generation": generation,
    }
    key = secrets.token_bytes(32)
    archive = folder / "encrypted.bin"
    # Budget one hour for synthetic full-size packing.
    deadline = time.monotonic() + 3600
    digest = seal(src, pin, key, archive, stream, deadline)
    verifier = Path(__file__).resolve().with_name("verify-recovery.ts")
    # The service lock holds FD3 in this process. Pass the anonymous pipe
    # on stdin to a fixed exec shim and duplicate it before starting Bun.
    cmd = [
        "/bin/sh",
        "-c",
        'exec 3<&0 </dev/null; exec "$@"',
        "verify",
        "bun",
        "--no-env-file",
        verifier,
        "--execute",
        *(["--stream"] if stream else []),
        archive,
        digest,
        "lease",
        generation,
        system,
        "1",
        point,
        flush,
        end,
        csv,
        *([database] if database == "minsky" else []),
        *pins,
    ]
    # Start the verifier's own hour after encryption. Its internal deadline
    # leaves time to stop the private postmaster before the hard cutoff.
    if stream:
        deadline = time.monotonic() + 3600
    out = sp.run(
        cmd,
        input=key.hex().encode() + b"\n",
        capture_output=True,
        check=True,
        timeout=deadline - time.monotonic() if stream else 100,
    )
    proof = json.loads(out.stdout)
    check(
        proof["verified"]
        and proof["database"] == database
        and (not stream or proof["scale"] == pins)
        and proof["sha256"] == digest
        and proof["markers"] == len(pin["markers"])
        and proof["end"] == end
    )
    check(checksum(archive, deadline) == digest)
    return proof["markers"]


if __name__ == "__main__":
    if sys.argv[1:2] != ["--execute"]:
        print(
            "Preview: encrypted offline round trip of a stopped synthetic copy. Usage: verify-generation.py --execute SYSTEM BOOT POINT FLUSH END MARKERS_CSV\nStreaming: verify-generation.py --execute --stream SYSTEM BOOT POINT FLUSH END MARKERS_CSV DATABASE CORE_ID REVIEWER_ID BULK_ROWS"
        )
        sys.exit()
    os.umask(0o077)
    try:
        with (Path.home() / ".local/share/minsky-eval-runs/receiver-trial.lock").open(
            "a"
        ) as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with tempfile.TemporaryDirectory(dir="/private/tmp") as directory:
                count = exercise(sys.argv[2:], Path(directory))
        print("Verified stopped generation, markers:", count)
    except (ValueError, TypeError, IndexError, KeyError, sp.SubprocessError, OSError):
        sys.exit("Verification refused. Preserve original and reconcile.")
