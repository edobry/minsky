"""Release a closed set of native command returns to independent, one-job graders.

There is no default invocation, storage, claim or grading backend. All trusted
bindings come from outside the worker. No schedule or arm crosses to a grader.
"""

from copy import deepcopy
import os

from agent import blind_grader as blind
from agent import blind_handoff
from agent import paired_comparison as comparison
from agent import paired_evidence as evidence


def _check(test):
    if not test:
        raise ValueError("unverified native batch")


def _collect(plan, records, verify_retired):
    observations, handoffs, patches = {}, {}, {}
    untimed = set()
    _check(type(records) is dict and records.keys() == {row["blindId"] for row in plan["schedule"]})
    for entry in plan["schedule"]:
        key = entry["blindId"]
        result = records[key]
        _check(type(result) is dict and {"observation", "cutoff", "handoff", "patch"} <= result.keys())
        observed, stop = result["observation"], result["cutoff"]
        _check(type(observed) is dict and observed.get("blindId") == key)
        _check(type(stop) is dict and stop.get("trial_id") == key and stop.get("revoked") is True
               and stop.get("retired") is True and type(stop.get("complete")) is bool)
        status = observed.get("status")
        reason = stop.get("reason")
        _check(type(reason) is str and bool(reason) and stop["complete"] is (reason == "completed"))
        _check((status == "interrupted") == (reason == "lost"))
        _check((status == "timeout") == (reason == "deadline"))
        observations[key] = observed
        timing = result.get("timing")
        if type(timing) is not dict or timing.get("timing_usable") is not True:
            untimed.add(entry["pair"])
        if status == "completed":
            _check(stop["complete"] and type(result["patch"]) is bytes)
            handoffs[key], patches[key] = result["handoff"], result["patch"]
        else:
            _check(status in ("invalid", "interrupted", "timeout", "unsupported"))
            _check(result["handoff"] is None and result["patch"] is None)
            # No blind job will be produced for this attempt, but it still
            # owns its request IDs and needs a separate cleanup confirmation.
            _check(verify_retired(key) is True)
    return observations, handoffs, patches, sorted(untimed)


def _roots(storage, key):
    roots = deepcopy(storage(key))
    _check(type(roots) is dict and roots.keys() == {"grader_writable", "worker_writable"})
    for paths in roots.values():
        _check(type(paths) is list and paths and all(type(p) is str and os.path.isabs(p) for p in paths))
    _check(not blind_handoff.shared_storage(**roots))
    return roots


def _confirmed(retain, kind, record):
    # Verify a separately retained copy before proceeding. A truthy status
    # or a rewritten receipt is not evidence of the original bytes.
    saved = deepcopy(retain(kind, deepcopy(record)))
    _check(type(saved) is dict and saved == record)
    return saved


def _verified_seal(key, result):
    _check(type(result) is dict and result.keys() == {"blindId", "sealed"} and result["blindId"] == key)
    sealed = deepcopy(result["sealed"])
    _check(type(sealed) is dict and type(sealed.get("verdict")) is dict)
    verdict = sealed["verdict"]
    _check(verdict.get("verdict") in ("pass", "fail", "hold") and sealed == blind.seal(key, verdict))
    return sealed


def grade_round(plan, commitment, records, *, original_profiles, verify_retired,
                claim_round, storage, grade_candidate, close_grader, retain):
    """Join one round of run_command results. The caller retains the original records.

    claim_round durably consumes the frozen round exactly once, including
    across restarts. retain persists and independently reads the named receipt.
    grade_candidate routes by task to the existing Grader interface. Each task
    ledger closes once after all jobs and before the operator reveals labels.
    """
    _check(all(callable(f) for f in (verify_retired, claim_round, storage, grade_candidate, close_grader, retain)))
    proposal, original = deepcopy(plan), deepcopy(original_profiles)
    comparison.verify_plan(proposal, commitment, original_profiles=original)
    observations, handoffs, patches, untimed = _collect(proposal, deepcopy(records), verify_retired)
    order, jobs = evidence.release_batch(proposal, commitment, observations, handoffs, patches, verify_retired,
                                         original_profiles=original)
    roots = {h["blindId"]: _roots(storage, h["blindId"]) for h, _ in jobs}
    _check(claim_round(deepcopy(commitment)) is True)
    _confirmed(retain, "order", order)

    seals, tasks = {}, {}
    for handoff, candidate in jobs:
        key, task = handoff["blindId"], handoff["task"]
        _check(key not in seals and verify_retired(key) is True)
        response = grade_candidate(deepcopy(handoff), candidate,
                                   retirement=dict(blindId=key, workerRetired=True), **roots[key])
        seals[key] = _verified_seal(key, response)
        tasks.setdefault(task, []).append(seals[key])

    ledgers = {}
    for task, rows in tasks.items():
        digest = close_grader(task)
        _check(type(digest) is str and digest == blind.commit_seals(rows))
        ledgers[task] = digest

    operator = evidence.commit_evidence(observations, handoffs, seals)
    saved = _confirmed(retain, "evidence", dict(graders=ledgers, operator=operator))
    joined = evidence.reconcile(proposal, commitment, observations, handoffs, seals, saved["operator"],
                                original_profiles=original)
    return dict(joined, timingUnknown=untimed)
