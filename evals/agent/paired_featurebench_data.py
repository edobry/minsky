"""Pinned calibration inputs and offline checks. Never import code from a case."""
from dataclasses import dataclass
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path, PurePosixPath
import tarfile
import tomllib


# Root of trust for the approved study, including manifest.json and the Harbor dataset.
INVENTORY = "49ba312b9d51cd12788fabea3a20e55fb26990bf33fc21179d238763d8b2821c"
RESERVED = {".git", ".bench", "dev", ".claude", ".codex", ".mcp.json", ".minsky"}
Tree = dict[str, tuple[bool, bytes]]


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def catalog(data, checksums):
    require(sha256(checksums).hexdigest() == INVENTORY, "unrecognized calibration inventory")
    hashes = {line[66:]: line[:64] for line in checksums.decode().splitlines()}
    require(sha256(data).hexdigest() == hashes["manifest.json"], "study manifest mismatch")
    return json.loads(data), hashes


def check_name(name):
    path = PurePosixPath(name)
    require(path.parts and not path.is_absolute() and str(path) == name and
            ".." not in path.parts and "\\" not in name and name.isprintable() and
            path.parts[0].casefold() not in RESERVED and
            all(part.casefold() != ".git" for part in path.parts), "unsafe workspace path")


def unpack(data, hidden):
    base = {}
    dirs = []
    with tarfile.open(fileobj=BytesIO(data), mode="r:gz") as archive:
        for entry in archive:
            check_name(entry.name)
            require(entry.name not in base and entry.name not in hidden, "unexpected archive path")
            if entry.isdir():
                dirs.append(entry.name)
            else:
                require(entry.isfile(), "non-file in public archive")
                base[entry.name] = bool(entry.mode & 0o111), archive.extractfile(entry).read()
    return base, dirs


@dataclass
class Artifact:
    run: dict
    task: dict
    prompt: str
    base: Tree
    dirs: list[str]
    inputs: dict[str, bytes]
    steps: list[str]


def load_case(manifest: Path, case_id: str):
    root = manifest.parent
    study, hashes = catalog(manifest.read_bytes(), (root / "SHA256SUMS").read_bytes())

    def read(name):
        data = (root / name).read_bytes()
        require(sha256(data).hexdigest() == hashes[name], "checksum mismatch for " + name)
        return data

    tasks = [t for t in study["tasks"] if t["id"] == case_id and t.get("rank") in study["accepted"]]
    require(len(tasks) == 1, "case is outside the approved sample")
    task = tasks[0]
    run, = [r for r in study["runs"] if r["id"] == case_id]
    require(run["verified"] is True and run["disposition"] == task["disposition"] == "accepted"
            and all(run[k] == task[k] for k in ("rank", "repo", "commit"))
            and run["load"]["repo"] == task["image"], "unverified calibration")
    repo, digest = task["image"].split("@sha256:")
    oci = "private/oci/" + repo.split("/")[-1] + "/"
    index = read(oci + "manifest")
    config = read(oci + "config")
    require(sha256(index).hexdigest() == digest and
            json.loads(index)["config"]["digest"] == run["load"]["image"] ==
            "sha256:" + sha256(config).hexdigest() and
            json.loads(config)["rootfs"]["diff_ids"] == run["load"]["diff_ids"],
            "image metadata mismatch")
    dataset = f"upstream/datasets/featurebench-lite/{case_id}/"
    meta = tomllib.loads(read(dataset + "task.toml").decode())
    require("lv1" in meta["metadata"]["tags"] and meta["environment"]["cpus"] == 2 and
            meta["environment"]["memory"] == "8G", "unsupported Harbor task")
    dockerfile = read(dataset + "environment/Dockerfile").decode().replace("\\\n", " ")
    steps = [s[4:] for s in dockerfile.splitlines()
             if s.startswith("RUN ") and not s.startswith("RUN printf")]
    require(len(steps) == 6 and dockerfile.startswith("FROM " + repo + "\n"), "setup mismatch")
    inputs = {name: read(dataset + "environment/" + name)
              for name in ("setup_patch.diff", "test_patch.diff")}
    inputs["test.sh"] = read(dataset + "tests/test.sh")
    prompt = read(run["public"] + "/instruction.md").decode()
    require(prompt.strip() == read(dataset + "instruction.md").decode().split(
        "\n---\n\n**Repo:**")[0].strip(), "instruction mismatch")
    base, dirs = unpack(read(run["public"] + "/workspace.tar.gz"), run["tests"])
    require(len(base) + len(dirs) == run["workspace"]["files"] and
            set(run["commands"][1].split()[4:]) <= base.keys(), "incomplete workspace")
    return Artifact(run, task, prompt, base, dirs, inputs, steps)


def check_image(image, load):
    require(image["Id"] == load["image"] and image["Architecture"] == "amd64" and
            image["Os"] == "linux" and image["RootFS"]["Layers"] == load["diff_ids"]
            and not image["Config"].get("Volumes"), "wrong local image")


def is_test(name):
    path = PurePosixPath(name)
    return (bool({"test", "tests", "testing"} & set(path.parts[:-1]))
            or path.name.startswith("test_") or path.name.endswith("_test.py"))


def delta(base, tree, hidden):
    patch = {}
    for name in tree.keys() | base.keys():
        if base.get(name) == tree.get(name):
            continue
        check_name(name)
        key = name.casefold()
        require(not is_test(key) and PurePosixPath(key).name not in
                {"conftest.py", "pytest.ini", "tox.ini", "setup.cfg", "pyproject.toml"} and
                key not in {p.casefold() for p in hidden}, "protected path changed")
        patch[name] = tree.get(name)
    return patch


def targets(args, base):
    require(isinstance(args, list) and len(args) <= 32, "expected public pytest paths")
    for arg in args:
        require(isinstance(arg, str) and not arg.startswith("-") and arg in base and
                is_test(arg) and arg.endswith(".py"), "expected public pytest path")
    return args
