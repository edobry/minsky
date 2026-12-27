"""Plan removal from a trusted pre-launch inventory and a separate ownership record.

No system calls. The supervisor must verify the exact target again at execution.
"""

_ORDER = ('provider', 'sandbox', 'container', 'network', 'volume', 'lease')


def _name(value):
    if type(value) is not str or not value or value.strip() != value or '\x00' in value:
        raise ValueError('invalid resource identity')
    return value


def _inventory(items):
    if type(items) is not list:
        raise ValueError('missing resource list')
    by_id = {}
    for item in items:
        if (type(item) is not dict or set(item) != {'kind', 'id', 'trial_id'}
                or any(type(key) is not str for key in item)):
            raise ValueError('unexpected resource record')
        kind = _name(item['kind'])
        key = _name(item['id'])
        owner = item['trial_id']
        if kind not in _ORDER or key in by_id:
            raise ValueError('unknown kind or duplicate resource')
        by_id[key] = kind, None if owner is None else _name(owner)
    return by_id


def retirement_plan(*, trial_id, before, owned, current, revoked):
    """Return only the resources still present and independently known to be ours."""
    _name(trial_id)
    if revoked is not True:
        raise ValueError('access must be revoked first')
    original = _inventory(before)
    created = _inventory(owned)
    live = _inventory(current)
    if any(owner == trial_id for _, owner in original.values()):
        raise ValueError('pre-existing trial label')
    if not created or any(owner != trial_id for _, owner in created.values()):
        raise ValueError('missing or mismatched ownership evidence')
    if original.keys() & created.keys():
        raise ValueError('cannot claim an existing resource')
    if any(live.get(key) != record for key, record in original.items()):
        raise ValueError('protected inventory changed')
    remaining = live.keys() - original.keys()
    if any(created.get(key) != live[key] for key in remaining):
        raise ValueError('unexpected resource or identity change')
    targets = ((live[key][0], key) for key in remaining)
    return sorted(targets, key=lambda pair: (_ORDER.index(pair[0]), pair[1]))


def verify_retired(*, trial_id, before, owned, current, revoked):
    if retirement_plan(trial_id=trial_id, before=before, owned=owned, current=current, revoked=revoked):
        raise ValueError('owned resources still present')
