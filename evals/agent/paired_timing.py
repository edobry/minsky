"""Offline timing eligibility assessment for synthetic paired-benchmark samples.

Pure evaluation over caller-supplied synthetic sample dicts; performs no system
observation, file I/O, or external process execution. Contamination or limit
exceedance invalidates timing eligibility only, never correctness.
"""

from collections.abc import Iterable, Mapping
import math

EXPECTED_SAMPLE_KEYS = frozenset(
    (
        "trial_id",
        "observed_ns",
        "phase",
        "host_load",
        "docker_load",
        "container_ids",
    )
)
VALID_PHASES = frozenset(("before", "active", "after"))


def _valid_id(value: object) -> bool:
    return type(value) is str and bool(value.strip()) and "\x00" not in value


def _valid_load(value: object) -> bool:
    return (
        type(value) in (int, float)
        and 0 <= value <= 1
        and math.isfinite(value)
    )


def _valid_nonnegative_int(value: object) -> bool:
    return type(value) is int and value >= 0


def _valid_positive_int(value: object) -> bool:
    return type(value) is int and value > 0


def assess_timing(
    samples: Iterable[dict],
    *,
    trial_id: str,
    owned_ids: Iterable[str],
    max_host_load: float,
    max_docker_load: float,
    max_gap_ns: int,
) -> dict:
    """Assess whether synthetic trial timing samples are uncontaminated and complete."""
    reasons: set[str] = set()

    trial_id_valid = _valid_id(trial_id)
    if not trial_id_valid:
        reasons.add("invalid_trial_id")

    owned_set: set[str] = set()
    if isinstance(owned_ids, (str, bytes, bytearray, Mapping)) or not isinstance(
        owned_ids, Iterable
    ):
        reasons.add("invalid_owned_ids")
    else:
        for cid in owned_ids:
            if not _valid_id(cid):
                reasons.add("invalid_owned_id")
            elif cid in owned_set:
                reasons.add("duplicate_owned_id")
            else:
                owned_set.add(cid)

    host_limit_valid = _valid_load(max_host_load)
    if not host_limit_valid:
        reasons.add("invalid_max_host_load")

    docker_limit_valid = _valid_load(max_docker_load)
    if not docker_limit_valid:
        reasons.add("invalid_max_docker_load")

    gap_limit_valid = _valid_positive_int(max_gap_ns)
    if not gap_limit_valid:
        reasons.add("invalid_max_gap_ns")

    if isinstance(samples, (str, bytes, bytearray, Mapping)) or not isinstance(
        samples, Iterable
    ):
        reasons.add("missing_evidence")
        return {
            "timing_usable": False,
            "reasons": sorted(reasons),
            "outside_ids": [],
        }

    sample_list = list(samples)
    if not sample_list:
        reasons.add("missing_evidence")
        return {
            "timing_usable": False,
            "reasons": sorted(reasons),
            "outside_ids": [],
        }

    phases: list[str | None] = []
    prev_ns: int | None = None
    baseline_outside: set[str] | None = None
    all_outside_ids: set[str] = set()

    for sample in sample_list:
        if type(sample) is not dict:
            reasons.add("invalid_sample")
            phases.append(None)
            prev_ns = None
            continue

        if set(sample.keys()) != EXPECTED_SAMPLE_KEYS:
            reasons.add("invalid_sample_keys")

        if "trial_id" in sample:
            sample_trial_id = sample["trial_id"]
            if not _valid_id(sample_trial_id):
                reasons.add("invalid_sample_trial_id")
            elif trial_id_valid and sample_trial_id != trial_id:
                reasons.add("trial_id_mismatch")

        phase = sample.get("phase")
        if type(phase) is str and phase in VALID_PHASES:
            phases.append(phase)
        else:
            reasons.add("invalid_phase")
            phases.append(None)

        observed_ns = sample.get("observed_ns")
        if _valid_nonnegative_int(observed_ns):
            if prev_ns is not None:
                gap = observed_ns - prev_ns
                if gap <= 0:
                    reasons.add("non_monotonic_time")
                elif gap_limit_valid and gap > max_gap_ns:
                    reasons.add("sample_gap_exceeded")
            prev_ns = observed_ns
        else:
            reasons.add("invalid_observed_ns")
            prev_ns = None

        if "host_load" in sample:
            host_load = sample["host_load"]
            if not _valid_load(host_load):
                reasons.add("invalid_host_load")
            elif host_limit_valid and host_load > max_host_load:
                reasons.add("host_load_exceeded")

        if "docker_load" in sample:
            docker_load = sample["docker_load"]
            if not _valid_load(docker_load):
                reasons.add("invalid_docker_load")
            elif docker_limit_valid and docker_load > max_docker_load:
                reasons.add("docker_load_exceeded")

        if "container_ids" in sample:
            container_ids = sample["container_ids"]
            if type(container_ids) is not list:
                reasons.add("invalid_container_ids")
            else:
                seen_in_sample: set[str] = set()
                sample_ids_valid = True
                for cid in container_ids:
                    if not _valid_id(cid):
                        reasons.add("invalid_container_id")
                        sample_ids_valid = False
                    elif cid in seen_in_sample:
                        reasons.add("duplicate_container_id")
                        sample_ids_valid = False
                    else:
                        seen_in_sample.add(cid)

                sample_owned = seen_in_sample & owned_set
                sample_outside = seen_in_sample - owned_set
                all_outside_ids.update(sample_outside)

                if phase == "before" and sample_owned:
                    reasons.add("owned_container_before")
                elif phase == "after" and sample_owned:
                    reasons.add("owned_container_after")

                if sample_ids_valid:
                    if baseline_outside is None:
                        baseline_outside = sample_outside
                    elif sample_outside != baseline_outside:
                        reasons.add("outside_containers_changed")

    valid_phases = [phase for phase in phases if phase is not None]
    if "before" not in valid_phases:
        reasons.add("missing_before_phase")
    if "active" not in valid_phases:
        reasons.add("missing_active_phase")
    if "after" not in valid_phases:
        reasons.add("missing_after_phase")

    if None not in phases and len(phases) >= 3:
        if not (
            phases[0] == "before"
            and phases[-1] == "after"
            and all(phase == "active" for phase in phases[1:-1])
        ):
            reasons.add("invalid_phase_order")

    return {
        "timing_usable": not reasons,
        "reasons": sorted(reasons),
        "outside_ids": sorted(all_outside_ids),
    }
