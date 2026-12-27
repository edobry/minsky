"""Make the supervisor responsible for revocation, even if the initiating client dies."""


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
