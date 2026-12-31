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
what was reserved. A Minsky arm's disposable database carries the same TRIAL_LABEL and runs only
while the client does, so it is charged with the development container. A trial therefore costs
max(development + database + TASK_CEILING_MB, task). Before the limit is restored, the client is
reaped and every container with the trial's label removed and verified gone;
if that cannot be verified, the limit stays lowered and the trial is failed ungraded. If the ceiling
is not applied, both full limits are charged, and admission waits or refuses rather than overcommit.

Containers without a limit are charged what they use now, a sample, not a bound: HEADROOM_MB
absorbs their growth. A snapshot missing any running container's sample is refused, not zeroed.

Harbor creates task containers itself, outside this module's admission lock, so every launcher
reserves its whole peak before it starts anything (mt#5469): a matrix job its concurrency times
trial_demand, ./dev-pilot the same, a task preflight its development container or its two Harbor
controls, whichever is larger. A reservation is a file in this daemon's ledger (Ledger) whose
owner holds an exclusive flock on it while it lives; a file whose lock can be taken belongs to a
process that died, and the next reader removes it. Every ledger read and write happens under the
admission lock, together with the Docker snapshot it is compared with, so two launchers cannot
both spend the same memory. A reservation's own containers are found by its job directory (Harbor
creates each trial's directory before its containers, named <trial>__env and
<trial>__verifier__*) or by RESERVATION_LABEL, and are charged as max(reservation, what they hold
now): never twice. Every other container is charged as above. Provider sessions are reserved the
same way and capped at PROVIDER_CAP per provider across all reservations.

A launcher from before mt#5469 holds launch.lock exclusively. New launchers hold it shared for
their lifetime, so an old launcher refuses at once while any new one runs, and a new launcher or
an unscoped development container waits while an old exclusive job holds it. The budget is the
Docker VM's memory minus a fixed headroom for the VM's kernel, dockerd and filesystem cache,
minus all of those charges and reservations.
"""
from dataclasses import dataclass, asdict, field
import contextlib, contextvars, datetime, fcntl, functools, itertools, json, os, re, subprocess as sp, sys, time, uuid
from pathlib import Path

HEADROOM_MB = 1024
# Concurrent sessions per provider subscription, across every reservation on this daemon.
PROVIDER_CAP = 4
RESERVATION_LABEL = 'minsky.reservation'
READ_S = 60  # seconds a reservation attempt may spend reading Docker, whatever is left of its wait
# The task container's limit while its client works. Nothing runs in it then: the adapter's git archive
# finishes before, and patch application and grading start after, the limit is restored.
TASK_CEILING_MB = 1024
BENCHMARK_LABEL = 'minsky.harbor'  # on every container this directory's own code starts, whatever its value
LABEL = f'{BENCHMARK_LABEL}=development'
TRIAL_LABEL = 'minsky.trial'
_UNITS = {'b': 1, 'kb': 1e3, 'kib': 1024, 'mb': 1e6, 'mib': 1024**2, 'gb': 1e9, 'gib': 1024**3, 'tb': 1e12, 'tib': 1024**4}
_INSPECT = ('{{.Id}}\t{{.HostConfig.Memory}}\t{{index .Config.Labels "minsky.harbor"}}\t'
            '{{index .Config.Labels "%s"}}\t{{index .Config.Labels "com.docker.compose.project"}}\t'
            '{{index .Config.Labels "%s"}}' % (TRIAL_LABEL, RESERVATION_LABEL))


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
    unlimited: dict = field(default_factory=dict)  # pairing key -> MiB used now by its containers without a limit
    owners: dict = field(default_factory=dict)  # pairing key -> reservation id from RESERVATION_LABEL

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


def snapshot(run=_run, deadline=None, clock=time.monotonic, ceilings=None, grant=None):
    """Read the Docker VM's memory and every running container's charge. Raises CapacityError if Docker cannot answer.

    DEADLINE (a CLOCK value) bounds the whole read: each docker call gets only the time left. RUN replaces
    the docker CLI call in tests. CEILINGS maps a ceilinged container's id to its original limit in MiB;
    by default it is read from this daemon's ceiling records.

    GRANT is a budget in MiB that whoever looks after this Docker stated for the benchmark. Then no call covers a
    container without BENCHMARK_LABEL, and everything outside the grant counts as used by others."""
    def _run_(args):
        left = 60 if deadline is None else deadline - clock()
        if left <= 0:
            raise CapacityError(f'Docker memory read ran out of time before {" ".join(args[:2])}')
        return run(args, timeout=left)
    total = int(_run_(['docker', 'info', '--format', '{{.MemTotal}}']).strip()) / 1024**2
    outside, scope = 0.0, []
    if grant is not None:
        outside, scope = total - HEADROOM_MB - grant, ['--filter', f'label={BENCHMARK_LABEL}']
        if outside < 0:
            raise CapacityError(f'A grant of {grant} MiB exceeds the Docker VM: {round(total)} MiB less {HEADROOM_MB} headroom')
    ids = _run_(['docker', 'ps', '-q', '--no-trunc', *scope]).split()
    if not ids:
        return Snapshot(total=total, others=outside, reserved=0.0, containers=0)
    held = ceilings if ceilings is not None else read_ceilings(ceiling_dir(run=lambda args, timeout=None: _run_(args)))
    usage = {}
    for row in filter(None, _run_(['docker', 'stats', '--no-stream', '--no-trunc', '--format', '{{.ID}}\t{{.MemUsage}}',
                                   *(sorted(ids) if scope else [])]).splitlines()):
        cid, use = row.split('\t', 1)
        usage[cid] = mib(use.split('/')[0])
    trials, unlimited, owners, others = {}, {}, {}, outside
    for row in filter(None, _run_(['docker', 'inspect', '--format', _INSPECT, *sorted(ids)]).splitlines()):
        cid, limit, role, trial, project, owner = (row.split('\t') + [''] * 6)[:6]
        cid, owner = cid.strip(), owner.strip()
        limit = int(limit) / 1024**2
        if role == 'development' or trial:  # a trial's label is on its development container and its database
            if not limit:
                raise CapacityError(f'Running development container {cid[:12]} has no memory limit')
            key = trial or cid
            trials.setdefault(key, dict(development=0.0, task=0.0, task_full=0.0))['development'] += limit
        elif limit:
            key = project or cid
            t = trials.setdefault(key, dict(development=0.0, task=0.0, task_full=0.0))
            now = max(limit, usage.get(cid, 0.0))
            t['task'] += now
            t['task_full'] += max(now, held.get(cid, 0.0))
        elif cid not in usage:
            raise CapacityError(f'No memory sample for running container {cid[:12]}: Docker changed during the read')
        else:
            key = project or cid
            others += usage[cid]
            unlimited[key] = unlimited.get(key, 0.0) + usage[cid]
        if owner:
            owners[key] = owner
    reserved = sum(charge(t) for t in trials.values())
    return Snapshot(total=total, others=others, reserved=reserved, containers=len(ids), trials=trials,
                    unlimited=unlimited, owners=owners)


def granted(mb):
    """The reading reserve() and admitted() use under a stated budget of MB MiB, in place of all of Docker's containers."""
    return functools.partial(snapshot, grant=mb)


def trial_demand(dev_mb, task_mb, database_mb=0):
    """Peak memory one development trial needs: its checks, and a Minsky arm's database, run beside the ceilinged
    task container, then it grades."""
    return max(dev_mb + database_mb + TASK_CEILING_MB, task_mb) if dev_mb else task_mb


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


def plan(requested, cap, demand_mb, snap, providers=()):
    """Concurrency Docker can hold for trials of DEMAND_MB. Returns (effective, report).

    SNAP is a Snapshot, or a View that also holds this daemon's reservations; with a View, CAP is further
    lowered by the sessions other reservations hold for each of PROVIDERS. Effective is
    min(requested, cap, trials that fit); 0 means refuse before any session."""
    view = snap if isinstance(snap, View) else None
    base = view.snap if view else snap
    budget = view.free() if view else snap.free
    if view and providers:
        used = view.slots()
        cap = max(0, min([cap] + [PROVIDER_CAP - used.get(p, 0) for p in providers]))
    fit = max(0, int(budget // demand_mb)) if demand_mb > 0 else requested
    effective = min(requested, cap, fit)
    held = view.held() if view else 0.0
    report = dict(docker_total_mib=round(base.total), headroom_mib=HEADROOM_MB, other_containers_mib=round(base.others),
                  reserved_mib=round(base.total - HEADROOM_MB - base.others - budget - held) if view else round(base.reserved),
                  budget_mib=round(budget), trial_demand_mib=demand_mb, trials_that_fit=fit, requested=requested,
                  cap=cap, effective=effective)
    if view:
        report.update(reservations_mib=round(held), reservations=len(view.reservations))
    if effective < requested:
        report['reduced_because'] = ('Docker memory' if fit < min(requested, cap) else 'provider cap')
    return effective, report


def refusal(report):
    """Blocker text when not even one trial fits, else None."""
    if report['effective'] >= 1:
        return None
    if report.get('cap') == 0 and report.get('trials_that_fit', 0) >= 1:
        return f"Provider sessions: other reservations already hold {PROVIDER_CAP} sessions of a provider this job uses"
    held = f", {report['reservations_mib']} held by {report['reservations']} reservation(s)" if 'reservations_mib' in report else ''
    return (f"Docker memory: one trial needs {report['trial_demand_mib']} MiB but only {report['budget_mib']} MiB is free "
            f"({report['docker_total_mib']} MiB total, {report['headroom_mib']} reserved, "
            f"{report['other_containers_mib']} used by other containers, "
            f"{report['reserved_mib']} reserved by running memory-limited containers{held})")


def main(argv=None):
    """`python -m agent.capacity TASK REQUESTED [CAP]`: print the memory plan as JSON; exit 1 if no trial fits.

    The same computation pilot/matrix.py applies per job, against Docker and this daemon's reservations. A
    plan only reports: `hold` reserves (./dev-pilot)."""
    import argparse
    from agent import profile as profiles
    from agent.project import DATABASE_MB
    ap = argparse.ArgumentParser()
    ap.add_argument('task')
    ap.add_argument('requested', type=int)
    ap.add_argument('cap', type=int, nargs='?', default=PROVIDER_CAP)
    a = ap.parse_args(argv)
    try:
        demand = trial_demand(profiles.task_dev_memory_mb(a.task), profiles.task_memory_mb(a.task), DATABASE_MB)
        _, report = plan(a.requested, a.cap, demand, observe_view(), providers=DEV_PILOT_PROVIDERS)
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
    """Remove TRIAL's development container and database and confirm none run. Raises CapacityError if one survives.

    Two passes GAP seconds apart: a client killed mid `docker run` may leave the daemon finishing the start."""
    def running():
        return run(['docker', 'ps', '-q', '--no-trunc', '--filter', f'label={TRIAL_LABEL}={trial}'], timeout=30).split()
    for _ in range(2):
        ids = running()
        if ids:
            run(['docker', 'rm', '-f', *ids], timeout=60)
        sleep(gap)
    left = running()
    if left:
        raise CapacityError(f"Development container {', '.join(i[:12] for i in left)} still running for trial {trial}")


def clear_reservation(rid, run=_run, sleep=time.sleep, say=lambda text: print(text, file=sys.stderr, flush=True)):
    """Remove every container started under reservation RID, and return only when Docker lists none, running or stopped.

    Called inside the reservation, which stays held for as long as this takes: there is no time limit, and about once a
    minute it says what is left. If the process is killed meanwhile, the ledger entry goes with it, and a container that
    still runs is charged its own limit by every later snapshot."""
    left = 'Docker did not answer'
    for n in itertools.count():
        try:
            ids = run(['docker', 'ps', '-aq', '--no-trunc', '--filter', f'label={RESERVATION_LABEL}={rid}'], timeout=30).split()
            if not ids:
                return
            left = ', '.join(i[:12] for i in ids)
            run(['docker', 'rm', '-f', *ids], timeout=60)
        except (CapacityError, sp.SubprocessError) as e:
            left = f'{left} ({str(e)[:200]})'
        if n % 12 == 11:
            say(f'Reservation {rid} is kept: containers not confirmed removed: {left}')
        sleep(5)


def admission_lock_path():
    return lock_dir()/'capacity.lock'


def launch_lock_path():
    return lock_dir()/'launch.lock'


@contextlib.contextmanager
def launch_lock(path=None, admission=None):
    """The exclusive host lock that launchers from before mt#5469 hold for a whole job.

    Nothing here takes it for a launch any more; it stays so tests can stand in for an old job. Raises
    CapacityError at once if anything holds the host, shared (a reservation) or exclusive."""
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
    """True while a launcher from before mt#5469 holds launch.lock exclusively. Reservations hold it shared."""
    path = path or launch_lock_path()
    if not path.exists():
        return False
    with path.open('a') as f:
        if _try_lock(f, fcntl.LOCK_SH):
            fcntl.flock(f, fcntl.LOCK_UN)
            return False
        return True


# ---------- reservations (mt#5469) ----------

_BRIEF = ('id', 'kind', 'label', 'mb', 'slots', 'started')
_CURRENT = contextvars.ContextVar('minsky_capacity_reservation', default=None)
_OBSERVE = contextvars.ContextVar('minsky_capacity_observe', default=None)  # how the current reservation read Docker
DEV_PILOT_PROVIDERS = ('claude', 'codex')
EVALS = Path(__file__).resolve().parent.parent


def current_reservation():
    """Id of the reservation this context runs under, or None. Development containers started here carry it."""
    return _CURRENT.get()


def reservation_labels():
    """`docker run` arguments that charge a container to the current reservation; none outside one."""
    return ['--label', f'{RESERVATION_LABEL}={current_reservation()}'] if current_reservation() else []


def _trial_prefixes(job_dir):
    """Compose project prefixes of the trials Harbor has created under JOB_DIR: '<trial>__'."""
    if not job_dir:
        return ()
    try:
        names = [d.name for d in Path(job_dir).iterdir() if d.is_dir()]
    except FileNotFoundError:
        return ()
    except OSError as e:
        raise CapacityError(f'Unreadable job directory {job_dir}: {e}') from e
    return tuple(trial_name(n) + '__' for n in names)


class Ledger:
    """One Docker daemon's lock directory: the admission and launch locks, live reservations, and their activity log."""
    def __init__(self, root):
        self.root = Path(root)
        self.admission, self.launch = self.root/'capacity.lock', self.root/'launch.lock'
        self.reservations, self.activity = self.root/'reservations', self.root/'activity.jsonl'

    @classmethod
    def default(cls, run=_run):
        return cls(lock_dir(run=run))

    def log(self, event, rec):
        row = dict(event=event, **{k: rec.get(k) for k in _BRIEF + ('pid',)},
                   at=datetime.datetime.now(datetime.UTC).isoformat(timespec='seconds'))
        with self.activity.open('a') as f:
            f.write(json.dumps(row) + '\n')

    def read(self):
        """Live reservations by id. Call under the admission lock. A reservation whose owner died is removed."""
        live = {}
        for path in (sorted(self.reservations.glob('*.json')) if self.reservations.is_dir() else ()):
            try:
                f = path.open('r')
            except FileNotFoundError:
                continue
            with f:
                if _try_lock(f, fcntl.LOCK_SH):  # nobody holds it: its owner exited or crashed
                    fcntl.flock(f, fcntl.LOCK_UN)
                    try:
                        rec = json.loads(f.read())
                    except ValueError:
                        rec = None
                    path.unlink(missing_ok=True)
                    self.log('reaped', rec if isinstance(rec, dict) else {'id': path.stem})
                    continue
                try:
                    rec = json.loads(f.read())
                    if rec['id'] != path.stem:
                        raise ValueError(f"id {rec['id']!r} does not match the file name")
                    rec['mb'] = float(rec['mb'])
                    rec['slots'] = {str(k): int(v) for k, v in (rec.get('slots') or {}).items()}
                except (ValueError, KeyError, TypeError, AttributeError) as e:
                    raise CapacityError(f'Unreadable reservation {path.name}: {e}') from e
            rec['prefixes'] = _trial_prefixes(rec.get('job_dir'))
            live[rec['id']] = rec
        return live


@dataclass
class View:
    """A Docker snapshot and the reservations live when it was taken, read together under the admission lock."""
    snap: Snapshot
    reservations: dict = field(default_factory=dict)

    def owner(self, key):
        """Reservation whose launch created the containers paired under KEY, or None."""
        rid = self.snap.owners.get(key)
        if rid in self.reservations:
            return rid
        for rid, r in self.reservations.items():
            if any(key.startswith(p) for p in r.get('prefixes', ())):
                return rid
        return None

    def charged(self, key=None, mb=0.0, owner=None):
        """(external MiB, {reservation id: MiB its containers hold}) with an MB development container added to KEY's trial."""
        s = self.snap
        by = dict.fromkeys(self.reservations, 0.0)
        # A Snapshot built without per-key detail still charges its totals, as unattributed containers.
        external = (max(0.0, s.reserved - sum(charge(t) for t in s.trials.values())) +
                    max(0.0, s.others - sum(s.unlimited.values())))
        for k in set(s.trials) | set(s.unlimited):
            c = (charge(s.trials[k]) if k in s.trials else 0.0) + s.unlimited.get(k, 0.0)
            o = self.owner(k)
            if o:
                by[o] += c
            else:
                external += c
        if mb:
            o = self.owner(key) if key else None
            o = o or (owner if owner in by else None)
            d = s.extra(mb, key)
            if o:
                by[o] += d
            else:
                external += d
        return external, by

    def held(self):
        """MiB the reservations hold: each its reservation, or more if its containers already hold more."""
        _, by = self.charged()
        return sum(max(self.reservations[r]['mb'], by[r]) for r in by)

    def free(self, key=None, mb=0.0, owner=None):
        external, by = self.charged(key, mb, owner)
        return self.snap.total - HEADROOM_MB - external - sum(max(self.reservations[r]['mb'], by[r]) for r in by)

    def slots(self):
        """Provider sessions the reservations hold: provider -> count."""
        used = {}
        for r in self.reservations.values():
            for p, n in r.get('slots', {}).items():
                used[p] = used.get(p, 0) + n
        return used


def observe_view(ledger=None, observe=snapshot, deadline=None, clock=time.monotonic):
    """Docker and this daemon's reservations, read together under the admission lock. Reports only; reserve() grants."""
    ledger = ledger or Ledger.default()
    ledger.root.mkdir(parents=True, exist_ok=True)
    with _holding(ledger.admission):
        return View(observe(deadline=deadline, clock=clock), ledger.read())


@dataclass
class Reservation:
    id: str
    kind: str
    label: str
    mb: float
    slots: dict
    report: dict
    started: str
    concurrent: list = field(default_factory=list)  # other reservations live at any time during this one


def fixed(mb, slots=None):
    """Reservation size for a launch of MB MiB and SLOTS provider sessions: granted only when all of it fits now."""
    slots = dict(slots or {})
    def size(view):
        free, used = view.free(), view.slots()
        report = dict(needed_mib=round(mb), free_mib=round(free), headroom_mib=HEADROOM_MB, slots=slots,
                      provider_sessions_in_use=used, reservations=len(view.reservations))
        fits = free >= mb and all(used.get(p, 0) + n <= PROVIDER_CAP for p, n in slots.items())
        return (mb if fits else None), slots, report
    return size


def _grant(ledger, size, kind, label, job_dir, observe, deadline, clock, wait_s):
    """One attempt, under the admission lock: ((Reservation, its file, launch.lock), None) or (None, why not)."""
    host = ledger.launch.open('a')
    if not _try_lock(host, fcntl.LOCK_SH):
        host.close()
        return None, 'a launcher from before mt#5469 holds this Docker host exclusively and planned its memory alone'
    try:
        # The read gets its own bound: a one-attempt reservation's wait deadline is already now.
        view = View(observe(deadline=max(deadline, clock() + READ_S), clock=clock), ledger.read())
        mb, slots, report = size(view)
    except (CapacityError, sp.SubprocessError) as e:  # e.g. a container exited mid-read
        host.close()
        return None, f'Docker memory could not be read: {str(e)[:200]}'
    except BaseException:
        host.close()
        raise
    # Never grant after the deadline, e.g. when the lock was free only late or a read ran long.
    if mb is None or (wait_s and clock() > deadline):
        host.close()
        return None, json.dumps(report)
    rid = uuid.uuid4().hex[:12]
    handle = (ledger.reservations/f'{rid}.json').open('x')
    fcntl.flock(handle, fcntl.LOCK_EX)  # held until release or exit; the kernel drops it if this process dies
    started = datetime.datetime.now(datetime.UTC).isoformat(timespec='seconds')
    rec = dict(id=rid, kind=kind, label=label, mb=float(mb), slots=dict(slots), pid=os.getpid(), started=started,
               job_dir=str(job_dir) if job_dir else None)
    handle.write(json.dumps(rec)); handle.flush(); os.fsync(handle.fileno())
    ledger.log('acquire', rec)
    res = Reservation(id=rid, kind=kind, label=label, mb=float(mb), slots=dict(slots), report=report, started=started,
                      concurrent=[{k: r.get(k) for k in _BRIEF} for r in view.reservations.values()])
    res._fds = (handle.fileno(), host.fileno())
    return (res, handle, host), None


def inherited_fds(res):
    """Descriptors to pass to the job a reservation launches (subprocess pass_fds).

    Both locks belong to the open file, so a job that inherits them keeps the reservation, and the shared
    launch lock, live until the job itself exits, even if the process that reserved dies first. Without
    them an orphaned Harbor job would run on while the next reader reaped its reservation."""
    return tuple(getattr(res, '_fds', ()))


def _overlapping(ledger, res):
    """RES's concurrent list plus every reservation acquired after it, from the activity log."""
    seen = {r['id']: r for r in res.concurrent}
    try:
        lines = ledger.activity.read_text().splitlines()
    except FileNotFoundError:
        lines = []
    after = False
    for line in lines:
        try:
            e = json.loads(line)
        except ValueError:
            continue
        if e.get('id') == res.id:
            after = after or e.get('event') == 'acquire'
        elif after and e.get('event') == 'acquire' and e.get('id') not in seen:
            seen[e['id']] = {k: e.get(k) for k in _BRIEF}
    return list(seen.values())


@contextlib.contextmanager
def reserve(size, kind, label, job_dir=None, ledger=None, wait_s=0, poll_s=5, observe=snapshot, sleep=time.sleep,
            clock=time.monotonic):
    """Reserve Docker memory and provider sessions for one launch, for the block; yield the Reservation.

    SIZE(view) returns (mb, slots, report), mb None when the launch does not fit now (see fixed()). A grant is made
    only under the admission lock, against the snapshot and reservations read there, and before the WAIT_S
    deadline (WAIT_S=0 makes one attempt); past it this raises CapacityError naming the last numbers, having
    reserved nothing. JOB_DIR is the directory Harbor will create the launch's trials in. A container admitted inside
    the block is admitted by the same OBSERVE. On exit the reservation is removed, and Reservation.concurrent lists every other reservation that overlapped it."""
    ledger = ledger or Ledger.default()
    ledger.reservations.mkdir(parents=True, exist_ok=True)
    deadline = clock() + wait_s
    last, attempts, got = 'the host admission lock was held by another process', 0, None
    with ledger.admission.open('a') as a:
        while True:
            if attempts and clock() > deadline:
                raise CapacityError(f'No Docker capacity for {kind} {label} after {wait_s}s: {last}')
            attempts += 1
            if _try_lock(a):
                try:
                    got, why = _grant(ledger, size, kind, label, job_dir, observe, deadline, clock, wait_s)
                finally:
                    fcntl.flock(a, fcntl.LOCK_UN)
                if got:
                    break
                last = why
            if clock() > deadline:
                continue  # raises above
            sleep(max(0.0, min(poll_s, deadline - clock())))
    res, handle, host = got
    token, observing = _CURRENT.set(res.id), _OBSERVE.set(observe)
    try:
        yield res
    finally:
        _OBSERVE.reset(observing)
        _CURRENT.reset(token)
        path = ledger.reservations/f'{res.id}.json'
        try:
            with _holding(ledger.admission):
                res.concurrent = _overlapping(ledger, res)
                handle.close()
                host.close()
                # A job that inherited the locks (inherited_fds) may outlive this launcher, for instance when
                # the launcher is interrupted. The reservation stays in the ledger until its last holder exits;
                # the next reader then reaps it.
                if _unheld(path):
                    path.unlink(missing_ok=True)
                    ledger.log('release', dict(asdict(res)))
                else:
                    ledger.log('release-deferred', dict(asdict(res)))
        finally:
            handle.close()
            host.close()


def _unheld(path):
    """True if no process holds PATH's reservation lock (or the file is gone)."""
    try:
        f = path.open('r')
    except FileNotFoundError:
        return True
    with f:
        if _try_lock(f, fcntl.LOCK_SH):
            fcntl.flock(f, fcntl.LOCK_UN)
            return True
        return False


def write_record(path, res, **extra):
    """Write RES and the reservations it overlapped beside a job, for reading its timings."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(dict(asdict(res), **extra), indent=2) + '\n')


@contextlib.contextmanager
def admitted(need_mb, lockfile, wait_s=900, poll_s=5, observe=None, sleep=time.sleep, clock=time.monotonic,
             trial=None, busy=None, ledger=None):
    """Hold the host lock while a NEED_MB development container fits beside running containers and reservations;
    yield the admitting snapshot.

    TRIAL names the Harbor compose project the container belongs to; it then needs only what it adds above
    that trial's task container, and is charged to the reservation that launched the trial. A container that
    belongs to no trial is charged to the reservation this context runs under (current_reservation()), if
    any, and otherwise also waits while a launcher from before mt#5469 holds the host (BUSY), because that
    job planned its memory alone. The caller creates its container inside the block, so the next admission
    sees it, and must bound that creation. Admission is granted only before the WAIT_S deadline, which covers
    waiting for the lock, Docker reads and memory; past it this raises CapacityError naming the numbers,
    without creating anything. OBSERVE defaults to the current reservation's, else snapshot."""
    observe = observe or _OBSERVE.get() or snapshot
    lockfile.parent.mkdir(parents=True, exist_ok=True)
    ledger = ledger or Ledger(lockfile.parent)
    busy = busy or (lambda: job_running(ledger.launch))
    owner = current_reservation() if trial is None else None
    deadline = clock() + wait_s
    last = 'the host admission lock was held by another process'
    attempts = 0
    with lockfile.open('a') as f:
        while True:
            if attempts and clock() > deadline:  # WAIT_S=0 still makes exactly one attempt
                raise CapacityError(f'Insufficient Docker memory for a {need_mb} MiB container after {wait_s}s: {last}')
            attempts += 1
            if _try_lock(f):
                granted = False
                try:
                    snap = view = None
                    if trial is None and owner is None and busy():
                        last = 'a Harbor job holds this Docker host and planned its memory without this container'
                    else:
                        try:
                            snap = observe(deadline=deadline, clock=clock)
                            view = View(snap, ledger.read())
                        except (CapacityError, sp.SubprocessError) as e:  # e.g. a container exited mid-read
                            last = f'Docker memory could not be read: {str(e)[:200]}'
                    if view is not None:
                        before, after = view.free(), view.free(key=trial, mb=need_mb, owner=owner)
                        last = json.dumps({**{k: v for k, v in asdict(snap).items() if k not in ('trials', 'unlimited', 'owners')},
                                           'headroom': HEADROOM_MB, 'reservations': len(view.reservations),
                                           'free': round(before), 'needed': round(before - after)})
                        # Never grant after the deadline, e.g. when the lock was free only late or a read ran long.
                        granted = after >= 0 and (wait_s == 0 or clock() <= deadline)
                    if granted:
                        yield snap
                        return
                finally:
                    fcntl.flock(f, fcntl.LOCK_UN)
            if clock() > deadline:
                continue  # raises above
            sleep(max(0.0, min(poll_s, deadline - clock())))


def admit_companion(mb, trial):
    return admitted(mb, admission_lock_path(), trial=trial)


def companion(mb, trial=None):
    """How to start a container of MB MiB that serves a development container: the `docker run` arguments that charge it
    to TRIAL or to the current reservation, and its admission, a context to create it in (see admitted())."""
    labels = ['--label', f'{TRIAL_LABEL}={trial}'] if trial else reservation_labels()
    return dict(labels=labels, admission=functools.partial(admit_companion, mb, trial))


def _harbor_processes(run=sp.run):
    """(pids of running `harbor run` processes, {pid: parent pid})."""
    p = run(['pgrep', '-f', 'harbor run'], capture_output=True, text=True, timeout=30)
    if p.returncode not in (0, 1):
        raise CapacityError(f'pgrep failed: {p.stderr.strip()[:200]}')
    pids, tree = {int(x) for x in p.stdout.split()} - {os.getpid()}, {}
    for pid in pids:  # reads only these processes and their ancestors, never the host's process list
        while pid > 1 and pid not in tree:
            up = run(['ps', '-o', 'ppid=', '-p', str(pid)], capture_output=True, text=True, timeout=30).stdout.strip()
            if not up.isdigit():  # it exited meanwhile
                break
            tree[pid] = int(up)
            pid = tree[pid]
    return pids, tree


def unmanaged_harbor(ledger=None, processes=_harbor_processes):
    """Pids of running `harbor run` processes that descend from no live reservation's owner: ./screen, ./live, a
    hand-run job or a launcher from before mt#5469. Their sessions and containers are in no reservation."""
    pids, tree = processes()
    if not pids:
        return []
    ledger = ledger or Ledger.default()
    ledger.root.mkdir(parents=True, exist_ok=True)
    with _holding(ledger.admission):
        owners = {int(r['pid']) for r in ledger.read().values() if r.get('pid')}
    def managed(pid):
        seen = set()
        while pid and pid not in seen:
            if pid in owners:
                return True
            seen.add(pid)
            pid = tree.get(pid)
        return False
    return sorted(p for p in pids if not managed(p))


def hold(argv, ledger=None, observe=snapshot, run=sp.run, demand=None, processes=_harbor_processes):
    """`python -m agent.capacity hold --task TASK [--requested N] [--wait-s S] -- CMD...` (./dev-pilot).

    Reserve Docker memory and both providers' sessions for one development job of TASK, then run CMD under the
    reservation with HARBOR_LAUNCH_LOCKED=1, HARBOR_CAPACITY_N (the concurrency reserved) and HARBOR_JOB_NAME
    (the job, whose directory the reservation's containers are found by). CMD inherits the reservation's locks,
    so the reservation lasts as long as CMD does. Exits 1 without running CMD if not even one trial fits, or if
    a Harbor job runs outside any reservation (./screen, ./live, a hand run): its sessions are in no ledger,
    so this job could exceed a provider's cap beside it."""
    import argparse
    ap = argparse.ArgumentParser(prog='python -m agent.capacity hold')
    ap.add_argument('--task', required=True)
    ap.add_argument('--requested', type=int, default=PROVIDER_CAP)
    ap.add_argument('--wait-s', type=float, default=0)
    ap.add_argument('--jobs-dir', default=str(EVALS/'jobs'))
    ap.add_argument('cmd', nargs=argparse.REMAINDER)
    a = ap.parse_args(argv)
    cmd = a.cmd[1:] if a.cmd[:1] == ['--'] else a.cmd
    if not cmd:
        ap.error('give the command to run after --')
    try:
        if demand is None:
            from agent import profile as profiles
            from agent.project import DATABASE_MB
            task = Path(a.task).name
            try:
                demand = trial_demand(profiles.task_dev_memory_mb(task), profiles.task_memory_mb(task), DATABASE_MB)
            except Exception as e:  # unknown repository, missing task.toml: refuse, never guess
                raise CapacityError(f'Cannot size task {task}: {str(e)[:300]}') from e
        try:
            others = unmanaged_harbor(ledger, processes=processes)
        except (OSError, sp.SubprocessError) as e:
            raise CapacityError(f'Running Harbor jobs could not be checked: {str(e)[:200]}') from e
        if others:
            raise CapacityError(f'{len(others)} Harbor process(es) run outside any capacity reservation '
                                f'(pids {others[:5]}); their provider sessions are not counted')
        job = f"dev-{datetime.datetime.now(datetime.UTC):%Y%m%dT%H%M%SZ}-{os.getpid()}"
        def size(view):
            n, report = plan(a.requested, PROVIDER_CAP, demand, view, providers=DEV_PILOT_PROVIDERS)
            return (n * demand if n else None), {p: n for p in DEV_PILOT_PROVIDERS}, report
        with reserve(size, 'dev-pilot', job, job_dir=Path(a.jobs_dir)/job, ledger=ledger, wait_s=a.wait_s,
                     observe=observe) as res:
            print('Docker memory plan: ' + json.dumps(res.report), file=sys.stderr)
            rc = run(cmd, env={**os.environ, 'HARBOR_LAUNCH_LOCKED': '1', 'HARBOR_CAPACITY_N': str(res.report['effective']),
                               'HARBOR_JOB_NAME': job}, pass_fds=inherited_fds(res)).returncode
        write_record(Path(a.jobs_dir)/f'{job}.capacity.json', res)
        return rc
    except CapacityError as e:
        print(e, file=sys.stderr)
        return 1


if __name__ == "__main__":
    if sys.argv[1:2] == ['hold']:
        sys.exit(hold(sys.argv[2:]))
    sys.exit(main())
