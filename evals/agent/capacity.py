"""Docker memory accounting for parallel development trials (mt#5445).

A development trial holds two containers whose memory peaks at different times. The task's
development container (agent/development.py) runs the client's checks and is stopped when
the client session ends. Grading runs in Harbor's task container, which Harbor starts with the
trial, caps at the task's `memory_mb`, and keeps until the trial ends. A trial's demand is
therefore the larger of the two limits, not their sum.

Every running container that has a memory limit is charged at that limit for as long as it
runs, whatever it uses now: an idle grader or a development container between checks can grow
to its limit at any moment. The two containers of one trial are paired by the development
container's TRIAL_LABEL, which holds Harbor's compose project name. A memory-limited container is
charged its limit, which the kernel enforces: while both containers run, the trial is charged both.
Both limits at their task values would double a trial's cost, so the adapter lowers the task
container's limit to TASK_CEILING_MB (task_ceiling) for exactly the span its client may run a
development container. The original limit is recorded first (ceiling_dir), and a ceilinged
container is charged max(development + ceiling, original limit): its later restore never exceeds
what was reserved. A trial therefore costs max(development + TASK_CEILING_MB, task). Before the
limit is restored, the client is reaped and its development container removed and verified gone;
if that cannot be verified, the limit stays lowered and the trial is failed ungraded. If the ceiling
is not applied, both full limits are charged, and admission waits or refuses rather than overcommit.

Containers without a limit are charged what they use now, a sample, not a bound: HEADROOM_MB
absorbs their growth. A snapshot missing any running container's sample is refused, not zeroed.

Harbor creates task containers itself, outside this module's admission lock. So one Harbor job
runs per Docker daemon at a time (launch_lock, taken by pilot/matrix.py and ./dev-pilot), and a
development container that belongs to no trial, such as a preflight's, is admitted only while no
job holds the host. A job therefore shares Docker only with what its own plan already counted.
The budget is the Docker VM's memory minus a fixed headroom for the VM's kernel, dockerd and
filesystem cache, minus all of those charges.
"""
from dataclasses import dataclass, asdict, field
import contextlib, fcntl, json, os, re, subprocess as sp, time

HEADROOM_MB = 1024
# The task container's limit while its client works. Nothing runs in it then: the adapter's git archive
# finishes before, and patch application and grading start after, the limit is restored.
TASK_CEILING_MB = 1024
LABEL = 'minsky.harbor=development'
TRIAL_LABEL = 'minsky.trial'
_UNITS = {'b': 1, 'kb': 1e3, 'kib': 1024, 'mb': 1e6, 'mib': 1024**2, 'gb': 1e9, 'gib': 1024**3, 'tb': 1e12, 'tib': 1024**4}
_INSPECT = ('{{.Id}}\t{{.HostConfig.Memory}}\t{{index .Config.Labels "minsky.harbor"}}\t'
            '{{index .Config.Labels "%s"}}\t{{index .Config.Labels "com.docker.compose.project"}}' % TRIAL_LABEL)


class CapacityError(RuntimeError):
    """Docker cannot hold the requested containers. The message names the numbers."""


class MemoryLimitExceededError(CapacityError):
    """A trial's development container outlived its client, so its task container keeps the ceiling.

    Named for Harbor's error policy (harbor/models/trial/error_policy.py), which does not grade a trial that
    raises it: grading under the ceiling could be killed or slowed and would score the wrong thing."""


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
    trials: dict = field(default_factory=dict)  # pairing key -> {'development', 'task', 'task_full'} MiB limits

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
    """One trial's reservation: its running limits, and at least the limit a ceilinged task container gets back."""
    return max(t['development'] + t['task'], t.get('task_full', t['task']))


def read_ceilings(directory):
    """Original limits, in MiB, of task containers held at the ceiling: container id -> MiB."""
    out = {}
    for f in (directory.iterdir() if directory.is_dir() else ()):
        try:
            out[f.name] = int(f.read_text()) / 1024**2
        except (OSError, ValueError) as e:
            raise CapacityError(f'Unreadable ceiling record {f}: {e}') from e
    return out


def snapshot(run=_run, deadline=None, clock=time.monotonic, ceilings=None):
    """Read the Docker VM's memory and every running container's charge. Raises CapacityError if Docker cannot answer.

    DEADLINE (a CLOCK value) bounds the whole read: each docker call gets only the time left. RUN replaces
    the docker CLI call in tests. CEILINGS maps a ceilinged container's id to its original limit in MiB;
    by default it is read from this daemon's ceiling records."""
    def _run_(args):
        left = 60 if deadline is None else deadline - clock()
        if left <= 0:
            raise CapacityError(f'Docker memory read ran out of time before {" ".join(args[:2])}')
        return run(args, timeout=left)
    total = int(_run_(['docker', 'info', '--format', '{{.MemTotal}}']).strip()) / 1024**2
    ids = _run_(['docker', 'ps', '-q', '--no-trunc']).split()
    if not ids:
        return Snapshot(total=total, others=0.0, reserved=0.0, containers=0)
    held = ceilings if ceilings is not None else read_ceilings(ceiling_dir(run=lambda args, timeout=None: _run_(args)))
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
            trials.setdefault(trial or cid, dict(development=0.0, task=0.0, task_full=0.0))['development'] += limit
        elif limit:
            t = trials.setdefault(project or cid, dict(development=0.0, task=0.0, task_full=0.0))
            now = max(limit, usage.get(cid, 0.0))
            t['task'] += now
            t['task_full'] += max(now, held.get(cid, 0.0))
        elif cid not in usage:
            raise CapacityError(f'No memory sample for running container {cid[:12]}: Docker changed during the read')
        else:
            others += usage[cid]
    reserved = sum(charge(t) for t in trials.values())
    return Snapshot(total=total, others=others, reserved=reserved, containers=len(ids), trials=trials)


def trial_demand(dev_mb, task_mb):
    """Peak memory one development trial needs: its checks run beside the ceilinged task container, then it grades."""
    return max(dev_mb + TASK_CEILING_MB, task_mb) if dev_mb else task_mb


@contextlib.contextmanager
def task_ceiling(project, mb=TASK_CEILING_MB, run=_run, fill=0.75, records=None, settle=None):
    """Hold PROJECT's memory-limited task containers at MB for the block, then restore and verify their limits.

    Each original limit is recorded in RECORDS (default: this daemon's ceiling_dir) before it is lowered and
    removed only after a verified restore, so snapshot() charges the restorable limit throughout. SETTLE runs
    before any restore, on every exit: it must confirm the trial's development container is gone. If it
    fails, the limits stay lowered and MemoryLimitExceededError fails the trial ungraded. A container already
    using more than FILL of MB keeps its limit (lowering it would make the kernel reclaim or kill), so its
    trial is charged in full. Raises CapacityError if a limit cannot be restored."""
    ids = run(['docker', 'ps', '-q', '--no-trunc', '--filter', f'label=com.docker.compose.project={project}'], timeout=30).split()
    rows = run(['docker', 'inspect', '--format', '{{.Id}}\t{{.HostConfig.Memory}}\t{{.HostConfig.MemorySwap}}', *ids],
               timeout=30).splitlines() if ids else []
    use = {}
    if ids:
        for row in filter(None, run(['docker', 'stats', '--no-stream', '--no-trunc', '--format', '{{.ID}}\t{{.MemUsage}}', *ids],
                                    timeout=30).splitlines()):
            cid, u = row.split('\t', 1)
            use[cid] = mib(u.split('/')[0])
    lowered, report = {}, []
    try:
        for row in filter(None, rows):
            cid, limit, swap = row.split('\t')
            limit, swap = int(limit), int(swap)
            if not limit or limit <= mb * 1024**2:
                continue
            if use.get(cid, 0.0) > fill * mb:
                report.append(dict(container=cid[:12], kept_mib=limit // 1048576, use_mib=round(use.get(cid, 0.0))))
                continue
            records = records or ceiling_dir(run=run)
            records.mkdir(parents=True, exist_ok=True)
            with _holding(records.parent/'capacity.lock'):  # admitted() reads snapshots under this lock
                (records/cid).write_text(str(limit))
                lowered[cid] = (limit, swap)
                run(['docker', 'update', f'--memory={mb}m', cid], timeout=30)
            report.append(dict(container=cid[:12], ceiling_mib=mb, limit_mib=limit // 1048576))
        yield report
    finally:
        if settle:
            try:
                settle()
            except Exception as e:
                raise MemoryLimitExceededError(f'Task container kept at {mb} MiB, not graded: {e}') from e
        failed = []
        for cid, (limit, swap) in lowered.items():
            try:
                with _holding(records.parent/'capacity.lock'):
                    run(['docker', 'update', f'--memory={limit}', *([f'--memory-swap={swap}'] if swap else []), cid], timeout=30)
                    now = int(run(['docker', 'inspect', '--format', '{{.HostConfig.Memory}}', cid], timeout=30).strip())
                    if now != limit:
                        failed.append(f'{cid[:12]} is at {now} bytes, not {limit}')
                    else:
                        (records/cid).unlink(missing_ok=True)
            except (CapacityError, sp.SubprocessError, ValueError, OSError) as e:
                failed.append(f'{cid[:12]}: {str(e)[:200]}')
        if failed:  # the task may still be at the ceiling: never grade it there
            raise MemoryLimitExceededError('Task container memory limit not restored before grading: ' + '; '.join(failed))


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


def lock_dir(run=_run):
    """Lock directory for this machine's Docker daemon, shared by every checkout and worktree that uses it."""
    from pathlib import Path
    daemon = run(['docker', 'info', '--format', '{{.ID}}'], timeout=30).strip()
    if not re.fullmatch(r'[A-Za-z0-9:_.-]+', daemon):
        raise CapacityError(f'Unreadable Docker daemon id {daemon!r}')
    state = Path(os.environ.get('XDG_STATE_HOME') or Path.home()/'.local/state')
    return state/'minsky-evals'/'docker'/daemon.replace(':', '-')


@contextlib.contextmanager
def _holding(path):
    """Hold the admission lock at PATH (blocking): ceiling transitions and admission snapshots exclude each other."""
    with path.open('a') as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(f, fcntl.LOCK_UN)


def ceiling_dir(run=_run):
    """Records of task containers held at the ceiling on this daemon, read by every checkout's snapshot()."""
    return lock_dir(run=run)/'ceilings'


def clear_development(trial, run=_run, sleep=time.sleep, gap=3):
    """Remove TRIAL's development containers and confirm none run. Raises CapacityError if one survives.

    Two passes GAP seconds apart: a client killed mid `docker run` may leave the daemon finishing the start."""
    def running():
        return run(['docker', 'ps', '-q', '--no-trunc', '--filter', f'label={LABEL}',
                    '--filter', f'label={TRIAL_LABEL}={trial}'], timeout=30).split()
    for _ in range(2):
        ids = running()
        if ids:
            run(['docker', 'rm', '-f', *ids], timeout=60)
        sleep(gap)
    left = running()
    if left:
        raise CapacityError(f"Development container {', '.join(i[:12] for i in left)} still running for trial {trial}")


def admission_lock_path():
    return lock_dir()/'capacity.lock'


def launch_lock_path():
    return lock_dir()/'launch.lock'


@contextlib.contextmanager
def launch_lock(path=None, admission=None):
    """Hold this Docker host for one Harbor job; raise CapacityError at once if another job holds it.

    Taken under the admission lock, so a development container being admitted when the job starts is
    already visible to the job's plan."""
    path = path or launch_lock_path()
    admission = admission or path.with_name('capacity.lock')  # the same daemon's admission lock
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
                            snap = observe(deadline=deadline, clock=clock)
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


def hold(argv, lock=launch_lock):
    """`python -m agent.capacity hold -- CMD...`: run CMD holding this Docker daemon's launch lock (./dev-pilot)."""
    import sys
    try:
        with lock():
            return sp.run(argv, env={**os.environ, 'HARBOR_LAUNCH_LOCKED': '1'}).returncode
    except CapacityError as e:
        print(e, file=sys.stderr)
        return 1


if __name__ == "__main__":
    import sys
    if sys.argv[1:2] == ['hold']:
        sys.exit(hold(sys.argv[3:] if sys.argv[2:3] == ['--'] else sys.argv[2:]))
    sys.exit(main())
