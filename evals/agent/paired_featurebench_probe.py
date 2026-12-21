"""Run from evals with python3.13 -B -m agent.paired_featurebench_probe MANIFEST.

Default checks the accepted artifacts without Docker. --execute CASE_ID also runs
fresh controls with an already loaded image. Never invokes a model or pulls an image.
"""
import argparse
from contextlib import ExitStack, contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time

from . import paired_featurebench as fb
from .paired_featurebench_data import catalog, load_case, require
from .paired_featurebench_docker import public_check


@contextmanager
def locks(parent):
    with ExitStack() as stack:
        for name in ("architecture-probes.lock", "hard51-tools.lock"):
            handle = stack.enter_context((parent / name).open("r+"))
            deadline = time.monotonic() + 900
            while True:
                try:
                    fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        raise TimeoutError(name)
                    time.sleep(2)
        yield


def validate(manifest, root):
    study, _ = catalog(manifest.read_bytes(), (manifest.parent / "SHA256SUMS").read_bytes())
    for run in study["runs"]:
        if run["rank"] not in study["accepted"]:
            try:
                load_case(manifest, run["id"])
            except ValueError:
                continue
            raise ValueError("excluded case admitted")
        artifact = load_case(manifest, run["id"])
        with tempfile.TemporaryDirectory(dir=root) as tmp:
            work = Path(tmp) / "w"
            fb.populate(work, artifact)
            require(not any((work / name).exists() for name in run["tests"]), "test leak")
            (work / "escape").symlink_to(manifest)
            try:
                fb.snapshot(work)
            except (OSError, ValueError):
                pass
            else:
                raise ValueError("followed client link")
        yield {"id": run["id"], "files": len(artifact.base), "image": run["load"]["image"]}


def check_public(case, path=None):
    artifact = case.artifact
    path = path or artifact.run["commands"][1].split()[4]
    # An adversarial public test runs only in the container. No hidden test contents
    # or solutions are sent to the public environment.
    name = "test_public_boundary.py"
    check = b"""
from pathlib import Path
def test_boundary():
    for name in ['/testbed/.git', '/root/my_repo', '/tmp/setup_patch.diff',
                 '/tmp/test_patch.diff', '/tmp/test.sh', '/tmp/solve.sh', '/logs/verifier',
                 '/var/run/docker.sock', '/root/.docker', '/original']:
        assert not Path(name).exists()
"""
    rc, log = public_check(artifact, {**artifact.base, name: (False, check)}, [name])
    require(rc == 0 and "1 passed" in log, "public isolation check failed")
    for args in ([], [path]):
        # Invoke only the operator-installed helper on a verified untouched tree.
        result = subprocess.run(["./dev", *args], cwd=case.workspace, capture_output=True,
                                env={"PATH": os.environ["PATH"]}, timeout=340)
        require(result.returncode == 0 and (b"passed" if args else b"pytest") in result.stdout,
                "public helper did not run pytest")


def control(manifest, case_id, root, mode, path):
    with fb.open_case(manifest=manifest, case_id=case_id, root=root) as case:
        run = case.artifact.run
        if mode == "unchanged":
            (case.workspace / "escape").symlink_to(manifest)
            require(case.grade()["outcome"] == "invalid", "unsafe submission admitted")
            (case.workspace / "escape").unlink()
            require(case.thread.is_alive(), "invalid grade disabled public checks")
            check_public(case, path)
        elif mode == "transfer":
            source = next(name for name in case.artifact.base if name.endswith(".md"))
            (case.workspace / source).unlink()
            (case.workspace / "added.bin").write_bytes(b"\x00\xff")
        else:
            patch = (manifest.parent / run["evidence"] / (mode + ".diff")).read_bytes()
            require(hashlib.sha256(patch).hexdigest() == run["results"][mode]["diff"],
                    "control diff mismatch")
            # Git parses a pinned data patch outside any repository. No checkout,
            # hooks, filters, shell, or evaluation of the changed code on the host.
            subprocess.run(["git", "apply", "--no-index", "-"], cwd=case.workspace,
                           input=patch, capture_output=True, check=True, timeout=30,
                           env={"PATH": os.environ["PATH"], "GIT_CONFIG_NOSYSTEM": "1",
                                "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CEILING_DIRECTORIES": str(root)})
        result = case.grade()
    require(not any(root.iterdir()), "workspace cleanup failed")
    return dict(control=mode, **result)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("--public-test", help="public pytest file for the helper check")
    parser.add_argument("--execute", metavar="CASE_ID")
    parser.add_argument("--root", type=Path, required=True, help="private evidence directory")
    args = parser.parse_args()
    manifest = args.manifest.resolve()
    for record in validate(manifest, args.root):
        print(json.dumps(record), flush=True)
    if args.execute:
        for mode, outcome in (("unchanged", "unsolved"), ("partial", "unsolved"),
                              ("exact", "solved"), ("transfer", "unsolved")):
            with locks(manifest.parent.parent), tempfile.TemporaryDirectory(dir=args.root) as tmp:
                result = control(manifest, args.execute, Path(tmp), mode, args.public_test)
            print(json.dumps(result), flush=True)
            require(result["outcome"] == outcome, "unexpected " + mode + " control")
            if mode == "unchanged":
                require(result["evidence"]["dev_checks"] == 2, "helper request count mismatch")
            if mode == "transfer":
                require(result["evidence"]["changes"] == 2, "transfer count mismatch")


if __name__ == "__main__":
    main()
