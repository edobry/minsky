"""Paired FeatureBench adapter. The outer orchestrator owns the two Docker locks.

Only workspace is client-visible. Run the client inside its normal file/network
sandbox, stop it and remove treatment overlays before grade(). No checkout code
is executed by this adapter on the host.
"""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import threading

from . import paired_featurebench_docker as runtime
from .paired_featurebench_data import (
    catalog, check_image, check_name, delta, load_case, require, targets,
)
from .paired_featurebench_grade import invalid, verdict


DEV = Path(__file__).with_name("dev")
LIMIT = 128 * 2**20
FAILURES = (ValueError, OSError, RuntimeError, subprocess.SubprocessError, KeyError, TypeError)


def read_file(fd, name, limit):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(name, flags, dir_fd=fd), "rb") as f:
        info = os.fstat(f.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= limit,
                "unsafe or oversized file")
        data = f.read(limit + 1)
        require(len(data) == info.st_size, "file changed while being read")
        return bool(info.st_mode & 0o111), data


def snapshot(workspace, *, public=False, ignored=lambda name: False):
    """Every file of the workspace. Files and folders for which `ignored` is true are skipped without being read."""
    def failed(error):
        raise error

    remaining = LIMIT
    tree = {}
    require(workspace.is_dir() and not workspace.is_symlink(), "missing workspace")
    for path, dirs, files, fd in os.fwalk(workspace, onerror=failed):
        relative = Path(path).relative_to(workspace)
        if relative == Path("."):
            require("dev" in files and ".bench" in dirs and
                    read_file(fd, "dev", 8192) == (True, DEV.read_bytes()), "helper changed")
            files.remove("dev")
            dirs.remove(".bench")
            if public:
                # The client may have installed temporary treatment overlays.
                dirs[:] = [d for d in dirs if d not in {".git", ".claude", ".codex", ".minsky"}]
                files[:] = [f for f in files if f != ".mcp.json"]
        dirs[:] = [d for d in dirs if not ignored(str(relative / d))]
        files[:] = [f for f in files if not ignored(str(relative / f))]
        for name in dirs:
            check_name(str(relative / name))
            require(stat.S_ISDIR(os.stat(name, dir_fd=fd, follow_symlinks=False).st_mode),
                    "linked directory")
        for name in files:
            key = str(relative / name)
            check_name(key)
            entry = read_file(fd, name, remaining)
            remaining -= len(entry[1])
            tree[key] = entry
    require(tree, "empty workspace")
    return tree


def populate(workspace, artifact):
    workspace.mkdir(mode=0o700)
    for name in artifact.dirs:
        (workspace / name).mkdir(parents=True)
    for name, (executable, data) in artifact.base.items():
        path = workspace / name
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("xb") as f:
            f.write(data)
        path.chmod(0o755 if executable else 0o644)
    helper = workspace / "dev"
    helper.write_bytes(DEV.read_bytes())
    helper.chmod(0o755)
    (workspace / ".bench").mkdir(mode=0o700)
    require(snapshot(workspace) == artifact.base, "public checkout mismatch")


class Case:
    dev = True

    def __init__(self, workspace, artifact, exact_prompt=False):
        self.workspace = workspace
        self.artifact = artifact
        if exact_prompt:
            # Study path: the frozen task bytes, with no appended guidance and no ./dev hint.
            # The helper is not advertised, so the client is not granted it either.
            self.prompt = artifact.prompt
            self.dev = False
        else:
            self.prompt = (artifact.prompt + "\nEdit the source files. Leave tests and test configuration "
                           "unchanged. Run public checks offline with ./dev followed by one or more "
                           "public pytest file paths (or ./dev to check the pytest environment).\n")
        self.stop = threading.Event()
        self.operation = threading.Lock()
        self.failure = None
        self.dev_checks = 0
        self.thread = threading.Thread(target=self.serve)

    def request(self, fd, name):
        try:
            _, data = read_file(fd, name, 8192)
            args, via = json.loads(data)
            require(via == "cli", "unknown request")
            paths = targets(args, self.artifact.base)
        except (ValueError, TypeError, OSError):
            response = (2, "Use ./dev [public pytest file paths]\n")
        else:
            tree = snapshot(self.workspace, public=True)
            try:
                response = runtime.public_check(self.artifact, tree, paths)
                self.dev_checks += 1
            except FAILURES as exc:
                self.failure = type(exc).__name__
                response = (1, "Offline development environment unavailable.\n")
        # Exclusive creation in the original queue, never follow a client link.
        pending = name + ".tmp"
        with os.fdopen(os.open(pending, os.O_WRONLY | os.O_CREAT | os.O_EXCL,
                               0o600, dir_fd=fd), "w") as f:
            json.dump(response, f)
        os.rename(pending, name[:-4] + ".reply", src_dir_fd=fd, dst_dir_fd=fd)
        os.unlink(name, dir_fd=fd)

    def serve(self):
        try:
            fd = os.open(self.workspace / ".bench", os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                while not self.stop.wait(0.05):
                    for name in os.listdir(fd):
                        if self.stop.is_set():
                            return
                        if re.fullmatch(r"[0-9a-f-]{36}\.req", name):
                            with self.operation:
                                self.request(fd, name)
            finally:
                os.close(fd)
        except Exception as exc:
            self.failure = type(exc).__name__

    def finish(self):
        self.stop.set()
        self.thread.join()

    def grade(self):
        # Reject a bad snapshot without ending the public service. No public
        # check can overlap the independent grader or its capacity reservation.
        with self.operation:
            return self._grade()

    def _grade(self):
        if self.failure:
            return invalid("public check failed: " + self.failure)
        try:
            patch = delta(self.artifact.base, snapshot(self.workspace), self.artifact.run["tests"])
            result = runtime.grade(self.artifact, patch)
            result["evidence"]["dev_checks"] = self.dev_checks
            return result
        except FAILURES as exc:
            return invalid("workspace or grader failure: " + type(exc).__name__)


@contextmanager
def open_case(*, manifest: Path, case_id: str, root: Path, exact_prompt: bool = False,
              loader=load_case, admit=runtime.admit):
    require(root.is_dir() and not root.is_symlink() and not any(root.iterdir()) and
            not root.stat().st_mode & 0o077 and
            not root.resolve().is_relative_to(Path(__file__).resolve().parents[2]),
            "expected empty private root outside repository")
    artifact = loader(manifest, case_id)
    admit(artifact)
    workspace = root.resolve() / "w"
    try:
        populate(workspace, artifact)
        case = Case(workspace, artifact, exact_prompt)
        case.thread.start()
        try:
            yield case
        finally:
            case.finish()
    finally:
        if workspace.is_symlink() or workspace.is_file():
            workspace.unlink()
        elif workspace.exists():
            shutil.rmtree(workspace)
