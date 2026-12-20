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


def require(condition, label):
    if not condition:
        raise ValueError(label)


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
    for path in directory.glob("*.py"):
        if not path.name.startswith("test_"):
            parts[path.name] = accounting.digest(path.read_bytes())
    for name in ("client", *PINS):
        require(f"paired_{name}.py" in parts, "missing-integration")
    return accounting.harness_fingerprint(parts)


@contextmanager
def admission(family):
    # A failed second acquisition releases the first immediately. Never hold locks between cases.
    with ExitStack() as stack:
        for name in ("architecture-probes.lock", "hard51-tools.lock"):
            lock = stack.enter_context((STUDY / name).open("a"))
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        free = shutil.disk_usage(STUDY).free
        require(free >= 50 * GIB, "host-headroom")
        # The family loader owns its VM disk check before loading the pinned image.
        needs = 8192 if family == "featurebench" else capacity.TASK_CEILING_MB
        size = capacity.fixed(needs)
        with capacity.reserve(size, "paired", family) as reservation:
            yield dict(host_free=free, memory_mib=needs, capacity=reservation.report)


def client_checks(result, expected, dev):
    require(result["status"] == "completed", "client-status")
    evidence = result["evidence"]
    require(all(evidence[k] == v for k, v in expected.items()), "settings")
    treatment = expected["arm"] == "minsky"
    checks = dict(offline=True, isolated=True, real_cli=True, allowed_write=True, dev=dev,
                  clean=True, guard=treatment, feedback=treatment, recovery=treatment,
                  mcp=treatment, stock_clean=not treatment)
    require(evidence["auth"] == "synthetic", "auth")
    for k, v in checks.items():
        require(evidence[k] is v, k)
    elapsed = evidence["elapsed_ms"]
    require(type(elapsed) is int and elapsed >= 0 and "usage" in evidence, "telemetry")
    return dict(**checks, elapsed_ms=elapsed, auth="synthetic")


def grade_checks(result):
    passed, required = result["passed"], result["required"]
    require(type(passed) is type(required) is int and 0 <= passed < required, "counts")
    require(result["outcome"] == "unsolved" and isinstance(result["reason"], str)
            and isinstance(result["evidence"], dict) and result["evidence"], "probe-control")
    return dict(passed=passed, required=required, outcome="unsolved",
                evidence_sha256=accounting.harness_fingerprint(result["evidence"])["sha256"])


def probe(root, family, case_id, settings, opener, client, admit, matches):
    attempt = dict(family=family, case_id=case_id, **settings, outcome="invalid",
                   actual_spend_usd=None, failed_attempt_cost_usd=None, usage_source="synthetic")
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
                require(case.prompt.strip() and type(case.dev) is bool, "case-contract")
                inputs = (accounting.digest(case.prompt), case.dev)
                require(matches.setdefault(family, inputs) == inputs, "unmatched-inputs")
                attempt["prompt_sha256"] = inputs[0]
                stage = "client"
                result = client(workspace=workspace, root=operator, prompt=case.prompt,
                                dev=case.dev, mode="probe", **settings)
                attempt["checks"] = client_checks(result, settings, case.dev)
                stage = "grade"
                attempt["grade"] = grade_checks(case.grade())
                stage = "cleanup"
        require(stage == "cleanup", "interrupted")
        attempt["outcome"] = "probe"
    except Exception as exc:
        # Adapter messages can contain prompts, credentials, paths and captured process output.
        attempt.update(stage=stage, error=type(exc).__name__)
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


def verify(root, selected, models, effort, openers, client, admit, identity, now=time.time):
    report = dict(kind="probe", scoring_allowed=False, verified=False, selected=selected,
                  started=now(), environment=identity(), attempts=[])
    missing = coverage(selected)
    matches = {}
    for family, case_id, provider, arm in sorted(missing):
        settings = dict(provider=provider, arm=arm, model=models[provider][0], effort=effort)
        attempt = probe(root, family, case_id, settings, openers[family], client, admit, matches)
        report["attempts"].append(attempt)
        if attempt["outcome"] != "probe":
            break
        missing.remove(cell(attempt))
    report["missing"] = sorted(missing)
    report["verified"] = current(report, identity(), now())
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
        if not args.execute:
            print(json.dumps(dict(kind="preview", cells=sorted(coverage(selected)),
                                  scoring_allowed=False, plan=plan["sha256"])))
            return 0
        stage = "integration"
        environment()
        from agent import paired_client, paired_featurebench, paired_minsky
        openers = dict(minsky=paired_minsky.open_case, featurebench=paired_featurebench.open_case)
        root = Path(mkdtemp(dir=STUDY, prefix="paired-")).resolve()
        stage = "verify"
        report = verify(root, selected, models, args.effort[0], openers, paired_client.run_client,
                        admission, environment)
        report["plan"] = plan["sha256"]
        path = root / "report.json"
        path.write_text(json.dumps(report, sort_keys=True, indent=2) + "\n")
        print(json.dumps(dict(path=str(path), verified=report["verified"], scoring_allowed=False)))
        return 0 if report["verified"] else 1
    except Exception as exc:
        print(json.dumps(dict(stage=stage, error=type(exc).__name__, scoring_allowed=False)))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
