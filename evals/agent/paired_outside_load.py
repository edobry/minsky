"""Pure standard-library reducer for paired benchmark outside CPU load (mt#6850).

This module reduces a single ordered stream of caller-supplied cumulative CPU
snapshots and Docker container inventories into per-interval load samples for
the paired benchmark launcher. It performs no host, Docker, network, or
filesystem reads and sets no timing thresholds or eligibility decisions.

Input snapshot shape (every key required, no extra keys):
    trial_id (str): Non-empty trial identifier matching the explicit `trial_id`.
    phase (str): One of "before", "active", "after" in non-decreasing order.
    observed_ns (int): Monotonic timestamp in nanoseconds (non-negative int,
        strictly increasing across snapshots).
    host_busy (int): Cumulative host busy CPU counter in caller-consistent units
        (non-negative int, non-decreasing, never exceeding host_total).
    host_total (int): Cumulative host total CPU counter in the same unit as
        host_busy (non-negative int, strictly increasing across intervals).
    docker_cpu_cores (int | float): Verified Docker CPU capacity in cores
        (positive, at most sys.float_info.max and constant across the stream).
    containers (dict[str, int]): Full mapping of live container IDs to
        cumulative CPU usage in nanoseconds (non-negative int per container).

Output sample shape (exact six keys):
    trial_id (str): Verified trial identifier.
    observed_ns (int): Endpoint monotonic timestamp in nanoseconds.
    phase (str): Endpoint phase ("before", "active", or "after").
    host_load (float): delta(host_busy) / delta(host_total) in [0.0, 1.0].
    docker_load (float): sum(delta(outside_cpu_ns)) / (elapsed_ns * cores)
        in [0.0, 1.0], excluding only exact owned container IDs.
    container_ids (tuple[str, ...]): All live IDs at the endpoint, sorted.
        Retain owned IDs so the caller can verify when they appear and disappear.
"""

from dataclasses import dataclass
from fractions import Fraction
import sys

PHASES = ("before", "active", "after")
_PHASE_INDEX = {phase: idx for idx, phase in enumerate(PHASES)}

SNAPSHOT_FIELDS = frozenset((
    "trial_id",
    "phase",
    "observed_ns",
    "host_busy",
    "host_total",
    "docker_cpu_cores",
    "containers",
))

SAMPLE_FIELDS = frozenset((
    "trial_id",
    "observed_ns",
    "phase",
    "host_load",
    "docker_load",
    "container_ids",
))

REFUSAL_REASONS = frozenset((
    "ambiguous_ownership",
    "capacity_changed",
    "crossed_trial",
    "decreasing_container_counter",
    "decreasing_host_counter",
    "impossible_docker_ratio",
    "impossible_host_ratio",
    "insufficient_snapshots",
    "invalid_capacity",
    "invalid_container_id",
    "invalid_counter",
    "invalid_phase",
    "invalid_phase_order",
    "invalid_snapshots",
    "invalid_timestamp",
    "invalid_trial_id",
    "malformed_snapshot",
    "missing_active_interval",
    "missing_after_interval",
    "missing_before_interval",
    "non_increasing_host_total",
    "non_increasing_time",
    "outside_inventory_changed",
))


@dataclass(frozen=True)
class ReductionResult:
    """Result of reducing a snapshot stream into per-interval load samples."""

    usable: bool
    reason: str | None
    samples: tuple[dict[str, object], ...]
    detail: str | None = None


@dataclass(frozen=True)
class _ValidatedSnapshot:
    phase: str
    observed_ns: int
    host_busy: int
    host_total: int
    docker_cpu_cores: int | float
    containers: dict[str, int]
    outside_ids: tuple[str, ...]


def _refuse(reason: str, detail: str) -> ReductionResult:
    return ReductionResult(usable=False, reason=reason, samples=(), detail=detail)


def _is_valid_id(value: object) -> bool:
    return (
        type(value) is str
        and bool(value)
        and value == value.strip()
        and not any(ch.isspace() for ch in value)
    )


def _is_nonneg_int(value: object) -> bool:
    return type(value) is int and value >= 0


def _is_positive_finite_number(value: object) -> bool:
    # Comparing to a finite bound avoids converting an untrusted integer to float.
    return type(value) in (int, float) and 0 < value <= sys.float_info.max


def _validate_owned_ids(
    owned_container_ids: object,
) -> tuple[frozenset[str], frozenset[str]] | ReductionResult:
    if type(owned_container_ids) not in (list, tuple, set, frozenset):
        return _refuse(
            "ambiguous_ownership",
            "owned_container_ids must be a list, tuple, set, or frozenset",
        )
    owned: set[str] = set()
    owned_lower: set[str] = set()
    for cid in owned_container_ids:
        if not _is_valid_id(cid):
            return _refuse("invalid_container_id", "invalid owned container ID")
        lowered = cid.lower()
        if cid in owned or lowered in owned_lower:
            return _refuse("ambiguous_ownership", f"duplicate owned container ID: {cid}")
        owned.add(cid)
        owned_lower.add(lowered)
    return frozenset(owned), frozenset(owned_lower)


def _validate_snapshot(
    raw: object,
    index: int,
    trial_id: str,
    owned_set: frozenset[str],
    owned_lower: frozenset[str],
) -> _ValidatedSnapshot | ReductionResult:
    if type(raw) is not dict or raw.keys() != SNAPSHOT_FIELDS:
        return _refuse("malformed_snapshot", f"snapshot {index} missing or unexpected keys")

    snap_trial = raw["trial_id"]
    if type(snap_trial) is not str or snap_trial != trial_id:
        return _refuse("crossed_trial", f"snapshot {index} trial_id mismatch")

    phase = raw["phase"]
    if type(phase) is not str or phase not in _PHASE_INDEX:
        return _refuse("invalid_phase", f"snapshot {index} has unrecognized phase")

    observed_ns = raw["observed_ns"]
    if not _is_nonneg_int(observed_ns):
        return _refuse("invalid_timestamp", f"snapshot {index} observed_ns must be non-negative int")

    host_busy = raw["host_busy"]
    host_total = raw["host_total"]
    if not _is_nonneg_int(host_busy) or not _is_nonneg_int(host_total):
        return _refuse("invalid_counter", f"snapshot {index} host counters must be non-negative ints")
    if host_busy > host_total:
        return _refuse("impossible_host_ratio", f"snapshot {index} host_busy exceeds host_total")

    cores = raw["docker_cpu_cores"]
    if not _is_positive_finite_number(cores):
        return _refuse("invalid_capacity", f"snapshot {index} docker_cpu_cores must be positive and within float range")

    raw_containers = raw["containers"]
    if type(raw_containers) is not dict:
        return _refuse("malformed_snapshot", f"snapshot {index} containers must be a dict")

    containers: dict[str, int] = {}
    outside_ids: list[str] = []
    for cid, cpu_ns in raw_containers.items():
        if not _is_valid_id(cid):
            return _refuse("invalid_container_id", f"snapshot {index} has invalid container ID")
        if not _is_nonneg_int(cpu_ns):
            return _refuse("invalid_counter", f"snapshot {index} container CPU counter must be non-negative int")
        if cid not in owned_set:
            if cid.lower() in owned_lower:
                return _refuse(
                    "ambiguous_ownership",
                    f"snapshot {index} container ID {cid} collides case-insensitively with owned ID",
                )
            outside_ids.append(cid)
        containers[cid] = cpu_ns

    return _ValidatedSnapshot(
        phase=phase,
        observed_ns=observed_ns,
        host_busy=host_busy,
        host_total=host_total,
        docker_cpu_cores=cores,
        containers=containers,
        outside_ids=tuple(sorted(outside_ids)),
    )


def reduce_outside_load(
    trial_id: object,
    owned_container_ids: object,
    snapshots: object,
) -> ReductionResult:
    """Reduce ordered cumulative CPU snapshots into per-interval load samples.

    The first snapshot anchors measurement. Each subsequent snapshot produces
    one interval sample bound to the endpoint phase, timestamp, and full
    container inventory. Any contract violation or outside inventory change
    returns a refusal with a categorical reason and no samples.
    """
    if not _is_valid_id(trial_id):
        return _refuse("invalid_trial_id", "trial_id must be a non-empty string without whitespace")

    owned_result = _validate_owned_ids(owned_container_ids)
    if isinstance(owned_result, ReductionResult):
        return owned_result
    owned_set, owned_lower = owned_result

    if type(snapshots) not in (list, tuple):
        return _refuse("invalid_snapshots", "snapshots must be a list or tuple")
    if len(snapshots) < 2:
        return _refuse("insufficient_snapshots", "at least two snapshots are required to form an interval")

    parsed: list[_ValidatedSnapshot] = []
    for idx, raw in enumerate(snapshots):
        item = _validate_snapshot(raw, idx, trial_id, owned_set, owned_lower)
        if isinstance(item, ReductionResult):
            return item
        parsed.append(item)

    if parsed[0].phase != "before":
        return _refuse("invalid_phase_order", "anchor snapshot must be in phase 'before'")

    samples: list[dict[str, object]] = []
    seen_phases: set[str] = set()

    for idx in range(1, len(parsed)):
        prev = parsed[idx - 1]
        curr = parsed[idx]

        if _PHASE_INDEX[curr.phase] < _PHASE_INDEX[prev.phase]:
            return _refuse(
                "invalid_phase_order",
                f"interval {idx} moved backwards from {prev.phase} to {curr.phase}",
            )

        elapsed_ns = curr.observed_ns - prev.observed_ns
        if elapsed_ns <= 0:
            return _refuse("non_increasing_time", f"interval {idx} observed_ns did not increase")

        if curr.docker_cpu_cores != prev.docker_cpu_cores:
            return _refuse("capacity_changed", f"interval {idx} docker_cpu_cores changed")

        delta_busy = curr.host_busy - prev.host_busy
        delta_total = curr.host_total - prev.host_total
        if delta_busy < 0:
            return _refuse("decreasing_host_counter", f"interval {idx} host_busy decreased")
        if delta_total <= 0:
            return _refuse("non_increasing_host_total", f"interval {idx} host_total did not increase")
        if delta_busy > delta_total:
            return _refuse("impossible_host_ratio", f"interval {idx} host_busy delta exceeds host_total delta")

        for cid, prev_cpu in prev.containers.items():
            curr_cpu = curr.containers.get(cid)
            if curr_cpu is not None and curr_cpu < prev_cpu:
                return _refuse(
                    "decreasing_container_counter",
                    f"interval {idx} container {cid} CPU counter decreased",
                )

        if curr.outside_ids != prev.outside_ids:
            return _refuse(
                "outside_inventory_changed",
                f"interval {idx} outside container inventory changed",
            )

        outside_cpu_ns = sum(
            curr.containers[cid] - prev.containers[cid] for cid in curr.outside_ids
        )
        capacity_ns = Fraction(elapsed_ns) * Fraction(curr.docker_cpu_cores)
        if Fraction(outside_cpu_ns) > capacity_ns:
            return _refuse(
                "impossible_docker_ratio",
                f"interval {idx} outside Docker CPU exceeds elapsed capacity",
            )

        host_load = delta_busy / delta_total
        docker_load = float(Fraction(outside_cpu_ns) / capacity_ns)

        seen_phases.add(curr.phase)
        samples.append({
            "trial_id": trial_id,
            "observed_ns": curr.observed_ns,
            "phase": curr.phase,
            "host_load": host_load,
            "docker_load": docker_load,
            "container_ids": tuple(sorted(curr.containers)),
        })

    if "before" not in seen_phases:
        return _refuse("missing_before_interval", "stream must include a baseline 'before' interval")
    if "active" not in seen_phases:
        return _refuse("missing_active_interval", "stream must include an 'active' interval")
    if "after" not in seen_phases:
        return _refuse("missing_after_interval", "stream must include an 'after' interval")

    return ReductionResult(usable=True, reason=None, samples=tuple(samples), detail=None)
