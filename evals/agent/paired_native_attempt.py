"""Bind one operator-supervised native attempt to independent evidence.

Only the outside owner can start a process. The operator retains the original
meter, receiver, process and timing records. A candidate stays private until the
closed round is checked by paired_evidence.release_batch.
"""
from copy import deepcopy
from dataclasses import dataclass
import hashlib
import io
from pathlib import PurePosixPath
import subprocess
import tarfile

from agent import accounting
from agent import blind_submission as submission
from agent import paired_featurebench_data as public
from agent import paired_runner as runner
from agent import paired_comparison as comparison
from agent import paired_controller as controller
from agent import paired_evidence as evidence
from agent.paired_client_layout import NOT_TASK
from agent.paired_gemini_identity import read_gemini_identity
from agent.paired_launch_inputs import supervise_trial
from agent.paired_native_identity import read_native_identity, SUPPORTED_PROVIDERS
from agent.paired_outside_load import reduce_outside_load
from agent.paired_timing import assess_timing


# Match the public workspace and uncompressed export limits of
# paired_client_trusted.tree_listing and paired_client_tree.LIMIT.
TREE_LIMIT = 128 << 20
ARCHIVE_LIMIT = TREE_LIMIT + (8 << 20)
SETUP_ROOTS = frozenset(name.casefold() for name in NOT_TASK)


@dataclass(frozen=True)
class Workspace:
    """The owner's independent observation after upload and before client start."""
    sandbox: str
    root: str
    tree: str
    prompt: str


@dataclass(frozen=True)
class Retrieval:
    """The owner has stopped further writes and saved exactly one archive externally."""
    blind_id: str
    sandbox: str
    client: str
    staging_sha256: str
    archive_sha256: str
    archive_bytes: int
    retrieved_ns: int


@dataclass(frozen=True)
class ClientExit:
    """Return the observed exit of the exact native process, never the shell that launched it."""
    blind_id: str
    sandbox: str
    client: str
    code: int
    retrieval: Retrieval | None = None


def _completed(exit_record, key):
    return (type(exit_record) is ClientExit and exit_record.blind_id == key
            and all(type(s) is str and s and s == s.strip()
                    for s in (exit_record.sandbox, exit_record.client))
            and type(exit_record.code) is int and exit_record.code == 0)


def _bound(exit_record, sandbox, staging, start, deadline):
    receipt = exit_record.retrieval
    return (type(receipt) is Retrieval and receipt.blind_id == exit_record.blind_id
            and receipt.sandbox == sandbox == exit_record.sandbox and receipt.client == exit_record.client
            and receipt.staging_sha256 == staging and comparison.is_digest(receipt.archive_sha256)
            and type(receipt.archive_bytes) is int and 0 < receipt.archive_bytes <= ARCHIVE_LIMIT
            and type(receipt.retrieved_ns) is int and start <= receipt.retrieved_ns < deadline)


def _task_path(name):
    # The export omits protected setup roots in both arms. Silently dropping
    # one here could leak the arm or turn a project file into a deletion.
    if name.partition("/")[0].casefold() in SETUP_ROOTS:
        raise ValueError("client setup collides with task content")


def _workspace_files(raw):
    """Read a plain tar in memory. Never extract a client-supplied path."""
    tree, names = {}, set()
    remaining = TREE_LIMIT
    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:") as archive:
        for member in archive:
            if member.isdir() and member.name in (".", "./"):
                continue
            name = member.name.removeprefix("./")
            public.check_name(name)
            _task_path(name)
            if name in names:
                raise ValueError("duplicate archive entry")
            names.add(name)
            if member.isdir():
                continue
            if (member.type not in (tarfile.REGTYPE, tarfile.AREGTYPE) or member.issparse()
                    or not 0 <= member.size <= remaining):
                raise ValueError("invalid workspace member")
            remaining -= member.size
            tree[name] = bool(member.mode & 0o111), archive.extractfile(member).read()
        if len(raw) - archive.offset < 1024 or any(memoryview(raw)[archive.offset:]):
            raise ValueError("missing or invalid archive terminator")
    for name in names:
        if any(str(parent) in tree for parent in PurePosixPath(name).parents):
            raise ValueError("workspace file used as a folder")
    return tree


def _candidate(raw, receipt, record, public_root, pins, case):
    # The trusted side derives the grader input only after the client is gone.
    if (type(raw) is not bytes or len(raw) != receipt.archive_bytes
            or hashlib.sha256(raw).hexdigest() != receipt.archive_sha256):
        return None
    reviewed = runner.load_base_archive(record, public_root, {"baseArchiveSha256": pins["baseSha256"]})
    base, folders = public.unpack(reviewed, ())
    for name in (*base, *folders):
        _task_path(name)
    updated = _workspace_files(raw)
    rules = submission.Rules(**submission.rules_for(case["id"], (), ()))
    # Apply the same new-generated-file rule as paired_runner.real_submission.
    tree = {name: entry for name, entry in updated.items()
            if (not rules.generated(name) or name in base
                or any(old.startswith(name + "/") for old in base))}
    patch, _ = runner.submission_from_trees(base, tree)
    return patch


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


def _join(entry, pins, seconds, settings, exit_record, cutoff, capture, limits, interval, record, public_root):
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
            or "patch" in capture or not _counts(meter) or type(received) is not list
            or exit_record.retrieval.retrieved_ns > interval[1]):
        return result

    policy = _policy(entry, pins, settings)
    if capture.get("policy") != policy:
        return result
    if entry["provider"] == "gemini":
        # The stream alone only describes the requested model. Confirm each
        # actual generation, including nested calls, from the external meter.
        observed = capture.get("generations")
        identity = read_gemini_identity(key, capture.get("events"), observed=observed)
        count = meter["counts"]["model"] + meter["counts"]["nested"]
        if identity["status"] != "observed" or len(observed["models"]) != count:
            return result
    else:
        if not _finished(entry["provider"], capture):
            return result
        identity = read_native_identity(key, capture["provider"], capture.get("events"))
    if identity["status"] != "observed":
        return result
    row = dict(entry, **identity)
    row.update(status="completed", seconds=capture.get("seconds"), isolated=capture.get("isolated"),
               treatment=capture.get("treatment"), casePins=capture.get("casePins"),
               fallback=capture.get("fallback"), revoked=cutoff["revoked"], retired=cutoff["retired"],
               admittedIds=admitted, observedIds=received, admitted=len(admitted), observed=len(received),
               accountingComplete=meter.get("complete"), accountingReasons=meter.get("reasons"))
    # Use the same rules here and at batch release. Cross-attempt conflicts
    # can only be decided once the entire round has closed.
    if evidence._observed(row, entry, pins, seconds, set()):
        return result
    try:
        patch = _candidate(capture.get("archive"), exit_record.retrieval, record, public_root,
                           pins, settings["cases"][entry["task"]])
    except (ValueError, OSError, EOFError, tarfile.TarError, subprocess.SubprocessError, controller.Rejected):
        # A bad retained tree must not lose the meter IDs or the retirement outcome.
        return result
    if type(patch) is not bytes:
        return result
    digest = hashlib.sha256(patch).hexdigest()
    row["patchSha256"] = digest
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
    if entry is None or entry["provider"] not in SUPPORTED_PROVIDERS | {"gemini"}:
        raise ValueError("no verified native identity reader for this attempt")
    settings = deepcopy(inputs["settings"])
    inputs["settings"] = settings
    record = deepcopy(inputs["record"])
    inputs["record"] = record
    staging = inputs["record_digest"]
    public_root = inputs["public_root"]
    observe = inputs["observe_workspace"]
    sandbox = None

    def workspace():
        nonlocal sandbox
        view = observe()
        if (type(view) is not Workspace or view.root != "/sandbox" or type(view.sandbox) is not str
                or not view.sandbox.strip() or view.sandbox != view.sandbox.strip()):
            raise ValueError("unverified staged workspace")
        sandbox = view.sandbox
        return view.tree, view.prompt

    inputs["observe_workspace"] = workspace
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
        if not _completed(exit_record, key) or not _bound(exit_record, sandbox, staging, start, deadline_ns):
            return "lost"
        return "completed"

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
                 exit_record, cutoff, capture, limits, (start, last, retired), record, public_root)
