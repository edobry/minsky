"""Bind one disabled proposal entry to reviewed worker images and observations.

No client imports, launch side effects, login material or access grants. Callers
retain the two commitments independently, outside the proposed inputs.
"""
from copy import deepcopy
import hashlib
import re

from agent import paired_comparison as comparison
from agent import paired_controller as controller
from agent.paired_cutoff import supervise
from agent.paired_route import require_profile, require_route


def _record(value, name):
    if type(value) is not dict:
        raise ValueError(f"missing {name} record")
    return value


def _image(value):
    if type(value) is not str or not re.fullmatch("sha256:[0-9a-f]{64}", value):
        raise ValueError("missing or mutable image")
    return value


def worker_inputs(settings, key, pins):
    """Read only the reviewed identity fields. The legacy settings loader imports the host client."""
    if key not in controller.ACTIVE_KEYS:
        raise ValueError("inactive task")
    root = _record(settings, "settings")
    case = _record(_record(root.get("cases"), "cases").get(key), "case")
    trusted = _record(root.get("trusted"), "trusted")
    if case.get("confirm") != []:
        raise ValueError("unconfirmed worker")
    if not comparison.is_digest(_record(pins, "pins").get("treeOid"), 40) or case.get("tree") != pins["treeOid"]:
        raise ValueError("mismatched baseline")
    base = f"mt5546/public/{key[1:]}/"
    for field, path, pin in (("archive", "workspace.tar.gz", "baseSha256"),
                             ("prompt", "instruction.md", "promptSha256")):
        if not comparison.is_digest(pins.get(pin)) or case.get(field) != [base + path, pins[pin]]:
            raise ValueError(f"mismatched {field}")
    source = case.get("source_image")
    if type(source) is not str or not re.fullmatch(r"[a-z0-9._-]+/[a-z0-9._-]+@sha256:[0-9a-f]{64}", source):
        raise ValueError("missing pinned source image")
    if not comparison.is_digest(trusted.get("protectedFiles")):
        raise ValueError("missing protected file identity")
    return dict(workerImageDigest=_image(case.get("agent_image")), trustedImageDigest=_image(trusted.get("image")),
                protectedFilesDigest=trusted["protectedFiles"], projectImageDigest=_image(case.get("project_image")),
                sourceImageDigest=source.split("@")[1])


def prepare_trial(plan, blind_id, *, commitment, original_profiles, settings, settings_digest, approved_seconds,
                  profile, approval, observed, now_ns):
    """Check the planned, authorized and observed identities without enabling the proposal."""
    comparison.verify_plan(plan, commitment, original_profiles=original_profiles)
    if not comparison.is_digest(blind_id, 32):
        raise ValueError("invalid attempt")
    entry = next((row for row in plan["schedule"] if row["blindId"] == blind_id), None)
    if entry is None:
        raise ValueError("unknown attempt")
    require_profile(entry, observed=profile, seconds=plan["seconds"], approved_seconds=approved_seconds)
    if not comparison.is_digest(settings_digest) or comparison.hash_json(settings) != settings_digest:
        raise ValueError("settings differ from reviewed inputs")
    duration = _record(settings, "settings").get("agentSeconds")
    if type(duration) is not int or duration != approved_seconds:
        raise ValueError("settings use a different time budget")
    task, provider = entry["task"], entry["provider"]
    pins = plan["cases"][task]
    images = worker_inputs(settings, task, pins)
    trusted = settings["trusted"]
    version = _record(trusted.get("versions"), "versions").get(provider)
    hooks = _record(trusted.get("hooks"), "hooks").get(provider)
    if type(version) is not str or not version.strip() or version.lower() in {"latest", "unknown", "auto"}:
        raise ValueError("missing reviewed native client")
    if type(hooks) is not int or hooks <= 0:
        raise ValueError("missing matched hook configuration")
    expected = dict(client=provider, model=entry["modelCandidate"], effort=entry["effort"], arm=entry["arm"],
                    trial_id=blind_id, image_digest=images["workerImageDigest"].removeprefix("sha256:"),
                    sandbox_digest=pins["isolationSha256"], plan_digest=commitment)
    require_route(expected, approval, now_ns=now_ns)
    require_route(expected, observed, now_ns=now_ns)
    return dict(launch=False, blindId=blind_id, task=task, arm=entry["arm"], seconds=duration,
                profile={field: entry[field] for field in comparison.PROFILE}, images=images,
                planSha256=commitment, settingsSha256=settings_digest,
                expires_ns=min(approval["expires_ns"], observed["expires_ns"]))


def stage_trial(plan, blind_id, *, record, record_digest, public_root, observe_workspace,
                clock_ns, settings, **route):
    """Check the public files and the workspace actually opened for this attempt.

    The operator retains the commitment to the staging record separately. The
    observer returns the tree of the launch directory and its exact prompt.
    Neither the prompt nor the staging paths belong in the returned evidence.
    """
    started = clock_ns()
    trial = prepare_trial(plan, blind_id, settings=settings, now_ns=started, **route)
    key = trial["task"]
    pins = plan["cases"][key]
    case = settings["cases"][key]
    stage = _record(record, "staging")
    if (not comparison.is_digest(record_digest) or comparison.hash_json(stage) != record_digest
            or stage.get("task") != key or stage.get("ready") is not True or stage.get("launch") is not False
            or stage.get("baselineTreeOid") != pins["treeOid"]):
        raise ValueError("unreviewed staging record")
    for field in (*controller.IMAGE_FIELDS, "protectedFilesDigest"):
        if stage.get(field) != trial["images"][field]:
            raise ValueError("staged image or protected files differ")
    public = _record(stage.get("publicInputs"), "public inputs")
    for field in ("prompt", "archive"):
        path, digest = case[field]
        if public.get(path) != digest:
            raise ValueError("staged public input differs from the plan")

    # Check paths, links and file bytes before consulting the opened workspace.
    checked = controller.stage_worker(stage, public_root)
    tree, prompt = observe_workspace()
    if (tree != checked["stagedTreeDigest"] or type(prompt) is not str
            or hashlib.sha256(prompt.encode("utf-8")).hexdigest() != pins["promptSha256"]):
        raise ValueError("staged workspace or prompt differs")
    finished = clock_ns()
    if type(finished) is not int or not started <= finished < trial["expires_ns"]:
        raise ValueError("invalid clock or expired route during staging")
    return dict(trial, stagingSha256=record_digest)


def supervise_trial(plan, blind_id, *, admission, claim, execute, revoke, retire, clock_ns, **stage):
    """Run one checked entry through the owner's deadline and teardown callbacks.

    The operator supplies the separate schedule approval and the durable,
    once-only claim. Claiming reserves the attempt without starting a client.
    The controller owns cleanup from that moment. There is no default backend.
    """
    if not all(callable(f) for f in (clock_ns, claim, execute, revoke, retire)):
        raise ValueError("incomplete supervisor")
    last = 0

    def now():
        nonlocal last
        stamp = clock_ns()
        if type(stamp) is not int or stamp < last:
            raise ValueError("invalid supervisor clock")
        last = stamp
        return stamp

    permit = _record(admission, "admission")
    manifest = _record(permit.get("manifest"), "manifest")
    approvals = _record(permit.get("approvals"), "approvals")
    if (manifest.get("launch") is not True or approvals.get("launch") is not True
            or type(approvals.get("approver")) is not str or not approvals["approver"].strip()):
        raise ValueError("missing separate launch approval")
    schedule = controller.admit(manifest, plan["schedule"], approvals, permit.get("evidence"),
                                permit.get("pins_now"))
    if not any(row["blindId"] == blind_id for row in schedule):
        raise ValueError("attempt outside approved schedule")
    trial = stage_trial(plan, blind_id, clock_ns=now, **stage)
    expected = {"plan": trial["planSha256"], "stage": trial["stagingSha256"],
                "settings": trial["settingsSha256"]}
    if any(manifest["pins"].get(k) != digest for k, digest in expected.items()):
        raise ValueError("approval does not cover these inputs")

    start = now()
    deadline = min(start + trial["seconds"] * 1_000_000_000, trial["expires_ns"])
    if start >= deadline or claim(deepcopy(trial)) is not True:
        raise ValueError("unavailable or expired attempt")
    # Supervise before the first client effect. An expired or failed clock
    # after claim must still cut access to the exact reserved attempt.
    return supervise(trial_id=blind_id, deadline_ns=deadline, clock_ns=now,
                     wait_event=lambda remaining: execute(blind_id, deadline),
                     revoke=revoke, retire=retire)
