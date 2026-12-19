"""Docker memory accounting for parallel development trials (mt#5445).

A development trial holds two containers whose memory peaks at different times. The task's
development container (agent/development.py) runs the client's checks and is stopped when
the client session ends. Grading runs afterwards in Harbor's task container, which Harbor
caps at the task's `memory_mb`. A trial's demand is therefore the larger of the two limits,
not their sum.

The budget is the Docker VM's memory minus what other running containers use now, minus a
fixed headroom for the VM's own kernel, dockerd and filesystem cache. Running
development containers are counted at their limit because a cold check reaches it.
"""
from dataclasses import dataclass, asdict
import contextlib, fcntl, json, re, subprocess as sp, time

HEADROOM_MB = 1024
LABEL = 'minsky.harbor=development'
_UNITS = {'b': 1, 'kb': 1e3, 'kib': 1024, 'mb': 1e6, 'mib': 1024**2, 'gb': 1e9, 'gib': 1024**3, 'tb': 1e12, 'tib': 1024**4}


class CapacityError(RuntimeError):
    """Docker cannot hold the requested containers. The message names the numbers."""


def _run(args, timeout=60):
    p = sp.run(args, capture_output=True, text=True, timeout=timeout)
    if p.returncode:
        raise CapacityError(f"{' '.join(args[:3])} failed: {(p.stderr or p.stdout).strip()[:300]}")
    return p.stdout


def mib(text):
    """'1.5GiB' -> 1536.0. docker stats prints binary units, docker info bytes."""
    m = re.fullmatch(r'\s*([\d.]+)\s*([A-Za-z]*)\s*', text)
    if not m:
        raise CapacityError(f'Unreadable memory size {text!r}')
    return float(m.group(1)) * _UNITS[(m.group(2) or 'b').lower()] / 1024**2


@dataclass
class Snapshot:
    """Docker memory as observed now, in MiB."""
    total: float
    others: float          # memory in use by running containers that are not development containers
    development: float     # summed limits of running development containers
    containers: int

    @property
    def free(self):
        return self.total - HEADROOM_MB - self.others - self.development


def snapshot(run=None):
    """Read the Docker VM's memory and current container use. Raises CapacityError if Docker cannot answer.

    RUN replaces the docker CLI call in tests."""
    _run_ = run or _run
    total = int(_run_(['docker', 'info', '--format', '{{.MemTotal}}']).strip()) / 1024**2
    dev_ids = set(_run_(['docker', 'ps', '-q', '--no-trunc', '--filter', f'label={LABEL}']).split())
    development = 0.0
    if dev_ids:
        limits = _run_(['docker', 'inspect', '--format', '{{.HostConfig.Memory}}', *sorted(dev_ids)]).split()
        if any(int(x) == 0 for x in limits):
            raise CapacityError('A running development container has no memory limit')
        development = sum(int(x) for x in limits) / 1024**2
    others = 0.0
    rows = _run_(['docker', 'stats', '--no-stream', '--no-trunc', '--format', '{{.ID}}\t{{.MemUsage}}']).splitlines()
    for row in filter(None, rows):
        cid, usage = row.split('\t', 1)
        if cid not in dev_ids:
            others += mib(usage.split('/')[0])
    return Snapshot(total=total, others=others, development=development, containers=len(rows))


def trial_demand(dev_mb, task_mb):
    """Peak memory one development trial needs: its checks and its grading do not overlap."""
    return max(dev_mb, task_mb)


def plan(requested, cap, demand_mb, snap):
    """Concurrency Docker can hold for trials of DEMAND_MB. Returns (effective, report).

    Effective is min(requested, cap, trials that fit); 0 means refuse before any session."""
    budget = snap.total - HEADROOM_MB - snap.others - snap.development
    fit = max(0, int(budget // demand_mb)) if demand_mb > 0 else requested
    effective = min(requested, cap, fit)
    report = dict(docker_total_mib=round(snap.total), headroom_mib=HEADROOM_MB, other_containers_mib=round(snap.others),
                  running_development_mib=round(snap.development), budget_mib=round(budget),
                  trial_demand_mib=demand_mb, trials_that_fit=fit, requested=requested, cap=cap, effective=effective)
    if effective < requested:
        report['reduced_because'] = ('Docker memory' if fit < min(requested, cap) else 'provider cap')
    return effective, report


def refusal(report):
    """Blocker text when not even one trial fits, else None."""
    if report['effective'] >= 1:
        return None
    return (f"Docker memory: one trial needs {report['trial_demand_mib']} MiB but only {report['budget_mib']} MiB is free "
            f"({report['docker_total_mib']} MiB total, {report['headroom_mib']} reserved, "
            f"{report['other_containers_mib']} used by other containers, "
            f"{report['running_development_mib']} held by running development containers)")


def main(argv=None):
    """`python -m agent.capacity TASK REQUESTED [CAP]`: print the memory plan as JSON; exit 1 if no trial fits.

    ./dev-pilot uses this for its own concurrency, the same computation pilot/matrix.py applies per job."""
    import argparse, sys
    from agent import profile as profiles
    ap = argparse.ArgumentParser()
    ap.add_argument('task')
    ap.add_argument('requested', type=int)
    ap.add_argument('cap', type=int, nargs='?', default=4)
    a = ap.parse_args(argv)
    try:
        demand = trial_demand(profiles.task_dev_memory_mb(a.task), profiles.task_memory_mb(a.task))
        _, report = plan(a.requested, a.cap, demand, snapshot())
    except Exception as e:
        print(json.dumps(dict(effective=0, error=str(e)[:300])))
        return 1
    print(json.dumps(report))
    why = refusal(report)
    if why:
        print(why, file=sys.stderr)
        return 1
    return 0


@contextlib.contextmanager
def admitted(need_mb, lockfile, wait_s=900, poll_s=5, observe=snapshot, sleep=time.sleep, clock=time.monotonic):
    """Hold the host lock while NEED_MB fits beside running containers; yield the snapshot that admitted it.

    The caller creates its container inside the block, so the next admission sees it. Waits up to
    WAIT_S for other trials to release memory, then raises CapacityError naming the numbers."""
    lockfile.parent.mkdir(parents=True, exist_ok=True)
    deadline = clock() + wait_s
    with lockfile.open('a') as f:
        while True:
            fcntl.flock(f, fcntl.LOCK_EX)
            snap = observe()
            if snap.free >= need_mb:
                try:
                    yield snap
                finally:
                    fcntl.flock(f, fcntl.LOCK_UN)
                return
            fcntl.flock(f, fcntl.LOCK_UN)
            if clock() >= deadline:
                raise CapacityError(f'Insufficient Docker memory for a {need_mb} MiB development container after '
                                    f'{wait_s}s: ' + json.dumps({**asdict(snap), 'headroom': HEADROOM_MB, 'free': round(snap.free)}))
            sleep(poll_s)


if __name__ == "__main__":
    import sys
    sys.exit(main())
