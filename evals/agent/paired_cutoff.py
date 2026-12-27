"""Make the supervisor responsible for revocation, even if the initiating client dies."""

from copy import deepcopy
import hashlib
import json
import re


def _timestamp(value):
    return type(value) is int and value >= 0


def _outcome(deadline_ns, clock_ns, wait_event):
    if not _timestamp(deadline_ns):
        return 'invalid deadline'
    before = clock_ns()
    if not _timestamp(before):
        return 'invalid clock'
    if before >= deadline_ns:
        return 'deadline'
    event = wait_event(deadline_ns - before)
    after = clock_ns()
    if not _timestamp(after) or after < before:
        return 'invalid clock'
    if after >= deadline_ns or event is None:
        return 'deadline'
    if type(event) is not str or event not in ('completed', 'lost', 'cancelled'):
        return 'unknown event'
    return event


def supervise(*, trial_id, deadline_ns, clock_ns, wait_event, revoke, retire):
    """Run once outside the client. The wait adapter must enforce the supplied timeout.

    A failed access cutoff leaves the exact resources for explicit recovery.
    A clock or channel error is never evidence that a client finished.
    """
    if type(trial_id) is not str or not trial_id or trial_id.strip() != trial_id:
        raise ValueError('invalid trial identity')
    try:
        reason = _outcome(deadline_ns, clock_ns, wait_event)
    except Exception:
        reason = 'observation failed'

    revoked = retired = False
    try:
        revoked = revoke(trial_id) is True
        if revoked:
            retired = retire(trial_id) is True
    except Exception:
        # Preserve revocation if the retirement callback failed after access ended.
        reason = 'retirement failed' if revoked else 'revocation failed'

    complete = reason == 'completed' and retired
    if reason == 'completed' and not complete:
        reason = 'retirement unconfirmed' if revoked else 'revocation unconfirmed'
    return dict(trial_id=trial_id, reason=reason, revoked=revoked, retired=retired, complete=complete)


# A qualification capture is not a scored attempt. It exercises an exact route
# against an inert receiver and cannot serve as an access grant.
_ROUTE = {'trial_id', 'client', 'arm', 'model', 'effort', 'plan_digest', 'sandbox_digest', 'image_digest'}
_PLAN = {'trial', 'cause', 'provider', 'revision', 'receipt', 'expires', 'observer', 'resource'}
_REPORT = {'trial', 'cause', 'evidence_complete', 'cutoff_witness', 'receiver_ids', 'independent',
           'positive_before', 'denied_after', 'late_ack', 'idle_streams', 'latest_end_after_cut',
           'usage', 'scoreable'}


def _need(condition):
    if not condition:
        raise ValueError('unverified connection evidence')


def _identity(value, width=64):
    _need(type(value) is str and re.fullmatch('[0-9a-f]{%d}' % width, value))


def _seal(data):
    raw = json.dumps(data, sort_keys=True, separators=(',', ':'), allow_nan=False)
    return hashlib.sha256(raw.encode()).hexdigest()


def _inputs(key, binding, capture, installed_ids):
    _identity(key, 32)
    _need(type(binding) is dict and binding.keys() == {'target', 'plan', 'route'})
    _need(type(capture) is dict and capture.keys() == {'route', 'log', 'final', 'installed', 'channels'})
    target, plan, route = binding['target'], binding['plan'], binding['route']
    log, final, installed = capture['log'], capture['final'], capture['installed']
    _need(type(route) is dict and route.keys() == _ROUTE and route == capture['route'])
    _need(all(type(v) is str and v and v == v.strip() for v in route.values()))
    _need(route['client'] in ('claude', 'codex', 'gemini') and route['arm'] in ('stock', 'minsky'))
    for field in ('plan_digest', 'sandbox_digest', 'image_digest'):
        _identity(route[field])
    _need(type(plan) is dict and plan.keys() == _PLAN)
    _need(route['trial_id'] == target['trial'] == log['trial'] == plan['trial'] == key)
    _need(plan['cause'] == target['cause'] and plan['cause'] in
          ('controller', 'host', 'gateway', 'supervisor', 'expiry'))
    _need(_seal({name: installed[name] for name in _PLAN}) == _seal(plan))
    for field in ('provider', 'revision', 'receipt', 'observer', 'resource'):
        _identity(plan[field])
    for field in ('observer', 'resource'):
        _need(target['original'][field] == plan[field])
    # A reused external provider can restore an old connection. Do not let
    # one provider, receipt or disposable resource attest two separate trials.
    for value in (plan['provider'], plan['receipt'], *target['owned']):
        _identity(value)
        _need(value not in installed_ids)
        installed_ids.add(value)
    _need(type(final) is list and all(row['trial'] == key for row in final))
    return target, log, final, plan, installed, capture['channels']


def _receipt(args, verdict):
    target, log, final, _, _, channels = args
    _need(type(verdict) is dict and verdict.keys() == _REPORT)
    _need(verdict['trial'] == target['trial'] and verdict['cause'] == target['cause'])
    _need(verdict['evidence_complete'] is True and verdict['cutoff_witness'] is True)
    _need(verdict['usage'] is None and verdict['scoreable'] is False)
    for name in ('independent', 'positive_before', 'denied_after', 'late_ack', 'idle_streams'):
        _need(_timestamp(verdict[name]))
    _need(verdict['independent'] >= 2 and verdict['denied_after'] >= 6 and verdict['late_ack'] == 0)
    _need(verdict['idle_streams'] == len(channels) == 4)
    interval = verdict['latest_end_after_cut']
    _need(type(interval) is list and len(interval) == 2 and all(type(t) is int for t in interval))
    _need(interval[0] <= interval[1])
    # Keep liveness controls out of the request join. Verify the actual
    # identities in order even when a crossed report has the right count.
    decisions = {}
    for row in log['authority']:
        key = row['request']
        _identity(key)
        _need(key not in decisions and row['decision'] in ('admit', 'deny'))
        decisions[key] = row['decision']
    received = [row['request'] for row in final if row['request'] in decisions]
    _need(received == verdict['receiver_ids'] and len(received) == verdict['positive_before'] > 0)
    _need(len(received) == len(set(received)) and set(received) ==
          {k for k, decision in decisions.items() if decision == 'admit'})
    return dict(deepcopy(verdict), launch=False)


def review_connections(bindings, captures, *, inspector):
    """Join all named qualification records, keeping observed closure separate from admission.

    The operator supplies independently frozen bindings and the pinned runtime
    inspector. Never take those from a worker, or accept a saved verdict in
    place of its raw inputs. The caller retains the originals even on failure.
    """
    try:
        _need(type(bindings) is dict and bindings and type(captures) is dict)
        _need(bindings.keys() == captures.keys())
        installed_ids = set()
        prepared = {key: _inputs(key, binding, captures[key], installed_ids)
                    for key, binding in bindings.items()}
        collisions = inspector.conflicts(deepcopy([args[:3] for args in prepared.values()]))
        _need(type(collisions) is set and not collisions)
        result = {}
        for key, args in prepared.items():
            inputs = deepcopy(args)
            seal = _seal(inputs)
            verdict = inspector.inspect_connections(*inputs)
            _need(seal == _seal(inputs) == _seal(args))
            result[key] = dict(_receipt(args, verdict), evidenceSha256=seal,
                               routeSha256=_seal(bindings[key]['route']))
        return result
    except (KeyError, TypeError, IndexError, AttributeError, RecursionError) as exc:
        raise ValueError('incomplete connection evidence') from exc
