"""Exercise a single disabled proposal entry with synthetic processes and evidence only."""

from copy import deepcopy
import hashlib
import secrets
import time

from agent import paired_comparison as comparison
from agent.paired_controller import validate_handoff
from agent.paired_cutoff import supervise
from agent.paired_evidence import count_gap_only
from agent.paired_launch_controls import ScriptedClient
from agent.paired_local_lease import Lease, retired
from agent.paired_local_receiver import Receiver, ReceiverError
from agent.paired_route import require_route
from agent.paired_timing import assess_timing

NANOSECONDS = 1_000_000_000
CONTROL_SECONDS = 3600
SCOPE = 'local-synthetic-only'
# Exercise thresholds only. The study must set its own thresholds before launch.
TIMING = dict(max_host_load=0.5, max_docker_load=0.5, max_gap_ns=NANOSECONDS)


def _entry(plan, key):
    if not comparison.is_digest(key, 32):
        raise ValueError('invalid selection')
    rows = [item for item in plan['schedule'] if item['blindId'] == key]
    if len(rows) != 1:
        raise ValueError('expected one trial')
    return rows[0]


def _expected(entry, pins, digest):
    return dict(client=entry['provider'], model=entry['modelCandidate'], effort=entry['effort'],
                arm=entry['arm'], trial_id=entry['blindId'], plan_digest=digest,
                image_digest=comparison.hash_json(['synthetic image', pins['baseSha256']]),
                sandbox_digest=pins['isolationSha256'])


def fixture(plan, key, *, now_ns, approve_synthetic):
    """Make explicit fake inputs for the local control. No grant exists for real use."""
    if approve_synthetic is not True or type(now_ns) is not int or now_ns < 0:
        raise ValueError('explicit synthetic approval and timestamp required')
    entry = _entry(plan, key)
    expected = _expected(entry, plan['cases'][entry['task']], comparison.commitment(plan))
    route = dict(expected, issued_ns=now_ns, expires_ns=now_ns + CONTROL_SECONDS * NANOSECONDS,
                 allowed=True, subscription=True, paid_fallback=False, credits=False, overage=False,
                 api_key=False, login_in_sandbox=False, native_access=True,
                 hooks_enabled=entry['arm'] == 'minsky')
    samples = [
        dict(trial_id=key, phase=phase, observed_ns=now_ns + offset * NANOSECONDS,
             host_load=0.1, docker_load=0.1, container_ids=['outside'] + ([key] if offset == 1 else []))
        for offset, phase in enumerate(('before', 'active', 'after'))
    ]
    return dict(approval=dict(scope=SCOPE, route=route), observed=route.copy(), samples=samples)


def _approved(expected, approval, observed, now_ns):
    if (type(approval) is not dict or set(approval) != {'scope', 'route'}
            or approval['scope'] != SCOPE):
        raise ValueError('only a local synthetic control is supported')
    require_route(expected, approval['route'], now_ns=now_ns)
    require_route(expected, observed, now_ns=now_ns)


def _submission(workspace, guarded):
    # A control produces fixed bytes. Never take arbitrary content out of a workspace.
    expected = {'candidate'} if guarded else {'candidate', 'guard-probe'}
    if {p.name for p in workspace.iterdir()} != expected:
        raise ValueError('unverified edit or guard outcome')
    for name in expected:
        path = workspace / name
        if path.is_symlink() or not path.is_file() or path.stat().st_nlink != 1:
            raise ValueError('unexpected control file')
        with path.open('rb') as stream:
            if stream.read(32) != b'control edit\n':
                raise ValueError('invalid edit')
    return b'control edit\n'


class _Control:
    """The supervisor owns the two pipes. No client can open or resume meter access."""

    def __init__(self, key, lease, receiver, guarded, check):
        self.key = key
        self.lease = lease
        self.receiver = receiver
        self.guarded = guarded
        self.check = check
        self.pending = None
        self.transcript = None
        self.patch = None
        self.client = None

    def _admit(self, kind):
        if self.pending is not None:
            raise ValueError('prior request still open')
        self.check()
        key = secrets.token_hex(32)
        self.lease.meter.admit(key, kind)
        self.pending = key, kind
        # Recording the intention can block. Recheck before releasing it to the receiver.
        self.check()
        self.receiver.deliver(self.key, key, kind)

    def _complete(self, kind):
        if self.pending is None or kind != self.pending[1]:
            raise ValueError('acknowledgement does not match')
        self.lease.meter.complete(self.pending[0])
        self.pending = None

    def _permit(self, action):
        self.check()
        return action == 'ordinary' or (action == 'protected' and not self.guarded)

    def wait(self, budget_ns):
        with ScriptedClient(self.lease.workspace) as client:
            self.client = client
            event = client.wait(budget_ns, self._admit, self._complete, self._permit)
        if event == 'completed':
            self.check()
            self.patch = _submission(self.lease.workspace, self.guarded)
        return event

    def revoke(self, trial):
        if trial != self.key or self.lease.revoke() is not True:
            return False
        try:
            self.transcript = self.receiver.close()
        except ReceiverError:
            # A failed close reaps the receiver. There is no usable transcript.
            self.transcript = None
        return self.receiver.exited

    def retire(self, trial):
        if trial != self.key or (self.client is not None and not self.client.exited):
            return False
        return self.lease.retire()


def _result(entry, pins, expected, control, cutoff, samples):
    key = entry['blindId']
    meter = control.lease.meter
    counts = meter.reconcile(control.transcript) if cutoff['revoked'] else {
        'complete': False, 'reasons': ['revocation unconfirmed'], 'admitted': None, 'counts': None}
    timing = assess_timing(samples, trial_id=key, owned_ids=[key], **TIMING)
    policy = dict(transport='private-pipes', permissions='control-edits-only',
                  toolsSha256=pins['toolsSha256'], sandboxDigest=expected['sandbox_digest'],
                  imageDigest=expected['image_digest'],
                  codexSandbox='off' if entry['provider'] == 'codex' else 'n/a')
    status = {'deadline': 'timeout', 'lost': 'interrupted'}.get(cutoff['reason'], 'invalid')
    # Keep a verified patch when only the receipt count differs. Never infer a
    # closed connection or a completed request from matching identifiers.
    gap = count_gap_only(counts['admitted'], control.transcript, counts['reasons'])
    ok = (cutoff['complete'] and cutoff['revoked'] and cutoff['retired']
          and (counts['complete'] or gap) and control.patch is not None
          and retired(control.lease.folder.parent, key)
          and counts['counts'] == dict(warmup=1, discovery=1, model=1, nested=1))
    # Preserve known IDs from failed attempts too. A different trial cannot claim them.
    record = dict(blindId=key, status=status, admittedIds=deepcopy(counts['admitted']),
                  observedIds=deepcopy(control.transcript))
    handoff = None
    if ok:
        patch_digest = hashlib.sha256(control.patch).hexdigest()
        record = dict(entry, status='completed', model=expected['model'], seconds=CONTROL_SECONDS,
                      casePins=deepcopy(pins), treatment='verified' if control.guarded else 'absent',
                      isolated=True, revoked=True, retired=True, fallback=False,
                      accountingComplete=counts['complete'], accountingReasons=counts['reasons'].copy(),
                      admitted=len(counts['admitted']), observed=len(control.transcript),
                      admittedIds=counts['admitted'].copy(), observedIds=control.transcript.copy(),
                      patchSha256=patch_digest)
        handoff = validate_handoff(dict(version=1, blindId=key, task=entry['task'],
                                        patchSha256=patch_digest, treeOid=pins['treeOid'],
                                        baseSha256=pins['baseSha256'], graderSha256=pins['graderSha256']))
    return dict(synthetic=True, launch=False, scored=False, observation=record, handoff=handoff,
                patch=control.patch if ok else None, timing=timing, samples=deepcopy(samples),
                accounting=counts, cutoff=cutoff, policy=policy, tokenUsage=None)


def run_control(root, plan, key, *, commitment, original_profiles, approval, observed,
                samples, clock_ns=time.monotonic_ns):
    """Accept only a matching synthetic fixture. This is never a live admission path."""
    comparison.verify_plan(plan, commitment, original_profiles=original_profiles)
    example = comparison.example_inputs()
    if (plan['cases'] != example['cases'] or plan['seconds'] != CONTROL_SECONDS
            or not all(p in example['participants'] for p in plan['participants'])):
        raise ValueError('only illustrative profiles and pins are valid for the offline control')
    entry = deepcopy(_entry(plan, key))
    pins = deepcopy(plan['cases'][entry['task']])
    expected = _expected(entry, pins, commitment)
    previous = 0

    def read_clock():
        nonlocal previous
        now = clock_ns()
        if type(now) is not int or now < previous:
            raise ValueError('invalid or regressed clock')
        previous = now
        return now

    start = read_clock()
    _approved(expected, approval, observed, start)
    deadline = min(start + CONTROL_SECONDS * NANOSECONDS,
                   approval['route']['expires_ns'], observed['expires_ns'])

    def check():
        now = read_clock()
        if now >= deadline:
            raise TimeoutError('control outside approval interval')
        _approved(expected, approval, observed, now)

    with Lease(root, key) as lease, Receiver(key) as receiver:
        control = _Control(key, lease, receiver, entry['arm'] == 'minsky', check)
        cutoff = supervise(trial_id=key, deadline_ns=deadline, clock_ns=read_clock,
                           wait_event=control.wait, revoke=control.revoke, retire=control.retire)
        return _result(entry, pins, expected, control, cutoff, samples)
