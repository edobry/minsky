"""Propose a combined FeatureBench screen. This module has no client or launch path."""

from collections import Counter
from copy import deepcopy
from itertools import product
import json
import re
import secrets

from agent import paired_controller as controller


VERSION = 'featurebench-three-clients-v1'
RUNTIME = {'claude': 'claude', 'codex': 'codex', 'gemini': 'agy'}
PROFILE = ('provider', 'runtime', 'modelCandidate', 'effort')
PINS = ('promptSha256', 'baseSha256', 'graderSha256', 'treeOid', 'toolsSha256', 'isolationSha256')
ENTRY = {*PROFILE, 'blindId', 'pair', 'task', 'arm'}
PLAN = {'version', 'launch', 'seconds', 'cases', 'participants', 'schedule', 'scheduleSha256'}


def require(ok, problem):
    if not ok:
        raise controller.Rejected([problem])


def hash_json(value):
    """Use the same canonical encoding for the schedule and its independent outer commitment."""
    try:
        return controller.schedule_digest(value)
    except (TypeError, ValueError, RecursionError) as error:
        raise controller.Rejected(['not canonical JSON']) from error


def commitment(plan):
    """The operator must retain this separately when freezing the proposal."""
    return hash_json(plan)


def is_digest(value, width=64):
    return isinstance(value, str) and re.fullmatch('[0-9a-f]{%d}' % width, value) is not None


def _profile(row):
    require(all(isinstance(row[k], str) for k in PROFILE), 'malformed participant')
    provider, runtime, model, effort = (row[k] for k in PROFILE)
    require(runtime == RUNTIME.get(provider), 'unsupported client runtime')
    require(re.fullmatch('[a-z0-9]+(?:[.-][a-z0-9]+)+', model), 'missing or invalid model name')
    prefix = {'claude': 'claude-', 'codex': 'gpt-', 'gemini': 'gemini-'}[provider]
    require(model.startswith(prefix) and 'orchestrator' not in model, 'model and client disagree')
    # A fixed setting must be explicit. It does not stand for an observed low setting.
    require(effort == 'low' or (provider == 'gemini' and effort == 'fixed'), 'unexpected effort')
    if provider == 'gemini':
        suffix = model.rsplit('-', 1)[-1]
        if suffix in ('none', 'low', 'medium', 'high', 'xhigh', 'max'):
            require(effort == suffix, 'model and effort disagree')
    return provider, runtime, model, effort


def _profiles(rows):
    profiles = []
    for row in rows:
        require(type(row) is dict and set(row) == set(PROFILE), 'wrong participant fields')
        profiles.append(_profile(row))
    require(len({p[2] for p in profiles}) == len(profiles), 'repeated model')
    return profiles


def _inputs(cases, participants, seconds, original_profiles):
    require(type(seconds) is int and seconds > 0, 'invalid time budget')
    require(type(cases) is dict and set(cases) == set(controller.ACTIVE_KEYS), 'expected all active cases')
    for pins in cases.values():
        require(type(pins) is dict and set(pins) == set(PINS), 'wrong case pins')
        require(all(is_digest(pins[k], 40 if k == 'treeOid' else 64) for k in PINS), 'bad case pin')
    identities = {(pins['promptSha256'], pins['baseSha256'], pins['treeOid']) for pins in cases.values()}
    require(len(identities) == len(cases), 'duplicate case with a different label')
    require(type(participants) is list and len(participants) in (5, 6), 'expected five or six models')
    require(type(original_profiles) is list and len(original_profiles) == 4, 'expected four original profiles')
    originals = _profiles(original_profiles)
    require(Counter(p[0] for p in originals) == dict(claude=2, codex=2), 'wrong original client tiers')
    profiles = _profiles(participants)
    require({p for p in profiles if p[0] != 'gemini'} == set(originals),
            'participants differ from the independently supplied original profiles')
    return profiles


def _coverage(schedule, profiles):
    expected = set(product(controller.ACTIVE_KEYS, profiles, controller.ARMS))
    require(type(schedule) is list and len(schedule) == len(expected), 'wrong attempt count')
    seen, pairs, reverse = set(), {}, {}
    for row in schedule:
        require(type(row) is dict and set(row) == ENTRY, 'wrong schedule fields')
        blind, pair, task, arm = (row[k] for k in ('blindId', 'pair', 'task', 'arm'))
        require(is_digest(blind, 32) and is_digest(pair, 32) and blind not in seen, 'bad or repeated identifier')
        seen.add(blind)
        require(task in controller.ACTIVE_KEYS and arm in controller.ARMS, 'unexpected task or arm')
        key = task, _profile(row)
        cell = (*key, arm)
        require(cell in expected, 'unplanned or repeated attempt')
        expected.remove(cell)
        require(pairs.setdefault(pair, key) == key and reverse.setdefault(key, pair) == pair,
                'arm assigned to the wrong pair')
    require(not expected and seen.isdisjoint(pairs), 'incomplete or ambiguous schedule')


def verify_plan(plan, expected_commitment, *, original_profiles):
    """Check against a trusted prior commitment, then validate structure even for a newly built plan."""
    require(type(plan) is dict and set(plan) == PLAN, 'wrong proposal fields')
    require(plan['version'] == VERSION and plan['launch'] is False, 'not a disabled first-round proposal')
    require(is_digest(expected_commitment) and commitment(plan) == expected_commitment,
            'plan differs from the independently retained commitment')
    profiles = _inputs(plan['cases'], plan['participants'], plan['seconds'], original_profiles)
    _coverage(plan['schedule'], profiles)
    require(hash_json(plan['schedule']) == plan['scheduleSha256'], 'schedule digest mismatch')


def build_plan(*, cases, participants, seconds, original_profiles):
    """Balance execution blocks only. The grader receives a separate permutation after collection."""
    _inputs(cases, participants, seconds, original_profiles)
    random = secrets.SystemRandom()
    blocks = []
    for profile in participants:
        tasks = list(controller.ACTIVE_KEYS)
        random.shuffle(tasks)
        for index, task in enumerate(tasks):
            pair = secrets.token_hex(16)
            order = controller.ARMS if index % 2 == 0 else controller.ARMS[::-1]
            blocks.append([dict(profile, pair=pair, arm=arm, task=task, blindId=secrets.token_hex(16))
                           for arm in order])
    random.shuffle(blocks)
    schedule = [row for block in blocks for row in block]
    plan = dict(version=VERSION, launch=False, seconds=seconds, cases=deepcopy(cases),
                participants=deepcopy(participants), schedule=schedule, scheduleSha256=hash_json(schedule))
    verify_plan(plan, commitment(plan), original_profiles=original_profiles)
    return plan


def example_originals():
    """Independent synthetic baseline. A study uses its separately reviewed four profiles instead."""
    return [dict(provider=provider, runtime=provider, modelCandidate=model, effort='low')
            for provider, model in (('claude', 'claude-haiku-5-5'), ('claude', 'claude-sonnet-5-5'),
                                    ('codex', 'gpt-6-luna'), ('codex', 'gpt-6-sol'))]


def example_inputs(*, two_gemini=True):
    """Illustrative model names and fictitious case pins. No frozen or operator files are opened."""
    models = {'claude': ['claude-haiku-5-5', 'claude-sonnet-5-5'],
              'codex': ['gpt-6-luna', 'gpt-6-sol'],
              'gemini': ['gemini-4-neon-low', 'gemini-4-carbon-low'][:2 if two_gemini else 1]}
    participants = [dict(provider=client, runtime=RUNTIME[client], modelCandidate=model, effort='low')
                    for client, choices in models.items() for model in choices]
    cases = {task: {k: hash_json(['synthetic', task, k])[:40 if k == 'treeOid' else 64] for k in PINS}
             for task in controller.ACTIVE_KEYS}
    return dict(cases=cases, participants=participants, seconds=3600, original_profiles=example_originals())


def example():
    for two in (False, True):
        plan = build_plan(**example_inputs(two_gemini=two))
        schedule = plan['schedule']
        yield dict(version=VERSION, synthetic=True, launch=False, attempts=len(schedule),
                   pairs=len({row['pair'] for row in schedule}), byClient=Counter(r['provider'] for r in schedule),
                   models=plan['participants'], cases=list(plan['cases']), seconds=plan['seconds'],
                   blockers=['illustrative pins', 'native client evidence required for each participant',
                             'independent accounting and isolation required', 'no launch approval'])


if __name__ == '__main__':
    print(json.dumps(list(example()), indent=2))
