"""Docker memory accounting for parallel development trials (mt#5445).

A development trial holds two containers whose memory peaks at different times. The task's
development container (agent/development.py) runs the client's checks and is stopped when
the client session ends. Grading runs in Harbor's task container, which Harbor starts with the
trial, caps at the task's `memory_mb`, and keeps until the trial ends. A trial's demand is
therefore the larger of the two limits, not their sum.

Every running container that has a memory limit is charged at that limit for as long as it
runs, whatever it uses now: an idle grader or a development container between checks can grow
to its limit at any moment. The two containers of one trial are paired by the development
container's TRIAL_LABEL, which holds Harbor's compose project name. While both run, the trial
is charged the development limit plus what the task container holds meanwhile (its current use,
and at least TASK_IDLE_MB); after the client stops its development container, the task limit.
So a trial costs max(development + TASK_IDLE_MB, task), never both limits. Containers without a
limit are charged what they use now.

Harbor creates task containers itself, outside this module's admission lock. So one Harbor job
runs per Docker host at a time (launch_lock, taken by pilot/matrix.py and ./dev-pilot), and a
development container that belongs to no trial, such as a preflight's, is admitted only while no
job holds the host. A job therefore shares Docker only with what its own plan already counted.
The budget is the Docker VM's memory minus a fixed headroom for the VM's kernel, dockerd and
filesystem cache, minus all of those charges.
"""
from dataclasses import dataclass, asdict, field
import contextlib, fcntl, json, os, re, subprocess as sp, time

HEADROOM_MB = 1024
# A task container's memory while its client works: git archive and patch application only.
# Charged at least this much, or its current use if higher (see the PR for the measured agent-phase use).
TASK_IDLE_MB = 1024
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
    trials: dict = field(default_factory=dict)  # pairing key -> {'development', 'task', 'task_use'} MiB

    @property
    def free(self):
        return self.total - HEADROOM_MB - self.others - self.reserved

    def extra(self, mb, trial=None):
        """Additional reservation a MB development container adds when it joins TRIAL's task container."""
        held = self.trials.get(trial) if trial else None
        if not held:
            return mb
        after = dict(held, development=held['development'] + mb)
        return charge(after) - charge(held)


def charge(t):
    """One trial's reservation: development plus the task container's concurrent footprint, or the task limit."""
    if not t['development']:
        return t['task']
    idle = max(t.get('task_use', 0.0), TASK_IDLE_MB) if t['task'] else 0.0
    return max(t['development'] + idle, t['task'])


def snapshot(run=None, timeout=60):
    """Read the Docker VM's memory and every running container's charge. Raises CapacityError if Docker cannot answer.

    RUN replaces the docker CLI call in tests."""
    _run_ = run or (lambda args: _run(args, timeout=timeout))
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
            trials.setdefault(trial or cid, dict(development=0.0, task=0.0, task_use=0.0))['development'] += limit
        elif limit:
            t = trials.setdefault(project or cid, dict(development=0.0, task=0.0, task_use=0.0))
            t['task'] += max(limit, usage.get(cid, 0.0))
            t['task_use'] += usage.get(cid, 0.0)
        else:
            others += usage.get(cid, 0.0)
    reserved = sum(charge(t) for t in trials.values())
    return Snapshot(total=total, others=others, reserved=reserved, containers=len(ids), trials=trials)


def trial_demand(dev_mb, task_mb):
    """Peak memory one development trial needs: its checks and its grading do not overlap."""
    return charge(dict(development=dev_mb, task=task_mb))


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


def _try_lock(f, mode=fcntl.LOCK_EX):
    try:
        fcntl.flock(f, mode | fcntl.LOCK_NB)
        return True
    except BlockingIOError:
        return False


def launch_lock_path():
    from agent.profile import DEV
    return DEV/'local/launch.lock'  # pilot/dev/local/ is not committed


@contextlib.contextmanager
def launch_lock(path=None, admission=None):
    """Hold this Docker host for one Harbor job; raise CapacityError at once if another job holds it.

    Taken under the admission lock, so a development container being admitted when the job starts is
    already visible to the job's plan."""
    path = path or launch_lock_path()
    admission = admission or path.with_name('capacity.lock')
    path.parent.mkdir(parents=True, exist_ok=True)
    with admission.open('a') as a, path.open('a+') as f:
        fcntl.flock(a, fcntl.LOCK_EX)
        try:
            if not _try_lock(f):
                f.seek(0)
                raise CapacityError(f'Another Harbor job holds this Docker host ({f.read().strip() or "unknown holder"}); '
                                    'it would share the same memory budget')
            f.seek(0); f.truncate(); f.write(f'pid {os.getpid()}'); f.flush()
        finally:
            fcntl.flock(a, fcntl.LOCK_UN)
        try:
            yield
        finally:
            fcntl.flock(f, fcntl.LOCK_UN)


def job_running(path=None):
    """True while a Harbor job holds the launch lock."""
    path = path or launch_lock_path()
    if not path.exists():
        return False
    with path.open('a') as f:
        if _try_lock(f, fcntl.LOCK_SH):
            fcntl.flock(f, fcntl.LOCK_UN)
            return False
        return True


@contextlib.contextmanager
def admitted(need_mb, lockfile, wait_s=900, poll_s=5, observe=snapshot, sleep=time.sleep, clock=time.monotonic,
             trial=None, busy=job_running):
    """Hold the host lock while a NEED_MB development container fits beside running containers; yield the admitting snapshot.

    TRIAL names the Harbor compose project the container belongs to; it then needs only what it adds above
    that trial's task container. A container that belongs to no trial also waits while a Harbor job holds
    the host (BUSY), because that job planned the memory without it. The caller creates its container inside
    the block, so the next admission sees it, and must bound that creation. Admission is granted only before
    the WAIT_S deadline, which covers waiting for the lock, Docker reads and memory; past it this raises
    CapacityError naming the numbers, without creating anything."""
    lockfile.parent.mkdir(parents=True, exist_ok=True)
    deadline = clock() + wait_s
    last = 'the host admission lock was held by another process'
    attempts = 0
    with lockfile.open('a') as f:
        while True:
            if attempts and clock() > deadline:  # WAIT_S=0 still makes exactly one attempt
                raise CapacityError(f'Insufficient Docker memory for a {need_mb} MiB development container after {wait_s}s: {last}')
            attempts += 1
            if _try_lock(f):
                granted = False
                try:
                    snap = None
                    if trial is None and busy():
                        last = 'a Harbor job holds this Docker host and planned its memory without this container'
                    else:
                        try:
                            snap = observe(timeout=max(1, deadline - clock()))
                        except (CapacityError, sp.SubprocessError) as e:  # e.g. a container exited mid-read
                            last = f'Docker memory could not be read: {str(e)[:200]}'
                    if snap is not None:
                        need = snap.extra(need_mb, trial)
                        last = json.dumps({**{k: v for k, v in asdict(snap).items() if k != 'trials'},
                                           'headroom': HEADROOM_MB, 'free': round(snap.free), 'needed': round(need)})
                        # Never grant after the deadline, e.g. when the lock was free only late or a read ran long.
                        granted = snap.free >= need and (wait_s == 0 or clock() <= deadline)
                    if granted:
                        yield snap
                        return
                finally:
                    fcntl.flock(f, fcntl.LOCK_UN)
            if clock() > deadline:
                continue  # raises above
            sleep(max(0.0, min(poll_s, deadline - clock())))


def hold(argv):
    """`python -m agent.capacity hold -- CMD...`: run CMD holding this Docker host's launch lock (./dev-pilot)."""
    import sys
    try:
        with launch_lock():
            return sp.run(argv, env={**os.environ, 'HARBOR_LAUNCH_LOCKED': '1'}).returncode
    except CapacityError as e:
        print(e, file=sys.stderr)
        return 1


if __name__ == "__main__":
    import sys
    if sys.argv[1:2] == ['hold']:
        sys.exit(hold(sys.argv[3:] if sys.argv[2:3] == ['--'] else sys.argv[2:]))
    sys.exit(main())
