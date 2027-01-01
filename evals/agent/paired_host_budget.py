"""Bound the next offline operation using two independent, already authenticated readings."""

import re

from agent import paired_supervisor as protocol


GIB = protocol.GIB
NODE_CAP = 8 * GIB
# Preserve the full node, both backup containers and helper allowance from MOVE.
PRODUCTION_BYTES = NODE_CAP + 9 * GIB // 4 + GIB // 2
AUDIT_HOLDER_BYTES = 16 * 2**20
MAX_ANON_CREDIT = 1_432_375_296
EVENT_FIELDS = {"low", "high", "max", "oom", "oom_kill", "oom_group_kill", "sock_throttled"}
BYTE_FIELDS = {"cap_bytes", "current_bytes", "anon_bytes", "swap_bytes", "guest_swap_bytes", "disk_bytes"}
FIELDS = BYTE_FIELDS | {"available_kib", "node", "events"}


def _check(ok, reason):
    if not ok:
        raise ValueError(reason)


def _uint(n):
    _check(type(n) is int and 0 <= n <= protocol.MAX_INTEGER, "invalid or overflowing quantity")
    return n


def _reading(row, node):
    _check(type(row) is dict and row.keys() == FIELDS, "incomplete host sample")
    _check(type(row["node"]) is str and row["node"] == node, "different production node")
    events = row["events"]
    _check(type(events) is dict and events.keys() == EVENT_FIELDS, "incomplete memory events")
    for n in events.values():
        _uint(n)
    for field in BYTE_FIELDS:
        _uint(row[field])
    _check(row["anon_bytes"] <= row["current_bytes"] <= row["cap_bytes"] == NODE_CAP,
           "node usage or cap changed")
    _check(row["swap_bytes"] == row["guest_swap_bytes"] == 0, "swap in use")
    return _uint(_uint(row["available_kib"]) * 1024)


def project(phase, samples, *, expected_node, restore_bytes, overlap_bytes, growth_bytes,
            overhead_bytes, helper_extra_bytes, engine_bytes, demand_covered):
    """Return the driver's four resource measurements or refuse the step.

    This calculation cannot establish an exclusion, a current observer or a loader signoff.
    The caller verifies the provenance, time window and spending of the agreed budget.
    """
    _check(type(phase) is str and phase in protocol.PHASES, "unexpected host operation")
    _check(type(expected_node) is str and re.fullmatch("[a-f0-9]{64}", expected_node),
           "missing expected node")
    _check(type(samples) is list and len(samples) == 2 and samples[0] is not samples[1],
           "require two observations")
    for amount in (restore_bytes, overlap_bytes, growth_bytes, overhead_bytes, helper_extra_bytes, engine_bytes):
        _uint(amount)
    _check((phase in protocol.ASSET_PHASES) == (overlap_bytes > 0), "bad archive overlap")
    _check(demand_covered is True and engine_bytes > 0, "other demand is unbounded")
    _check(restore_bytes and min(growth_bytes, overhead_bytes) >= protocol.MINIMUM_MARGIN,
           "insufficient protection for restore")

    available = min(_reading(row, expected_node) for row in samples)
    _check(samples[0]["events"] == samples[1]["events"], "memory events changed")
    credit = min(MAX_ANON_CREDIT, *(row["anon_bytes"] for row in samples))
    headroom = _uint(PRODUCTION_BYTES - credit + AUDIT_HOLDER_BYTES + helper_extra_bytes + engine_bytes)
    next_limit = (14 if phase in protocol.CLIENT_PHASES else 8) * GIB
    _check(available > _uint(headroom + next_limit), "guest headroom too small")

    free = min(row["disk_bytes"] for row in samples)
    reserve = _uint(restore_bytes + protocol.RESTORE_RESERVE + growth_bytes)
    floor = max(protocol.DISK_FLOOR, reserve)
    if phase == "load":
        floor = max(floor, protocol.LOAD_DISK_FLOOR, _uint(reserve + overhead_bytes + overlap_bytes))
    _check(free >= floor, "insufficient disk")
    return dict(guest_swap_bytes=0, guest_available_bytes=available,
                production_headroom_bytes=headroom, docker_free_bytes=free)
