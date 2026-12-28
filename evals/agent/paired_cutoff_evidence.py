"""Reconcile independent per-message decisions with a raw cutoff qualification.

Only the trusted operator supplies the scope, plan, surviving journal and
observations. The route trace uses a single monotonic clock. The separate
receiver verifies delivery, never whether a rejected request was attempted.
"""

from dataclasses import dataclass

from agent.paired_admission import Delivery, Receipt, Scope, review
from agent.paired_cutoff import review_connections
from agent.paired_meter import Decision, DecisionMeter, Operation


@dataclass(frozen=True)
class Evidence:
    scope: Scope
    planned: tuple[Operation, ...]
    meter: DecisionMeter
    trace: tuple[dict, ...]
    witnesses: tuple[Receipt, ...]
    deliveries: tuple[Delivery, ...]


_COMMON = {"event", "scope", "interval"}
_INBOUND = _COMMON | {"operation", "connection"}


def _require(ok):
    if not ok:
        raise ValueError("incomplete or inconsistent cutoff evidence")


def _time(row, previous):
    current = row["interval"]
    _require(type(current) is tuple and len(current) == 2)
    low, high = current
    _require(type(low) is int and type(high) is int and 0 <= low <= high)
    # Two serialized events may have overlapping clock bounds. Neither
    # bound can go backwards. Across the cutoff we need strict separation.
    _require(previous[0] <= low and previous[1] <= high)
    return current


def _trace(proof):
    _require(type(proof.trace) is tuple and type(proof.witnesses) is tuple)
    attempts, decisions = [], []
    connections, streams = {}, {}
    pending = loss = None
    previous = (0, 0)
    for row in proof.trace:
        _require(type(row) is dict and _COMMON <= row.keys())
        _require(type(row["scope"]) is Scope and row["scope"] == proof.scope)
        event = row["event"]
        _require(type(event) is str and event in ("attempt", "loss", "handoff", "refusal"))
        interval = _time(row, previous)
        if event == "loss":
            # An interrupted attempt cannot serve as a fresh post-loss probe.
            _require(row.keys() == _COMMON and loss is None and pending is None)
            _require(previous[1] < interval[0])
            loss = previous = interval
            continue
        previous = interval
        _require(row.keys() == (_INBOUND if event == "attempt" else _INBOUND | {"receipt"}))
        op, connection = row["operation"], row["connection"]
        _require(type(op) is Operation and type(connection) is int and connection > 0)
        op.validate(proof.scope.trial)
        if event == "attempt":
            _require(pending is None and (loss is None or loss[1] < interval[0]))
            origin = op.actor, op.via, op.source, op.channel
            _require(connections.setdefault(connection, origin) == origin)
            if op.via == "ws":
                _require(streams.setdefault(op.channel, connection) == connection)
            pending = op, connection
            attempts.append(op)
            continue

        _require(pending == (op, connection))
        expected = "admit" if loss is None else "deny"
        _require(event == ("handoff" if loss is None else "refusal"))
        receipt = row["receipt"]
        _require(type(receipt) is Receipt and type(receipt.decision) is Decision)
        seq = len(decisions) + 1
        _require(type(receipt.decision.sequence) is int and receipt == Receipt(proof.scope, Decision(op, seq, expected)))
        _require(seq <= len(proof.witnesses) and proof.witnesses[seq-1] == receipt)
        decisions.append((op.request, expected))
        pending = None
    _require(loss is not None and pending is None and len(decisions) == len(proof.witnesses))
    return tuple(attempts), decisions


def _check(proof, capture, verdict):
    _require(type(proof) is Evidence and type(proof.scope) is Scope)
    _require(proof.scope.trial == verdict["trial"] and proof.scope.route == verdict["routeSha256"])
    attempts, decisions = _trace(proof)
    recorded = [(row["request"], row["decision"]) for row in capture["log"]["authority"]]
    _require(recorded == decisions)
    checked = review(proof.meter, proof.scope, proof.planned, attempts=attempts,
                     witnesses=proof.witnesses, deliveries=proof.deliveries)
    # Here a qualification needs both the independent receiver and a closed
    # meter. Scored correctness and missing usage are handled separately.
    _require(checked["accounting"]["complete"] is True)
    _require(len(checked["denied"]) == verdict["denied_after"])
    _require([d.operation.request for d in proof.deliveries] == verdict["receiver_ids"])


def review_cutoff(bindings, captures, *, inspector, evidence):
    """Check each trial against the independent inspector. Never authorize a launch."""
    _require(type(evidence) is dict and type(bindings) is dict and evidence.keys() == bindings.keys())
    results = review_connections(bindings, captures, inspector=inspector)
    attempts, requests = set(), set()
    for trial, verdict in results.items():
        proof = evidence[trial]
        _check(proof, captures[trial], verdict)
        _require(proof.scope.attempt not in attempts and proof.scope.attempt not in results)
        attempts.add(proof.scope.attempt)
        for op in proof.planned:
            _require(op.request not in requests)
            requests.add(op.request)
    return results
