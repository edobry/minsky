"""Runs one scheduled entry through stage -> client probe -> retirement -> independent grader (mt#5652).

Every collaborator is injected so the same code drives the real adapters and the offline synthetic controls:

    opener      agent.paired_featurebench.open_case      (#4068): context manager yielding a case
    client      agent.paired_client.run_client           (#4070): keyword-only, mode is always "probe"
    submission  case -> (patch bytes, tree oid[, record]) the whole submission against the frozen base
    grader      grade_candidate(handoff, candidate, ...)  (mt#5653): sees blind id, task, digests, patch only

Nothing here reads a credential or starts inference. The grader never receives an arm, provider, model, effort,
pair or schedule position, and is called only after the worker's workspace is gone.
"""
import contextlib, fcntl, hashlib, json, os, re, shutil, subprocess, tempfile, time
from functools import partial
from pathlib import Path
from agent import blind_submission as bs, paired_controller as pc

SECRET_ENV = re.compile(r'(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|ANTHROPIC|OPENAI|AWS_|GITHUB)', re.I)
LOCKS = ('architecture-probes.lock', 'hard51-tools.lock')  # always taken in this order


def check_env(env):
    """Reject an environment that carries anything credential-shaped; jobs get synthetic values only."""
    bad = sorted(k for k in env if SECRET_ENV.search(k))
    if bad:
        raise pc.Rejected([f'credential-shaped environment variables: {bad}'])


@contextlib.contextmanager
def study_locks(directory, wait_s=900, poll_s=1, clock=time.monotonic, sleep=time.sleep):
    """Hold architecture-probes.lock then hard51-tools.lock exclusively; release in reverse order."""
    held = []
    try:
        for name in LOCKS:
            f = open(Path(directory, name), 'a+')
            held.append(f)
            deadline = clock() + wait_s
            while True:
                try:
                    fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if clock() >= deadline:
                        raise TimeoutError(f'timed out waiting for {name}')
                    sleep(poll_s)
        yield
    finally:
        for f in reversed(held):
            with contextlib.suppress(OSError):
                fcntl.flock(f, fcntl.LOCK_UN)
            f.close()


def processes_holding(root, run=subprocess.run):
    """PIDs with any open file or working directory under ROOT (lsof +D). Raises when lsof cannot answer."""
    p = run(['lsof', '-t', '+D', str(root)], capture_output=True, text=True, timeout=60)
    if p.returncode not in (0, 1):
        raise RuntimeError('lsof failed')
    return sorted({int(x) for x in p.stdout.split()})


def processes_naming(root, run=subprocess.run):
    """PIDs whose command line mentions ROOT (pgrep -f prints PIDs only). Catches a client or service that
    holds no open file yet is still running for this entry."""
    p = run(['pgrep', '-f', '--', str(root)], capture_output=True, text=True, timeout=30)
    if p.returncode not in (0, 1):
        raise RuntimeError('pgrep failed')
    return sorted({int(x) for x in p.stdout.split() if int(x) != os.getpid()})


def verify_retired(root, workspace, holders=processes_holding, naming=processes_naming):
    """Independent retirement evidence: the workspace is gone, no process holds a file under the entry's
    private root and none names it on its command line. The worker's own report is never consulted."""
    return not Path(workspace).exists() and not holders(root) and not naming(root)


def tree_oid(workspace, run=subprocess.run):
    """Git tree oid of the public workspace (excluding the .bench service directory), computed in a scratch
    repository so nothing is written into the worker's tree."""
    with tempfile.TemporaryDirectory() as d:
        env = dict(PATH=os.environ.get('PATH', ''), GIT_DIR=str(Path(d, 'g')), GIT_INDEX_FILE=str(Path(d, 'i')),
                   GIT_WORK_TREE=str(workspace), GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null')
        base = {k: v for k, v in env.items() if not k.startswith('GIT_DIR') and k not in ('GIT_WORK_TREE',
                                                                                         'GIT_INDEX_FILE')}
        run(['git', 'init', '-q', '--bare', str(Path(d, 'g'))], env=base, cwd=d, check=True, capture_output=True,
            timeout=60)
        run(['git', 'add', '-A', '-f', '--', '.', ':(exclude).bench'], env=env, cwd=workspace, check=True,
            capture_output=True, timeout=300)
        return run(['git', 'write-tree'], env=env, cwd=d, check=True, capture_output=True, text=True,
                   timeout=60).stdout.strip()


def _write_tree(root, tree):
    for name, (executable, data) in tree.items():
        path = Path(root, name)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        path.chmod(0o755 if executable else 0o644)


def submission_from_trees(base, tree, run=subprocess.run):
    """(git patch bytes, tree oid) for TREE against BASE; both map name -> (executable, bytes).

    Both trees are materialized in a scratch repository, so deletions, mode changes and binary additions all
    appear in the patch and the oid is the real git tree of the candidate. Nothing touches the worker's files.
    Bytes are compared as they are: the checkout's own .gitattributes must not rewrite line endings or encodings."""
    with tempfile.TemporaryDirectory() as d:
        work, git_dir = Path(d, 'w'), Path(d, 'g')
        work.mkdir()
        env = dict(PATH=os.environ.get('PATH', ''), GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null')

        def git(*args, text=True):
            e = {**env, 'GIT_DIR': str(git_dir), 'GIT_WORK_TREE': str(work)}
            return run(['git', '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=c', '-c', 'user.email=c@l',
                        '-c', 'commit.gpgsign=false', *args], env=e, cwd=work, check=True, capture_output=True,
                       text=text, timeout=300).stdout

        run(['git', 'init', '-q', '--bare', str(git_dir)], env=env, cwd=d, check=True, capture_output=True,
            timeout=60)
        (git_dir / 'info').mkdir(exist_ok=True)
        (git_dir / 'info/attributes').write_text(bs.RAW_ATTRIBUTES)
        _write_tree(work, base)
        git('add', '-A', '-f')
        git('commit', '-q', '-m', 'base')
        for child in work.iterdir():
            shutil.rmtree(child) if child.is_dir() else child.unlink()
        _write_tree(work, tree)
        git('add', '-A', '-f')
        patch = git(*bs.DIFF, '--cached', 'HEAD', text=False)
        return patch, git('write-tree').strip()


def real_submission(case):
    """(patch, tree oid, record) for a real paired_featurebench case: everything in the workspace except new files that
    running tests creates. Protected changes are sent and only recorded here; the grader alone puts those files back.
    A workspace that cannot be read (links, unsafe names, too large) still raises."""
    from agent import paired_featurebench as fb
    base, run = case.artifact.base, case.artifact.run
    rules, skipped = bs.Rules(**bs.rules_for(run['id'], run['commands'], run['tests'])), []

    def ignored(name):
        hit = rules.generated(name) and not any(b == name or b.startswith(name + '/') for b in base)
        if hit:
            skipped.append(name)
        return hit
    tree = fb.snapshot(Path(case.workspace), ignored=ignored)
    protected = sorted(n for n in tree.keys() | base.keys() if tree.get(n) != base.get(n) and rules.protected(n))
    return (*submission_from_trees(base, tree), dict(protected=protected, ignored=sorted(skipped)))


def real_adapters(*, loader=None, admit=None):
    """The merged adapters (#4068 open_case, #4070 run_client) as run_entry seams."""
    from agent import paired_client, paired_featurebench
    opener = partial(paired_featurebench.open_case, exact_prompt=True,
                     loader=paired_featurebench.load_case if loader is None else loader,
                     admit=paired_featurebench.runtime.admit if admit is None else admit)
    return dict(opener=opener,
                client=paired_client.run_client, submission=real_submission)


def bind_grade_job(grade_job, **fixed):
    """Adapt mt#5653's `blind_runner.grade_job` to run_entry's grader seam.

    `fixed` carries the grader-side inputs the controller never sees (image, spec, descriptor, descriptor_bytes,
    expectations, secret, base_sha256). The handoff's treeOid is the staged base tree; grade_job re-observes the
    baseline tree inside the offline container and holds on any mismatch. Returns {'blindId', 'sealed'}."""
    def grader(handoff, candidate, *, retirement, grader_writable, worker_writable):
        job = dict(handoff=handoff, candidate=candidate, retirement=retirement)
        sealed = grade_job(job, retirement=retirement, tree=handoff['treeOid'],
                           storage=dict(grader=grader_writable, worker=worker_writable), **fixed)
        return dict(blindId=handoff['blindId'], sealed=sealed)
    return grader


class Surface:
    """Wraps Grader.grade_candidate and records exactly what crosses the boundary, for the leak check."""

    def __init__(self, grader, forbidden):
        self.grader, self.forbidden, self.seen = grader, forbidden, []

    def __call__(self, handoff, candidate, **kw):
        # Attributed per field. Storage paths are operator directories the grader is given by design (they may
        # contain the word "minsky" through the study root) and say nothing about an arm, so they are not scanned.
        fields = dict(handoff=json.dumps(handoff, sort_keys=True).encode(),
                      retirement=json.dumps(kw.get('retirement'), sort_keys=True).encode(), candidate=candidate)
        leaks = sorted(f'{name}:{w}' for name, blob in fields.items() for w in self.forbidden
                       if w.encode() in blob)
        self.seen.append(dict(handoffKeys=sorted(handoff), kwKeys=sorted(kw), candidateBytes=len(candidate),
                              leaks=leaks))
        if leaks:  # fail closed BEFORE the grader sees any byte
            raise ValueError('leaked metadata in grader input: ' + ', '.join(leaks))
        return self.grader.grade_candidate(handoff, candidate, **kw)


def _pinned_input(record, public_root, name):
    """Bytes of the single pinned public input whose file name is NAME, re-hashed against the record's pin.
    A missing, duplicated or altered pin is Rejected: nothing is ever read from an unpinned path."""
    paths = [p for p in (record.get('publicInputs') or {}) if p.rsplit('/', 1)[-1] == name]
    if len(paths) != 1:
        raise pc.Rejected([f'expected exactly one pinned {name}, found {len(paths)}'])
    problem = pc.public_input_problem(public_root, paths[0])
    if problem:
        raise pc.Rejected([problem])
    data = Path(public_root, paths[0]).read_bytes()
    if hashlib.sha256(data).hexdigest() != record['publicInputs'][paths[0]]:
        raise pc.Rejected([f'pinned {name} bytes changed'])
    return data


def frozen_prompt(record, public_root):
    """The exact frozen task bytes the native client must receive."""
    return _pinned_input(record, public_root, 'instruction.md')


def load_base_archive(record, public_root, descriptor):
    """The frozen PUBLIC workspace archive bytes, pinned by the controller record and equal to the reviewed
    descriptor's baseArchiveSha256. Trusted preparation input for the grader; never part of a blind job."""
    data = _pinned_input(record, public_root, 'workspace.tar.gz')
    if hashlib.sha256(data).hexdigest() != descriptor.get('baseArchiveSha256'):
        raise pc.Rejected(['public archive does not match the reviewed descriptor baseArchiveSha256'])
    return data


GRADER_PARAMS = ('task', 'image', 'image_attestation', 'spec', 'descriptor_bytes', 'expectations', 'tree',
                 'secret', 'base_archive')


def require_grader_contract(cls):
    """Refuse a grader class that still has the earlier construction API (no loader attestation, no archive)."""
    import inspect
    params = inspect.signature(cls).parameters
    missing = [p for p in GRADER_PARAMS if p not in params]
    if missing:
        raise pc.Rejected([f'grader API is stale, missing parameters: {missing}'])
    return cls


def _private_root(workroot):
    root = Path(tempfile.mkdtemp(prefix='entry-', dir=workroot))
    root.chmod(0o700)
    for sub in ('case', 'client'):
        Path(root, sub).mkdir(mode=0o700)
    return root


def run_entry(entry, *, manifest, case_ids, digests, workroot, opener, client, submission, grader,
              grader_writable, records, public_root, env=None, retired=verify_retired,
              observed_tree=tree_oid, client_extra=None):
    """One entry's outcome: {'blindId', 'status', 'resolved'?, 'reason'?}. Never raises for a worker failure."""
    client_extra = client_extra or {}
    blind = entry['blindId']
    task = entry['task']
    check_env(os.environ if env is None else env)
    root = _private_root(workroot)
    workspace = None
    activation = None  # the client's own evidence (hooks, usage, trace result), kept for every outcome
    try:
        # Pinned public inputs are re-hashed and the record's digests validated before any client starts.
        # The record must be this entry's own: a coherent cross-case swap is refused before anything opens.
        if records[task].get('task') != task:
            raise pc.Rejected([f"controller record is for {records[task].get('task')!r}, not {task!r}"])
        pc.stage_worker(records[task], public_root)
        frozen = frozen_prompt(records[task], public_root).decode()
        with opener(manifest=manifest, case_id=case_ids[task], root=Path(root, 'case')) as case:
            workspace = Path(case.workspace)
            # The launched case must be the staged one: its tree has to equal the validated record's digest.
            if observed_tree(workspace) != records[task]['stagedTreeDigest']:
                return dict(blindId=blind, status='invalid', reason='launched workspace differs from staged tree')
            # The client is handed the frozen bytes or nothing: a case that rewrote the prompt is refused.
            if case.prompt != frozen:
                return dict(blindId=blind, status='invalid', reason='case prompt differs from frozen task bytes')
            result = client(workspace=workspace, root=Path(root, 'client'), prompt=frozen, dev=case.dev,
                            provider=entry['provider'], model=entry['modelCandidate'], effort=entry['effort'],
                            arm=entry['arm'], mode='probe', **client_extra)
            activation = dict(status=result.get('status'), reason=result.get('reason'),
                              evidence=result.get('evidence'))
            if result.get('status') != 'completed':
                return dict(blindId=blind, status='invalid', reason=f"client {result.get('status')}",
                            activation=activation)
            patch, _, *record = submission(case)
        # The case is closed here: its public service is stopped and its workspace removed.
        if not retired(root, workspace):
            return dict(blindId=blind, status='invalid', reason='worker retirement not verified',
                        activation=activation)
        handoff = dict(version=1, blindId=blind, task=task, baseSha256=digests[task]['baseSha256'],
                       graderSha256=digests[task]['graderSha256'],
                       patchSha256=hashlib.sha256(patch).hexdigest(),
                       treeOid=records[task]['baselineTreeOid'])
        pc.validate_handoff(handoff)
        verdict = grader(handoff, patch, retirement=dict(blindId=blind, workerRetired=True),
                         grader_writable=grader_writable, worker_writable=[str(root)])
        if verdict.get('blindId') != blind or 'sealed' not in verdict:
            return dict(blindId=blind, status='invalid', reason='grader returned no sealed verdict for this id',
                        activation=activation)
        return dict(blindId=blind, status='completed', sealed=verdict['sealed'], activation=activation,
                    **(dict(submission=record[0]) if record else {}))
    except pc.Rejected as exc:
        return dict(blindId=blind, status='invalid', reason='; '.join(exc.reasons), activation=activation)
    except Exception as exc:  # worker, teardown or grader failure: invalid, never a failed solve
        return dict(blindId=blind, status='invalid', reason=type(exc).__name__, activation=activation)


class Interrupted(Exception):
    """The run stopped early. Carries what finished and the pair accounting, with no half pair scored."""

    def __init__(self, outcomes, scored, invalid):
        super().__init__('run interrupted')
        self.outcomes, self.scored, self.invalid = outcomes, scored, invalid


def run_plan(manifest, schedule, approvals, evidence, pins_now, *, lock_dir, lock_wait_s=900, **seams):
    """Admit, then run entries serially. Returns (outcomes by blindId, scored pairs, invalid pairs, seal commitment).

    An interruption (KeyboardInterrupt included) stops the loop and raises Interrupted; entries that did not
    run have no outcome, so their pairs are invalid there and nothing is scored from a half pair.
    """
    outcomes = {}

    def launch(entry):
        outcomes[entry['blindId']] = run_entry(entry, manifest=manifest, **seams)

    interrupted = None
    try:
        # Admission runs first; locks are held only for an admitted plan, for the whole run.
        pc.admit(manifest, schedule, approvals, evidence, pins_now)
        with study_locks(lock_dir, wait_s=lock_wait_s):
            pc.dispatch(manifest, schedule, approvals, evidence, pins_now, launcher=launch)
    except pc.Rejected:
        raise
    except BaseException as exc:  # includes KeyboardInterrupt: account for what finished, then report it
        interrupted = exc
    # Seal first: the commitment covers every sealed verdict and is fixed before any join with arm labels.
    seals = {b: o['sealed'] for b, o in outcomes.items() if 'sealed' in o}
    commitment = seal_commitment(seals)
    scored, invalid = join_pairs(pc.select_schedule(schedule), outcomes, seals, commitment)
    if interrupted is not None:
        raise Interrupted(outcomes, scored, invalid) from interrupted
    return outcomes, scored, invalid, commitment


def seal_commitment(seals):
    """sha256 over the canonical sorted seals; recomputed at join time to prove nothing changed after sealing."""
    return hashlib.sha256(json.dumps(sorted(seals.items()), sort_keys=True, separators=(',', ':')).encode()
                          ).hexdigest()


def join_pairs(entries, outcomes, seals, commitment):
    """The operator join: the only place arm labels meet verdicts. Refuses a seal set that changed."""
    if seal_commitment(seals) != commitment:
        raise pc.Rejected(['sealed verdicts changed after the commitment'])
    # Verdicts come only from the committed seals; outcomes contribute status alone.
    return pc.pair_results(entries, {
        b: dict(status=o['status'], resolved=resolved_from_seal(seals.get(b))) for b, o in outcomes.items()})


def resolved_from_seal(seal):
    """True for a sealed 'pass', False for 'fail'; a 'hold' or any other shape is None (pair becomes invalid)."""
    verdict = (seal or {}).get('verdict')
    kind = verdict.get('verdict') if isinstance(verdict, dict) else None
    return {'pass': True, 'fail': False}.get(kind)
