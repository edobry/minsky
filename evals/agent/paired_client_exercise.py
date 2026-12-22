#!/usr/bin/env python3
"""Offline exercise of the container backend through the controller, one scripted trial per call.

    cd evals && python3 -B -m agent.paired_client_exercise run --runs <dir> --out <private dir> --task F1 claude minsky
    cd evals && python3 -B -m agent.paired_client_exercise compare --out <private dir> --task F1

`run` needs the case's images in Docker, and the caller holds both study locks. It builds the case workspace from the
frozen public inputs, sends one entry through paired_runner.run_entry with the real client and submission seams, and
writes <task>-<provider>-<arm>.json. Nothing is graded: the grader seam only records that it was reached. `compare`
uses no Docker and checks that the two arms of each client differ in nothing but Minsky.

--v2 is the frozen operator folder. Only its manifest and the case's controller record are read.
"""
import argparse
from contextlib import contextmanager
import json
import os
from pathlib import Path
import secrets
import shutil
import stat
import sys
import tempfile

from agent import paired_client, paired_client_options, paired_client_settings, paired_controller as pc, paired_runner as pr
from agent import paired_featurebench as fb
from agent.paired_featurebench_data import load_case

MODELS = dict(claude="claude-haiku-5-5", codex="gpt-6-luna")
ARMS = ("stock", "minsky")
V2 = "featurebench-v2.M2b3YSj4"


@contextmanager
def open_public_case(*, manifest, case_id, root):
    """paired_featurebench.open_case with the frozen prompt, without its Docker admission: that needs the original
    FeatureBench image, which this backend replaces by the reviewed agent image."""
    workspace = Path(root).resolve() / "w"
    artifact = load_case(manifest, case_id)
    try:
        fb.populate(workspace, artifact)
        yield fb.Case(workspace, artifact, exact_prompt=True)
    finally:
        if workspace.exists():
            shutil.rmtree(workspace)


def staging_record(frozen, manifest, meta, out):
    """The case's frozen record with the reviewed digests, and the tree this machine would launch."""
    settings = paired_client_settings.load()
    trusted, case = settings["trusted"], settings["cases"][meta["key"]]
    scratch = out / ("measure-" + secrets.token_hex(4))
    scratch.mkdir(mode=0o700)
    with open_public_case(manifest=manifest, case_id=meta["id"], root=scratch) as opened:
        staged = pr.tree_oid(opened.workspace)
    scratch.rmdir()
    return dict(frozen, workerImageDigest=case["agent_image"], trustedImageDigest=trusted["image"],
                protectedFilesDigest=trusted["protectedFiles"], stagedTreeDigest=staged, baselineTreeOid=meta["tree"], ready=True)


def run(args):
    out, runs = private_folder(args.out), Path(args.runs).resolve()
    v2 = Path(args.v2) if args.v2 else runs / V2
    plan = json.loads((v2 / "manifest.json").read_text())
    if plan["agentSeconds"] != paired_client_settings.load()["agentSeconds"]:
        raise SystemExit("the reviewed agentSeconds is not the frozen plan's")
    meta = next(t for t in plan["tasks"] if t["key"] == args.task)
    frozen = json.loads((v2 / "offline-prep/controller" / f"{args.task}.json").read_text())
    manifest = runs / "mt5546/manifest.json"
    record = staging_record(frozen, manifest, meta, out)
    entry = dict(blindId=secrets.token_hex(16), task=args.task, arm=args.arm, provider=args.provider,
                 modelCandidate=MODELS[args.provider], effort="low")
    received = []

    def not_graded(handoff, candidate, **kw):
        received.append(dict(handoff=pc.validate_handoff(handoff), patchBytes=len(candidate)))
        return dict(blindId=handoff["blindId"], sealed=dict(verdict=dict(verdict="hold", reasons=["not graded"])))

    with paired_client.container(record):
        outcome = pr.run_entry(
            entry, manifest=manifest, case_ids={args.task: meta["id"]}, workroot=out, opener=open_public_case,
            digests={args.task: dict(baseSha256=frozen["publicInputs"][archive_of(frozen)], graderSha256="0" * 64)},
            client=paired_client.run_client, submission=pr.real_submission, grader=not_graded, grader_writable=[],
            records={args.task: record}, public_root=runs, env={}, client_extra=dict(exact_task=True))
    result = dict(entry=entry, record={k: record[k] for k in pc.STAGING_PINS}, outcome=outcome, received=received)
    write_private(out / f"{args.task}-{args.provider}-{args.arm}.json", json.dumps(result, indent=1, default=str) + "\n")
    evidence = (outcome.get("activation") or {}).get("evidence") or {}
    summary = {k: evidence.get(k) for k in ("requests", "tests", "hook_calls", "calls", "removed", "limits", "seconds", "elapsed_s")}
    print(args.task, args.provider, args.arm, outcome["status"], outcome.get("reason"),
          (outcome.get("activation") or {}).get("reason"), json.dumps(summary), "uids", sorted(set(evidence.get("request_uids", []))))
    return 0 if outcome["status"] == "completed" else 1


def private_folder(name):
    """The evidence folder: ours alone, no link, and outside the checkout. Created when missing."""
    out = Path(name).absolute()
    out.mkdir(mode=0o700, parents=True, exist_ok=True)
    st = out.lstat()
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077:
        raise SystemExit(f"--out must be a private folder of yours (mode 0700): {out}")
    if out.resolve().is_relative_to(Path(__file__).resolve().parents[2]):
        raise SystemExit("--out must be outside the checkout")
    return out.resolve()


def write_private(path, text):
    """A new file, mode 0600, put in place of an earlier result. Never written through a link."""
    fd, new = tempfile.mkstemp(dir=path.parent)
    with os.fdopen(fd, "w") as f:
        f.write(text)
    os.replace(new, path)


def archive_of(record):
    return next(p for p in record["publicInputs"] if p.endswith("workspace.tar.gz"))


def differences(stock, minsky):
    """What differs between the arms of one client besides Minsky. Empty when the pair is fair."""
    a, b = (r["outcome"]["activation"]["evidence"] for r in (stock, minsky))
    own = paired_client_options.without_integration
    guarded = [n for n in a["handed_over"] if n.endswith("_paired_generated.py")]  # a hook stops this edit in one arm

    def handed_over(e):
        return {n: v for n, v in e["handed_over"].items() if n not in guarded}
    checks = dict(record=stock["record"] == minsky["record"], prompt=a["prompt_sha256"] == b["prompt_sha256"],
                  tools=a["client_tools"] == own(b["client_tools"]), tests=a["tests"] == b["tests"], time=a["limits"] == b["limits"],
                  change=handed_over(a) == handed_over(b) and a["handed_over"].keys() == b["handed_over"].keys(),
                  worker=set(a["request_uids"]) == set(b["request_uids"]) and len(set(a["request_uids"])) == 1,
                  patch=stock["received"][0]["handoff"]["patchSha256"] == minsky["received"][0]["handoff"]["patchSha256"],
                  stock=not a["hooks"] and own(a["client_tools"]) == a["client_tools"])
    return sorted(k for k, ok in checks.items() if not ok)


def compare(args):
    bad = 0
    for provider in MODELS:
        pair = [json.loads((Path(args.out) / f"{args.task}-{provider}-{arm}.json").read_text()) for arm in ARMS]
        if any(r["outcome"]["status"] != "completed" for r in pair):
            found = ["a run did not complete"]
        else:
            found = differences(*pair)
        bad += bool(found)
        print(args.task, provider, "differs in: " + ", ".join(found) if found else "arms match apart from Minsky")
    return 1 if bad else 0


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(required=True)
    for name, fn in (("run", run), ("compare", compare)):
        p = sub.add_parser(name)
        p.set_defaults(fn=fn)
        p.add_argument("--out", required=True)
        p.add_argument("--task", default="F1", choices=pc.ACTIVE_KEYS)
        if name == "run":
            p.add_argument("--runs", required=True, help="study folder that holds the public inputs")
            p.add_argument("--v2", help="frozen operator folder, by default inside --runs")
            p.add_argument("provider", choices=sorted(MODELS))
            p.add_argument("arm", choices=ARMS)
    args = ap.parse_args(argv)
    return args.fn(args)


if __name__ == "__main__":
    sys.exit(main())
