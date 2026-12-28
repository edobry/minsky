"""Compare trusted, independent observations to a disabled proposal. Never execute an attempt."""

import secrets

from agent import blind_grader
from agent import paired_comparison as comparison
from agent import paired_controller as controller
from agent import paired_runner as runner


def commit_evidence(observations, handoffs, seals):
    """Retain these digests on the trusted side before joining any arm labels to verdicts."""
    comparison.require(all(type(x) is dict and all(isinstance(k, str) for k in x)
                           for x in (observations, handoffs, seals)), 'expected records by blind id')
    try:
        seal_digest = runner.seal_commitment(seals)
    except (TypeError, ValueError, RecursionError) as error:
        raise controller.Rejected(['invalid seal archive']) from error
    return dict(observationsSha256=comparison.hash_json(observations),
                handoffSha256=comparison.hash_json(handoffs), sealSha256=seal_digest)


def _request_owners(observations):
    """Credit an independently identified generation to at most one attempt, including descendants."""
    owners, conflicts = {}, set()
    for key, record in observations.items():
        if not isinstance(record, dict):
            continue
        for source in ('admittedIds', 'observedIds'):
            ids = record.get(source)
            if not isinstance(ids, list):
                continue
            for identifier in ids:
                if isinstance(identifier, str) and owners.setdefault(identifier, key) != key:
                    conflicts.update((key, owners[identifier]))
    return conflicts


def _request_ids(ids):
    return (type(ids) is list and all(comparison.is_digest(i) for i in ids)
            and len(set(ids)) == len(ids))


def count_gap_only(admitted, observed, reasons):
    """Only a strict subset explains unequal totals without also crossing identities."""
    if not _request_ids(admitted) or not _request_ids(observed):
        return False
    sent, received = set(admitted), set(observed)
    return ((received < sent and reasons == ['missing_receiver_id'])
            or (sent < received and reasons == ['unknown_receiver_id']))


def _observed(record, entry, pins, seconds, conflicts):
    if not isinstance(record, dict):
        return 'missing observation'
    state = record.get('status')
    if state != 'completed':
        # An unknown provider diagnostic may contain payloads. Keep only categorical reasons.
        return state if state in ('interrupted', 'unsupported', 'timeout', 'invalid') else 'incomplete'
    for field in ('blindId', 'provider', 'runtime', 'effort', 'task', 'arm'):
        if record.get(field) != entry[field]:
            return f'{field} mismatch'
    if record.get('model') != entry['modelCandidate']:
        return 'model mismatch'
    if type(record.get('seconds')) is not int or record['seconds'] != seconds:
        return 'seconds mismatch'
    if record.get('casePins') != pins:
        return 'casePins mismatch'
    if record.get('treatment') != ('verified' if entry['arm'] == 'minsky' else 'absent'):
        return 'treatment unverified'
    for field, expected in (('isolated', True), ('retired', True), ('fallback', False)):
        if record.get(field) is not expected:
            return f'{field} unverified'
    # Neither a retired workspace nor equal request counts establish loss of access.
    if record.get('revoked') is not True:
        return 'revocation unverified'
    if record['blindId'] in conflicts:
        return 'request claimed by multiple attempts'
    for field in ('admitted', 'observed'):
        count, ids = record.get(field), record.get(field + 'Ids')
        if type(count) is not int or count < 0 or (field == 'admitted' and count == 0):
            return f'{field} request count missing'
        if not _request_ids(ids) or len(ids) != count:
            return f'{field} invalid request identifiers'
    admitted, observed = record['admittedIds'], record['observedIds']
    if record['admitted'] != record['observed']:
        if (record.get('accountingComplete') is False
                and count_gap_only(admitted, observed, record.get('accountingReasons'))):
            return None
        return 'unverified request count mismatch'
    if record.get('accountingComplete') is not True or record.get('accountingReasons', []) != []:
        return 'accountingComplete unverified'
    if set(admitted) != set(observed):
        return 'mismatched request identifiers'
    return None


def _handoff(record, entry, pins, handoff):
    try:
        controller.validate_handoff(handoff)
    except controller.Rejected:
        return 'missing or invalid handoff'
    key = entry['blindId']
    expected = dict(version=1, blindId=key, task=entry['task'], patchSha256=record.get('patchSha256'),
                    treeOid=pins['treeOid'], baseSha256=pins['baseSha256'], graderSha256=pins['graderSha256'])
    if type(handoff['version']) is not int or handoff != expected:
        return 'handoff does not match the observed submission'
    return None


def _grade(record, entry, pins, handoff, seal):
    problem = _handoff(record, entry, pins, handoff)
    if problem:
        return problem
    key = entry['blindId']
    if not isinstance(seal, dict) or not isinstance(seal.get('verdict'), dict):
        return 'missing or invalid seal'
    verdict = seal['verdict']
    if seal != blind_grader.seal(key, verdict):
        return 'seal identity or digest mismatch'
    if verdict.get('verdict') == 'hold':
        return 'hold from grader'
    if verdict.get('verdict') not in ('pass', 'fail'):
        return 'malformed seal verdict'
    return None


def release_batch(plan, expected_commitment, observations, handoffs, patches, verify_retired, *,
                  original_profiles):
    """Prepare an operator-only queue once the round has closed. Dispatch one job per fresh grader.

    Never send the execution schedule, the private order receipt or other jobs to a grading job.
    The nonce is sampled only after collection, independently of all execution and pairing choices.
    """
    comparison.verify_plan(plan, expected_commitment, original_profiles=original_profiles)
    schedule = plan['schedule']
    ids = {entry['blindId'] for entry in schedule}
    comparison.require(all(type(x) is dict for x in (observations, handoffs, patches))
                       and observations.keys() == ids, 'expected a closed round')
    conflicts = _request_owners(observations)
    candidates = {}
    for entry in schedule:
        key = entry['blindId']
        record = observations[key]
        comparison.require(type(record) is dict and record.get('blindId') == key, 'invalid observation')
        if record.get('status') in ('interrupted', 'unsupported', 'timeout', 'invalid'):
            continue
        pins = plan['cases'][entry['task']]
        problem = (_observed(record, entry, pins, plan['seconds'], conflicts)
                   or _handoff(record, entry, pins, handoffs.get(key)))
        if problem:
            raise controller.Rejected([problem])
        # Rebuild in a fixed field order. Even map insertion order must not encode the condition.
        candidates[key] = {field: handoffs[key][field] for field in controller.HANDOFF_FIELDS}
    comparison.require(candidates.keys() == handoffs.keys() == patches.keys(), 'unexpected candidate set')
    nonce = secrets.token_hex(32)
    order = sorted(candidates, key=lambda key: comparison.hash_json([nonce, key]))
    jobs = [controller.release_handoff(candidates[key], verify_retired, patches[key]) for key in order]
    return dict(nonce=nonce, orderSha256=comparison.hash_json(order)), jobs


def reconcile(plan, expected_commitment, observations, handoffs, seals, receipt, *, original_profiles):
    """Return comparable pair ids and paired reasons. Neither a partial score nor a launch grant.

    All three input archives are operator-side records. Their producer must verify actual execution,
    not trust the requested settings or a client's self-report. Retain the receipt independently.
    """
    comparison.verify_plan(plan, expected_commitment, original_profiles=original_profiles)
    comparison.require(commit_evidence(observations, handoffs, seals) == receipt, 'evidence changed')
    schedule = plan['schedule']
    planned = {e['blindId'] for e in schedule}
    comparison.require((observations.keys() | handoffs.keys() | seals.keys()) <= planned,
                       'unplanned evidence')
    conflicts = _request_owners(observations)
    eligible, reasons, unknown = {}, {}, {}
    for entry in schedule:
        key = entry['blindId']
        record = observations.get(key)
        pins = plan['cases'][entry['task']]
        problem = (_observed(record, entry, pins, plan['seconds'], conflicts)
                   or _grade(record, entry, pins, handoffs.get(key), seals.get(key)))
        if problem:
            reasons.setdefault(entry['pair'], {})[entry['arm']] = problem
        else:
            eligible[key] = dict(status='completed')
            if record['accountingComplete'] is False:
                unknown.setdefault(entry['pair'], {})[entry['arm']] = 'request count mismatch'

    # Only rows already verified above may reach the existing join. Never infer a win from a
    # missing outcome or trust a resolved flag from an observation in place of a sealed verdict.
    complete, invalid = runner.join_pairs(schedule, eligible, seals, receipt['sealSha256'])
    comparison.require(set(invalid) == set(reasons), 'inconsistent independent join')
    joined = dict(matched=sorted(complete), withheld=reasons)
    if unknown:
        joined['usageUnknown'] = unknown
    return joined
