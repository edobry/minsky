"""Collect a single native command through two independently retained records.

The trusted owner exports the closed meter and the original client streams.
A separate verifier authenticates the route, process and terminal observations.
Its outcomes refer to the exact bounded messages, not HTTP or socket status.
This reader never supplies an access decision, starts a client or retries.
"""

from dataclasses import dataclass, replace

from agent import paired_admission as admission
from agent import paired_native_command as command
from agent.paired_comparison import is_digest
from agent.paired_evidence import count_gap_only
from agent.paired_meter import DecisionMeter, Operation
from agent.paired_native_attempt import ClientExit, Retrieval
from agent.paired_native_capture import Retained


@dataclass(frozen=True)
class Route:
    blind_id: str
    scope: admission.Scope
    sandbox: str
    owner: str
    receiver: str
    planned: tuple[Operation, ...]


@dataclass(frozen=True)
class Attempt:
    operation: Operation
    sequence: int
    connection: int
    payload_sha256: str


@dataclass(frozen=True)
class Export:
    route: Route
    retained: Retained
    meter: DecisionMeter
    attempts: tuple[Attempt, ...]
    witnesses: tuple[admission.Receipt, ...]
    deliveries: tuple[admission.Delivery, ...]


@dataclass(frozen=True)
class Outcome:
    """External comparison against the observed operation on the incoming connection."""
    attempt: Attempt
    receipt: admission.Receipt
    checked_ns: int
    handed_ns: int
    expires_ns: int
    owner_reply: str | None
    actor_reply: str | None


@dataclass(frozen=True)
class Closed:
    """The verifier binds the final authority check, observed exit and usage separately."""
    route: Route
    exit: ClientExit
    outcomes: tuple[Outcome, ...]
    usage_ids: tuple[str, ...]


def _require(ok):
    if not ok:
        raise ValueError("incomplete native owner evidence")


def _matches(attempt, seq):
    _require(type(attempt) is Attempt and type(attempt.operation) is Operation)
    _require(type(attempt.sequence) is int and attempt.sequence == seq)
    _require(type(attempt.connection) is int and attempt.connection > 0)
    _require(is_digest(attempt.payload_sha256))


def _check_outcomes(record, proof, started, end):
    _require(type(proof.outcomes) is tuple and type(record.attempts) is tuple)
    _require(type(record.witnesses) is tuple and 0 < len(record.attempts) == len(proof.outcomes)
             == len(record.witnesses))
    previous = started
    channels = {}
    for i, (message, witness, result) in enumerate(zip(record.attempts, record.witnesses, proof.outcomes), 1):
        _matches(message, i)
        _require(type(result) is Outcome)
        _matches(result.attempt, i)
        _require(message == result.attempt and type(result.receipt) is admission.Receipt)
        _require(witness == result.receipt and type(result.receipt.decision.sequence) is int)
        decision = result.receipt.decision
        _require(decision.operation == message.operation and decision.sequence == i and decision.decision == "admit")
        op = message.operation
        origin = op.channel, op.source, op.actor, op.via
        _require(channels.setdefault(message.connection, origin) == origin)
        _require(all(type(t) is int for t in (result.checked_ns, result.handed_ns, result.expires_ns)))
        _require(previous <= result.checked_ns <= result.handed_ns <= end and result.handed_ns < result.expires_ns)
        previous = result.handed_ns
        # A recorded denial or a broken reply cannot supply a successful native command.
        _require(result.owner_reply == "completed" and result.actor_reply == "echo")


def _closed(record, proof, route, actual, started, deadline):
    _require(type(proof) is Closed and proof.route == route)
    _require(type(actual) is ClientExit and type(proof.exit) is ClientExit and proof.exit == actual)
    _require(type(actual.code) is int and type(proof.exit.code) is int and actual.code == 0)
    _require(actual.blind_id == route.blind_id and actual.sandbox == route.sandbox)
    _require(type(actual.retrieval) is Retrieval and type(proof.exit.retrieval) is Retrieval)
    end = actual.retrieval.retrieved_ns
    _require(type(end) is int and type(proof.exit.retrieval.retrieved_ns) is int and started <= end < deadline)
    _check_outcomes(record, proof, started, end)
    _require(all(d.receiver == route.receiver for d in record.deliveries))
    verified = admission.review(record.meter, route.scope, route.planned,
                                attempts=tuple(a.operation for a in record.attempts),
                                witnesses=record.witnesses, deliveries=record.deliveries)
    _require(not verified["denied"] and verified["accounting"]["complete"] is True)
    # A missing or extra usage ID is different from a missing delivery or an unknown handoff.
    _require(type(proof.usage_ids) is tuple and all(is_digest(key) for key in proof.usage_ids))
    usage = list(proof.usage_ids)
    accounting = record.meter.reconcile(usage)
    _require(accounting["admitted"] == list(verified["admitted"]))
    _require(accounting["complete"] is True or count_gap_only(accounting["admitted"], usage, accounting["reasons"]))
    original = record.retained
    _require(type(original) is Retained and type(original.evidence) is dict)
    data = original.evidence
    _require(not {"accounting", "received"}.intersection(data) and data.get("blindId") == route.blind_id)
    _require(data.get("sandbox") == actual.sandbox and data.get("client") == actual.client)
    return replace(original, evidence=dict(data, accounting=accounting, received=usage))


def _read(route, record, verify, actual, started, deadline, ledger_digest):
    _require(type(record) is Export and record.route == route)
    # Keep independently retained IDs for duplicate detection even if the response was lost.
    partial = dict(blindId=route.blind_id, accounting={"admitted": []}, received=[])
    try:
        if type(record.deliveries) is tuple:
            partial["received"] = [d.operation.request for d in record.deliveries
                                   if type(d) is admission.Delivery and d.receiver == route.receiver
                                   and d.operation in route.planned]
        # Only the closed ledger for this attempt may supply admitted IDs, even on failure.
        _require(type(record.meter) is admission.DecisionMeter)
        record.meter.require_binding(route.scope.trial, ledger_digest)
        rows = record.meter.decisions()
        partial["accounting"]["admitted"] = [d.operation.request for d in rows
                                             if d.decision == "admit" and d.operation in route.planned]
        return _closed(record, verify(route.blind_id), route, actual, started, deadline)
    except Exception:
        # A private reader failure may contain payloads. Never return streams, a verdict or that exception.
        return Retained(partial)


def run_verified(plan, blind_id, *, route, export, verify, execute, **inputs):
    """Use the existing supervised command. All providers are explicit.

    export(key) returns original attempts, receiver deliveries, meter and native records.
    verify(key) independently checks uninterrupted owner and receiver identity, the
    final synchronized release, exact owner response and actor echo, and the terminal
    receipt. Unknowns must not be mapped to a positive outcome. No reply is a client exit.
    """
    _require(type(route) is Route and route.blind_id == blind_id and type(route.sandbox) is str and route.sandbox)
    _require(is_digest(route.owner) and is_digest(route.receiver) and route.owner != route.receiver)
    _, ledger_digest = admission._plan(route.scope, route.planned)
    _require(all(callable(f) for f in (export, verify, execute)) and "read" not in inputs)
    actual = started = deadline = last = None
    source = inputs["clock_ns"]

    def observe():
        nonlocal last
        last = source()
        return last

    def start(child, confirm):
        nonlocal actual, started, deadline
        _require(started is None and child.blind_id == blind_id and child.sandbox == route.sandbox)
        started, deadline = last, child.deadline_ns
        actual = execute(child, confirm)
        return actual

    def collect(key):
        _require(key == blind_id)
        return _read(route, export(key), verify, actual, started, deadline, ledger_digest)

    inputs["clock_ns"] = observe
    return command.run_command(plan, blind_id, read=collect, execute=start, **inputs)
