"""Collect a whole offline fixture, then release one independently ordered blind job at a time."""

from collections import Counter
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

from agent import blind_grader, blind_handoff
from agent import paired_comparison as comparison
from agent import paired_evidence as evidence
from agent.paired_launcher import _approved, _expected, run_control
from agent.paired_local_lease import retired


def _retain(path, receipt):
    with path.open('xb') as stream:
        os.fchmod(stream.fileno(), 0o600)
        stream.write(blind_handoff.canonical(receipt))
        stream.flush()
        os.fsync(stream.fileno())
    fd = os.open(path.parent, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
    stored = json.loads(path.read_bytes())
    if receipt != stored:
        raise ValueError('receipt changed')
    return stored


def _fresh_job(trials, handoff, candidate):
    key, task = handoff['blindId'], handoff['task']
    pins = comparison.example_inputs()['cases'][task]
    with tempfile.TemporaryDirectory(prefix='blind-') as directory:
        verified = blind_handoff.release_candidate(
            handoff, candidate=candidate, base_sha256=pins['baseSha256'],
            descriptor_bytes=blind_handoff.canonical(['synthetic', task, 'graderSha256']),
            observed_tree_oid=pins['treeOid'],
            retirement=dict(blindId=key, workerRetired=retired(trials, key)),
            grader_writable=[directory], worker_writable=[trials],
        )
        if verified != b'control edit\n':
            raise ValueError('only synthetic bytes allowed')
        data = blind_handoff.canonical(dict(handoff=handoff, patch=verified.decode('ascii')))
        job = Path(__file__).with_name('paired_local_job.py').resolve()
        process = subprocess.run(
            [sys.executable, '-B', '-I', '-S', str(job)], input=data,
            stdout=subprocess.PIPE, env={}, close_fds=True, cwd=directory, timeout=5, check=True,
        )
        seal = json.loads(process.stdout)
        if seal != blind_grader.seal(key, dict(verdict='fail', reasons=['synthetic control'], mismatchCount=1)):
            raise ValueError('unexpected blind control result')
        return seal


def _unavailable(control):
    return type(control) is dict and set(control) == {'unavailable'} and control['unavailable'] is True


def _preflight(plan, controls, commitment, original_profiles, now):
    comparison.verify_plan(plan, commitment, original_profiles=original_profiles)
    if type(controls) is not dict or set(controls) != {e['blindId'] for e in plan['schedule']}:
        raise ValueError('missing or extra control')
    for entry in plan['schedule']:
        control = controls[entry['blindId']]
        if _unavailable(control):
            continue
        if type(control) is not dict or set(control) != {'approval', 'observed', 'samples'}:
            raise ValueError('invalid controls')
        expected = _expected(entry, plan['cases'][entry['task']], commitment)
        _approved(expected, control['approval'], control['observed'], now)


def exercise_round(root, plan, controls, *, commitment, original_profiles, clock_ns=time.monotonic_ns):
    """Keep private order and evidence receipts outside the sender and blind directories."""
    _preflight(plan, controls, commitment, original_profiles, clock_ns())
    if root.is_symlink() or root.stat().st_mode & 0o077 or any(root.iterdir()):
        raise ValueError('fresh private control directory required')
    trials = root / 'trials'
    trials.mkdir(mode=0o700)
    observations, handoffs, patches = {}, {}, {}
    unsupported = admissions = 0
    bad_timing = set()
    for entry in plan['schedule']:
        key = entry['blindId']
        if _unavailable(controls[key]):
            unsupported += 1
            observations[key] = dict(blindId=key, status='unsupported')
            continue
        result = run_control(trials, plan, key, commitment=commitment,
                             original_profiles=original_profiles, clock_ns=clock_ns, **controls[key])
        if not result['cutoff']['retired'] or not retired(trials, key):
            raise ValueError('unresolved retirement')
        observations[key] = result['observation']
        admissions += len(result['accounting']['admitted'])
        if not result['timing']['timing_usable']:
            bad_timing.add(entry['pair'])
        if result['handoff'] is not None:
            handoffs[key], patches[key] = result['handoff'], result['patch']

    order, jobs = evidence.release_batch(
        plan, commitment, observations, handoffs, patches, lambda key: retired(trials, key),
        original_profiles=original_profiles,
    )
    _retain(root / 'order.json', order)
    seals = {handoff['blindId']: _fresh_job(trials, handoff, candidate) for handoff, candidate in jobs}
    expected = evidence.commit_evidence(observations, handoffs, seals)
    saved = _retain(root / 'evidence.json', expected)
    joined = evidence.reconcile(plan, commitment, observations, handoffs, seals, saved,
                                original_profiles=original_profiles)
    return _report(plan, joined, jobs=len(jobs), admissions=admissions, unsupported=unsupported,
                   bad_timing=bad_timing)


def _report(plan, joined, *, jobs, admissions, unsupported, bad_timing):
    matched = set(joined['matched'])
    unknown = set(joined.get('usageUnknown', {}))
    report = dict(synthetic=True, launch=False, scored=False, jobs=jobs,
                  admissions=None if unknown else admissions,
                  byClient=dict(Counter(e['provider'] for e in plan['schedule'])),
                  matched=len(matched), withheld=len(joined['withheld']), unsupported=unsupported,
                  usageComparable=len(matched - unknown), usageUnknown=len(matched & unknown),
                  timingUsable=len(matched - bad_timing))
    if unknown:
        report['usage'] = 'unknown'
    return report
