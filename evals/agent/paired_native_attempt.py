"""Bind one operator-supervised native attempt to independent evidence.

Only the outside owner can start a process. The operator retains the original
meter, receiver, process and timing records. A candidate stays private until the
closed round is checked by paired_evidence.release_batch.
"""
from copy import deepcopy
from dataclasses import dataclass
import hashlib

from agent import accounting
from agent import paired_comparison as comparison
from agent import paired_controller as controller
from agent import paired_evidence as evidence
from agent.paired_launch_inputs import supervise_trial
from agent.paired_native_identity import read_native_identity, SUPPORTED_PROVIDERS
from agent.paired_outside_load import reduce_outside_load
from agent.paired_timing import assess_timing


@dataclass(frozen=True)
class ClientExit:
    """Return the observed exit of the exact native process, never the shell that launched it."""
    blind_id: str
    sandbox: str
    client: str
    code: int


def _completed(exit_record, key):
    return (type(exit_record) is ClientExit and exit_record.blind_id == key
            and all(type(s) is str and s and s == s.strip()
                    for s in (exit_record.sandbox, exit_record.client))
            and type(exit_record.code) is int and exit_record.code == 0)


def _finished(provider, capture):
    # Codex writes turn_context to its trace and the outcome to stdout.
    # Claude emits both the identity and the result in a single stream.
    events = capture.get("stdout" if provider == "codex" else "events")
    if type(events) is not list or not events or not all(type(event) is dict for event in events):
        return False
    if provider == "claude":
        return accounting.classify_claude(events, timed_out=False) == "completed"
    if provider == "codex":
        terminal = next((event["type"] for event in reversed(events)
                         if event.get("type") in ("turn.completed", "turn.failed")), None)
        return terminal == "turn.completed"
    return False


def _untimed(reason):
    return dict(timing_usable=False, reasons=[reason], outside_ids=[])


def _timing(key, capture, limits, interval):
    owned = capture.get("owned_ids")
    snapshots = capture.get("snapshots")
    reduced = reduce_outside_load(key, owned, snapshots)
    if not reduced.usable:
        return _untimed(reduced.reason)
    if not owned:
        return _untimed("missing_ownership")
    if type(limits) is not dict or limits.keys() != {"max_gap_ns", "max_host_load", "max_docker_load"}:
        return _untimed("missing_limits")
    result = assess_timing(reduced.samples, trial_id=key, owned_ids=owned, **limits)

    # Each reduced interval contributes only its endpoint. The first raw
    # inventory and the gap to the first endpoint must also be covered.
    anchor = snapshots[0]
    reasons = set(result["reasons"])
    # The operator's observations must surround this particular execution,
    # including the return from independent retirement.
    start, last, retired = interval
    if (type(retired) is not int or not reduced.samples[0]["observed_ns"] <= start <= last
            <= retired <= reduced.samples[-1]["observed_ns"]):
        reasons.add("uncovered_interval")
    if set(anchor["containers"]).intersection(owned):
        reasons.add("owned_container_before")
    gap = limits["max_gap_ns"]
    if type(gap) is int and snapshots[1]["observed_ns"] - anchor["observed_ns"] > gap:
        reasons.add("sample_gap_exceeded")
    return dict(result, timing_usable=not reasons, reasons=sorted(reasons))


def _ids(values):
    # Keep valid IDs even on a failed attempt. A later attempt must not
    # claim an earlier request just because that attempt failed to finish.
    if type(values) is list:
        return [v for v in values if comparison.is_digest(v)]
    return None


def _counts(meter):
    counts, admitted = meter.get("counts"), meter.get("admitted")
    return (type(counts) is dict and counts.keys() == {"model", "nested", "warmup", "discovery"}
            and all(type(value) is int and value >= 0 for value in counts.values())
            and counts["model"] + counts["nested"] > 0 and type(admitted) is list
            and sum(counts.values()) == len(admitted))


def _policy(entry, pins, settings):
    provider = entry["provider"]
    return dict(toolsSha256=pins["toolsSha256"], sandboxDigest=pins["isolationSha256"],
                imageDigest=settings["cases"][entry["task"]]["agent_image"].removeprefix("sha256:"),
                clientVersion=settings["trusted"]["versions"][provider],
                codexSandbox="off" if provider == "codex" else "n/a")


def _join(entry, pins, seconds, settings, exit_record, cutoff, capture, limits, interval):
    key = entry["blindId"]
    if type(capture) is not dict or capture.get("blindId") != key:
        capture = {}
    meter = capture.get("accounting")
    if type(meter) is not dict:
        meter = {}
    admitted, received = meter.get("admitted"), capture.get("received")
    status = {"lost": "interrupted", "deadline": "timeout"}.get(cutoff["reason"], "invalid")
    observed = dict(blindId=key, status=status, admittedIds=_ids(admitted), observedIds=_ids(received))
    result = dict(observation=observed, cutoff=cutoff, timing=_untimed("unverified_attempt"),
                  handoff=None, patch=None, policy=None)
    if (not cutoff["complete"] or not _completed(exit_record, key)
            or capture.get("client") != exit_record.client or capture.get("sandbox") != exit_record.sandbox
            or capture.get("arm") != entry["arm"] or capture.get("provider") != entry["provider"]
            or type(capture.get("patch")) is not bytes or not _counts(meter)
            or type(received) is not list):
        return result

    policy = _policy(entry, pins, settings)
    if capture.get("policy") != policy or not _finished(entry["provider"], capture):
        return result
    identity = read_native_identity(key, capture["provider"], capture.get("events"))
    if identity["status"] != "observed":
        return result
    patch = capture["patch"]
    digest = hashlib.sha256(patch).hexdigest()
    row = dict(entry, **identity)
    row.update(status="completed", seconds=capture.get("seconds"), isolated=capture.get("isolated"),
               treatment=capture.get("treatment"), casePins=capture.get("casePins"),
               fallback=capture.get("fallback"), revoked=cutoff["revoked"], retired=cutoff["retired"],
               admittedIds=admitted, observedIds=received, admitted=len(admitted), observed=len(received),
               accountingComplete=meter.get("complete"), accountingReasons=meter.get("reasons"),
               patchSha256=digest)
    # Use the same rules here and at batch release. Cross-attempt conflicts
    # can only be decided once the entire round has closed.
    if evidence._observed(row, entry, pins, seconds, set()):
        return result
    handoff = controller.validate_handoff(dict(version=1, blindId=key, task=entry["task"],
                                               patchSha256=digest, treeOid=pins["treeOid"],
                                               baseSha256=pins["baseSha256"], graderSha256=pins["graderSha256"]))
    result.update(observation=deepcopy(row), policy=policy, handoff=handoff, patch=patch,
                  timing=_timing(key, capture, limits, interval))
    return result


def run_attempt(plan, blind_id, *, execute, collect, limits, **inputs):
    """Use the checked entry, one-use claim and owner callbacks. There is no default transport.

    execute must respect its absolute deadline. collect reads a separately
    retained record after supervision, never a self-report from the client.
    """
    if not callable(execute) or not callable(collect):
        raise ValueError("missing native process or evidence reader")
    proposal = deepcopy(plan)
    entry = next((r for r in proposal["schedule"] if r["blindId"] == blind_id), None)
    if entry is None or entry["provider"] not in SUPPORTED_PROVIDERS:
        raise ValueError("no verified native identity reader for this attempt")
    settings = deepcopy(inputs["settings"])
    inputs["settings"] = settings
    limits = deepcopy(limits)
    exit_record = None
    clock = inputs["clock_ns"]
    if not callable(clock):
        raise ValueError("missing observation clock")
    start = last = None

    def now():
        nonlocal last
        last = clock()
        return last

    inputs["clock_ns"] = now

    def run(key, deadline_ns):
        nonlocal exit_record, start
        start = last
        exit_record = execute(key, deadline_ns)
        return "completed" if _completed(exit_record, key) else "lost"

    cutoff = supervise_trial(proposal, blind_id, execute=run, **inputs)
    retired = None
    if cutoff["complete"]:
        try:
            retired = clock()
        except Exception:
            # Loss of the final timing sample does not undo verified cleanup.
            retired = None
    try:
        capture = collect(blind_id)
    except Exception:
        # A missing owner record is disqualifying. Keep the cutoff verdict
        # and never expose a collector exception containing client data.
        capture = None
    return _join(entry, proposal["cases"][entry["task"]], proposal["seconds"], settings,
                 exit_record, cutoff, capture, limits, (start, last, retired))
