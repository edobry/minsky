"""Build an isolated child's native command from one reviewed, staged entry.

No launch, credentials, environment, shell or filesystem lookup here. The
trusted owner verifies the program and config against a separate commitment,
resolves both project names in both namespaces, and owns the durable claim.
Only the owner can start this child. A command is not evidence of execution.
"""

from copy import deepcopy
from dataclasses import asdict, dataclass, field, replace
import hashlib
import json
import re

from agent import paired_client_layout as layout
from agent import paired_comparison as comparison
from agent.paired_gemini_identity import SUPPORTED_MODELS
from agent.paired_launch_inputs import worker_inputs
from agent.paired_native_attempt import ClientExit, Retrieval, Workspace
from agent.paired_native_capture import Retained, run_retained
from agent import paired_native_intervention as activation


@dataclass(frozen=True)
class Runtime:
    """Observed executable and complete client configuration, including the hook policy."""
    provider: str
    arm: str
    version: str
    binary: str
    binary_sha256: str
    config_sha256: str
    relay: str | None = None


@dataclass(frozen=True)
class Project:
    """One independently inspected namespace, with the mounted project's identity.

    root and alias are (device, inode) at /sandbox and /testbed. Immutable
    covers the directory entries, not the project's editable contents.
    """
    project: str
    root: tuple[int, int]
    alias: tuple[int, int]
    tree: str
    immutable: bool


@dataclass(frozen=True)
class Command:
    blind_id: str
    sandbox: str
    deadline_ns: int
    runtime_digest: str
    worker: Project
    editor: Project
    argv: tuple[str, ...] = field(repr=False)
    stdin: bytes = field(repr=False)
    cwd: str = field(default="/sandbox", init=False)
    uid: int = field(default=layout.WORKER, init=False)
    gid: int = field(default=layout.GROUP, init=False)


def _label(value):
    return type(value) is str and value and value == value.strip() and "\0" not in value


def _project(worker, editor):
    for view in (worker, editor):
        if (type(view) is not Project or not _label(view.project) or view.immutable is not True
                or not comparison.is_digest(view.tree, 40)):
            raise ValueError("unverified project")
        for pair in (view.root, view.alias):
            if (type(pair) is not tuple or len(pair) != 2
                    or any(type(n) is not int or n <= 0 for n in pair)):
                raise ValueError("missing project path identity")
        if view.root != view.alias:
            raise ValueError("task path is a different checkout")
    # Device numbers can differ between namespaces. The independent mount
    # identity and observed content must agree between client and editor.
    if worker.project != editor.project or worker.tree != editor.tree:
        raise ValueError("different mounted projects")


def same_project(command, worker, editor):
    """Recheck both names after writers stop, before the owner exports any bytes."""
    _project(worker, editor)
    if (type(command) is not Command or worker.project != command.worker.project
            or worker.root != command.worker.root or editor.root != command.editor.root):
        raise ValueError("project replaced during attempt")
    return True


def _program(path, name):
    return (type(path) is str and re.fullmatch(r"/opt/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*/)*" + name, path))


def _runtime(runtime, digest, entry, trusted):
    provider = entry["provider"]
    if (type(runtime) is not Runtime or not comparison.is_digest(digest)
            or runtime.provider != provider or runtime.arm != entry["arm"]
            or not comparison.is_digest(runtime.binary_sha256) or not comparison.is_digest(runtime.config_sha256)
            or not _label(runtime.version) or runtime.version.lower() in {"latest", "unknown", "auto"}
            or runtime.version != trusted["versions"].get(provider)
            or comparison.hash_json(asdict(runtime)) != digest):
        raise ValueError("unverified client configuration")
    if provider == "gemini":
        if (not _program(runtime.binary, "agy")
                or SUPPORTED_MODELS.get(entry["modelCandidate"]) != entry["effort"]):
            raise ValueError("unverified Gemini runtime or effort")
    elif runtime.binary != layout.BINARY[provider]:
        raise ValueError("unexpected native client")
    if provider == "claude" and entry["arm"] == "minsky":
        if not _program(runtime.relay, "bun"):
            raise ValueError("missing protected relay")
    elif runtime.relay is not None:
        raise ValueError("unexpected relay argument")


def _json(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _arguments(runtime, model, effort, prompt):
    # Client homes and project overlays are prepared independently for the
    # chosen arm. Never switch to a scripted provider or waive hook trust.
    if runtime.provider == "gemini":
        args = (runtime.binary, "--no-server", "--model", model, "--settings", _json({"useG1Credits": False}),
                "--output-format", "stream-json", "--input-format", "stream-json")
        return args, (_json({"event": "user", "message": {"content": prompt}}) + "\n").encode()
    if runtime.provider == "codex":
        args = (runtime.binary, "exec", "--json", "--color", "never", "-s", "danger-full-access",
                "-m", model, "-c", "model_reasoning_effort=" + _json(effort))
    else:
        servers = {}
        if runtime.relay is not None:
            servers["minsky"] = dict(command=runtime.relay, args=[
                f"--config={layout.APP}/bunfig.toml", "--no-env-file", f"{layout.APP}/relay.ts", "rpc", "mcp"])
        args = (runtime.binary, "-p", "--model", model, "--effort", effort, "--setting-sources", "project",
                "--verbose", "--include-hook-events", "--output-format", "stream-json", "--no-session-persistence",
                "--permission-mode", "bypassPermissions", "--strict-mcp-config", "--mcp-config",
                _json({"mcpServers": servers}), "--disallowedTools", "WebSearch", "WebFetch")
        if not servers:
            args += ("--safe-mode",)
    return (*args, "--", prompt), b""


def prepare(plan, blind_id, *, commitment, original_profiles, settings, trial, record, sandbox, workspace,
            runtime, runtime_digest, worker, editor, now_ns, deadline_ns):
    """Check the stage_trial receipt provided to claim and build the exact process input.

    The supervisor supplies its original absolute deadline. The caller must
    still verify the same owner, access window and program at actual start.
    Config digests and executable identity are independently pinned by the
    owner, never derived from worker-provided arguments or task files.
    """
    comparison.verify_plan(plan, commitment, original_profiles=original_profiles)
    row = next((r for r in plan["schedule"] if r["blindId"] == blind_id), None)
    if (not row or type(trial) is not dict or type(record) is not dict
            or type(settings) is not dict or type(settings.get("trusted")) is not dict):
        raise ValueError("missing reviewed inputs")
    expires = trial.get("expires_ns")
    if (not all(type(t) is int for t in (now_ns, deadline_ns, expires))
            or not 0 <= now_ns < deadline_ns <= expires
            or deadline_ns - now_ns > plan["seconds"] * 1_000_000_000):
        raise ValueError("invalid attempt deadline")
    task = row["task"]
    pins = plan["cases"][task]
    images = worker_inputs(settings, task, pins)
    expected = dict(launch=False, blindId=blind_id, task=task, arm=row["arm"], seconds=plan["seconds"],
                    profile={k: row[k] for k in comparison.PROFILE}, images=images,
                    planSha256=commitment, settingsSha256=comparison.hash_json(settings),
                    stagingSha256=comparison.hash_json(record), expires_ns=expires)
    if (comparison.hash_json(trial) != comparison.hash_json(expected)
            or settings.get("agentSeconds") != plan["seconds"] or record.get("task") != task
            or record.get("ready") is not True or record.get("launch") is not False
            or record.get("baselineTreeOid") != pins["treeOid"]):
        raise ValueError("changed stage receipt")
    if (not _label(sandbox) or type(workspace) is not Workspace or workspace.sandbox != sandbox
            or workspace.root != "/sandbox" or workspace.tree != record.get("stagedTreeDigest")
            or type(workspace.prompt) is not str or "\0" in workspace.prompt
            or hashlib.sha256(workspace.prompt.encode()).hexdigest() != pins["promptSha256"]):
        raise ValueError("changed workspace or prompt")
    _project(worker, editor)
    if worker.tree != workspace.tree:
        raise ValueError("project differs from staged input")
    _runtime(runtime, runtime_digest, row, settings["trusted"])
    argv, stdin = _arguments(runtime, row["modelCandidate"], row["effort"], workspace.prompt)
    return Command(blind_id, sandbox, deadline_ns, runtime_digest, worker, editor, argv, stdin)


def run_command(plan, blind_id, *, runtime_digest, inspect, execute, read, claim, observe_workspace,
                controls, controls_digest, intervention, **inputs):
    """Use the existing supervisor to run one command through the external owner.

    controls_digest comes independently from the operator. intervention(key)
    reads external observations through teardown, never a treatment verdict.
    inspect(key, sandbox, deadline) returns the independently measured Runtime
    and both Project views. execute(command, confirm) must call confirm once,
    after the client exits and all writers stop, before exporting. The owner
    enforces the original deadline and returns the true ClientExit. Its read
    callback can still return independent request IDs after an interruption.
    """
    if not comparison.is_digest(runtime_digest) or not all(
            callable(f) for f in (inspect, execute, read, claim, observe_workspace, intervention)):
        raise ValueError("incomplete owner inputs")
    proposal = deepcopy(plan)
    reviewed = {k: deepcopy(inputs[k]) for k in ("original_profiles", "settings", "record", "commitment")}
    comparison.verify_plan(proposal, reviewed["commitment"], original_profiles=reviewed["original_profiles"])
    entry = next((row for row in proposal["schedule"] if row["blindId"] == blind_id), None)
    if entry is None:
        raise ValueError("missing command entry")
    review = dict(controls=deepcopy(controls), digest=controls_digest,
                  scope=activation.scope_digest(entry, inputs["settings_digest"]),
                  provider=entry["provider"], arm=entry["arm"], runtime_digest=runtime_digest,
                  tools_digest=proposal["cases"][entry["task"]]["toolsSha256"],
                  configured=reviewed["settings"]["trusted"]["hooks"].get(entry["provider"]))
    activation.preflight(**review)
    exited = None
    source = inputs["clock_ns"]
    last = 0
    viewed = reserved = None

    # Keep the supervisor's sample immediately before execute. Resetting the
    # clock at that boundary can admit a child after time moved backwards.
    def clock():
        nonlocal last
        stamp = source()
        if type(stamp) is not int or stamp < last:
            raise ValueError("invalid or reversed owner clock")
        last = stamp
        return stamp

    inputs["clock_ns"] = clock

    def observe():
        nonlocal viewed
        viewed = observe_workspace()
        return viewed

    def reserve(trial):
        nonlocal reserved
        saved = deepcopy(trial)
        if reserved is not None or claim(trial) is not True:
            return False
        reserved = saved
        return True

    def start(key, deadline):
        nonlocal exited
        if key != blind_id or reserved is None or type(viewed) is not Workspace:
            raise ValueError("missing claimed workspace")

        def now():
            stamp = clock()
            if stamp >= deadline:
                raise ValueError("expired attempt")
            return stamp

        now()
        runtime, worker, editor = inspect(key, viewed.sandbox, deadline)
        child = prepare(proposal, key, **reviewed, trial=reserved, workspace=viewed, sandbox=viewed.sandbox,
                        runtime=runtime, runtime_digest=runtime_digest, worker=worker, editor=editor,
                        now_ns=now(), deadline_ns=deadline)
        attempts = 0
        confirmed = None

        def confirm():
            nonlocal attempts, confirmed
            attempts += 1
            if attempts != 1:
                raise ValueError("repeated workspace confirmation")
            now()
            final, left, right = inspect(key, viewed.sandbox, deadline)
            if type(final) is not Runtime or final != runtime:
                raise ValueError("client configuration changed")
            same_project(child, left, right)
            confirmed = now()
            return True

        now()
        result = execute(child, confirm)
        end = now()
        if (attempts != 1 or confirmed is None or type(result) is not ClientExit
                or type(result.retrieval) is not Retrieval
                or type(result.retrieval.retrieved_ns) is not int
                or not confirmed <= result.retrieval.retrieved_ns <= end):
            raise ValueError("missing or unordered owner export")
        exited = result
        return result

    def retained(key):
        saved = read(key)
        if type(saved) is not Retained or type(saved.evidence) is not dict:
            return None
        evidence = saved.evidence.copy()
        # Never credit a prefilled verdict. Preserve external IDs when the
        # independent observation fails, even after a valid native exit.
        if "treatment" in evidence or exited is None or exited.code != 0:
            evidence.pop("treatment", None)
        else:
            try:
                evidence["treatment"] = activation.resolve(
                    intervention(key), blind_id=key, sandbox=exited.sandbox, client=exited.client, **review)
            except Exception:
                # The private reader may raise on an unavailable or corrupt
                # report. Do not expose its text or lose the owner's request IDs.
                evidence["treatment"] = "unverified"
        return replace(saved, evidence=evidence)

    return run_retained(proposal, blind_id, claim=reserve, observe_workspace=observe,
                        execute=start, read=retained, **inputs)
