# Native Minsky cases

Use Python 3.13 on Apple Silicon macOS with sandbox-exec, APFS and Git.
This module reads one authenticated calibration release. It does no fetching,
installation, provider setup or inference. The original runner does not import it.

## Prepare the inputs

Use a full clone containing pin `2554976a31053fea63328bc7093d9d2927d4ebba` and
the original private calibration bundle. The public Git history alone cannot
supply the held tests, incorrect controls, requests, frozen results or toolchain.
Keep the entire bundle outside the checkout and unreachable from both clients.
If it is intact, pass its `manifest.json` directly.

To rebuild a portable input directory without retaining history, run the
following from the clone with `STUDY` exported as the trusted bundle directory
and `DEST` as an unused location on a private volume. Use a Git version with
`archive --mtime` support. The map restores the original tar header timestamps
because archiving a tree object otherwise uses the current time. The script
checks first-parent history and compares every reconstructed file to the
original SHA-256 inventory. It copies the selected private inputs and the frozen
Bun 1.4.2 and dependency cache. The adapter rechecks that cache, including
symlink targets, before use. A new install may differ.

```sh
umask 077
python3.13 - <<'PY'
import hashlib, json, os, shutil, subprocess
from pathlib import Path

source = Path(os.environ["STUDY"]).resolve()
dest = Path(os.environ["DEST"]).resolve()
dest.mkdir(mode=0o700)
index = source / "checksums.sha256"
def sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()
if sha(index) != "70a5d397c57fea3906eda9812ebdf8cdebd63fa1929f5d74f7deaa297d2e4733":
    raise ValueError("wrong study")
shutil.copyfile(index, dest / index.name)
hashes = {name: h for h, name in (s.split("  ", 1) for s in index.read_text().splitlines())}

def copy(name):
    if sha(source / name) != hashes[name]:
        raise ValueError(name)
    (dest / name).parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source / name, dest / name)

def git(*args):
    return subprocess.check_output(["git", "--no-replace-objects", *args], timeout=90)

copy("manifest.json")
manifest = json.loads((dest / "manifest.json").read_bytes())
mtime = {5481:1797788782, 5447:1797788782, 5448:1797788783,
         5425:1797788783, 5413:1797788783, 5347:1797788784}
for row in manifest["cases"]:
    cid, base, head = row["id"], row["base"], row["head"]
    git("merge-base", "--is-ancestor", head, manifest["pin"])
    if git("rev-parse", head + "^1").decode().strip() != base:
        raise ValueError("first parent")
    prefix = f"cases/{cid}/"
    tar = prefix + "input/base.tar"
    for path in [*row["artifacts"], row["result"]["reference"]["file"],
                 prefix + "plan.json", prefix + "extended.json"]:
        if path in hashes and path != tar:
            copy(path)
    for name, data in [
        (tar, git("archive", "--format=tar", f"--mtime=@{mtime[cid]}", base + "^{tree}")),
        (prefix + "base.ls", git("ls-tree", "-r", base)),
        (prefix + "reference.ls", git("ls-tree", "-r", head)),
    ]:
        if hashlib.sha256(data).hexdigest() != hashes[name]:
            raise ValueError(name)
        (dest / name).write_bytes(data)
    print(cid, "verified", base)
subprocess.run(["/bin/cp", "-cR", source / "cache", dest], check=True, timeout=180)
PY
```

## Run the offline calibration

Set `MANIFEST` to the original or rebuilt manifest, and `RUN` to an unused
directory outside the repository and study. From the runner checkout, run

```sh
umask 077
PYTHONPATH=evals python3.13 -B - <<'PY'
import json, os, tempfile
from pathlib import Path
from agent.paired_minsky import open_case

manifest = Path(os.environ["MANIFEST"])
out = Path(os.environ["RUN"])
out.mkdir(mode=0o700)
for row in json.loads(manifest.read_bytes())["cases"]:
    for arm, expected in row["result"].items():
        label = f"{row['id']}-{arm}"
        with tempfile.TemporaryDirectory(dir=out) as root:
            with open_case(manifest=manifest, case_id=str(row["id"]), root=Path(root)) as case:
                if arm != "base":
                    case.control(arm)
                result = case.grade()
            if list(Path(root).iterdir()):
                raise RuntimeError("cleanup failed")
        (out / f"{label}.json").write_text(json.dumps(result, indent=2))
        print(label, result["outcome"], result["passed"], result["required"], flush=True)
        wanted = "solved" if arm == "reference" else "unsolved"
        if (result["outcome"] != wanted or result["passed"] != expected["pass"]
                or result["required"] != expected["total"]
                or result["evidence"]["fails"] != expected["fails"]):
            raise RuntimeError(label)
PY
```

Each control starts from a fresh tree. `partial` selects the calibrated incorrect
diff, including the refined variant when the manifest specifies one. The adapter
verifies the entire patched Git tree before projecting just the permitted source
edits. Generated mirrors, docs and configuration changes stay out of submissions.
The expected totals are 227/267 unchanged, 267/267 reference and 254/267 incorrect.

## Caller contract

Supply an empty private directory per trial. Give the client only `case.workspace`,
`case.prompt` and `case.dev`. The caller must isolate reads and writes, network,
credentials, HOME and processes, supply Bun 1.4.2 on PATH in both arms and
terminate all descendants before grading. Remove all client overlays first.
The mounted tree has no Git history or active agent settings. Editable hook
sources are application inputs. The private build restores the other historical
inputs, including instructions imported during compilation. Both clients get
the same local dependency copy and `./dev` for a smoke test or named public
tests. Before recording the dependency stamp, the adapter points each copy's
`node_modules/.bin/tsgo` directly at its own native arm64 executable. It checks
that executable against the grader's pinned binary and leaves the cache intact. Running client commands requires the client's sandbox.

Call `case.grade()` only for a completed client. The adapter rejects unexpected
file edits and replays changes including deletions onto an independent archive.
It checks the relevant TypeScript projects before installing the held suites.
The private Bun process can read the disposable grading tree including tests,
its own scratch directory, system runtime files and the trusted cache. It has
no network or write access to the repository or cache. This is for offline
model-generated submissions. It cannot prove honesty against code deliberately
falsifying test output inside the Bun process. Keep the evidence private.
It records changed paths and digests, not a recoverable source patch. Capture
any needed submission before leaving the context.

A completed assertion failure or TypeScript diagnostic is unsolved. Infrastructure
errors, rejected paths, abnormal exits or incomplete test inventories are invalid.
Treat exceptions during preparation, client teardown or cleanup as invalid too.
Retry with a new private root after correcting the cause. Never fall back to
running the grader outside the sandbox.
