"""Reconcile the official binary reward with the calibrated pytest phases."""
import re
from collections import Counter

from .paired_featurebench_data import require


def invalid(reason):
    return dict(outcome="invalid", passed=0, required=0, reason=reason, evidence={})


def phase(log, expected):
    counts = expected["counts"]
    required = counts["passed"]
    require("INTERNALERROR" not in log and "Traceback (most recent call last)" not in log
            and not re.search(r"^ERROR |^E +(?:ImportError|ModuleNotFoundError)", log, re.M),
            "pytest infrastructure error")
    if "pretty_progress" in expected:
        summary, = re.findall(r"^Results \([\d.]+s\):\n((?: +\d+ \w+\n)+)", log, re.M)
        rows = re.findall(r"^(\S+\.py) ([.Fsx]+) +\[ *\d+%\]", log, re.M)
        def progress(lines):
            return [(path, mark.replace("F", ".")) for path, marks in lines for mark in marks]

        require(progress(rows) == progress(expected["pretty_progress"]), "pytest progress mismatch")
        marks = "".join(row for _, row in rows)
        passed, failed = marks.count("."), marks.count("F")
    else:
        summary, = re.findall(r"^([= ]*\d+ (?:passed|failed|skipped|xfailed|warnings?).*?)"
                              r" in [0-9.]+s.*?$", log, re.M)
        successes = re.findall(r"^PASSED (.+)$", log, re.M)
        failures = re.findall(r"^FAILED (.+?)(?: - .*|$)", log, re.M)
        require(Counter(successes + failures) == Counter(expected["passed"]),
                "test identities changed")
        passed, failed = len(successes), len(failures)
    observed = {k: int(n) for n, k in re.findall(r"(\d+) (\w+)", summary)
                if k not in {"warning", "warnings"}}
    wanted = {**counts, "passed": passed, "failed": failed}
    require(passed + failed == required and observed == {k: n for k, n in wanted.items() if n},
            "incomplete test run")
    return passed, failed


def verdict(output, reward, changed, expected):
    required = sum(e["counts"]["passed"] for e in expected)
    try:
        require(reward in (0, 1), "missing reward")
        if not changed:
            require(output.strip() == "no_agent_code_change" and reward == 0,
                    "unchanged guard mismatch")
            return dict(outcome="unsolved", reason="unchanged", passed=0, required=required,
                        evidence={"reward": reward})
        _, log = output.split("=== Running FAIL_TO_PASS tests ===\n")
        logs = log.split("=== Running PASS_TO_PASS tests ===\n")
        passed, failed = phase(logs[0], expected[0])
        require(len(logs) == (1 if failed else 2), "unexpected grader phases")
        if not failed:
            more, failed = phase(logs[1], expected[1])
            passed += more
        require(reward == int(not failed), "reward disagrees with tests")
        return dict(outcome="solved" if reward else "unsolved", passed=passed, required=required,
                    reason="all checks passed" if reward else "test failures",
                    evidence={"reward": reward, "failed": failed, "phases": len(logs)})
    except ValueError:
        return invalid("grader output did not match calibration")
