"""mt#5653: offline blind grading: isolation policy, per-node verdicts, sealing, and the independent join.

Pure functions only. Nothing here starts a container: `container_argv` builds the argv a disposable offline run would
use and `isolation_violations` audits any argv against the policy. Candidate execution happens elsewhere; this module
only consumes the trusted runner's structured per-node report (pytest-reportlog JSON lines), never candidate output.
"""
import hashlib, hmac, json, os
from pathlib import Path
from agent.blind_handoff import canonical, order_leak, sha256, TASKS

PHASES = ('f2p', 'p2p')
SECRET_ENV = ('KEY', 'TOKEN', 'SECRET', 'PASSWORD', 'API', 'CREDENTIAL', 'ANTHROPIC', 'OPENAI', 'AWS_', 'GITHUB')
FORBIDDEN_MOUNT_PARTS = ('allocation', 'controller', 'supervisor', 'sibling', '.ssh', '.aws', '.config',
                         'minsky-eval-runs', '/agent/', 'docker.sock')


# ---- isolation ----------------------------------------------------------------------------------------------------

def container_argv(image: str, candidate_dir: str, out_dir: str, command: list) -> list:
    """Offline disposable run: no network, read-only root, no capabilities, empty env, one ro input, one rw output."""
    if '@sha256:' not in image:
        raise ValueError('grader image must be pinned by digest')
    return ['docker', 'run', '--rm', '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--pids-limit', '512',
            '--security-opt', 'no-new-privileges', '--user', '65534:65534', '--env-file', '/dev/null',
            '--tmpfs', '/tmp:rw,noexec,size=512m', '-v', f'{candidate_dir}:/candidate:ro', '-v', f'{out_dir}:/out:rw',
            image, *command]


def isolation_violations(argv: list, env: dict = None) -> list:
    """Every way an argv/env breaks the offline-grader policy; empty means compliant."""
    bad, env = [], env or {}
    flat = ' '.join(argv)
    if '--network' not in argv or argv[argv.index('--network') + 1] != 'none':
        bad.append('network-not-disabled')
    if '--privileged' in argv or '--pid=host' in argv or '--network=host' in argv:
        bad.append('privileged-or-host-namespace')
    if '--read-only' not in argv:
        bad.append('writable-root')
    for i, a in enumerate(argv):
        if a == '-v' and i + 1 < len(argv):
            src = argv[i + 1].split(':')[0].lower()
            if any(part in src + '/' for part in FORBIDDEN_MOUNT_PARTS):
                bad.append(f'forbidden-mount:{argv[i + 1].split(":")[0]}')
        if a in ('-e', '--env') and i + 1 < len(argv):
            bad.append(f'env-passed:{argv[i + 1].split("=")[0]}')
    if 'docker.sock' in flat:
        bad.append('docker-socket')
    bad += [f'secret-env:{k}' for k in env if any(s in k.upper() for s in SECRET_ENV)]
    return sorted(set(bad))


def path_denied(path, allowed_roots) -> bool:
    """True when `path` (symlinks resolved) is not inside an allowed root or names a forbidden location."""
    real = Path(os.path.realpath(path))
    inside = any(real == Path(os.path.realpath(r)) or Path(os.path.realpath(r)) in real.parents for r in allowed_roots)
    return (not inside) or any(part in str(real).lower() + '/' for part in FORBIDDEN_MOUNT_PARTS)


# ---- per-node results ---------------------------------------------------------------------------------------------

class EvidenceError(ValueError):
    pass


def trusted_nonce(secret: bytes, blind_id: str) -> str:
    return hmac.new(secret, blind_id.encode(), hashlib.sha256).hexdigest()


def parse_report_log(text: str, nonce: str) -> dict:
    """pytest-reportlog JSON lines -> {nodeid: status}. Statuses: passed failed error skipped xfailed xpassed.

    The trusted runner appends exactly one final `Trusted` record carrying the per-job nonce after the candidate
    process has exited; candidate-printed look-alike records cannot supply it. Conflicting duplicates are tampering.
    """
    rows = [json.loads(l) for l in text.splitlines() if l.strip()]
    if not rows or rows[-1].get('$report_type') != 'Trusted' or rows[-1].get('nonce') != nonce:
        raise EvidenceError('report is missing the trusted trailer for this job')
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

    `controls` are per-phase node->status maps from >=2 matched control runs of the unmodified reference. The
    descriptor's counts and listed ids must be reproduced exactly; skip/xfail identities come only from the controls.
    """
    holds = []
    if descriptor.get('task') not in TASKS:
        holds.append('inactive-task')
    if any(descriptor.get('missingPassIds', {}).get(p) for p in PHASES):
        holds.append('descriptor-missing-pass-ids')
    if len(controls) < 2:
        holds.append('fewer-than-two-control-runs')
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
    return dict(verdict='fail' if mismatches else 'pass', reasons=mismatches[:50], mismatchCount=len(mismatches))


# ---- sealing and the independent join -----------------------------------------------------------------------------

def seal(blind_id: str, verdict: dict) -> dict:
    return dict(blindId=blind_id, verdict=verdict, digest=sha256(canonical(dict(blindId=blind_id, verdict=verdict))))


def join(sealed: list, labels: dict, release_order: list = None) -> dict:
    """Independent check after sealing: references must pass; unchanged and defective candidates must fail."""
    problems, ids = [], [s['blindId'] for s in sealed]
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
    if release_order and order_leak(release_order, {i: labels[i] for i in release_order if i in labels}):
        problems.append('release-order-leaks-labels')
    return dict(ok=not problems, problems=sorted(set(problems)))
