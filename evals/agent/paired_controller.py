"""Offline controller for the frozen paired study (mt#5652): case selection, worker staging, admission,
pair accounting and the grader handoff contract. Pure functions over frozen JSON; no network, no clients,
no credentials, no scoring. Launching stays disabled unless every admission check passes.

Active scope (Eugene's removal of past tasks): only FeatureBench F1 F2 F3 F4 F6 F8 are selected. Any other
case, including the historical Minsky family, is archival: it stays in the files that record it and is
reported by `archived`, but never reaches selection, staging, the sample matrix or grading.
"""
import hashlib, re

ACTIVE_FAMILY = 'featurebench'
ACTIVE_KEYS = ('F1', 'F2', 'F3', 'F4', 'F6', 'F8')
ARMS = ('stock', 'minsky')
# Worker-visible record: nothing here names a grader, a private test, an arm or a schedule position.
WORKER_FIELDS = frozenset({'baseRevision', 'launch', 'publicInputs', 'ready', 'stagedTreeDigest', 'task',
                           'workerImageDigest'})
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


def stage_worker(record):
    """Validate one controller record for worker staging and return the public view the worker may see.

    Rejects a record carrying anything outside WORKER_FIELDS, an inactive task, a path that points at
    private, grader, git-history or full-harness locations, or an image/tree digest gap.
    """
    reasons = []
    extra = sorted(set(record) - WORKER_FIELDS)
    if extra:
        reasons.append(f'unexpected worker fields: {extra}')
    if record.get('task') not in ACTIVE_KEYS:
        reasons.append(f"inactive task {record.get('task')!r}")
    for path in record.get('publicInputs') or {}:
        if _FORBIDDEN_WORKER.search(path):
            reasons.append(f'forbidden worker input path {path}')
    reasons += [f'missing {k}' for k in ('workerImageDigest', 'stagedTreeDigest') if not record.get(k)]
    if reasons:
        raise Rejected(reasons)
    return {k: record[k] for k in sorted(WORKER_FIELDS - {'launch', 'ready'})}


def image_gaps(records):
    """Tasks whose worker image or staged tree is not yet pinned. Report only; never raises."""
    return {r['task']: [k for k in ('workerImageDigest', 'stagedTreeDigest') if not r.get(k)]
            for r in records if not (r.get('workerImageDigest') and r.get('stagedTreeDigest'))}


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
    for path, digest in sorted(manifest.get('pins', {}).items()):
        if pins_now.get(path) != digest:
            reasons.append(f'pin changed or missing: {path}')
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
    """Hand admitted entries to LAUNCHER one at a time. A disabled or unadmitted plan never calls it."""
    return [launcher(e) for e in admit(manifest, schedule, approvals, evidence, pins_now)]


def pair_results(entries, outcomes):
    """Group scored results by pair. OUTCOMES maps blindId -> {'status': 'completed'|..., 'resolved': bool}.

    A pair is scored only when both arms completed. Anything else is listed as invalid, with its reason,
    so an interruption is visible and never becomes a half-pair score.
    """
    pairs = {}
    for e in entries:
        pairs.setdefault(e['pair'], {})[e['arm']] = e['blindId']
    scored, invalid = {}, {}
    for pair, arms in sorted(pairs.items()):
        got = {a: outcomes.get(b) for a, b in arms.items()}
        if set(arms) != set(ARMS):
            invalid[pair] = 'missing arm'
        elif any(o is None for o in got.values()):
            invalid[pair] = 'arm not run'
        elif any(o.get('status') != 'completed' for o in got.values()):
            invalid[pair] = 'arm did not complete'
        else:
            scored[pair] = {a: bool(o.get('resolved')) for a, o in got.items()}
    return scored, invalid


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


def release_handoff(handoff, retired):
    """The controller releases candidate bytes only after it verified, externally, that the worker retired."""
    if retired is not True:
        raise Rejected(['worker retirement not verified'])
    return validate_handoff(handoff)
