"""mt#5653: host-side offline grading runner and independent collector.

The candidate runs inside one fresh offline container (no network, no mounts, no capabilities, no credentials). The
HOST never reads candidate output as a verdict: it copies the pytest plugin's per-node report out of the STOPPED
container, authenticates it with a MAC whose key never enters a container, cross-checks it against pytest's own
summary line, and only then lets `blind_grader.grade` compare it with the independently derived expectations.
Docker operations must run under `held_locks` (architecture-probes then hard51-tools, mt5546's order).
"""
import base64, fcntl, io, json, os, re, shlex, signal, subprocess as sp, tarfile, time, uuid
from contextlib import contextmanager
from pathlib import Path
from agent import blind_grader as bg, blind_handoff as bh, blind_submission as bs

LOCKS = ('architecture-probes.lock', 'hard51-tools.lock')
PLUGIN = Path(__file__).with_name('blind_report_plugin.py')
SUBMISSION = Path(__file__).with_name('blind_submission.py')
OUT = '/tmp/blind-out'
SUMMARY_KEYS = ('passed', 'failed', 'skipped', 'xfailed', 'xpassed')


@contextmanager
def held_locks(root, timeout=None):
    """Exclusive advisory locks in the fixed order, held until the with-block ends (including child docker work).

    Waits indefinitely by default: contention with other agents is expected and never a reason to proceed unlocked.
    """
    held = []

    def fail(*_):
        raise TimeoutError('lock timeout')
    signal.signal(signal.SIGALRM, fail)
    try:
        for name in LOCKS:
            f = open(Path(root) / name, 'a')
            held.append(f)
            signal.alarm(timeout or 0)
            fcntl.flock(f, fcntl.LOCK_EX)
            signal.alarm(0)
        yield
    finally:
        signal.alarm(0)
        for f in reversed(held):
            f.close()


def bundle(files: dict) -> bytes:
    b = io.BytesIO()
    with tarfile.open(fileobj=b, mode='w') as t:
        for name, data in files.items():
            item = tarfile.TarInfo(name)
            item.size = len(data)
            item.mode = 0o644
            t.addfile(item, io.BytesIO(data))
    return b.getvalue()


def docker_bytes(*args, check=True) -> bytes:
    r = sp.run(['docker', *args], stdout=sp.PIPE, stderr=sp.PIPE, timeout=600)
    if check and r.returncode:
        raise RuntimeError(f'docker {args[0]} failed: {r.stderr.decode()[-300:]}')
    return r.stdout


def copy_out(cid: str, path: str):
    """One file from a STOPPED container, or None when absent."""
    r = sp.run(['docker', 'cp', f'{cid}:{path}', '-'], stdout=sp.PIPE, stderr=sp.DEVNULL, timeout=600)
    if r.returncode:
        return None
    with tarfile.open(fileobj=io.BytesIO(r.stdout)) as t:
        member = next((m for m in t if m.isfile()), None)
        return t.extractfile(member).read() if member else None


def run_container(image: str, files: dict, script: str, collect: list, timeout: int = 900) -> dict:
    """Run `script` in a fresh offline container fed only by a stdin tar; return exit, log, collected files."""
    name = 'bg5653-' + uuid.uuid4().hex[:14]
    argv = bg.container_argv(image, name)
    violations = bg.isolation_violations(argv, image)
    if violations:
        raise RuntimeError(f'isolation policy violated: {violations}')
    cid = sp.check_output(argv, timeout=120).decode().strip()
    try:
        p = sp.Popen(['docker', 'start', '-ai', cid], stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.STDOUT)
        timed_out = False
        try:
            log, _ = p.communicate(bundle({**files, 'run.sh': script.encode()}), timeout=timeout)
        except sp.TimeoutExpired:
            docker_bytes('kill', cid, check=False)
            log, _ = p.communicate()
            timed_out = True
        state = json.loads(docker_bytes('inspect', '--format', '{{json .State}}', cid))
        return dict(exit=p.returncode, log=log, timedOut=timed_out, oomKilled=state.get('OOMKilled', False),
                    files={path: copy_out(cid, path) for path in collect})
    finally:
        docker_bytes('rm', '-f', cid, check=False)


def setup_script(spec: dict) -> str:
    """Replay of the pinned task's LV1 image setup, then the baseline tree id (mirrors mt5546/bin/trial.py)."""
    paths = shlex.join(x for x in spec['source'] if x not in spec['tests'])
    tests = shlex.join(spec['tests'])
    steps = '\n'.join('(cd / && ' + s + ')' for s in spec['steps'])
    return f'''set -eo pipefail
cd /testbed
echo "HEAD=$(git rev-parse HEAD)"
sha256sum {tests} >/tmp/gold.tests
sha256sum {paths} >/tmp/gold.source
git apply --check /tmp/setup_patch.diff || echo needs_upstream_fallback
{steps}
cd /testbed
cp /tmp/image_baseline_diff_hash.txt /tmp/before
git -c user.name=bench -c user.email=bench@example.invalid add -f -- {paths}
tree=$(git write-tree)
git reset -q HEAD -- {paths}
echo "TREE=$tree"
set +e
'''


def phase_command(command: str) -> str:
    """The reviewed descriptor command, run through the structured reporter instead of pytest-pretty's output."""
    assert command.startswith('pytest '), command
    return 'pytest -p blindreport -p no:cacheprovider ' + command[len('pytest '):]


def grading_script(spec: dict, descriptor: dict) -> str:
    """Setup, then `blind_submission.py` (applies the submission and puts the reviewed test files back), then the tests.
    That step runs the image's own Python in isolated mode, before anything from the submission can run."""
    cmds = dict(zip(('f2p', 'p2p'), descriptor['commandsForReview']))
    runs = ''.join(f'''BLIND_REPORT={OUT}/{ph}.jsonl {phase_command(cmd)} >{OUT}/{ph}.out 2>&1
echo "EXIT_{ph.upper()}=$?"
''' for ph, cmd in cmds.items())
    return setup_script(spec) + f'''mkdir -p {OUT} /tmp/blind
cp /tmp/blindreport.py /tmp/blind/blindreport.py
git ls-tree -r -z --name-only "$tree" >/tmp/baseline.files
/opt/miniconda3/bin/python -IS /tmp/blind_submission.py /testbed /tmp
submission_rc=$?
printf '\\nSUBMISSION_RC=%d\\n' "$submission_rc"
if [ "$submission_rc" -ne 0 ]; then exit "$submission_rc"; fi
source /opt/miniconda3/bin/activate testbed
sha256sum -c /tmp/gold.tests >/dev/null 2>&1
echo "GOLD_TESTS_RC=$?"
export PYTHONPATH=/tmp/blind PYTHONDONTWRITEBYTECODE=1
{runs}'''


def marker(log: bytes, key: str):
    m = re.findall(rb'^' + key.encode() + rb'=(\S*)\s*$', log, re.M)
    return m[-1].decode() if m else None


def unique_fields(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError('duplicate submission field')
    return fields


def submission_record(log: bytes) -> dict:
    """Only the trusted protection process supplies the record. Count malformed repeats too."""
    lines = [line for line in log.splitlines() if line.lstrip().startswith(b'SUBMISSION=')]
    try:
        line, = lines
        if not line.startswith(b'SUBMISSION='):
            raise ValueError('unexpected prefix')
        raw = base64.b64decode(line.removeprefix(b'SUBMISSION='), validate=True)
        record = json.loads(raw, object_pairs_hook=unique_fields)
        if (not isinstance(record, dict) or set(record) != {'graded', 'leftOut', 'ignored', 'replaced'}
                or any(not isinstance(paths, list) or any(not isinstance(p, str) for p in paths)
                       for paths in record.values())):
            raise ValueError('unexpected submission record')
        return record
    except (ValueError, RecursionError) as exc:
        raise bg.EvidenceError('no single valid record of the applied submission') from exc


def protected_submission(result: dict) -> dict:
    """Require independent shell success before interpreting any candidate-controlled test evidence."""
    log = result['log']
    lines = log.splitlines()
    status = [line for line in lines if line.lstrip().startswith(b'SUBMISSION_RC=')]
    if status != [b'SUBMISSION_RC=0']:
        if len(status) == 1 and re.fullmatch(rb'SUBMISSION_RC=[1-9][0-9]{0,2}', status[0]):
            code = int(status[0].split(b'=')[1])
            raise bg.EvidenceError(f'submission protection failed (exit {code})')
        raise bg.EvidenceError('missing or ambiguous submission protection status')
    record = submission_record(log)
    before = lines[:lines.index(status[0])]
    if not any(line.startswith(b'SUBMISSION=') for line in before):
        raise bg.EvidenceError('late submission record')
    if any(line.startswith((b'GOLD_TESTS_RC=', b'EXIT_')) for line in before):
        raise bg.EvidenceError('late submission protection status')
    for phase in bg.PHASES:
        output = result['files'].get(f'{OUT}/{phase}.out') or b''
        if any(line.lstrip().startswith(b'SUBMISSION=') for line in output.splitlines()):
            raise bg.EvidenceError('unexpected submission record in test output')
    return record


def pytest_summary(out: bytes) -> dict:
    """Counts from pytest's final summary line (or {} when absent)."""
    text = out.decode('utf-8', 'replace')
    if 'Results (' in text:  # pytest-pretty replaces the summary line with an indented "N status" block
        block = text.rsplit('Results (', 1)[1].splitlines()[1:]
        counts = {k: int(n) for n, k in (re.fullmatch(r'\s+(\d+) (passed|failed|skipped|xfailed|xpassed|errors?)', l).groups()
                                          for l in block if re.fullmatch(r'\s+(\d+) (passed|failed|skipped|xfailed|xpassed|errors?)', l))}
        if 'errors' in counts:
            counts['error'] = counts.pop('errors')
        return counts
    for line in reversed(text.splitlines()):
        if re.search(r'\bin \d+(\.\d+)?s\b', line) and re.search(r'\d+ (passed|failed|skipped|error|xfailed|xpassed)', line):
            counts = {k: int(n) for n, k in re.findall(r'(\d+) (passed|failed|skipped|xfailed|xpassed|errors?)', line)}
            if 'errors' in counts:
                counts['error'] = counts.pop('errors')
            return counts
    return {}


def cross_check(observed: dict, summary: dict, collect_skipped: int = 0) -> list:
    """Disagreements between the authenticated per-node report and pytest's own summary."""
    counts = {'skipped': collect_skipped} if collect_skipped else {}  # skipped modules count in pytest's summary
    for st in observed.values():
        counts[st] = counts.get(st, 0) + 1
    bad = [f'{k}:{counts.get(k, 0)}!={summary.get(k, 0)}' for k in SUMMARY_KEYS if counts.get(k, 0) != summary.get(k, 0)]
    if bool(counts.get('error')) != bool(summary.get('error')):
        bad.append('error-presence')
    return bad


def collect(result: dict, secret: bytes, blind_id: str) -> tuple:
    """(node->status per phase, reasons). Under the ordinary-pytest trust model (ask#14138 option A) a report that
    is missing, malformed, incomplete (no SessionFinish) or inconsistent with pytest's own summary is MISSING
    EVIDENCE: EvidenceError -> an unscored hold, never a scored fail. Only complete, consistent evidence is graded,
    and real assertion failures in it stay scored."""
    out, reasons = {}, []
    for ph in bg.PHASES:
        raw, summary_out = result['files'].get(f'{OUT}/{ph}.jsonl'), result['files'].get(f'{OUT}/{ph}.out')
        if marker(result['log'], f'EXIT_{ph.upper()}') is None:
            raise bg.EvidenceError(f'{ph}: run never started')
        try:
            if raw is None or summary_out is None:
                raise bg.EvidenceError('report missing')
            body = '\n'.join(l for l in raw.decode().splitlines() if l.strip())
            trailer = json.dumps({'$report_type': 'Trusted', 'nonce': bg.trusted_nonce(secret, blind_id, body)})
            observed = bg.parse_report_log(body + '\n' + trailer, secret, blind_id)
        except (bg.EvidenceError, ValueError, KeyError, TypeError, AttributeError) as e:
            raise bg.EvidenceError(f'{ph}: report unusable ({type(e).__name__}: {e})'[:240]) from e
        summary = pytest_summary(summary_out)
        if not summary:
            raise bg.EvidenceError(f'{ph}: no recognized pytest summary')
        try:
            facts = bg.session_facts(body)
        except ValueError as e:
            raise bg.EvidenceError(f'{ph}: report unusable ({e})') from e
        status, shell = facts['exitstatus'], marker(result['log'], f'EXIT_{ph.upper()}')
        failing = any(v in ('failed', 'error') for v in observed.values())
        complete = ((status == 0 and not failing) or (status == 1 and failing)
                    or (status == 2 and facts['collectFailed'] and failing)  # complete session with collection errors
                    or (status == 5 and not observed and not facts['testReports']))  # nothing collected: no test records at all
        if shell != str(status) or not complete:
            raise bg.EvidenceError(f'{ph}: session did not complete consistently (pytest {status}, shell {shell})')
        mismatch = cross_check(observed, summary, facts['collectSkipped'])
        if mismatch:
            raise bg.EvidenceError(f'{ph}: report disagrees with pytest summary {mismatch}')
        out[ph] = observed
    return out, reasons


def execute(image: str, spec: dict, descriptor: dict, patch: bytes, secret: bytes, blind_id: str) -> dict:
    """One graded execution: observed per-node maps plus trusted markers; hold-worthy evidence raises."""
    files = {'setup_patch.diff': spec['files']['setup_patch.diff'], 'test_patch.diff': spec['files']['test_patch.diff'],
             'input.diff': patch, 'blindreport.py': PLUGIN.read_bytes(), 'blind_submission.py': SUBMISSION.read_bytes(),
             'rules.json': json.dumps(bs.rules_for(spec['id'], descriptor['commandsForReview'],
                                                   spec['tests'])).encode()}
    result = run_container(image, files, grading_script(spec, descriptor),
                           [f'{OUT}/{ph}.{ext}' for ph in bg.PHASES for ext in ('jsonl', 'out')])
    if result['timedOut'] or result['oomKilled']:
        raise bg.EvidenceError('container timed out or was OOM-killed')
    marks = {k: marker(result['log'], k) for k in ('HEAD', 'TREE', 'APPLY_RC', 'CANONICAL_RC', 'GOLD_TESTS_RC')}
    if not marks['TREE']:
        raise bg.EvidenceError('setup did not complete (no baseline tree)')
    submission = protected_submission(result)
    try:
        observed, reasons = collect(result, secret, blind_id)
    except bg.EvidenceError as e:
        e.submission = submission  # a held job still says what was left out
        raise
    tails = {ph: (result['files'].get(f'{OUT}/{ph}.out') or b'')[-1500:].decode('utf-8', 'replace') for ph in bg.PHASES}
    return dict(observed=observed, markers=marks, log=result['log'], reasons=reasons, tails=tails, submission=submission)


def verdict_for(run: dict, expectations: dict, handoff_tree: str, descriptor: dict) -> dict:
    """Apply the grading rules to one execution; patch-shape failures dominate the per-node comparison."""
    m, reasons = run['markers'], list(run['reasons'])
    if m['TREE'] != handoff_tree:
        raise bg.EvidenceError('baseline tree differs from the handoff treeOid')
    if m['HEAD'] != descriptor['baseRevision']:
        raise bg.EvidenceError('executed base revision differs from the reviewed descriptor')
    if m['APPLY_RC'] != '0':
        reasons.append('patch-did-not-apply')
    if m['CANONICAL_RC'] != '0':
        reasons.append('patch-not-canonical')
    if m['GOLD_TESTS_RC'] != '0':
        reasons.append('tests-differ-from-gold')
    verdict = bg.grade(expectations, run['observed'])
    if reasons and verdict['verdict'] != 'hold':
        return dict(verdict='fail', reasons=reasons + verdict['reasons'], mismatchCount=verdict.get('mismatchCount', 0))
    return verdict


def grade_job(job: dict, *, image: str, spec: dict, descriptor: dict, descriptor_bytes: bytes, expectations: dict,
              secret: bytes, base_sha256: str, tree: str, retirement: dict, storage: dict) -> dict:
    """Release-check the handoff, execute offline, and return a sealed verdict. Raises HandoffError on refusal;
    missing or inconsistent evidence becomes a sealed `hold`."""
    patch = bh.release_candidate(job['handoff'], candidate=job['candidate'], base_sha256=base_sha256,
                                 descriptor_bytes=descriptor_bytes, observed_tree_oid=tree,
                                 retirement=job['retirement'], grader_writable=storage['grader'],
                                 worker_writable=storage['worker'])
    blind_id = job['handoff']['blindId']
    submission = None
    try:
        run = execute(image, spec, descriptor, patch, secret, blind_id)
        submission = run['submission']
        verdict = verdict_for(run, expectations, job['handoff']['treeOid'], descriptor)
    except bg.EvidenceError as e:
        submission = submission or e.submission
        verdict = dict(verdict='hold', reasons=[f'evidence: {e}'])
    return bg.seal(blind_id, {**verdict, 'submission': submission})


def verify_base_archive(archive: bytes, descriptor: dict) -> str:
    """Raw bytes of the frozen public base archive, checked against the reviewed case's baseArchiveSha256. Returns
    the verified digest; any other bytes are refused. (The archive is not re-derived from the image: tar/gzip output
    depends on file mtimes, so only the original frozen bytes are evidence.)"""
    digest = bh.sha256(archive)
    if digest != descriptor.get('baseArchiveSha256'):
        raise bh.HandoffError('base archive bytes do not match the reviewed descriptor baseArchiveSha256')
    return digest


def inspect_image_id(image: str) -> str:
    """The local image's content id as Docker reports it now."""
    return docker_bytes('image', 'inspect', '--format', '{{.Id}}', image).decode().strip()


def verify_image_binding(image: str, attestation: dict, descriptor: dict, inspect) -> None:
    """The executed image must be the one a TRUSTED loader verified against the reviewed manifest digest: the
    attestation (id, repo, manifest) comes from that loader, never from the descriptor or the candidate, and the
    live Docker id must equal the attested id. The descriptor only names which reviewed reference is expected."""
    manifest = attestation.get('manifest', '')
    if (attestation.get('id') != image or not re.fullmatch(r'sha256:[0-9a-f]{64}', manifest)
            or attestation.get('repo') != descriptor.get('graderImage')
            or not attestation['repo'].endswith('@' + manifest)):
        raise bh.HandoffError('image attestation does not match the loaded image and the reviewed graderImage')
    if inspect(image) != image:
        raise bh.HandoffError('live image id differs from the trusted loader attestation')


class Grader:
    """Per-task grader the controller holds: one prepared task (image, reviewed descriptor, expectations, baseline
    tree) plus the host-only MAC secret. `grade_candidate` is the controller's callable contract."""

    def __init__(self, *, task: str, image: str, image_attestation: dict, spec: dict, descriptor_bytes: bytes,
                 expectations: dict, tree: str, secret: bytes, base_archive: bytes, inspect=None):
        self.task, self.image, self.spec, self.tree, self._secret = task, image, spec, tree, secret
        self.descriptor_bytes, self.descriptor = descriptor_bytes, json.loads(descriptor_bytes)
        # trusted preparation input, supplied apart from any blind job: the frozen PUBLIC workspace.tar.gz bytes
        self.base_sha256 = verify_base_archive(base_archive, self.descriptor)
        self._inspect = inspect or inspect_image_id
        verify_image_binding(image, image_attestation, self.descriptor, self._inspect)
        self.expectations = expectations
        self.ledger, self.closed = [], False

    def grade_candidate(self, handoff: dict, candidate: bytes, *, retirement: dict, grader_writable: list,
                        worker_writable: list) -> dict:
        """Returns {"blindId", "sealed"}; raises on refusal (HandoffError) or any unexpected failure, which the
        controller treats as an INVALID result for that blindId, never a failed solve."""
        bh.validate_handoff(handoff)
        if self.closed:
            raise bh.HandoffError('ledger is closed: the pre-label commitment was already taken')
        if handoff['task'] != self.task:
            raise bh.HandoffError('handoff task does not match this grader')
        live = self._inspect(self.image)  # the image must still be the one the trusted loader verified
        if live != self.image:
            raise bh.HandoffError('image id changed since the trusted load')
        job = dict(handoff=handoff, candidate=candidate, retirement=retirement)
        sealed = grade_job(job, image=self.image, spec=self.spec, descriptor=self.descriptor,
                           descriptor_bytes=self.descriptor_bytes, expectations=self.expectations, secret=self._secret,
                           base_sha256=self.base_sha256, tree=self.tree, retirement=retirement,
                           storage=dict(grader=grader_writable, worker=worker_writable))
        self.ledger.append(sealed)
        return dict(blindId=handoff['blindId'], sealed=sealed)

    def commit(self) -> str:
        """Close the ledger and return the commitment over every seal it holds. The controller records this value
        before it reveals any label; the join then refuses any seal set that differs from it."""
        self.closed = True
        return bg.commit_seals(self.ledger)
