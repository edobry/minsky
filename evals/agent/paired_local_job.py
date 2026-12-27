"""One local blind control. No plan, peers, labels, workload or actual grading."""

import hashlib
import json
import re
import sys


def _digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def check(raw):
    job = json.loads(raw)
    if type(job) is not dict or set(job) != {'handoff', 'patch'} or job['patch'] != 'control edit\n':
        raise ValueError('not a synthetic control')
    handoff = job['handoff']
    if type(handoff) is not dict or set(handoff) != {
            'version', 'blindId', 'task', 'baseSha256', 'graderSha256', 'patchSha256', 'treeOid'}:
        raise ValueError('unexpected metadata')
    key, task = handoff['blindId'], handoff['task']
    if (not re.fullmatch('[0-9a-f]{32}', key) or task not in ('F1', 'F2', 'F3', 'F4', 'F6', 'F8')
            or type(handoff['version']) is not int or handoff['version'] != 1):
        raise ValueError('bad handoff')
    if handoff['patchSha256'] != hashlib.sha256(job['patch'].encode()).hexdigest():
        raise ValueError('patch mismatch')
    for field in ('baseSha256', 'graderSha256', 'treeOid'):
        if handoff[field] != _digest(['synthetic', task, field])[:40 if field == 'treeOid' else 64]:
            raise ValueError('not a fixture')
    # An explicit synthetic miss exercises the seal and join without scoring a task.
    seal = dict(blindId=key, verdict=dict(verdict='fail', reasons=['synthetic control'], mismatchCount=1))
    return dict(seal, digest=_digest(seal))


if __name__ == '__main__':
    try:
        print(json.dumps(check(sys.stdin.buffer.read(2048))))
    except (ValueError, TypeError, KeyError, OSError):
        raise SystemExit(1) from None
