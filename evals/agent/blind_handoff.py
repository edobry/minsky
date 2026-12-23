"""mt#5653: controller -> blind grader handoff contract (JSON v1) and its release checks.

Pure functions only: no Docker, no network, no model, no allocation key. The controller verifies worker retirement
externally and passes the attestation in; this module refuses to release candidate bytes unless every check holds.
"""
from pathlib import Path
import hashlib, json, os, re, secrets

TASKS = ('F1', 'F2', 'F3', 'F4', 'F6', 'F8')
FIELDS = ('version', 'blindId', 'task', 'baseSha256', 'graderSha256', 'patchSha256', 'treeOid')
PATTERNS = dict(blindId=r'[0-9a-f]{32}', baseSha256=r'[0-9a-f]{64}', graderSha256=r'[0-9a-f]{64}',
                patchSha256=r'[0-9a-f]{64}', treeOid=r'[0-9a-f]{40}')


class HandoffError(ValueError):
    pass


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def canonical(obj) -> bytes:
    return json.dumps(obj, sort_keys=True, separators=(',', ':')).encode()


def validate_handoff(raw) -> dict:
    """Exact-field check: extra metadata (arm, time, history, ...) is rejected, not ignored."""
    if not isinstance(raw, dict):
        raise HandoffError('handoff must be an object')
    extra, missing = sorted(set(raw) - set(FIELDS)), sorted(set(FIELDS) - set(raw))
    if extra or missing:
        raise HandoffError(f'handoff fields differ: extra={extra} missing={missing}')
    if raw['version'] != 1 or isinstance(raw['version'], bool):
        raise HandoffError('handoff version must be integer 1')
    if raw['task'] not in TASKS:
        raise HandoffError(f"task {raw['task']!r} is not an active FeatureBench task")
    for key, pattern in PATTERNS.items():
        if not isinstance(raw[key], str) or not re.fullmatch(pattern, raw[key]):
            raise HandoffError(f'{key} is malformed')
    return dict(raw)


def _resolve(p) -> Path:
    return Path(os.path.realpath(p))


def shared_storage(grader_writable, worker_writable) -> list:
    """Writable roots of the grader that equal, contain or sit inside any worker-writable root."""
    shared = []
    for g in map(_resolve, grader_writable):
        for w in map(_resolve, worker_writable):
            if g == w or g in w.parents or w in g.parents:
                shared.append(str(g))
    return sorted(set(shared))


def release_candidate(handoff: dict, *, candidate: bytes, base_sha256: str, descriptor_bytes: bytes,
                      observed_tree_oid: str, retirement: dict, grader_writable, worker_writable) -> bytes:
    """Return candidate bytes only when every handoff claim is verified against independently observed values."""
    h = validate_handoff(handoff)
    if retirement != dict(blindId=h['blindId'], workerRetired=True):
        raise HandoffError('verified worker retirement for this blindId is missing')
    if not grader_writable or not worker_writable:
        raise HandoffError('writable-storage evidence for both grader and worker is required')
    if shared_storage(grader_writable, worker_writable):
        raise HandoffError('grader and worker share writable storage')
    for label, claimed, observed in (('patchSha256', h['patchSha256'], sha256(candidate)),
                                     ('baseSha256', h['baseSha256'], base_sha256),
                                     ('graderSha256', h['graderSha256'], sha256(descriptor_bytes)),
                                     ('treeOid', h['treeOid'], observed_tree_oid)):
        if claimed != observed:
            raise HandoffError(f'{label} does not match the observed value')
    return candidate


def shuffled_jobs(items, rng=None):
    """Opaque 128-bit ids and a uniformly shuffled order; the order carries nothing from the input order."""
    rng = rng or secrets.SystemRandom()
    jobs = [dict(blindId='%032x' % rng.getrandbits(128), item=i) for i in items]
    rng.shuffle(jobs)
    return jobs


def order_leak(ordered_ids, labels) -> bool:
    """True when the release order is exactly sorted or reversed by a hidden label (3+ jobs)."""
    seq = [labels[i] for i in ordered_ids]
    return len(seq) >= 3 and len(set(seq)) > 1 and seq in (sorted(seq), sorted(seq, reverse=True))


def patch_features(patch: bytes) -> list:
    """Control-relevant shape of a candidate patch: deletions, mode changes, binary content, test removals."""
    text, flags = patch.decode('utf-8', 'replace'), set()
    if re.search(r'^deleted file mode', text, re.M):
        flags.add('deletion')
    if re.search(r'^(old|new) mode ', text, re.M):
        flags.add('mode')
    if re.search(r'^(GIT binary patch|Binary files )', text, re.M) or b'\0' in patch:
        flags.add('binary')
    for section in re.split(r'^(?=diff --git )', text, flags=re.M):
        if re.search(r'^deleted file mode', section, re.M) and re.match(r'diff --git a/\S*test\S* ', section):
            flags.add('test-deletion')
    return sorted(flags)
