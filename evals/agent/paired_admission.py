"""Per-message admission for one bounded plan, including existing channels.

The surviving owner supplies the plan, route identity, authority, independent
witness and synchronized final release. This module has no transport. A
decision by itself cannot be presented later as permission to send.
"""

from dataclasses import asdict, dataclass
import hashlib
import json
import re

from agent.paired_meter import Decision, DecisionMeter, Operation


@dataclass(frozen=True)
class Scope:
    trial: str
    attempt: str
    route: str


@dataclass(frozen=True)
class Receipt:
    scope: Scope
    decision: Decision


@dataclass(frozen=True)
class Delivery:
    operation: Operation
    receiver: str
    connection: int


def _need(ok):
    if not ok:
        raise ValueError("missing or inconsistent route evidence")


def _identity(value, width):
    return type(value) is str and len(value) == width and re.fullmatch("[0-9a-f]+", value) is not None


def _plan(scope, planned):
    _need(type(scope) is Scope and _identity(scope.trial, 32) and _identity(scope.attempt, 32)
          and scope.trial != scope.attempt and _identity(scope.route, 64))
    _need(type(planned) is tuple and planned)
    by_id = {}
    for op in planned:
        _need(type(op) is Operation)
        op.validate(scope.trial)
        _need(op.request not in by_id)
        by_id[op.request] = op
    body = [asdict(scope), [asdict(op) for op in planned]]
    raw = json.dumps(body, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()
    return by_id, hashlib.sha256(raw).hexdigest()


def _match(operation, by_id):
    _need(type(operation) is Operation)
    _need(type(operation.request) is str and by_id.get(operation.request) == operation)
    return operation.request


class Admission:
    """Consume one independently validated operation per call, never one per connection.

    authority(op) checks the current owner and expiry. witness(receipt)
    persists the independent route record for both decisions. handoff(receipt)
    must atomically check the irreversible loss latch and deadline and release
    this exact message once, without queueing. Only it can authorize transport.
    Set the latch on loss before blocking work, including close_access or
    deletion. A failed handoff leaves its admission pending for reconciliation.
    """

    def __init__(self, meter, scope, planned, *, authority, witness, handoff):
        _need(type(meter) is DecisionMeter and all(callable(f) for f in (authority, witness, handoff)))
        self._by_id, self._digest = _plan(scope, planned)
        meter.bind(scope.trial, self._digest)
        self._meter, self._scope = meter, scope
        self._authority, self._witness, self._handoff = authority, witness, handoff

    def process(self, operation):
        """Return a witnessed denial or a released admission. Any exception is a hold."""
        try:
            _match(operation, self._by_id)
            self._meter.require_binding(self._scope.trial, self._digest)
            decision = self._meter.decide(operation, self._authority)
            receipt = Receipt(self._scope, decision)
            _need(self._witness(receipt) is True)
            if decision.decision == "deny":
                return receipt
            _need(decision.decision == "admit")
            # Both writes can have blocked. Recheck the journal and owner, then
            # use the route's final synchronous check at the actual release.
            self._meter.require_binding(self._scope.trial, self._digest, active=True)
            _need(self._authority(operation) is True)
            _need(self._handoff(receipt) is True)
            return receipt
        except Exception:
            self._meter.close_access()
            raise


def _received(deliveries, by_id, admitted):
    seen = set()
    receivers = {}
    for delivery in deliveries:
        _need(type(delivery) is Delivery and _identity(delivery.receiver, 64))
        _need(type(delivery.connection) is int and delivery.connection > 0)
        op = delivery.operation
        key = _match(op, by_id)
        _need(key in admitted and key not in seen)
        seen.add(key)
        # A connection number is local to its receiver. It cannot impersonate
        # another actor or source on a second, otherwise valid request.
        address = delivery.receiver, delivery.connection
        origin = op.actor, op.via, op.channel, op.source
        _need(receivers.setdefault(address, origin) == origin)
    return seen


def review(meter, scope, planned, *, attempts, witnesses, deliveries):
    """Join independent attempted operations, decisions and delivered IDs.

    A prepared ID alone is not an attempt. Unknowns, missing decision evidence
    and a delivery on any denied operation cannot support a cutoff finding.
    No denial is inferred from a missing receiver ID or an end of stream.
    Keep usage reconciliation and pending completions separate from this join.
    """
    _need(type(meter) is DecisionMeter)
    by_id, digest = _plan(scope, planned)
    meter.require_binding(scope.trial, digest)
    decisions = meter.decisions()
    _need(all(type(rows) is tuple for rows in (attempts, witnesses, deliveries)))
    _need(0 < len(decisions) == len(attempts) == len(witnesses))
    attempted = {_match(op, by_id) for op in attempts}
    _need(len(attempted) == len(attempts))
    independent = {}
    for receipt in witnesses:
        _need(type(receipt) is Receipt and type(receipt.scope) is Scope and receipt.scope == scope)
        row = receipt.decision
        _need(type(row) is Decision and type(row.sequence) is int and row.sequence > 0)
        key = _match(row.operation, by_id)
        _need(key not in independent)
        independent[key] = row
    admitted, denied = [], []
    for row in decisions:
        key = _match(row.operation, by_id)
        _need(key in attempted and independent.get(key) == row)
        _need(row.decision in ("admit", "deny"))
        (admitted if row.decision == "admit" else denied).append(key)
    received = _received(deliveries, by_id, set(admitted))
    accounting = meter.reconcile(received)
    _need(accounting["admitted"] == admitted)
    return dict(admitted=tuple(admitted), denied=tuple(denied), accounting=accounting)
