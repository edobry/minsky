"""Offline controller for the frozen paired study (mt#5652): case selection, worker staging, admission,
pair accounting and the grader handoff contract. Pure functions over frozen JSON; no network, no clients,
no credentials, no scoring. Launching stays disabled unless every admission check passes.

Active scope (Eugene's removal of past tasks): only FeatureBench F1 F2 F3 F4 F6 F8 are selected. Any other
case, including the historical Minsky family, is archival: it stays in the files that record it and is
reported by `archived`, but never reaches selection, staging, the sample matrix or grading.
"""
import hashlib, json, re
from pathlib import Path

ACTIVE_FAMILY = 'featurebench'
ACTIVE_KEYS = ('F1', 'F2', 'F3', 'F4', 'F6', 'F8')
ARMS = ('stock', 'minsky')
# Worker-visible record: nothing here names a grader, a private test, an arm or a schedule position.
WORKER_FIELDS = frozenset({'baseRevision', 'baselineTreeOid', 'launch', 'protectedFilesDigest', 'publicInputs', 'ready',
                           'stagedTreeDigest', 'task', 'trustedImageDigest', 'workerImageDigest'})
# The worker's image, the image of the trusted side with the harness in it, and the files the worker must not change.
IMAGE_FIELDS = ('workerImageDigest', 'trustedImageDigest')
STAGING_PINS = (*IMAGE_FIELDS, 'protectedFilesDigest', 'stagedTreeDigest', 'baselineTreeOid')
HANDOFF_FIELDS = ('version', 'blindId', 'task', 'baseSha256', 'graderSha256', 'patchSha256', 'treeOid')
_FORBIDDEN_WORKER = re.compile(r'(/private/|operator-only|grader|\.git(/|$)|/opt/minsky)')


class Rejected(ValueError):
    """Admission or contract failure; `.reasons` lists every cause."""

    def __init__(self, reasons):
        self.reasons = list(reasons)
        super().__init__('; '.join(self.reasons))


def select_cases(manifest):
    """Active manifest task rows, in the manifest's order. Historical cases are never returned."""
    return [t for t in manifest['tasks'] if t.get('family') == ACTIVE_FAMILY and t.get('key') in ACTIVE_KEYS]


def archived(manifest):
    """Rows excluded from the active study, untouched, so archival evidence stays addressable."""
    return [t for t in manifest['tasks'] if not (t.get('family') == ACTIVE_FAMILY and t.get('key') in ACTIVE_KEYS)]


def select_schedule(schedule):
    """Schedule entries for active cases only (the sample matrix and every later stage read this)."""
    return [e for e in schedule if e.get('task') in ACTIVE_KEYS]


def stage_worker(record, root):
    """Validate one controller record for worker staging and return the public view the worker may see.

    Rejects a record carrying anything outside WORKER_FIELDS, an inactive task, a path that points at
    private, grader, git-history or full-harness locations, malformed digests, or a public input under ROOT
    that is missing or whose bytes do not match its recorded sha256 (verification is never optional).
    """
    reasons = []
    extra = sorted(set(record) - WORKER_FIELDS)
    if extra:
        reasons.append(f'unexpected worker fields: {extra}')
    if record.get('task') not in ACTIVE_KEYS:
        reasons.append(f"inactive task {record.get('task')!r}")
    inputs = record.get('publicInputs')
    if not isinstance(inputs, dict) or not inputs:
        reasons.append('publicInputs must be a nonempty map of path to sha256')
        inputs = {}
    for path, digest in inputs.items():
        parts = path.split('/')
        if path.startswith('/') or '..' in parts or '' in parts or _FORBIDDEN_WORKER.search(path):
            reasons.append(f'forbidden worker input path {path}')
        elif not _inside(root, path) or sha256_file(Path(root, path)) != digest:
            reasons.append(f'input digest mismatch or missing file: {path}')
        if not _hex(digest, 64):
            reasons.append(f'input digest for {path} must be 64 lowercase hex')
    for name in IMAGE_FIELDS:
        if not (isinstance(record.get(name), str) and re.fullmatch('sha256:[0-9a-f]{64}', record[name])):
            reasons.append(f'{name} must be sha256:<64 hex>')
    if not _hex(record.get('protectedFilesDigest'), 64):
        reasons.append('protectedFilesDigest must be 64 lowercase hex')
    if not _hex(record.get('stagedTreeDigest'), 40):
        reasons.append('stagedTreeDigest must be 40 lowercase hex')
    if not _hex(record.get('baselineTreeOid'), 40):
        reasons.append('baselineTreeOid must be 40 lowercase hex')
    if not _hex(record.get('baseRevision'), 40):
        reasons.append('baseRevision must be 40 lowercase hex')
    if reasons:
        raise Rejected(reasons)
    return {k: record[k] for k in sorted(WORKER_FIELDS - {'launch', 'ready'})}


def public_input_problem(root, path):
    """Why PATH may not be read as a pinned public input under ROOT, or None. Same rule stage_worker applies."""
    parts = path.split('/')
    if path.startswith('/') or '..' in parts or '' in parts or _FORBIDDEN_WORKER.search(path):
        return f'forbidden worker input path {path}'
    if not _inside(root, path):
        return f'input is missing, linked or outside the public root: {path}'
    return None


def image_gaps(records):
    """Tasks whose images, protected files or staged tree are not yet pinned. Report only; never raises."""
    gaps = {r['task']: [k for k in STAGING_PINS if not r.get(k)] for r in records}
    return {task: missing for task, missing in gaps.items() if missing}


def _inside(root, rel):
    """A regular file under ROOT: neither the file nor any parent below ROOT may be a symlink."""
    p = Path(root)
    for part in Path(rel).parts:
        p = p / part
        if p.is_symlink():
            return False
    return p.is_file() and p.resolve().is_relative_to(Path(root).resolve())


def schedule_digest(schedule):
    """Canonical sha256 of a schedule; the launch approval must name it, binding approval to these entries."""
    return hashlib.sha256(json.dumps(schedule, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def admission_reasons(manifest, schedule, approvals, evidence, pins_now):
    """Every reason the plan may not launch. PINS_NOW maps each pinned path to its current sha256."""
    reasons = []
    if not manifest.get('launch'):
        reasons.append('plan is disabled (launch is false)')
    if not (approvals or {}).get('launch') or not (approvals or {}).get('approver'):
        reasons.append('missing launch approval')
    pins = manifest.get('pins')
    if not isinstance(pins, dict) or not pins:
        reasons.append('frozen pins missing')
        pins = {}
    if (approvals or {}).get('scheduleSha256') != schedule_digest(schedule):
        reasons.append('schedule does not match the approved scheduleSha256')
    for path, digest in sorted(pins.items()):
        if not _hex(digest, 64) or (pins_now or {}).get(path) != digest:
            reasons.append(f'pin changed or missing: {path}')
    if not schedule:
        reasons.append('frozen schedule missing')
    ids = [e.get('blindId') for e in schedule]
    if len(set(ids)) != len(ids) or not all(_hex(i, 32) for i in ids):
        reasons.append('schedule blind ids must be unique 32 lowercase hex')
    for e in schedule:
        if not e.get('modelCandidate') or not e.get('effort'):
            reasons.append(f"incomplete model/effort for {e.get('blindId')}")
    for name in ('accounting', 'isolation'):
        ev = (evidence or {}).get(name)
        if not ev or ev.get('complete') is not True:
            reasons.append(f'incomplete {name} evidence')
    if any(e.get('task') not in ACTIVE_KEYS for e in schedule):
        reasons.append('schedule names an inactive case')
    return sorted(set(reasons))


def admit(manifest, schedule, approvals, evidence, pins_now):
    reasons = admission_reasons(manifest, schedule, approvals, evidence, pins_now)
    if reasons:
        raise Rejected(reasons)
    return select_schedule(schedule)


def dispatch(manifest, schedule, approvals, evidence, pins_now, launcher):
    """Hand admitted entries to LAUNCHER, the supervised worker adapter, one at a time. A disabled or
    unadmitted plan never calls it. This module owns no transport; the adapter owns the OpenShell worker."""
    return [launcher(e) for e in admit(manifest, schedule, approvals, evidence, pins_now)]


def pair_results(entries, outcomes):
    """Group scored results by pair. OUTCOMES maps blindId -> {'status': 'completed'|..., 'resolved': bool}.

    A pair is scored only when both arms completed. Anything else is listed as invalid, with its reason,
    so an interruption is visible and never becomes a half-pair score.
    """
    pairs, seen, invalid = {}, set(), {}
    for e in entries:
        arms = pairs.setdefault(e['pair'], {})
        if e['arm'] not in ARMS or e['arm'] in arms or e['blindId'] in seen:
            invalid[e['pair']] = 'duplicate or unknown arm'
        arms[e['arm']] = e['blindId']
        seen.add(e['blindId'])
    scored = {}
    for pair, arms in sorted(pairs.items()):
        if pair in invalid:
            continue
        got = {a: outcomes.get(b) for a, b in arms.items()}
        if set(arms) != set(ARMS):
            invalid[pair] = 'missing arm'
        elif any(o is None for o in got.values()):
            invalid[pair] = 'arm not run'
        elif any(not isinstance(o, dict) or not isinstance(o.get('status'), str) for o in got.values()):
            invalid[pair] = 'malformed outcome'
        elif any(o['status'] != 'completed' for o in got.values()):
            invalid[pair] = 'arm did not complete'
        elif any(not isinstance(o.get('resolved'), bool) for o in got.values()):
            invalid[pair] = 'malformed outcome'
        else:
            scored[pair] = {a: o['resolved'] for a, o in got.items()}
    return scored, dict(sorted(invalid.items()))


def _hex(value, n):
    return isinstance(value, str) and re.fullmatch(f'[0-9a-f]{{{n}}}', value) is not None


def validate_handoff(h):
    """JSON handoff v1 from the controller to a fresh grading job. Exact fields, no arm or provider data."""
    reasons = []
    if not isinstance(h, dict) or tuple(sorted(h)) != tuple(sorted(HANDOFF_FIELDS)):
        raise Rejected([f'handoff fields must be exactly {list(HANDOFF_FIELDS)}'])
    if h['version'] != 1 or isinstance(h['version'], bool):
        reasons.append('version must be 1')
    for k, n in (('blindId', 32), ('baseSha256', 64), ('graderSha256', 64), ('patchSha256', 64), ('treeOid', 40)):
        if not _hex(h[k], n):
            reasons.append(f'{k} must be {n} lowercase hex')
    if h['task'] not in ACTIVE_KEYS:
        reasons.append('task must be an active F key')
    if reasons:
        raise Rejected(reasons)
    return dict(h)


def release_handoff(handoff, verify_retired, patch):
    """Release candidate bytes to a fresh grading job only after the controller verified, through the
    independent VERIFY_RETIRED(blindId) check, that the worker retired, and only if PATCH hashes to the
    handoff's patchSha256. Returns (handoff, patch); otherwise raises Rejected."""
    h = validate_handoff(handoff)
    if verify_retired(h['blindId']) is not True:
        raise Rejected(['worker retirement not verified'])
    if not isinstance(patch, bytes) or hashlib.sha256(patch).hexdigest() != h['patchSha256']:
        raise Rejected(['patch bytes do not match patchSha256'])
    return h, patch
