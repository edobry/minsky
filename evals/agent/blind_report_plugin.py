"""Pytest plugin shipped into the grading container as `blindreport` (mt#5653).

Writes one JSON line per TestReport / CollectReport plus a SessionFinish record to $BLIND_REPORT. This is the
structured per-node channel that replaces `-rA` text (which omits node ids for skips/xfails and is rewritten by
pytest-pretty). The HOST collects the file from the stopped container; nothing in it is trusted until then.
"""
import json, os

_out = None


def pytest_configure(config):
    global _out
    _out = open(os.environ['BLIND_REPORT'], 'w', buffering=1)


def _write(row):
    _out.write(json.dumps(row) + '\n')


def _write_report(report, row):
    # Pytest can keep a passing test's output out of the terminal log.
    # Send only the warning, never the captured text or a replacement record.
    for channel in ('capstdout', 'capstderr'):
        if any(line.lstrip().startswith('SUBMISSION=') for line in getattr(report, channel, '').splitlines()):
            row['submissionMarker'] = True
            break
    _write(row)


def pytest_runtest_logreport(report):
    row = {'$report_type': 'TestReport', 'nodeid': report.nodeid, 'when': report.when, 'outcome': report.outcome}
    if hasattr(report, 'wasxfail'):
        row['wasxfail'] = str(report.wasxfail)
    _write_report(report, row)


def pytest_collectreport(report):
    row = {'$report_type': 'CollectReport', 'nodeid': report.nodeid, 'outcome': report.outcome}
    _write_report(report, row)


def pytest_sessionfinish(session, exitstatus):
    _write({'$report_type': 'SessionFinish', 'exitstatus': int(exitstatus)})
    _out.close()
