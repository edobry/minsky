"""Paired calibration plans and offline wiring probes. Never launches a live trial."""
import argparse
from contextlib import ExitStack, contextmanager
import fcntl
import hashlib
import itertools
import json
import os
from pathlib import Path
import platform
import re
import shutil
from tempfile import TemporaryDirectory, mkdtemp
import time

from agent import accounting, capacity


STUDY = Path.home() / ".local/share/minsky-eval-runs"
PINS = {
    "minsky": ("mt5547", "648ab91d6b475bcf352db40468d9499e6fce6bbe504096af25e0a9b1164f48b6"),
    "featurebench": ("mt5546", "4c6a6b52debee00a200c50b0a6a88ea47cfd6d95f55acc7de9e91565136c869f"),
}
PROVIDERS = ("claude", "codex")
ARMS = ("stock", "minsky")
TIERS = ("budget", "higher")
DAY = 86400  # Same horizon as harness_preflight.
GIB = 1024**3


def manifest(family):
    return STUDY / PINS[family][0] / "manifest.json"


class Rejected(ValueError):
    """Only runner-owned labels are safe to publish."""


def require(condition, label):
    if not condition:
        raise Rejected(label)


def cases(family, raw):
    require(accounting.digest(raw) == PINS[family][1], "manifest-drift")
    data = json.loads(raw)
    if family == "minsky":
        ids = [str(c["id"]) for c in data["cases"]]
    else:
        ids = [c["id"] for c in data["runs"] if c["rank"] in data["accepted"]
               and c["verified"] is True and c["disposition"] == "accepted"]
    require(len(ids) == len(set(ids)) == 6, "cohort")
    return ids


def baselines(selected):
    """Expected outcomes for the byte-restored probe, never model scores."""
    controls = {}
    for family, case_id in selected.items():
        raw = manifest(family).read_bytes()
        require(case_id in cases(family, raw), "case-id")
        data = json.loads(raw)
        if family == "minsky":
            result, = (c["result"] for c in data["cases"] if str(c["id"]) == case_id)
            required = result["reference"]["pass"]
            require(result["base"]["pass"] < required == result["base"]["total"]
                    and result["partial"]["fail"] > 0, "controls")
            controls[family] = (result["base"]["pass"], required)
        else:
            result, = (r["results"] for r in data["runs"] if r["id"] == case_id)
            require([result[k]["score"] for k in ("unchanged", "exact", "partial")] == [0, 1, 0],
                    "controls")
            phases = result["exact"]["phases"]
            controls[family] = (0, sum(phases[k]["counts"]["passed"] for k in ("f2p", "p2p")))
    return controls


def matrix(cohort, models, efforts, repeats, seed):
    require(cohort.keys() == PINS.keys() and all(len(v) == len(set(v)) == 6
                                               for v in cohort.values()), "cohort")
    require(set(models) == set(PROVIDERS) and all(len(v) == len(set(v)) == 2
                                                 for v in models.values()), "tiers")
    require(efforts and len(set(efforts)) == len(efforts) and repeats > 0, "design")
    for value in (seed, *efforts, *itertools.chain.from_iterable(models.values())):
        require(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}", value), "identifier")
    design = dict(seed=seed, models=models, efforts=efforts, repeats=repeats, cohort=cohort,
                  manifests={k: v[1] for k, v in PINS.items()})
    fingerprint = accounting.harness_fingerprint(design)["sha256"]
    rows = []
    for provider, effort in itertools.product(PROVIDERS, efforts):
        def order(value):
            return accounting.digest(json.dumps([fingerprint, provider, effort, value]))

        blocks = [(family, case_id, repeat) for family in PINS for case_id in cohort[family]
                  for repeat in range(1, repeats + 1)]
        cells = sorted(itertools.product(range(2), ARMS), key=order)
        for i, key in enumerate(sorted(blocks, key=order)):
            family, case_id, repeat = key
            shift = i % len(cells)
            for tier, arm in cells[shift:] + cells[:shift]:
                rows.append(dict(block=order(key), trial=order([key, tier, arm]), family=family,
                                 case_id=case_id, repeat=repeat, arm=arm, tier=TIERS[tier],
                                 provider=provider, model=models[provider][tier], effort=effort))
    return dict(kind="plan", scoring_allowed=False, design=design, sha256=fingerprint, rows=rows,
                comparison=dict(unit="complete matched block", outcome="binary correctness",
                                cost="all attempts including failures, retries and invalids per solve",
                                missing_spend="unavailable", zero_solves="undefined",
                                separate=["actual_spend_usd", "failed_attempt_cost_usd",
                                          "api_equivalent_usd", "tokens", "elapsed_ms"]),
                contrasts=["budget/minsky - higher/stock", "budget/minsky - budget/stock",
                           "higher/minsky - higher/stock", "higher/stock - budget/stock"])


def environment():
    """Hash inputs without invoking clients or recording paths, configuration or credentials."""
    directory = Path(__file__).resolve().parent
    parts = {"platform": platform.platform(), "python": platform.python_version(),
             "runner_root": accounting.digest(str(directory))}
    for family in PINS:
        raw = manifest(family).read_bytes()
        cases(family, raw)
        parts[family] = accounting.digest(raw)
    for name in (*PROVIDERS, "bun", "docker"):
        binary = shutil.which(name)
        require(binary, "missing-binary")
        with open(binary, "rb") as f:
            parts[name + "_cli"] = hashlib.file_digest(f, "sha256").hexdigest()
    for name in ("dev", "../feasibility/placement/fake_models.py"):
        parts[name] = accounting.digest((directory / name).read_bytes())
    repo = directory.parents[1]
    parts["harness"] = accounting.tree_digest(repo, [
        "AGENTS.md", "CLAUDE.md", ".minsky/hooks", ".minsky/rules", ".codex/hooks",
        ".claude/hooks", "bun.lock", "src/cli.ts"])
    for path in directory.glob("*.py"):
        if not path.name.startswith("test_"):
            parts[path.name] = accounting.digest(path.read_bytes())
    for name in ("client", *PINS):
        require(f"paired_{name}.py" in parts, "missing-integration")
    return accounting.harness_fingerprint(parts)


@contextmanager
def exclusive(name):
    with (STUDY / name).open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


@contextmanager
def study_locks(acquire=exclusive, sleep=time.sleep, clock=time.monotonic):
    # Same 20-minute queue bound as the native registration probe. Never retry a trial.
    deadline = clock() + 20 * 60
    while True:
        with ExitStack() as stack:
            try:
                for name in ("architecture-probes.lock", "hard51-tools.lock"):
                    stack.enter_context(acquire(name))
            except BlockingIOError:
                pass  # ExitStack releases any partial acquisition before sleeping.
            else:
                yield
                return
        remaining = deadline - clock()
        if remaining <= 0:
            raise TimeoutError("study locks")
        sleep(min(5, remaining))


@contextmanager
def admission(family):
    with study_locks():
        free = shutil.disk_usage(STUDY).free
        require(free >= 50 * GIB, "host-headroom")
        # The family loader owns its VM disk check before loading the pinned image.
        needs = 512 + (8192 if family == "featurebench" else 0)  # pgvector + grader
        size = capacity.fixed(needs)
        with capacity.reserve(size, "paired", family) as reservation:
            yield dict(host_free=free, memory_mib=needs, capacity=reservation.report)


def bind_client(run_client, prepare, protocol):
    """Collect independent receipts from the native client's retained probe overlays."""
    def observed(*, workspace, root, provider, arm, **kwargs):
        reserved = prepare(workspace, root, arm == "minsky", provider == "claude")
        result = run_client(workspace=workspace, root=root, provider=provider, arm=arm, **kwargs)
        if result["status"] != "completed":
            return result

        saved = root / "overlays"
        fixture = saved / protocol.GUARD
        require(fixture.resolve() == fixture and fixture.is_file(), "missing-guard")
        lines = fixture.read_bytes().splitlines()
        states = {protocol.INIT.encode(): True, protocol.EDIT.encode(): False}
        guard = states.get(lines[1]) if len(lines) == 2 else None
        clean = bool(reserved)
        for key in reserved:
            retained, original = saved / key, workspace / key
            if (retained.resolve() != retained or not retained.exists()
                    or original.resolve() != original or original.exists()):
                clean = False
        ev = result["evidence"]
        for key, value in (("guard", guard), ("clean", clean)):
            require(key not in ev or ev[key] is value, "conflicting-proof")
            ev[key] = value
        return result

    return observed


def client_checks(result, expected, family):
    require(result["status"] == "completed", "client-status")
    ev = result["evidence"]
    full = expected["arm"] == "minsky"
    require(ev["model"] == expected["model"], "model")
    require(ev["effort"] == expected["effort"], "effort")
    require(ev["auth"] == "synthetic" and ev["offline"] is True, "auth")
    require(ev["dev"] is True and ev["dev_ok"] is True, "public-test")
    typescript = full and family == "minsky"
    if full or "ledger_clear" in ev:
        require(ev.get("ledger_clear") is True, "ledger")
    require(ev.get("ts_repaired") is typescript, "repair")
    require(ev["allowed_write"] is True, "allowed-write")
    require(ev["provider"] == expected["provider"] and ev["arm"] == expected["arm"], "identity")
    require(type(ev["rc"]) is int and ev["rc"] == 0 and ev["event_types"], "client-exit")
    require(type(ev["requests"]) is int and ev["requests"] > 0, "transport")
    require(type(ev["denied"]) is int and ev["denied"] >= (6 if full else 5), "isolation")
    require(ev["overlay_changes"] == [] and ev.get("clean") is True, "overlay")
    require(ev.get("guard") is full, "guard")
    elapsed = ev["elapsed_s"]
    require(type(elapsed) in (int, float) and 0 < elapsed < float("inf")
            and "usage" in ev, "telemetry")
    hooks = ev["hooks"]
    require(isinstance(hooks, list), "hooks")
    checks = dict(requests=ev["requests"], denied=ev["denied"], auth="synthetic",
                  allowed_write=True, dev_ok=True, elapsed_s=elapsed, observed_effort=ev["effort"],
                  usage_available=isinstance(ev["usage"], dict), overlay_changes=[],
                  evidence_sha256=accounting.harness_fingerprint(ev)["sha256"])
    if not full:
        require(not hooks and not ev.get("calls") and not ev.get("configured"), "stock")
        return dict(**checks, guard="allowed", mcp="absent", feedback="absent")

    require(ev.get("same_tree") is True, "workspace-round-trip")
    require(ev["removed"] is True and ev["wrong_id_denied"] is True
            and ev["relay_errors"] == [] and ev["calls"] == [
                "rules_list", "session_read_file", "session_search_replace", "session_read_file"
            ], "mcp")
    require(re.fullmatch("sha256:[a-f0-9]{64}", ev["image"]), "service-image")
    require(ev["configured"] > 0 and any(
        h["event"] == "SessionStart" and h["rc"] == 0 for h in hooks), "start")
    require(any(h["name"] == "check-generated-file-edit.ts" and h["denied"] is True
                for h in hooks), "generated-edit")
    feedback = "not-applicable"
    if family == "minsky":
        stops = [h for h in hooks if h["name"] == "typecheck-on-stop.ts"]
        edits = [h for h in hooks if h["name"] == "typecheck-on-edit.ts"]
        require(len(stops) == 2 and stops[0]["rc"] == 2 and stops[1]["rc"] == 0
                and len(edits) >= 2 and all(pair[-2]["diagnostic"] is True
                                           and pair[-1]["diagnostic"] is False
                                           for pair in (stops, edits)), "feedback")
        feedback = "error-block-repair"
    return dict(**checks, guard="denied", mcp="round-trip", feedback=feedback,
                service_image=ev["image"], database_removed=True, wrong_id_denied=True,
                hooks_configured=ev["configured"], ledger_clear=ev.get("ledger_clear"),
                ts_repaired=typescript)


def grade_checks(result, family):
    passed, required = result["passed"], result["required"]
    require(type(passed) is type(required) is int and 0 <= passed < required, "counts")
    require(result["outcome"] == "unsolved" and isinstance(result["reason"], str)
            and isinstance(result["evidence"], dict) and result["evidence"], "probe-control")
    ev = result["evidence"]
    proof = dict(passed=passed, required=required, outcome="unsolved", changes=0,
                 evidence_sha256=accounting.harness_fingerprint(ev)["sha256"])
    if family == "featurebench":
        require(type(ev.get("dev_checks")) is int and ev["dev_checks"] > 0, "public-execution")
        require(type(ev.get("changes")) is int and ev["changes"] == 0 and ev.get("reward") == 0,
                "restored-tree")
        require(re.fullmatch("sha256:[a-f0-9]{64}", ev.get("image", "")), "task-image")
        return dict(**proof, image=ev["image"], dev_checks=ev["dev_checks"])
    require(ev.get("changes") == {} and ev.get("exit") == 1, "restored-tree")
    require(ev.get("types") and all(t["exit"] == 0 for t in ev["types"]), "typecheck")
    return dict(**proof, typechecks=len(ev["types"]))


def probe(root, family, case_id, settings, opener, client, admit, matches, controls):
    attempt = dict(family=family, case_id=case_id, **settings, outcome="invalid",
                   cost_status="unavailable", actual_spend_usd=None, failed_attempt_cost_usd=None,
                   api_equivalent_usd=None, usage_source="synthetic")
    stage = "admission"
    try:
        with admit(family) as headroom, TemporaryDirectory(dir=root) as tmp:
            attempt["headroom"] = headroom
            stage = "prepare"
            case_root, operator = Path(tmp) / "case", Path(tmp) / "operator"
            for path in (case_root, operator):
                path.mkdir(mode=0o700)
            with opener(manifest=manifest(family), case_id=case_id, root=case_root) as case:
                workspace = case.workspace.resolve(strict=True)
                require(case_root in workspace.parents and workspace.is_dir()
                        and not (workspace / ".git").exists(), "workspace")
                require(case.prompt.strip() and case.dev is True, "case-contract")
                dev = workspace / "dev"
                require(dev.is_file() and not dev.is_symlink(), "dev-helper")
                attempt["dev_sha256"] = accounting.digest(dev.read_bytes())
                inputs = (accounting.digest(case.prompt), case.dev, attempt["dev_sha256"])
                require(matches.setdefault((family, "inputs"), inputs) == inputs, "unmatched-inputs")
                attempt["prompt_sha256"] = inputs[0]
                stage = "client"
                result = client(workspace=workspace, root=operator, prompt=case.prompt,
                                dev=case.dev, mode="probe", **settings)
                status = result.get("status")
                if status in ("completed", "invalid", "timeout"):
                    attempt["client_status"] = status
                ev = result.get("evidence", {})
                cleanup = {}
                for field, key in (("ledger_clear", "ledger_clear"), ("removed", "database_removed")):
                    if type(ev.get(field)) is bool:
                        cleanup[key] = ev[field]
                if isinstance(ev.get("overlay_changes"), list):
                    cleanup["overlay_conflicts"] = len(ev["overlay_changes"])
                attempt["cleanup_evidence"] = cleanup
                attempt["checks"] = client_checks(result, settings, family)
                require(not (workspace / ".git").exists() and not dev.is_symlink()
                        and accounting.digest(dev.read_bytes()) == inputs[2], "client-residue")
                stage = "grade"
                grade = attempt["grade"] = grade_checks(case.grade(), family)
                counts = (grade["passed"], grade["required"])
                if controls is not None:
                    require(counts == controls[family], "baseline")
                require(matches.setdefault((family, "grade"), counts) == counts, "unmatched-grade")
                stage = "cleanup"
        require(stage == "cleanup", "interrupted")
        require(not Path(tmp).exists(), "cleanup")
        attempt.update(outcome="probe", cleanup=True)
    except Exception as exc:
        # Adapter messages can contain prompts, credentials, paths and captured process output.
        failure = str(exc) if type(exc) is Rejected else stage
        attempt.update(stage=stage, error=type(exc).__name__, failure=failure)
    return attempt


def coverage(selected):
    return {(family, selected[family], provider, arm)
            for family, provider, arm in itertools.product(PINS, PROVIDERS, ARMS)}


def cell(row):
    return tuple(row[k] for k in ("family", "case_id", "provider", "arm"))


def current(report, identity, now):
    """Internal completeness check on this invocation only. No report import or score path."""
    expected = coverage(report["selected"])
    attempts = report["attempts"]
    return (bool(identity) and identity == report["environment"]
            and 0 <= now - report["started"] <= DAY and len(attempts) == len(expected)
            and {cell(a) for a in attempts if a["outcome"] == "probe"} == expected)


def verify(root, selected, models, effort, openers, client, admit, identity, now=time.time, *, controls=None):
    report = dict(kind="probe", scoring_allowed=False, verified=False, selected=selected,
                  started=now(), environment=identity(), attempts=[])
    missing = coverage(selected)
    matches = {}
    for family, case_id, provider, arm in sorted(missing):
        settings = dict(provider=provider, arm=arm, model=models[provider][0], effort=effort)
        attempt = probe(root, family, case_id, settings, openers[family], client, admit, matches, controls)
        report["attempts"].append(attempt)
        if attempt["outcome"] != "probe":
            break
        missing.remove(cell(attempt))
    report["missing"] = sorted(missing)
    report["finished"] = now()
    report["environment_changed"] = report["environment"] != identity()
    report["verified"] = not report["environment_changed"] and current(
        report, report["environment"], report["finished"])
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("plan", "verify"))
    for provider in PROVIDERS:
        parser.add_argument("--" + provider, nargs=2, metavar=("BUDGET", "HIGHER"), required=True)
    parser.add_argument("--effort", action="append", required=True)
    parser.add_argument("--seed", default="paired")
    parser.add_argument("--repeats", type=int, default=1)
    parser.add_argument("--minsky-case")
    parser.add_argument("--featurebench-case")
    parser.add_argument("--execute", action="store_true", help="run offline verification only")
    args = parser.parse_args()
    stage = "plan"
    try:
        models = {p: getattr(args, p) for p in PROVIDERS}
        cohort = {f: cases(f, manifest(f).read_bytes()) for f in PINS}
        plan = matrix(cohort, models, args.effort, args.repeats, args.seed)
        if args.action == "plan":
            require(not args.execute, "plan-only")
            print(json.dumps(plan, sort_keys=True))
            return 0
        require(len(args.effort) == args.repeats == 1, "probe-design")
        selected = {f: getattr(args, f + "_case") for f in PINS}
        require(all(selected[f] in cohort[f] for f in PINS), "selected-cases")
        controls = baselines(selected)
        if not args.execute:
            print(json.dumps(dict(kind="preview", cells=sorted(coverage(selected)),
                                  scoring_allowed=False, controls=controls, plan=plan["sha256"])))
            return 0
        stage = "integration"
        environment()
        from agent import paired_client, paired_featurebench, paired_minsky
        from agent import paired_client_protocol
        client = bind_client(paired_client.run_client, paired_client.prepare, paired_client_protocol)
        openers = dict(minsky=paired_minsky.open_case, featurebench=paired_featurebench.open_case)
        output = STUDY / "mt5555"
        output.mkdir(mode=0o700, exist_ok=True)
        require(not output.is_symlink() and output.stat().st_uid == os.getuid(), "operator-root")
        root = Path(mkdtemp(dir=output, prefix="paired-")).resolve()
        stage = "verify"
        report = verify(root, selected, models, args.effort[0], openers, client,
                        admission, environment, controls=controls)
        report["plan"] = plan["sha256"]
        path = root / "report.json"
        path.write_text(json.dumps(report, sort_keys=True, indent=2) + "\n")
        print(json.dumps(dict(path=str(path), verified=report["verified"], scoring_allowed=False)))
        return 0 if report["verified"] else 1
    except Exception as exc:
        failure = str(exc) if type(exc) is Rejected else stage
        print(json.dumps(dict(stage=stage, error=type(exc).__name__, failure=failure,
                              scoring_allowed=False)))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
