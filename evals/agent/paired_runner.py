"""Runs one scheduled entry through stage -> client probe -> retirement -> independent grader (mt#5652).

Every collaborator is injected so the same code drives the real adapters and the offline synthetic controls:

    opener      agent.paired_featurebench.open_case      (#4068): context manager yielding a case
    client      agent.paired_client.run_client           (#4070): keyword-only, mode is always "probe"
    submission  case -> (patch bytes, tree oid)           verified patch against the frozen base
    grader      grade_candidate(handoff, candidate, ...)  (mt#5653): sees blind id, task, digests, patch only

Nothing here reads a credential or starts inference. The grader never receives an arm, provider, model, effort,
pair or schedule position, and is called only after the worker's workspace is gone.
"""
import contextlib, fcntl, hashlib, os, re, tempfile, time
from pathlib import Path
from agent import paired_controller as pc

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


def _private_root(workroot):
    root = Path(tempfile.mkdtemp(prefix='entry-', dir=workroot))
    root.chmod(0o700)
    for sub in ('case', 'client'):
        Path(root, sub).mkdir(mode=0o700)
    return root


def run_entry(entry, *, manifest, case_ids, digests, workroot, opener, client, submission, grader,
              grader_writable, env=None):
    """One entry's outcome: {'blindId', 'status', 'resolved'?, 'reason'?}. Never raises for a worker failure."""
    blind = entry['blindId']
    task = entry['task']
    check_env(os.environ if env is None else env)
    root = _private_root(workroot)
    workspace = None
    try:
        with opener(manifest=manifest, case_id=case_ids[task], root=Path(root, 'case')) as case:
            workspace = Path(case.workspace)
            result = client(workspace=workspace, root=Path(root, 'client'), prompt=case.prompt, dev=case.dev,
                            provider=entry['provider'], model=entry['modelCandidate'], effort=entry['effort'],
                            arm=entry['arm'], mode='probe')
            if result.get('status') != 'completed':
                return dict(blindId=blind, status='invalid', reason=f"client {result.get('status')}")
            patch, tree_oid = submission(case)
        # The case is closed here: its public service is stopped and its workspace removed.
        if workspace.exists():
            return dict(blindId=blind, status='invalid', reason='worker workspace still present')
        handoff = dict(version=1, blindId=blind, task=task, baseSha256=digests[task]['baseSha256'],
                       graderSha256=digests[task]['graderSha256'],
                       patchSha256=hashlib.sha256(patch).hexdigest(), treeOid=tree_oid)
        pc.validate_handoff(handoff)
        verdict = grader(handoff, patch, retirement=dict(blindId=blind, workerRetired=True),
                         grader_writable=grader_writable, worker_writable=[str(root)])
        if verdict.get('blindId') != blind or 'sealed' not in verdict:
            return dict(blindId=blind, status='invalid', reason='grader returned no sealed verdict for this id')
        return dict(blindId=blind, status='completed', sealed=verdict['sealed'])
    except pc.Rejected as exc:
        return dict(blindId=blind, status='invalid', reason='; '.join(exc.reasons))
    except Exception as exc:  # worker, teardown or grader failure: invalid, never a failed solve
        return dict(blindId=blind, status='invalid', reason=type(exc).__name__)


class Interrupted(Exception):
    """The run stopped early. Carries what finished and the pair accounting, with no half pair scored."""

    def __init__(self, outcomes, scored, invalid):
        super().__init__('run interrupted')
        self.outcomes, self.scored, self.invalid = outcomes, scored, invalid


def run_plan(manifest, schedule, approvals, evidence, pins_now, **seams):
    """Admit, then run entries serially. Returns (outcomes by blindId, scored pairs, invalid pairs).

    An interruption (KeyboardInterrupt included) stops the loop and raises Interrupted; entries that did not
    run have no outcome, so their pairs are invalid there and nothing is scored from a half pair.
    """
    outcomes = {}

    def launch(entry):
        outcomes[entry['blindId']] = run_entry(entry, manifest=manifest, **seams)

    interrupted = None
    try:
        pc.dispatch(manifest, schedule, approvals, evidence, pins_now, launcher=launch)
    except pc.Rejected:
        raise
    except BaseException as exc:  # includes KeyboardInterrupt: account for what finished, then report it
        interrupted = exc
    scored, invalid = pc.pair_results(pc.select_schedule(schedule), {
        b: dict(status=o['status'], resolved=o.get('sealed', {}).get('resolved')) for b, o in outcomes.items()})
    if interrupted is not None:
        raise Interrupted(outcomes, scored, invalid) from interrupted
    return outcomes, scored, invalid
