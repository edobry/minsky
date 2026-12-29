"""Fill the protected volume, as the trusted user in a short container of its own.

The volume holds the files the worker must not change: our scripts in the agent container and, in the Minsky arm, every
staged Minsky file. The agent container mounts all of it read-only. `digest` names the whole protected set, for both
clients, so one pinned value covers every trial of a case.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import tempfile

from paired_client_boundary import ROOT, read_beneath, require
from paired_client_layout import integration
from paired_client_options import note_workspace, stage

SCRIPTS = Path(__file__).with_name("paired_client")
WORKER_SCRIPTS = ("launch.py", "watch.py")


def hashes(top):
    return {str(p.relative_to(top)): hashlib.sha256(p.read_bytes()).hexdigest()
            for p in sorted(top.rglob("*")) if p.is_file()}


def image_manifest(root):
    """The reviewed image predates the host's generated manifest. Hash and load the same pinned source."""
    return read_beneath(root, "evals/agent/codex-hooks.json")


def image_codex_hooks(root=ROOT):
    """Only the trusted image uses bare paths. Resolve each one before passing it to the common relay."""
    cfg = json.loads(image_manifest(root))
    for groups in cfg["hooks"].values():
        for group in groups:
            for hook in group["hooks"]:
                command = hook["command"]
                require(isinstance(command, str) and re.fullmatch(r"\.codex/hooks/[a-z0-9-]+\.ts", command),
                        "unknown image hook")
                path = root / command
                require(path.resolve() == path and path.is_file(), "missing or linked image hook")
                hook["command"] = str(path)
    return cfg


def digest(scratch):
    """sha256 over every protected file's name and content, before anything of a single trial is added to them."""
    found = dict(scripts={n: hashlib.sha256((SCRIPTS / n).read_bytes()).hexdigest() for n in WORKER_SCRIPTS},
                 codexHooks=hashlib.sha256(image_manifest(ROOT)).hexdigest())
    for name, claude in (("claude", True), ("codex", False)):
        top = scratch / name
        top.mkdir()
        stage(top, claude)
        fixed, completed = integration(claude, True)
        require({p.name for p in top.iterdir()} <= {*fixed, *completed}, "staged file outside the protected mounts")
        found[name] = hashes(top)
    return hashlib.sha256(json.dumps(found, sort_keys=True).encode()).hexdigest()


def fill(volume, scratch, claude, sid):
    """`relay` for our own scripts, and one entry per protected mount in the Minsky arm (`sid` is set)."""
    (volume / "relay").mkdir()
    for name in WORKER_SCRIPTS:
        shutil.copyfile(SCRIPTS / name, volume / "relay" / name)
    if sid:
        staged = scratch / ("claude" if claude else "codex")
        note_workspace(staged, claude, sid)
        for name in (n for names in integration(claude, True) for n in names):
            source = staged / name
            (shutil.copytree if source.is_dir() else shutil.copyfile)(source, volume / name)
    for p in [volume, *volume.rglob("*")]:
        p.chmod(0o755 if p.is_dir() else 0o644)


def main(job, volume=Path("/prot")):
    os.umask(0o022)
    with tempfile.TemporaryDirectory() as d:
        found = digest(Path(d))
        fill(volume, Path(d), job["claude"], job["sid"])
    return dict(protectedFiles=found)
