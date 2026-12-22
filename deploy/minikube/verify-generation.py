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
from pathlib import Path

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from supervise import SEGMENT, Challenge, check, lsn, private, reaped, segment_names


def seal(src, pin, key):
    sample = Challenge("", pin["system"], 1, "", lsn(pin["end"]))
    wal = src / "wal"
    private(wal, True)
    selected = segment_names(wal, pin["start"], sample)
    entries = []
    data = bytearray()
    for item in [
        *sorted((src / "base").rglob("*")),
        *(wal / name for name in selected),
    ]:
        name = item.relative_to(src).as_posix()
        check(len(entries) < 10000)
        if item.is_dir():
            private(item, True)
            entries.append([name, None])
        else:
            before = private(item)
            check(len(data) + before[2] <= 191 * 1024**2)
            data.extend(item.read_bytes())
            check(before == private(item))
            entries.append([name, before[2]])
    header = json.dumps({"ledger": pin, "entries": entries}).encode()
    nonce = secrets.token_bytes(12)
    return nonce + AESGCM(key).encrypt(
        nonce, struct.pack(">I", len(header)) + header + data, None
    )


def exercise(args, folder):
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
    with archive.open("xb") as f:
        f.write(seal(src, pin, key))
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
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
        "minsky",
    ]
    out = sp.run(
        cmd,
        input=key.hex().encode() + b"\n",
        capture_output=True,
        check=True,
        timeout=100,
    )
    proof = json.loads(out.stdout)
    check(
        proof["verified"]
        and proof["database"] == "minsky"
        and proof["sha256"] == digest
        and proof["markers"] == len(pin["markers"])
        and proof["end"] == end
    )
    check(hashlib.sha256(archive.read_bytes()).hexdigest() == digest)
    return proof["markers"]


if __name__ == "__main__":
    if sys.argv[1:2] != ["--execute"]:
        print(
            "Preview: encrypted offline round trip of a stopped synthetic copy. Usage: verify-generation.py --execute SYSTEM BOOT POINT FLUSH END MARKERS_CSV"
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
