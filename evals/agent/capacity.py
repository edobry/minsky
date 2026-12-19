"""Docker memory accounting for parallel development trials (mt#5445).

A development trial holds two containers whose memory peaks at different times. The task's
development container (agent/development.py) runs the client's checks and is stopped when
the client session ends. Grading runs in Harbor's task container, which Harbor starts with the
trial, caps at the task's `memory_mb`, and keeps until the trial ends. A trial's demand is
therefore the larger of the two limits, not their sum.

Every running container that has a memory limit is charged at that limit for as long as it
runs, whatever it uses now: an idle grader or a development container between checks can grow
to its limit at any moment. The two containers of one trial are paired by the development
container's TRIAL_LABEL, which holds Harbor's compose project name, so the trial is charged
max(development, task), not both. Containers without a limit are charged what they use now.
The budget is the Docker VM's memory minus a fixed headroom for the VM's kernel, dockerd and
filesystem cache, minus all of those charges.
"""
from dataclasses import dataclass, asdict, field
import contextlib, fcntl, json, re, subprocess as sp, time

HEADROOM_MB = 1024
LABEL = 'minsky.harbor=development'
TRIAL_LABEL = 'minsky.trial'
_UNITS = {'b': 1, 'kb': 1e3, 'kib': 1024, 'mb': 1e6, 'mib': 1024**2, 'gb': 1e9, 'gib': 1024**3, 'tb': 1e12, 'tib': 1024**4}
_INSPECT = ('{{.Id}}\t{{.HostConfig.Memory}}\t{{index .Config.Labels "minsky.harbor"}}\t'
            '{{index .Config.Labels "%s"}}\t{{index .Config.Labels "com.docker.compose.project"}}' % TRIAL_LABEL)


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


def trial_name(project):
    """Harbor's compose project name for a trial session id (harbor/environments/docker/docker.py)."""
    from harbor.environments.docker.docker import _sanitize_docker_compose_project_name
    return _sanitize_docker_compose_project_name(project)


@dataclass
class Snapshot:
    """Docker memory as observed now, in MiB."""
    total: float
    others: float          # current use of running containers that have no memory limit
    reserved: float        # limits of running memory-limited containers, one trial's pair counted once
    containers: int
    trials: dict = field(default_factory=dict)  # pairing key -> {'development': MiB, 'task': MiB}

    @property
    def free(self):
        return self.total - HEADROOM_MB - self.others - self.reserved

    def extra(self, mb, trial=None):
        """Additional reservation a MB development container adds when it joins TRIAL's task container."""
        held = self.trials.get(trial) if trial else None
        if not held:
            return mb
        return max(held['development'] + mb, held['task']) - max(held['development'], held['task'])


def snapshot(run=None):
    """Read the Docker VM's memory and every running container's charge. Raises CapacityError if Docker cannot answer.

    RUN replaces the docker CLI call in tests."""
    _run_ = run or _run
    total = int(_run_(['docker', 'info', '--format', '{{.MemTotal}}']).strip()) / 1024**2
    ids = _run_(['docker', 'ps', '-q', '--no-trunc']).split()
    if not ids:
        return Snapshot(total=total, others=0.0, reserved=0.0, containers=0)
    usage = {}
    for row in filter(None, _run_(['docker', 'stats', '--no-stream', '--no-trunc', '--format', '{{.ID}}\t{{.MemUsage}}']).splitlines()):
        cid, use = row.split('\t', 1)
        usage[cid] = mib(use.split('/')[0])
    trials, others = {}, 0.0
    for row in filter(None, _run_(['docker', 'inspect', '--format', _INSPECT, *sorted(ids)]).splitlines()):
        cid, limit, role, trial, project = (row.split('\t') + [''] * 5)[:5]
        cid = cid.strip()
        limit = int(limit) / 1024**2
        if role == 'development':
            if not limit:
                raise CapacityError(f'Running development container {cid[:12]} has no memory limit')
            trials.setdefault(trial or cid, dict(development=0.0, task=0.0))['development'] += limit
        elif limit:
            trials.setdefault(project or cid, dict(development=0.0, task=0.0))['task'] += max(limit, usage.get(cid, 0.0))
        else:
            others += usage.get(cid, 0.0)
    reserved = sum(max(t['development'], t['task']) for t in trials.values())
    return Snapshot(total=total, others=others, reserved=reserved, containers=len(ids), trials=trials)


def trial_demand(dev_mb, task_mb):
    """Peak memory one development trial needs: its checks and its grading do not overlap."""
    return max(dev_mb, task_mb)


def plan(requested, cap, demand_mb, snap):
    """Concurrency Docker can hold for trials of DEMAND_MB. Returns (effective, report).

    Effective is min(requested, cap, trials that fit); 0 means refuse before any session."""
    budget = snap.free
    fit = max(0, int(budget // demand_mb)) if demand_mb > 0 else requested
    effective = min(requested, cap, fit)
    report = dict(docker_total_mib=round(snap.total), headroom_mib=HEADROOM_MB, other_containers_mib=round(snap.others),
                  reserved_mib=round(snap.reserved), budget_mib=round(budget),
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
            f"{report['reserved_mib']} reserved by running memory-limited containers)")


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
def admitted(need_mb, lockfile, wait_s=900, poll_s=5, observe=snapshot, sleep=time.sleep, clock=time.monotonic, trial=None):
    """Hold the host lock while a NEED_MB development container fits beside running containers; yield the admitting snapshot.

    TRIAL names the Harbor compose project the container belongs to; it then needs only what it adds above
    that trial's task container. The caller creates its container inside the block, so the next admission
    sees it, and must bound that creation. The WAIT_S deadline covers waiting for the lock as well as for
    memory; past it this raises CapacityError naming the numbers, without creating anything."""
    lockfile.parent.mkdir(parents=True, exist_ok=True)
    deadline = clock() + wait_s
    last = 'the host admission lock was held by another process'
    with lockfile.open('a') as f:
        while True:
            try:
                fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
                locked = True
            except BlockingIOError:
                locked = False
            if locked:
                try:
                    snap = observe()
                except CapacityError as e:  # e.g. a container exited between docker ps and docker inspect
                    snap, last = None, f'Docker memory could not be read: {e}'
                if snap is not None:
                    need = snap.extra(need_mb, trial)
                    if snap.free >= need:
                        try:
                            yield snap
                        finally:
                            fcntl.flock(f, fcntl.LOCK_UN)
                        return
                    last = json.dumps({**{k: v for k, v in asdict(snap).items() if k != 'trials'},
                                       'headroom': HEADROOM_MB, 'free': round(snap.free), 'needed': round(need)})
                fcntl.flock(f, fcntl.LOCK_UN)
            if clock() >= deadline:
                raise CapacityError(f'Insufficient Docker memory for a {need_mb} MiB development container after {wait_s}s: {last}')
            sleep(min(poll_s, max(0.05, deadline - clock())))


if __name__ == "__main__":
    import sys
    sys.exit(main())
