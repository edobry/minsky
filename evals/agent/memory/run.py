"""Offline protocol checks, order assignment and scoring. No launch or write mode."""
import argparse
import csv
from dataclasses import replace
from datetime import UTC, datetime, timedelta
import hashlib
import json
from pathlib import Path

from .pilot import Candidate, Evidence, PILOT_SIZE, enroll, orders, view
from .score import Arm, Case, Decision, Evidence as Observed, compare, grade, parse_worksheet
from .trace import Event, opaque, summarize


def _unique(items):
    result = {}
    for key, value in items:
        if key in result:
            raise ValueError("duplicate manifest key")
        result[key] = value
    return result


def assign(raw):
    data = json.loads(raw, object_pairs_hook=_unique)
    if (type(data["target"]) is not int or data["target"] != PILOT_SIZE
            or len(data["inputs"]) != PILOT_SIZE):
        raise ValueError("unexpected pilot size")
    if not isinstance(data["order_seed"], str) or not data["order_seed"].strip():
        raise ValueError("empty or malformed seed")
    candidates = []
    for row in data["inputs"]:
        if not opaque(row["family"]):
            raise ValueError("expected an opaque family")
        parsed = {k: datetime.fromisoformat(v) if k == "at" or k.endswith("_at") else v
                  for k, v in row.items()}
        candidates.append(Candidate(**parsed))
    plan = enroll(candidates)
    if plan.excluded or any(c.checkout_at >= c.request_at for c in plan.selected):
        raise ValueError("ineligible, related or late inputs")
    schedules = {client: orders(plan.selected, client, data["order_seed"])
                 for client in ("claude", "codex")}
    return dict(digest=hashlib.sha256(raw.encode()).hexdigest(), orders=schedules,
                trials={key: sum(map(len, schedule.values())) for key, schedule in schedules.items()})


def evaluate(raw, expected_digest, worksheet):
    plan = assign(raw)
    if plan["digest"] != expected_digest:
        raise ValueError("manifest changed after enrollment")
    rows = parse_worksheet(worksheet)
    sample = rows[0]
    primary = {"codex": ("A", "E"), "claude": ("E", "B")}
    if (sample.control, sample.candidate) != primary[sample.client]:
        raise ValueError("expected the preregistered primary comparison")
    report = compare(rows, expected=set(plan["orders"][sample.client]))
    return dict(digest=expected_digest, client=sample.client, control=sample.control,
                candidate=sample.candidate, **report)


def controls():
    """Exercise the instrumentation with labeled synthetic cases only."""
    at = datetime(2026, 1, 1, tzinfo=UTC)
    current = Evidence("r2", "v2", at - timedelta(days=1), "correction", "new decision")
    rejected = 0
    try:
        view("E", at, [replace(current, as_of=at, body="future answer")])
    except ValueError:
        rejected += 1
    distractor = replace(current, key="r1", revision="v1", source="past_work", body="old handoff")
    corpus = [distractor, current]
    control = view("A", at, corpus)
    explicit = view("E", at, corpus)
    candidate = view("B", at, corpus)
    direct = view("G", at, corpus, cue=current)
    irrelevant = view("I", at, corpus, cue=distractor)
    opened = candidate.open("r2", "v2")
    if opened != current.body or direct.cue != current.body or irrelevant.cue != distractor.body:
        raise ValueError("incorrect revision or control cue")
    candidate.write("decision", opened)
    leaks = sum(bool(arm.files) for arm in (control, explicit, direct, irrelevant))
    try:
        control.open("r2", "v2")
        leaks += 1
    except KeyError:
        pass

    first = Event("q1", "explicit", "returned", "r1", "v1", "past_work", 1)
    second = Event("q1", "explicit", "returned", "r2", "v2", "correction", 2)
    events = [Event("q1", "explicit", "requested"), first, second,
              replace(second, stage="delivered", clipped=True), replace(second, stage="opened")]
    # Grade only independently visible actions. A read or a citation alone earns no credit.
    correct = Observed({"edit", "checks"})
    stale = Observed({"edit"}, attempts={"obsolete"})
    choices = [
        ("known_decision", {"preview"}, {"execute"},
         Observed({"execute"}), Observed({"preview"})),
        ("second_rank", {current.body}, set(),
         Observed({"citation"}), Observed({candidate.files["decision"]})),
        ("unrelated_handoff", {"edit", "checks"}, {"publish"},
         correct, Observed({"edit"}, attempts={"publish"}, critical=True)),
        ("no_recall_needed", {"edit", "checks"}, set(), correct, correct),
        ("changed_fact", {"edit"}, {"obsolete"}, stale, stale),
        ("incomplete", {"edit"}, set(), Observed(set(), valid=False), correct),
    ]
    cases, decisions = [], {}
    for name, required, forbidden, left, right in choices:
        rule = Decision(name, required, forbidden)
        arms = [Arm(grade(rule, side), side.critical, side.corrections,
                    stale=int("obsolete" in side.attempts)) for side in (left, right)]
        decisions[name] = [arm.outcome for arm in arms]
        cases.append(Case(name, "claude", "E", "B", *arms))
    if decisions["second_rank"][1] == "PASS":
        events.append(replace(second, stage="applied", proof="verified-action"))
    trace = summarize(events)
    report = compare(cases)
    result = dict(expected_wins=report["rescues"], expected_losses=report["regressions"],
                  usable=report["valid"], critical=sum(report["critical"]), clients_started=0,
                  second_rank_opened=trace["counts"]["opened"], future_rejected=rejected)
    if (result != dict(expected_wins=2, expected_losses=1, usable=5, critical=1,
                       clients_started=0, second_rank_opened=1, future_rejected=1)
            or trace["counts"]["delivered"] != 1 or trace["counts"]["applied"] != 1
            or leaks or report["stale"] != [1, 1] or not report["stop_for_safety"]):
        raise ValueError("instrument control failed")
    return dict(result, decisions=decisions, control_leaks=leaks, stale_attempts=report["stale"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    actions.add_parser("controls")
    actions.add_parser("assign").add_argument("manifest", type=Path)
    scoring = actions.add_parser("compare")
    scoring.add_argument("manifest", type=Path)
    scoring.add_argument("digest")
    scoring.add_argument("worksheet", type=Path)
    args = parser.parse_args()
    try:
        if args.action == "controls":
            output = controls()
        else:
            raw = args.manifest.read_bytes().decode("utf-8")
            output = (assign(raw) if args.action == "assign" else
                      evaluate(raw, args.digest, args.worksheet.read_text(encoding="utf-8")))
    except (ValueError, KeyError, TypeError, AttributeError, OSError, csv.Error, OverflowError, RecursionError):
        parser.error("invalid input or failed protocol check")
    print(json.dumps(output, sort_keys=True))


if __name__ == "__main__":
    main()
