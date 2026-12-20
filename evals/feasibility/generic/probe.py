"""mt#5494 probe: one frozen, profile-free runner over several Harbor tasks.

Run from evals/:
    uv run --locked --offline python -m feasibility.generic.probe --out DIR [--task KEY ...] [--extra-task PATH]
    uv run --locked --offline python -m feasibility.generic.probe --summarize DIR [--summarize DIR ...] --summary feasibility/generic/summary.json

For every task the runner does the SAME three Harbor jobs, with no per-task input other than the task directory:

1. controls  Harbor's built-in `nop` and `oracle` agents, original verifier.            nop must be 0, oracle 1.
2. agent     GenericAgent with route=oracle, claude, codex. Verification disabled.     Extract + reversible check.
3. grade     ReplayAgent in a FRESH environment for each extracted patch, plus a corrupted copy of the oracle patch,
             original verifier.  oracle-extract must be 1; claude/codex (a scripted, non-solving probe edit) must not
             exceed nop; the corrupt patch must not apply and must not score.

Any false pass fails the probe. Docker work is serialized under ~/.local/share/minsky-eval-runs/architecture-probes.lock
one task at a time (the lock is released between tasks), and one capacity reservation (agent/capacity.py) per job. Images are used from the local cache; a missing image is
pulled only under hard51-tools.lock, which is always taken after architecture-probes.lock.
"""
from __future__ import annotations
import argparse, contextlib, fcntl, json, os, shutil, subprocess as sp, sys, time, tomllib
from pathlib import Path
from agent import capacity
from feasibility.generic import clis, upstream

EVALS = Path(__file__).resolve().parents[2]
HERE = Path(__file__).resolve().parent
RUNS = Path.home()/'.local/share/minsky-eval-runs'
PROBE_LOCK, TOOLS_LOCK = RUNS/'architecture-probes.lock', RUNS/'hard51-tools.lock'
MIN_FREE_GIB = 40
SUITE = EVALS/'suite/v2/tasks'
MT5461 = RUNS/'mt5461/suite/v2/tasks'

# The only per-task input: a path and a role label for the report. Roles are reporting metadata, not behaviour.
def tasks(suite: Path = SUITE, mt5461: Path = MT5461) -> dict:
    return {k: (Path(str(p).replace(str(SUITE), str(suite)).replace(str(MT5461), str(mt5461))), r)
            for k, (p, r) in TASKS.items()}


TASKS = {
    'nodebb-8168c6c4': (SUITE/'instance_NodeBB__NodeBB-8168c6c40707478f71b8af60300830fe554c778c-vf2cf3cbd463b7ad942381f1c6d077626485a1e9e', 'development'),
    'element-1077729a': (SUITE/'instance_element-hq__element-web-1077729a19c0ce902e713cf6fab42c91fb7907f1-vnan', 'held-out'),
    'ansible-d33bedc4': (MT5461/'instance_ansible__ansible-d33bedc48fdd933b5abd65a77c081876298e2f07-v0f01c69f1e2528b935359cfe578530722bca2c59', 'held-out'),
    'webclients-715dbd4e': (SUITE/'instance_protonmail__webclients-715dbd4e6999499cd2a576a532d8214f75189116', 'unseen-repo'),
    'no-git-fixture': (HERE/'fixtures/no-git-task', 'toolchain-less-fixture'),
}
ROUTES = ('oracle', 'claude', 'codex')


# ---------------------------------------------------------------------------------------------- locks and budget
@contextlib.contextmanager
def flock(path: Path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('a') as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(f, fcntl.LOCK_UN)


def task_config(path: Path) -> dict:
    return tomllib.loads((path/'task.toml').read_text())


def image_of(path: Path) -> str | None:
    return task_config(path).get('environment', {}).get('docker_image')


def image_cached(image: str) -> bool:
    return sp.run(['docker', 'image', 'inspect', image], capture_output=True, timeout=60).returncode == 0


def agent_network(path: Path) -> str:
    """The agent phase's effective network mode: [agent] override, else the [environment] baseline, else Harbor's
    default (public)."""
    c = task_config(path)
    return c.get('agent', {}).get('network_mode') or c.get('environment', {}).get('network_mode') or 'public'


def ensure_image(path: Path, log: dict) -> None:
    """Prebuilt images: use the cache, else pull under TOOLS_LOCK. A Dockerfile task is marked needs_build; the
    caller then holds TOOLS_LOCK for every job of that task, since any Harbor job may build it."""
    image = image_of(path)
    if not image:
        log['image'] = dict(kind='dockerfile-build', cached=None, needs_build=True)
        return
    if image_cached(image):
        log['image'] = dict(kind='prebuilt', cached=True)
        return
    with flock(TOOLS_LOCK):  # taken inside PROBE_LOCK, never the reverse
        t0 = time.monotonic()
        r = sp.run(['docker', 'pull', image], capture_output=True, text=True, timeout=3600)
        log['image'] = dict(kind='prebuilt', cached=False, pulled=r.returncode == 0,
                            pull_s=round(time.monotonic()-t0, 1), detail=r.stderr[-300:])


# ---------------------------------------------------------------------------------------------- harbor jobs
# Opt-in, run-wide, and reported as per-repository SETUP when used: never chosen by the runner per task.
SETUP: dict = dict(extra_compose=[], compose_root=None)


def write_job(out: Path, name: str, task: Path, agents: list, verify: bool) -> Path:
    environment = dict(type='docker')
    if SETUP['extra_compose']:
        environment['extra_docker_compose'] = [str(p) for p in SETUP['extra_compose']]
    cfg = dict(schema_version=2, n_samples=1, n_concurrent_trials=1, jobs_dir=str(out/'jobs'), quiet=True,
               agents=agents, environment=environment, tasks=[dict(path=str(task))],
               verifier=dict(disable=not verify))
    path = out/'configs'/f'{name}.json'
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(cfg, indent=1))
    return path


def run_job(out: Path, name: str, cfg: Path, memory_mb: int, slots: dict) -> dict:
    env = dict(PATH=os.environ['PATH'], HOME=os.environ['HOME'], PYTHONPATH=str(EVALS), DO_NOT_TRACK='1',
               HARBOR_DISABLE_TELEMETRY='1', UV_NO_PROGRESS='1', NO_COLOR='1',
               MINSKY_EVALS_ROOT=str(SETUP['compose_root'] or EVALS))
    t0 = time.monotonic()
    with capacity.reserve(capacity.fixed(memory_mb + 512, slots), kind='probe', label=f'mt5494-{name}',
                          job_dir=out/'jobs'/name, wait_s=1800) as res:
        with (out/f'{name}.log').open('w') as log:
            r = sp.run(['uv', 'run', '--locked', '--offline', 'harbor', 'run', '-c', str(cfg), '--job-name', name],
                       cwd=EVALS, env=env, stdout=log, stderr=sp.STDOUT, pass_fds=capacity.inherited_fds(res),
                       timeout=4*3600)
    return dict(job=name, exit_code=r.returncode, wall_s=round(time.monotonic()-t0, 1), reservation=res.id)


def trials(out: Path, job: str) -> list[dict]:
    rows = []
    for d in sorted((out/'jobs'/job).glob('*/')):
        res = d/'result.json'
        if not res.exists():
            continue
        r = json.loads(res.read_text())
        cfg = json.loads((d/'config.json').read_text())
        agent = cfg.get('agent') or {}
        exc = r.get('exception_info') or {}
        rewards = (r.get('verifier_result') or {}).get('rewards') or {}
        rows.append(dict(dir=d, agent=agent.get('name') or agent.get('import_path'), kwargs=agent.get('kwargs') or {},
                         reward=rewards.get('reward'), exception=exc.get('exception_type'),
                         exception_msg=(exc.get('exception_message') or '')[:300]))
    return rows


MISSING = 'MT5494_CORRUPT_DOES_NOT_EXIST.txt'


def corrupt(src: Path, dst: Path) -> None:
    """A deliberately broken patch that cannot apply whatever the reference patch's shape: every context and removed
    line is altered, AND a hunk MODIFYING a file that does not exist is appended. `git apply` is all-or-nothing, so
    the missing-file hunk alone makes the whole patch refuse, even when the reference only creates new files."""
    lines = []
    for line in src.read_text(errors='replace').splitlines(keepends=True):
        if line[:1] in (' ', '-') and not line.startswith('---'):
            line = line[0] + 'MT5494-CORRUPT ' + line[1:]
        lines.append(line)
    if lines and not lines[-1].endswith('\n'):
        lines[-1] += '\n'
    lines += [f'diff --git a/{MISSING} b/{MISSING}\n', f'--- a/{MISSING}\n', f'+++ b/{MISSING}\n',
              '@@ -1 +1 @@\n', '-absent\n', '+corrupt\n']
    dst.write_text(''.join(lines))


def run_task(key: str, path: Path, role: str, out: Path) -> dict:
    tdir = out/key
    tdir.mkdir(parents=True, exist_ok=True)
    rec: dict = dict(key=key, role=role, task=path.name)
    if not (path/'task.toml').exists():
        rec['blocked'] = f'task directory missing: {path}'
        return rec
    mem = int(task_config(path).get('environment', {}).get('memory_mb') or 4096)
    ensure_image(path, rec)
    if rec['image'].get('cached') is False and not rec['image'].get('pulled'):
        rec['blocked'] = 'image unavailable'
        return rec
    rec['agent_network'] = agent_network(path)
    with flock(TOOLS_LOCK) if rec['image'].get('needs_build') else contextlib.nullcontext():
        return _jobs(key, path, tdir, mem, rec)


def _jobs(key: str, path: Path, tdir: Path, mem: int, rec: dict) -> dict:
    gen = 'feasibility.generic.agents:GenericAgent'
    rec['controls'] = run_job(tdir, f'{key}-controls', write_job(tdir, f'{key}-controls', path,
                                                              [dict(name='nop'), dict(name='oracle')], True), mem, {})
    if rec['agent_network'] != 'no-network':  # probes must not have egress; the task decides, the runner enforces
        rec['agent_blocked'] = (f"the task's agent phase allows network ({rec['agent_network']}); "
                                'the probe runs agents only under no-network')
        return rec
    agents = [dict(import_path=gen, kwargs=dict(route=r, **({'task_dir': str(path)} if r == 'oracle' else {})))
              for r in ROUTES]
    rec['agent'] = run_job(tdir, f'{key}-agent', write_job(tdir, f'{key}-agent', path, agents, False), mem,
                           dict(claude=1, codex=1))
    patches = {}
    pdir = tdir/'patches'
    pdir.mkdir(exist_ok=True)
    for t in trials(tdir, f'{key}-agent'):
        route = t['kwargs'].get('route')
        src = t['dir']/'agent'/'submission.patch'
        if src.exists():
            patches[route] = pdir/f'{route}.patch'
            shutil.copyfile(src, patches[route])
    if 'oracle' in patches and patches['oracle'].stat().st_size:
        corrupt(patches['oracle'], pdir/'corrupt.patch')
        patches['corrupt'] = pdir/'corrupt.patch'
    if patches:
        replays = [dict(import_path='feasibility.generic.agents:ReplayAgent', kwargs=dict(patch=str(p)))
                   for p in patches.values()]
        rec['grade'] = run_job(tdir, f'{key}-grade', write_job(tdir, f'{key}-grade', path, replays, True), mem, {})
    return rec


def leftovers(out: Path) -> dict:
    """Containers still present from THIS run: Harbor names them after the trial directory (lower-cased), so match
    every trial of every job under OUT. A failed listing is reported as an error, never as an empty list."""
    trials_ = sorted({d.name.lower() for d in out.glob('*/jobs/*/*/') if d.is_dir()})
    try:
        r = sp.run(['docker', 'ps', '-a', '--format', '{{.Names}}'], capture_output=True, text=True, timeout=60)
    except (OSError, sp.TimeoutExpired) as e:
        return dict(method='trial-names', checked=False, error=f'{type(e).__name__}: {e}', trials=len(trials_))
    if r.returncode:
        return dict(method='trial-names', checked=False, error=(r.stderr or '')[-300:], trials=len(trials_))
    names = r.stdout.split()
    return dict(method='trial-names', checked=True, trials=len(trials_), left=[n for n in names if any(n.startswith(t) for t in trials_)])


def versions() -> dict:
    def run(*a):
        try:
            return sp.run(a, capture_output=True, text=True, timeout=60).stdout.strip()
        except (OSError, sp.TimeoutExpired):
            return 'unavailable'
    return dict(claude=clis.version(clis.CLAUDE), codex=clis.version(clis.CODEX),
                harbor=run('uv', 'run', '--locked', '--offline', 'python', '-c',
                           'import importlib.metadata as m; print(m.version("harbor"))'),
                docker=run('docker', 'version', '--format', '{{.Server.Version}}'), python=sys.version.split()[0])


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', type=Path, default=RUNS/f'mt5494-{time.strftime("%Y%m%dT%H%M%S")}')
    ap.add_argument('--task', action='append', choices=sorted(TASKS))  # with --upstream only, no suite tasks run
    ap.add_argument('--extra-task', action='append', default=[], type=Path,
                    help='any other Harbor task directory, labelled second-benchmark')
    ap.add_argument('--upstream', action='append', default=[], choices=sorted(upstream.PINS),
                    help='a pinned upstream task from a second benchmark (feasibility/generic/upstream.py)')
    ap.add_argument('--suite', type=Path, default=SUITE, help='SWE-bench Pro v2 tasks directory (read-only)')
    ap.add_argument('--mt5461', type=Path, default=MT5461, help='tasks directory holding the Ansible task')
    ap.add_argument('--extra-compose', type=Path, action='append', default=[],
                    help='SETUP: an extra docker compose file for every job of this run (counted as per-repo setup)')
    ap.add_argument('--compose-root', type=Path, help='SETUP: MINSKY_EVALS_ROOT for compose files that anchor on it')
    ap.add_argument('--summarize', type=Path, action='append', default=[],
                    help='run directory to fold into the committed summary (repeatable)')
    ap.add_argument('--summary', type=Path, default=HERE/'summary.json')
    a = ap.parse_args(argv)
    if a.summarize:
        from feasibility.generic.summary import summarize_runs, false_passes
        summ = summarize_runs(a.summarize)
        a.summary.write_text(json.dumps(summ, indent=1) + '\n')
        return exit_status(summ)
    out = a.out.resolve()
    out.mkdir(parents=True, exist_ok=True)
    free = shutil.disk_usage('/').free/2**30
    if free < MIN_FREE_GIB:
        raise SystemExit(f'only {free:.1f} GiB free; this probe keeps at least {MIN_FREE_GIB} GiB')
    known = tasks(a.suite.resolve(), a.mt5461.resolve())
    chosen = [(k, *known[k]) for k in (a.task or ([] if a.upstream else known))]
    for key in a.upstream:  # second benchmark: pinned public task, fetched and digest-checked, never committed
        chosen.append((key, upstream.fetch(key), 'second-benchmark'))
    chosen += [(p.name[:40], p.resolve(), 'second-benchmark') for p in a.extra_task]
    SETUP.update(extra_compose=[p.resolve() for p in a.extra_compose],
                 compose_root=a.compose_root.resolve() if a.compose_root else None)
    report: dict = dict(date=time.strftime('%Y-%m-%d'), versions=versions(), tasks=[],
                        setup=dict(extra_compose=[p.name for p in SETUP['extra_compose']],
                                   compose_root_overridden=bool(SETUP['compose_root'])))
    t0 = time.monotonic()
    for key, path, role in chosen:
        # One task per lock hold: architecture-probes.lock is released between tasks so other studies interleave.
        t_wait = time.monotonic()
        with flock(PROBE_LOCK):
            waited = round(time.monotonic()-t_wait, 1)
            rec = run_task(key, path, role, out)
        rec['lock_wait_s'] = waited
        report['tasks'].append(rec)
        (out/'report.json').write_text(json.dumps(report, indent=1, default=str))
    report['wall_s'] = round(time.monotonic()-t0, 1)
    report['cleanup'] = leftovers(out)
    (out/'report.json').write_text(json.dumps(report, indent=1, default=str))
    print(out/'report.json')
    from feasibility.generic.summary import summarize_runs
    return exit_status(summarize_runs([out]))


def exit_status(summary: dict) -> int:
    """The one exit policy for a run and for --summarize (the report or summary is always written first):
    2 when any false pass is present, else 3 when any run's cleanup is unverified or left a container, else 0."""
    from feasibility.generic.summary import false_passes
    fp = false_passes(summary)
    if fp:
        print(f'FALSE PASS: {fp}', file=sys.stderr)
        return 2
    bad = [r.get('run') for r in summary.get('runs', [])
           if not (r.get('cleanup') or {}).get('checked') or (r.get('cleanup') or {}).get('left')]
    if bad:
        print(f'cleanup not verified or containers left: {bad}', file=sys.stderr)
        return 3
    return 0


if __name__ == '__main__':
    sys.exit(main())
