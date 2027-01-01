"""mt#5653: offline blind grading: isolation policy, per-node verdicts, sealing, and the independent join.

Pure functions only. Nothing here starts a container: `container_argv` builds the argv a disposable offline run would
use and `isolation_violations` audits any argv against the policy. Candidate execution happens elsewhere; this module
only consumes the trusted runner's structured per-node report (pytest-reportlog JSON lines), never candidate output.
"""
import hashlib, hmac, json, os, re
from pathlib import Path
from agent.blind_handoff import canonical, order_leak, sha256, TASKS

PHASES = ('f2p', 'p2p')
SECRET_ENV = ('KEY', 'TOKEN', 'SECRET', 'PASSWORD', 'API', 'CREDENTIAL', 'ANTHROPIC', 'OPENAI', 'AWS_', 'GITHUB')
FORBIDDEN_MOUNT_PARTS = ('allocation', 'controller', 'supervisor', 'sibling', '.ssh', '.aws', '.config',
                         'minsky-eval-runs', '/agent/', 'docker.sock')


# ---- isolation ----------------------------------------------------------------------------------------------------

TAIL = ['-ec', 'tar -xmf - -C /tmp && bash /tmp/run.sh']
FIXED_ENV = ('PIP_NO_INDEX=1', 'PIP_DISABLE_PIP_VERSION_CHECK=1', 'PYTHONPATH=')


def container_argv(image: str, name: str) -> list:
    """Offline disposable container: no network, no mounts, no capabilities, fixed env; input arrives on stdin."""
    if not re.search(r'(@|^)sha256:[0-9a-f]{64}$', image):
        raise ValueError('grader image must be pinned by digest (repo@sha256:... or a loaded image id)')
    return ['docker', 'create', '-i', '--name', name, '--platform=linux/amd64', '--pull=never', '--network=none',
            '--memory=8g', '--memory-swap=8g', '--cpus=2', '--pids-limit=256', '--security-opt=no-new-privileges',
            '--cap-drop=ALL', *[x for e in FIXED_ENV for x in ('--env', e)], '--workdir=/', '--entrypoint=/bin/bash',
            image, *TAIL]


def isolation_violations(argv: list, expected_image: str, env: dict = None) -> list:
    """Every way an argv/env breaks the offline-grader policy; empty means compliant.

    The only compliant argv is `container_argv(expected_image, <name>)`: it carries no -v/--mount, no device, no
    added env and no host namespace, and its image is the reviewed descriptor image (an unreviewed digest differs).
    """
    bad = []
    name = argv[argv.index('--name') + 1] if '--name' in argv[:-1] else ''
    try:
        canonical_argv = container_argv(expected_image, name)
    except ValueError:
        return ['expected-image-not-pinned']
    if argv != canonical_argv:
        bad.append('argv-not-canonical')
    flat = ' '.join(argv)
    for flag, why in (('-v', 'mount'), ('--volume', 'mount'), ('--mount', 'mount'), ('--volumes-from', 'mount'),
                      ('--privileged', 'privileged'), ('--device', 'device'), ('--add-host', 'host-injection'),
                      ('--pid', 'host-namespace'), ('--ipc', 'host-namespace'), ('--env-file', 'env-file')):
        if any(a == flag or a.startswith(flag + '=') for a in argv):
            bad.append(f'forbidden:{why}')
    if '--network=none' not in argv:
        bad.append('network-not-disabled')
    if 'docker.sock' in flat:
        bad.append('docker-socket')
    if image_of(argv) != expected_image:
        bad.append('image-not-the-reviewed-grader-image')
    bad += [f'secret-env:{k}' for k in (env or {}) if any(x in k.upper() for x in SECRET_ENV)]
    return sorted(set(bad))


def image_of(argv: list):
    return next((a for a in argv if re.search(r'(@|^)sha256:[0-9a-f]{64}$', a)), None)


def path_denied(path, allowed_roots) -> bool:
    """True when `path` (symlinks resolved) is not inside an allowed root or names a forbidden location."""
    real = Path(os.path.realpath(path))
    inside = any(real == Path(os.path.realpath(r)) or Path(os.path.realpath(r)) in real.parents for r in allowed_roots)
    return (not inside) or any(part in str(real).lower() + '/' for part in FORBIDDEN_MOUNT_PARTS)


# ---- per-node results ---------------------------------------------------------------------------------------------

class EvidenceError(ValueError):
    submission = None  # the record of what was applied, when the failure came after that step


def trusted_nonce(secret: bytes, blind_id: str, body: str = '') -> str:
    """MAC over the job id and the exact report body; the secret lives only with the trusted collector."""
    return hmac.new(secret, blind_id.encode() + b'\0' + body.encode(), hashlib.sha256).hexdigest()


def session_facts(text: str) -> dict:
    """Facts about the pytest SESSION in an already-authenticated report: its exit status and whether any
    collector failed. Raises EvidenceError when there is no integer exit status."""
    rows = [json.loads(l) for l in text.splitlines() if l.strip()]
    if any('submissionMarker' in row for row in rows):
        raise EvidenceError('unexpected submission record in captured test output')
    finish = [r for r in rows if r.get('$report_type') == 'SessionFinish']
    if len(finish) != 1 or not isinstance(finish[0].get('exitstatus'), int) or isinstance(finish[0]['exitstatus'], bool):
        raise EvidenceError('report has no single integer SessionFinish exitstatus')
    return dict(exitstatus=finish[0]['exitstatus'],
                collectFailed=any(r.get('$report_type') == 'CollectReport' and r.get('outcome') == 'failed' for r in rows),
                testReports=sum(r.get('$report_type') == 'TestReport' for r in rows),
                collectSkipped=sum(r.get('$report_type') == 'CollectReport' and r.get('outcome') == 'skipped' for r in rows))


def parse_report_log(text: str, secret: bytes, blind_id: str) -> dict:
    """pytest-reportlog JSON lines -> {nodeid: status}. Statuses: passed failed error skipped xfailed xpassed.

    The trusted collector reads the report from outside the candidate container after the process has exited and
    appends one final `Trusted` record: an HMAC (key held only by the collector) over the job id and the exact body.
    Any edit to the rows, or a trailer from another job, fails the check. Conflicting duplicates are tampering.
    """
    lines = [l for l in text.splitlines() if l.strip()]
    rows = [json.loads(l) for l in lines]
    body = '\n'.join(lines[:-1])
    if (not rows or rows[-1].get('$report_type') != 'Trusted'
            or not hmac.compare_digest(str(rows[-1].get('nonce')), trusted_nonce(secret, blind_id, body))):
        raise EvidenceError('report is missing a valid trusted trailer for this job and body')
    if sum(r.get('$report_type') == 'Trusted' for r in rows) != 1:
        raise EvidenceError('multiple trusted trailers')
    if not any(r.get('$report_type') == 'SessionFinish' for r in rows):
        raise EvidenceError('report has no SessionFinish record')
    phases = {}
    for r in rows:
        kind = r.get('$report_type')
        if kind not in ('TestReport', 'CollectReport'):
            continue
        node = r.get('nodeid')
        if not node or '::' not in node and kind == 'TestReport':
            continue
        if kind == 'CollectReport':
            if r.get('outcome') == 'failed':
                phases.setdefault(node, []).append('error')
            continue
        when, outcome, xf = r.get('when'), r.get('outcome'), 'wasxfail' in r
        if when == 'call':
            phases.setdefault(node, []).append({('passed', True): 'xpassed', ('skipped', True): 'xfailed'}
                                              .get((outcome, xf), outcome))
        elif outcome == 'failed':
            phases.setdefault(node, []).append('error')
        elif when == 'setup' and outcome == 'skipped':
            phases.setdefault(node, []).append('xfailed' if xf else 'skipped')
    out = {}
    for node, seen in phases.items():
        out[node] = 'error' if 'error' in seen else seen[0] if len(set(seen)) == 1 else 'error'
    return out


# ---- expectations -------------------------------------------------------------------------------------------------

def resolve_expectations(descriptor: dict, controls: list) -> dict:
    """Per-node expected statuses per phase, or a hold. Never lowers a criterion.

    A descriptor that omits pass ids (`missingPassIds`, e.g. F6 under pytest-pretty) is resolved by the controls'
    per-node maps: the omitted ids exist only if the matched controls reproduce every required count.
    `controls` are {'runId': <distinct id>, 'f2p': {...}, 'p2p': {...}} per-node maps from >=2 distinct matched runs of the unmodified reference. The
    descriptor's counts and listed ids must be reproduced exactly; skip/xfail identities come only from the controls.
    """
    holds = []
    if descriptor.get('task') not in TASKS:
        holds.append('inactive-task')
    run_ids = {c.get('runId') for c in controls if c.get('runId')}
    if len(controls) < 2 or len(run_ids) != len(controls):
        holds.append('fewer-than-two-distinct-control-runs')
    expected = {}
    for phase in PHASES:
        maps = [c.get(phase, {}) for c in controls]
        if maps and any(m != maps[0] for m in maps[1:]):
            holds.append(f'{phase}-controls-disagree')
            continue
        node_map = maps[0] if maps else {}
        listed = set(descriptor['phases'].get(phase, []))
        if not listed <= {n for n, s in node_map.items() if s == 'passed'}:
            holds.append(f'{phase}-listed-ids-not-passed-in-control')
        counts = {}
        for s in node_map.values():
            counts[s] = counts.get(s, 0) + 1
        if counts != descriptor['required'].get(phase, {}):
            holds.append(f'{phase}-counts-differ:{counts}!={descriptor["required"].get(phase, {})}')
        expected[phase] = dict(node_map)
    return dict(hold=sorted(set(holds)), expected=expected if not holds else {})


def grade(expectations: dict, observed: dict) -> dict:
    """Verdict from independently observed per-node statuses. A hold stays a hold; missing nodes fail."""
    if expectations['hold']:
        return dict(verdict='hold', reasons=expectations['hold'])
    mismatches = []
    for phase, nodes in expectations['expected'].items():
        got = observed.get(phase, {})
        mismatches += [f'{phase}:{n}:{want}->{got.get(n, "missing")}' for n, want in sorted(nodes.items())
                       if got.get(n) != want]
        known = set(nodes)
        mismatches += [f'{phase}:{n}:unexpected-{st}' for n, st in sorted(got.items())
                       if n not in known and st in ('error', 'failed')]
    return dict(verdict='fail' if mismatches else 'pass', reasons=mismatches[:50], mismatchCount=len(mismatches))


# ---- sealing and the independent join -----------------------------------------------------------------------------

def seal(blind_id: str, verdict: dict) -> dict:
    return dict(blindId=blind_id, verdict=verdict, digest=sha256(canonical(dict(blindId=blind_id, verdict=verdict))))


def commit_seals(sealed: list) -> str:
    """Digest over every seal. The sealing side records it BEFORE any label is revealed; the join must present it."""
    return sha256(canonical(sorted(s['digest'] for s in sealed)))


DEFECTS = ('missing-test', 'binary', 'mode', 'deletion', 'collection-error')  # each must be exercised in a batch
KNOWN_DEFECTS = DEFECTS + ('semantic',)


def control_set_problems(labels: dict) -> list:
    """One task's batch is exactly three trees: reference, unchanged, and one known defective variant."""
    kinds = sorted(labels.values())
    defective = [k for k in kinds if k.startswith('defective:')]
    bad = []
    if len(kinds) != 3 or kinds.count('reference') != 1 or kinds.count('unchanged') != 1 or len(defective) != 1:
        bad.append('control-batch-must-be-reference-unchanged-defective')
    bad += [f'control-set-unknown-label:{k}' for k in defective if k.split(':', 1)[1] not in KNOWN_DEFECTS]
    return bad


def batch_problems(joined: dict) -> list:
    """`joined` maps task -> (labels, join result). Only tasks whose join succeeded count toward coverage."""
    ok = {t: lab for t, (lab, res) in joined.items() if res.get('ok') and t in TASKS}
    bad = [f'missing-task:{t}' for t in TASKS if t not in ok]
    seen = {k.split(':', 1)[1] for lab in ok.values() for k in lab.values() if k.startswith('defective:')}
    return bad + [f'defective-variant-never-exercised:{d}' for d in DEFECTS if d not in seen]


def join(sealed: list, labels: dict, commitment: str, release_order: list = None) -> dict:
    """Independent check after sealing: references must pass; unchanged and defective candidates must fail.

    `commitment` must equal commit_seals(sealed) as recorded before labels existed on the joining side.
    `warnings` carries the release-order observation; one random ordering can legitimately look sorted, so it
    is evidence to audit the shuffler over many releases, not grounds to reject a run.
    """
    problems, ids = control_set_problems(labels), [s['blindId'] for s in sealed]
    if commitment != commit_seals(sealed):
        problems.append('seals-differ-from-prior-commitment')
    if len(set(ids)) != len(ids):
        problems.append('duplicate-blind-id')
    for s in sealed:
        if s['digest'] != sha256(canonical(dict(blindId=s['blindId'], verdict=s['verdict']))):
            problems.append(f"seal-mismatch:{s['blindId']}")
        label = labels.get(s['blindId'])
        v = s['verdict']['verdict']
        if label is None:
            problems.append(f"unlabelled:{s['blindId']}")
        elif v == 'hold':
            problems.append(f'hold:{label}')
        elif label == 'reference' and v != 'pass':
            problems.append('reference-did-not-pass')
        elif label != 'reference' and v != 'fail':
            problems.append(f'{label}-did-not-fail')
    if set(labels) - set(ids):
        problems.append('missing-sealed-result')
    verdicts = {labels.get(s['blindId']): s['verdict']['verdict'] for s in sealed}
    if verdicts.get('reference') == 'fail' and any(v == 'pass' for k, v in verdicts.items() if k != 'reference'):
        problems.append('reversed-order')
    warnings = []
    if release_order and order_leak(release_order, {i: labels[i] for i in release_order if i in labels}):
        warnings.append('release-order-sorted-by-label')
    return dict(ok=not problems, problems=sorted(set(problems)), warnings=warnings)
