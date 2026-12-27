"""Account for one private exercise image under both study locks. Never prune shared layers."""
import contextlib
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import sys
import tarfile
import tempfile

from agent.paired_supervisor import Refused


def _require(value):
    if not value:
        raise RuntimeError("unverified exercise image state")


def _uncached(fd):
    if sys.platform == "darwin":
        fcntl.fcntl(fd, fcntl.F_NOCACHE, 1)


@contextlib.contextmanager
def layer_stream(path: Path, *, configure=_uncached):
    """Only change cache behavior for this particular open file, never globally."""
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        _require(stat.S_ISREG(os.fstat(stream.fileno()).st_mode))
        configure(stream.fileno())
        yield stream


def _checked(data, expected):
    _require("sha256:" + hashlib.sha256(data).hexdigest() == expected)
    return data


def _cached_layers(cache, manifest, config, meta):
    layers, diffs = manifest["layers"], config["rootfs"]["diff_ids"]
    _require(config["architecture"] == "amd64" and layers and len(layers) == len(diffs))
    _require(all(_sha(value) for value in diffs))
    _require(all(_sha(item["digest"]) for item in layers))
    _require(meta["layers"] == [item["digest"][7:] for item in layers])
    paths = []
    for item in layers:
        path = cache / item["digest"][7:]
        size = item["size"]
        _require(type(size) is int and size > 0)
        with layer_stream(path) as stream:
            _require(os.fstat(stream.fileno()).st_size == size)
            _require("sha256:" + hashlib.file_digest(stream, "sha256").hexdigest() == item["digest"])
            paths.append((path, size, os.fstat(stream.fileno())))
    return paths, tuple(diffs)


def _identity(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def _stream_archive(pipe, image, config, paths):
    """The same docker-save manifest and untouched blobs as the original offline replay."""
    name = image["id"][7:] + ".json"
    contents = dict(Config=name, RepoTags=[image["tag"]],
                    Layers=[path.name + "/layer.tar" for path, _, _ in paths])
    with tarfile.open(fileobj=pipe, mode="w|", bufsize=1048576) as archive:
        for member, data in (("manifest.json", json.dumps([contents]).encode()), (name, config)):
            entry = tarfile.TarInfo(member)
            entry.size = len(data)
            archive.addfile(entry, io.BytesIO(data))
        for path, size, original in paths:
            entry = tarfile.TarInfo(path.name + "/layer.tar")
            entry.size = size
            with layer_stream(path) as stream:
                _require(_identity(os.fstat(stream.fileno())) == _identity(original))
                archive.addfile(entry, stream)
                _require(_identity(os.fstat(stream.fileno())) == _identity(original))


def load_cached(root, trial, rank, receipt, reviewed, *, popen=subprocess.Popen):
    """Consume verified local inputs only. Receipt.loaded validates the engine after the importer exits."""
    source = trial.source(rank)
    meta = json.loads((source / "measured.json").read_bytes())
    frozen = json.loads((root / "freeze.json").read_bytes())
    record, = [item for item in frozen["tasks"] if item.get("rank") == rank]
    _require(reviewed == record["image"])
    repo, manifest_id = reviewed.split("@")
    _require(repo and _sha(manifest_id))
    manifest = json.loads(_checked((source / "manifest").read_bytes(), manifest_id))
    image_id = manifest["config"]["digest"]
    config = _checked((source / "config").read_bytes(), image_id)
    paths, diffs = _cached_layers(root / "cache", manifest, json.loads(config), meta)
    _require(all(type(v) is int and v > 0 for v in (meta["raw"], record["bytes"])))
    overlap = meta["raw"] + max(record["bytes"], sum(size for _, size, _ in paths))
    receipt.gate.check("capacity")  # the pinned disk helper launches its own short-lived container
    _require(trial.disk() > overlap + 6 * trial.G)
    image = dict(id=image_id, tag="mt5653-" + secrets.token_hex(8) + ":probe",
                 manifest=manifest_id, repo=reviewed)
    # Avoid a full output pipe stalling the importer. Only record the exit code and byte count.
    with tempfile.TemporaryFile() as output:
        receipt.plan(image, diffs, overlap)
        process = popen(["docker", "image", "load", "-q"], stdin=subprocess.PIPE,
                        stdout=output, stderr=subprocess.STDOUT)
        try:
            receipt.started(process)
            _stream_archive(process.stdin, image, config, paths)
        finally:
            try:
                process.stdin.close()
            finally:
                status = process.wait(timeout=1800)
                receipt.exited(status, output.tell())
        _require(status == 0)
    return image


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def _sha(value):
    return isinstance(value, str) and re.fullmatch(r"sha256:[0-9a-f]{64}", value)


def _unique(lines):
    return sorted(set(lines.splitlines()))


def _strings(value):
    _require(value is None or (type(value) is list and all(type(v) is str and v for v in value)))
    return tuple(sorted(value or []))


def inventory(docker):
    """Collect identities and references only. An incomplete projection is never an empty inventory."""
    engine = docker("info", "--format", "{{.ID}}").strip()
    _require(engine and len(engine.splitlines()) == 1)
    ids = _unique(docker("image", "ls", "-aq", "--no-trunc"))
    _require(ids and all(_sha(v) for v in ids))
    containers = _unique(docker("ps", "-aq", "--no-trunc"))
    _require(all(re.fullmatch(r"[0-9a-f]{64}", c) for c in containers))
    users = {i: [] for i in ids}
    if containers:
        refs = docker("container", "inspect", "--format", "{{.Id}} {{.Image}}", *containers)
        seen = set()
        for row in refs.splitlines():
            cid, image = row.split()
            _require(cid not in seen and image in users)
            seen.add(cid)
            users[image].append(cid)
        _require(sorted(seen) == containers)
    template = "\t".join("{{json ." + name + "}}" for name in
                         ("Id", "RepoTags", "RepoDigests", "Architecture", "RootFS.Layers"))
    data = docker("image", "inspect", "--format", template, *ids)
    result = {}
    for row in data.splitlines():
        image, tags, digests, arch, layers = (json.loads(item) for item in row.split("\t"))
        _require(image in users and image not in result and type(arch) is str and arch)
        _require(layers is None or (type(layers) is list and all(_sha(layer) for layer in layers)))
        result[image] = (_strings(tags), _strings(digests), arch, tuple(layers or ()), tuple(sorted(users[image])))
    _require(sorted(result) == ids and docker("info", "--format", "{{.ID}}").strip() == engine)
    return engine, result


class Receipt:
    """Record intent before the first byte. A return value from load alone does not establish ownership."""

    def __init__(self, snapshot, remove, gate, journal):
        self.snapshot = snapshot
        self.remove = remove
        self.gate = gate
        self.journal = journal
        self.image = self.process = self.before = None
        self.overlap = 0
        self.asset = self.exit_code = self.output_bytes = None
        self.finished = self.verified = self.drift = self.retired = False

    def _save(self, state, reason=None):
        record = dict(state=state, asset=self.asset, overlap=self.overlap, retirementVerified=self.retired)
        if reason:
            record["reason"] = reason
        if self.exit_code is not None:
            record.update(loaderExit=self.exit_code, outputBytes=self.output_bytes)
        if self.image:
            record.update(id=self.image["id"], tag=self.image["tag"])
        self.journal(record)
        return record

    def _check(self, phase):
        self.gate.check(phase, asset=self.asset, overlap=self.overlap)

    def plan(self, image, layers, overlap):
        _require(self.image is None and not self.finished and _sha(image["id"]) and _sha(image["manifest"]))
        _require(re.fullmatch(r"mt5653-[a-f0-9]{16}:probe", image["tag"]))
        _require(image["repo"].endswith("@" + image["manifest"]) and layers and all(_sha(v) for v in layers))
        _require(type(overlap) is int and overlap > 0)
        engine, images = self.snapshot()
        _require(engine and image["id"] not in images and all(image["tag"] not in row[0] for row in images.values()))
        self.image = dict(image)
        self.before = (engine, images)
        expected = ((image["tag"],), (), "amd64", tuple(layers), ())
        self.after = (engine, {**images, image["id"]: expected})
        self.overlap = overlap
        self.asset = digest([self.before, image, expected])
        self._save("planned")
        self._check("load")
        _require(self.snapshot() == self.before)
        self.gate.consume("load")

    def started(self, process):
        _require(self.before is not None and self.process is None and not self.finished)
        self.process = process
        self._save("started")

    def exited(self, status, size):
        _require(self.process is not None and self.exit_code is None and not self.finished)
        _require(type(status) is int and type(size) is int and size >= 0)
        self.exit_code, self.output_bytes = status, size
        self._save("exited")

    def _owned(self):
        # A failed identity read is itself ambiguous, even if the next read would succeed.
        self.drift = True
        match = self.process is not None and self.process.poll() is not None and self.snapshot() == self.after
        self.drift = not match
        return match

    def loaded(self, image):
        _require(not self.finished and not self.verified)
        if image != self.image or not self._owned() or self.process.poll() != 0:
            self.drift = True
            raise RuntimeError("unverified exercise image after load")
        self._check("post_load")
        if not self._owned():
            self.drift = True
            raise RuntimeError("image changed during the post-load decision")
        self.gate.consume("post_load")
        self.verified = True
        self._save("verified")

    def finish(self, purge):
        """Retire the exact tag at most once. An ambiguous change always needs explicit reconciliation."""
        _require(not self.finished)
        self.finished = True
        if self.before is None:
            return self._save("not_started")
        try:
            reason = "identity_unverified"
            if self.drift:
                return self._save("manual", reason)
            if self.process is not None and self.process.poll() is None:
                return self._save("manual", "import_active")
            observed = self.snapshot()
            if observed == self.before:
                if self.verified:
                    return self._save("manual", reason)
                state = "unchanged"
            else:
                if observed != self.after or self.process is None:
                    return self._save("manual", reason)
                reason = "cleanup_unverified"
                self._check("cleanup")
                _require(self._owned())
                self.gate.consume("cleanup")
                self.remove(self.image, bool(purge and self.verified))
                _require(self.snapshot() == self.before)
                self.retired = True
                self._save("retirement_verified")
                state = "retired"
            reason = "handback_unverified"
            self._check("handback")
            _require(self.snapshot() == self.before)
            self.gate.consume("handback")
        except Refused:
            return self._save("manual", reason)
        except Exception:
            # Inspection, retirement and handback errors may include private image metadata.
            return self._save("manual", reason)
        return self._save(state)
