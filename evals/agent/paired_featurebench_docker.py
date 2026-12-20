"""Offline, mount-free Docker boundary. Caller holds both study locks."""
from hashlib import sha256
from io import BytesIO
import json
import shlex
import shutil
import subprocess
import tarfile
import uuid

from .paired_featurebench_data import check_image, require
from .paired_featurebench_grade import verdict


def docker(*args, timeout=30, data=None):
    result = subprocess.run(["docker", *args], input=data, capture_output=True, timeout=timeout)
    if result.returncode:
        raise RuntimeError(f"Docker {args[0]} failed ({result.returncode})")
    return result.stdout


def admit(artifact):
    load = artifact.run["load"]
    try:
        image, = json.loads(docker("image", "inspect", load["image"]))
    except RuntimeError as exc:
        raise ValueError("required local image unavailable: " + load["image"]) from exc
    check_image(image, load)
    free = docker("run", "--rm", "--pull=never", "--network=none", "--read-only",
                  "--memory=64m", "--pids-limit=16", "--cpus=.2", "alpine:3", "df", "-k", "/")
    require(int(free.splitlines()[-1].split()[3]) * 1024 > 6 * 2**30 and
            shutil.disk_usage(".").free > 50 * 2**30, "insufficient study disk reserve")


def bundle(files):
    stream = BytesIO()
    with tarfile.open(fileobj=stream, mode="w") as tar:
        for name, data in files.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tar.addfile(info, BytesIO(data))
    return stream.getvalue()


def run(artifact, files, script, timeout):
    admit(artifact)
    name = "paired-" + uuid.uuid4().hex
    image = artifact.run["load"]["image"]
    payload = bundle({**files, "run.sh": script.encode()})
    container = docker(
        "create", "-i", "--name", name, "--platform=linux/amd64", "--pull=never",
        "--network=none", "--memory=8g", "--memory-swap=8g", "--cpus=2", "--pids-limit=256",
        "--security-opt=no-new-privileges", "--cap-drop=ALL", "--no-healthcheck",
        "--env=PIP_NO_INDEX=1", "--env=PIP_DISABLE_PIP_VERSION_CHECK=1",
        "--env=PYTHONPATH=", "--workdir=/", "--entrypoint=/bin/bash", image,
        "-ec", "tar -xmf - -C /tmp && bash -eo pipefail /tmp/run.sh </dev/null"
    ).decode().strip()
    try:
        output = docker("start", "-ai", container, timeout=timeout, data=payload)
        state = json.loads(docker("inspect", "--format", "{{json .State}}", container))
        require(state["Status"] == "exited" and state["ExitCode"] == 0 and
                not state["OOMKilled"] and not state["Error"], "container did not finish")
        return output.decode(errors="replace")
    finally:
        docker("rm", "-fv", container)


# Only operator-generated filenames reach tar. In a fresh grader check the pristine
# tree before writing anything, then verify every expected byte and executable bit.
INSTALL = r"""
/opt/miniconda3/bin/python -IS - <<'PY'
import hashlib, json, os, pathlib, shutil, stat
P = pathlib.Path
root = P("/testbed")
base, edits, dirs, public = json.loads(P("/tmp/tree.json").read_bytes())

def verify(path, expected):
    s = path.lstat()
    if (not stat.S_ISREG(s.st_mode) or s.st_nlink != 1 or
        [bool(s.st_mode & 0o111), hashlib.sha256(path.read_bytes()).hexdigest()] != expected):
        raise ValueError("source integrity mismatch")

if public:
    # Discard the original checkout, git objects, caches and masked tests before
    # any candidate code runs. Retain native extensions needed by built projects.
    native = P("/tmp/extensions")
    native.mkdir()
    for ext in root.rglob("*.so"):
        rel = ext.relative_to(root)
        if ext.is_file() and not ext.is_symlink() and not any(x.startswith(".") for x in rel.parts):
            (native / rel).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ext, native / rel)
    # These images keep a second copy under /root/my_repo, including history.
    shutil.rmtree(root)
    shutil.rmtree("/root")
    P("/root").mkdir(mode=0o700)
    shutil.move(native, root)
    for name in dirs:
        (root / name).mkdir(parents=True, exist_ok=True)
else:
    for name, expected in base.items():
        verify(root / name, expected)

for name, edit in edits.items():
    path = root / name
    if path.resolve() != path:
        raise ValueError("unsafe transfer")
    if name not in base and os.path.lexists(path):
        raise ValueError("collision with image-only file")
    if edit is None:
        path.unlink()
        if os.path.lexists(path):
            raise ValueError("incomplete deletion")
        del base[name]
    else:
        index, expected = edit
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(P("/tmp/blob-" + str(index)).read_bytes())
        path.chmod(0o755 if expected[0] else 0o644)
        base[name] = expected
for name, expected in base.items():
    verify(root / name, expected)
PY
cd /testbed
"""


def fingerprint(entry):
    executable, data = entry
    return [executable, sha256(data).hexdigest()]


def transfer(base, patch, dirs=(), public=False):
    index = {name: fingerprint(value) for name, value in base.items()}
    edits = {}
    files = {}
    for i, name in enumerate(sorted(patch)):
        value = patch[name]
        edits[name] = None
        if value is not None:
            files[f"blob-{i}"] = value[1]
            edits[name] = [i, fingerprint(value)]
    files["tree.json"] = json.dumps([index, edits, dirs, public], sort_keys=True).encode()
    return files


def public_check(artifact, tree, paths, execute=run):
    files = transfer({}, tree, artifact.dirs, public=True)
    command = ("python -m pytest -q --tb=short --color=no -- " + shlex.join(paths)
               if paths else "python -m pytest --version")
    script = INSTALL + """
rm -f /tmp/blob-* /tmp/tree.json /tmp/run.sh
test ! -e /root/my_repo && test ! -e /testbed/.git || exit 1
source /opt/miniconda3/bin/activate testbed
set +e
""" + command + """ > /tmp/public.log 2>&1
rc=$?
tail -c 16000 /tmp/public.log
echo
echo PUBLIC_EXIT=$rc
"""
    output = execute(artifact, files, script, 270)
    log, code = output.rstrip().rsplit("\nPUBLIC_EXIT=", 1)
    return int(code), log[-16000:]


def grade(artifact, patch, execute=run):
    files = transfer(artifact.base, patch)
    tests = shlex.join(artifact.run["tests"])
    # Same six pinned RUN instructions as calibration, omitting only the provider wrapper.
    setup = "\n".join("(cd / && " + step + ")" for step in artifact.steps)
    script = f"""
cd /testbed
test "$(git rev-parse HEAD)" = {artifact.task["commit"]}
sha256sum {tests} > /tmp/tests.sha256
git apply --check /tmp/setup_patch.diff
{setup}
for f in {tests}; do test ! -e "$f"; done
{INSTALL}
bash /tmp/test.sh > /tmp/official.log 2>&1
echo '=== OFFICIAL OUTPUT ==='
if test -f /logs/verifier/reason.txt; then
    cat /logs/verifier/reason.txt
else
    sha256sum --status -c /tmp/tests.sha256
    test "$(wc -c < /tmp/official.log)" -le 16777216
    cat /tmp/official.log
fi
echo
echo OFFICIAL_REWARD=$(cat /logs/verifier/reward.txt)
"""
    output = execute(artifact, {**artifact.inputs, **files}, script, 650)
    _, output = output.split("=== OFFICIAL OUTPUT ===\n")
    log, reward = output.rstrip().rsplit("\nOFFICIAL_REWARD=", 1)
    phases = artifact.run["results"]["exact"]["phases"]
    result = verdict(log, int(reward), bool(patch), [phases["f2p"], phases["p2p"]])
    result["evidence"].update(image=artifact.run["load"]["image"], changes=len(patch),
                              transfer_sha256=sha256(files["tree.json"]).hexdigest(),
                              output_sha256=sha256(output.encode()).hexdigest())
    return result
