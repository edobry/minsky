"""Run one unittest module and write every test's outcome to a JSON file.

Run from the `evals/` directory of the checkout under test, by path:

    python <path to this file> <module> <report.json>

`python -m unittest <module>` has the working directory first on the import path. A script run by
path has its own directory there instead, so `main` puts the working directory in that place and a
test module resolves its imports as it does under `-m unittest`. Running by path means the
checkout under test does not have to contain this file.

This file lives outside `evals/agent/` on purpose: `freeze()` in `agent/client.py` and `digests()`
in `agent/harness_preflight.py` hash every top-level `*.py` there, so a file added to that
directory changes the fingerprint of every benchmark run.
"""

import json
import os
import platform
import sys
import traceback
import unittest

PASS = "pass"
FAIL = "fail"
ERROR = "error"
SKIP = "skip"
EXPECTED_FAILURE = "expected-failure"
UNEXPECTED_SUCCESS = "unexpected-success"

# A test id can receive several events (a failing subtest, then an error in tearDown). The
# recorded outcome is the worst one, in this order.
SEVERITY = [PASS, SKIP, EXPECTED_FAILURE, UNEXPECTED_SUCCESS, FAIL, ERROR]


def last_line(err):
    """The final line of an exception as unittest prints it: `KeyError: 'x'`."""
    kind, value, _ = err
    text = "".join(traceback.format_exception_only(kind, value)).strip()
    return text.splitlines()[-1] if text else kind.__name__


class Recorder(unittest.TestResult):
    def __init__(self):
        super().__init__()
        self.outcomes = {}
        self.details = {}

    @staticmethod
    def name_of(test):
        # A test may store its own data under `self.id` (agent/test_paired_import.py does), which
        # hides the method. unittest's runner never calls it on the instance, so neither may this.
        if isinstance(test, unittest.TestCase):
            return unittest.TestCase.id(test)
        return test.id()

    def record(self, test, outcome, detail=None):
        # A skip raised inside `with self.subTest(...)` arrives with the subtest object, whose
        # own id is the same made-up name for every subtest of every test. The outcome belongs
        # to the test that contains it; the subtest's description goes into the detail.
        if isinstance(test, unittest.case._SubTest):
            if detail is not None:
                detail = f"{test._subDescription()}: {detail}"
            test = test.test_case
        name = self.name_of(test)
        previous = self.outcomes.get(name)
        if previous is None or SEVERITY.index(outcome) > SEVERITY.index(previous):
            self.outcomes[name] = outcome
        if detail is not None:
            self.details.setdefault(name, []).append(detail)

    def addSuccess(self, test):
        super().addSuccess(test)
        self.record(test, PASS)

    def addFailure(self, test, err):
        super().addFailure(test, err)
        self.record(test, FAIL, last_line(err))

    def addError(self, test, err):
        super().addError(test, err)
        self.record(test, ERROR, last_line(err))

    def addSkip(self, test, reason):
        super().addSkip(test, reason)
        self.record(test, SKIP, reason)

    def addExpectedFailure(self, test, err):
        super().addExpectedFailure(test, err)
        self.record(test, EXPECTED_FAILURE, last_line(err))

    def addUnexpectedSuccess(self, test):
        super().addUnexpectedSuccess(test)
        self.record(test, UNEXPECTED_SUCCESS)

    def addSubTest(self, test, subtest, err):
        super().addSubTest(test, subtest, err)
        if err is None:
            return
        outcome = FAIL if issubclass(err[0], test.failureException) else ERROR
        self.record(test, outcome, f"{subtest._subDescription()}: {last_line(err)}")


def run(module):
    suite = unittest.defaultTestLoader.loadTestsFromName(module)
    recorder = Recorder()
    suite.run(recorder)
    counts = {name: 0 for name in SEVERITY}
    for outcome in recorder.outcomes.values():
        counts[outcome] += 1
    return {
        "module": module,
        "python": platform.python_version(),
        "testsRun": recorder.testsRun,
        "counts": counts,
        "outcomes": dict(sorted(recorder.outcomes.items())),
        "details": dict(sorted(recorder.details.items())),
    }


def main(argv):
    if len(argv) != 3:
        print("usage: python unittest_report.py <module> <report.json>", file=sys.stderr)
        return 2
    sys.path[0] = os.getcwd()
    report = run(argv[1])
    with open(argv[2], "w", encoding="utf-8") as handle:
        json.dump(report, handle, indent=1, sort_keys=True)
        handle.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
