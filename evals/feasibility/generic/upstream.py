"""Pinned upstream Harbor tasks from a second benchmark, fetched at run time and never committed (mt#5494).

    uv run --locked --offline python -m feasibility.generic.upstream [--check]

The pin names a public archive of one exact commit, its sha256, and the task's path inside it. `fetch` downloads
the archive with no credentials, refuses it if the digest differs, and extracts only that task into the run-state
directory (outside git). `--check` then loads it with Harbor's own task loader and prints what the runner will
see: image, declared workdir and network modes.

These are UPSTREAM tasks, kept apart from fixtures/ (which holds controlled fixtures this study wrote).
Origin of the pin: Harbor's public legacy registry (laude-institute/harbor registry.json), dataset
terminal-bench-sample@2.0, which pins every task to the commit below.
"""
from __future__ import annotations
import argparse, hashlib, io, json, tarfile, time, urllib.request
from pathlib import Path

RUNS = Path.home()/'.local/share/minsky-eval-runs'
STORE = RUNS/'mt5494-upstream'

PINS = {
    'tb2-regex-log': dict(
        benchmark='terminal-bench-sample@2.0',
        repo='laude-institute/terminal-bench-2-0-sample',
        commit='7e917f35c281188532772312d4ad91ca9274febc',
        archive_sha256='ad0f9f5fde5efd7c2e2b63ae4c64d867783a4e5557e0d7b4a5876234694e2b13',
        path='sample/regex-log',
    ),
}


def task_dir(key: str, store: Path | None = None) -> Path:
    p = PINS[key]
    return (store or STORE)/f"{p['benchmark']}@{p['commit'][:8]}"/Path(p['path']).name


def fetch(key: str, store: Path | None = None) -> Path:
    """Return the task directory, downloading and verifying the pinned archive if it is not already extracted.
    A fresh fetch records its benchmark-setup cost in `.fetch.json` beside the task (wall time, archive size)."""
    p, dest = PINS[key], task_dir(key, store)
    if (dest/'task.toml').exists():
        return dest
    t0 = time.monotonic()
    url = f"https://codeload.github.com/{p['repo']}/tar.gz/{p['commit']}"
    with urllib.request.urlopen(url, timeout=120) as r:
        data = r.read()
    digest = hashlib.sha256(data).hexdigest()
    if digest != p['archive_sha256']:
        raise RuntimeError(f'{key}: archive sha256 {digest} does not match the pin')
    prefix = f"{p['repo'].split('/')[1]}-{p['commit']}/{p['path']}/"
    dest.mkdir(parents=True, exist_ok=True)
    with tarfile.open(fileobj=io.BytesIO(data), mode='r:gz') as tar:
        members = [m for m in tar.getmembers() if m.name.startswith(prefix) and (m.isfile() or m.isdir())]
        for m in members:
            m.name = m.name[len(prefix):]
        tar.extractall(dest, members=[m for m in members if m.name], filter='data')
    (dest/'.fetch.json').write_text(json.dumps(dict(fetch_s=round(time.monotonic()-t0, 2), archive_bytes=len(data),
                                                    sha256_ok=True, extracted_files=sum(m.isfile() for m in members))))
    return dest


def loader_check(path: Path) -> dict:
    from harbor.models.task.task import Task
    c = Task(path).config
    return dict(loads=True, docker_image=c.environment.docker_image,
                declared_workdir=getattr(c.environment, 'workdir', None),
                agent_network=str(getattr(c.agent, 'network_mode', None)),
                verifier_network=str(getattr(c.verifier, 'network_mode', None)))


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument('--check', action='store_true')
    ap.add_argument('--store', type=Path, help='fetch into this directory instead of the shared store (timing runs)')
    a = ap.parse_args(argv)
    for key in PINS:
        d = fetch(key, a.store)
        cost = json.loads((d/'.fetch.json').read_text()) if (d/'.fetch.json').exists() else None
        print(json.dumps(dict(key=key, fetch=cost, **(loader_check(d) if a.check else {})), default=str))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
