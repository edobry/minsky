"""Offline contract tests. No sibling modules, Docker, or provider processes needed."""
from collections import Counter
from contextlib import contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from agent import paired_runner as runner


MODELS = {"claude": ("small", "large"), "codex": ("mini", "full")}
CASES = {family: [str(i) for i in range(6)] for family in ("minsky", "featurebench")}
SELECTED = {family: ids[0] for family, ids in CASES.items()}


class Planning(unittest.TestCase):
    def test_reproducible_complete_matched_blocks_and_counterbalance(self):
        plan = runner.matrix(CASES, MODELS, ("low", "high"), 2, "seed")
        self.assertEqual(plan, runner.matrix(CASES, MODELS, ("low", "high"), 2, "seed"))
        self.assertFalse(plan["scoring_allowed"])
        rows = plan["rows"]
        self.assertEqual(len(rows), 384)
        self.assertEqual(len({r["trial"] for r in rows}), len(rows))
        self.assertEqual(len({r["block"] for r in rows}), 96)
        for start in range(0, len(rows), 4):
            block = rows[start:start+4]
            self.assertEqual(len({r["block"] for r in block}), 1)
            self.assertEqual({(r["model"], r["arm"]) for r in block},
                             {(m, a) for m in MODELS[block[0]["provider"]]
                              for a in ("stock", "minsky")})
        positions = Counter((r["tier"], r["arm"]) for r in rows[::4])
        self.assertEqual(set(positions.values()), {24})

    def test_incomplete_or_duplicate_design_is_rejected(self):
        for models, efforts, repeats in [({"codex": ("a", "b")}, ("low",), 1),
                                         (dict(MODELS, claude=("a", "a")), ("low",), 1),
                                         (MODELS, ("low", "low"), 1), (MODELS, ("high",), 0)]:
            with self.assertRaises(ValueError):
                runner.matrix(CASES, models, efforts, repeats, "seed")

    def test_reject_an_unpinned_manifest_before_parsing(self):
        with self.assertRaises(ValueError):
            runner.cases("minsky", b'{"cases": []}')


class Case:
    prompt = "Fix the reported bug. Run ./dev"
    dev = True

    def __init__(self, workspace):
        self.workspace = workspace

    def grade(self):
        return dict(outcome="unsolved", reason="base", passed=1, required=2,
                    evidence={"private": "DO-NOT-LOG"})


class Verification(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.calls = []
        self.events = []
        self.mutate = lambda result: None

    @contextmanager
    def admission(self, family):
        self.events.append("enter")
        try:
            yield {"free_mib": 18000}
        finally:
            self.events.append("leave")

    @contextmanager
    def open_case(self, *, manifest, case_id, root):
        self.assertEqual(list(root.iterdir()), [])
        workspace = root / "checkout"
        workspace.mkdir()
        try:
            yield Case(workspace)
        finally:
            self.events.append("reset")

    def client(self, **kwargs):
        self.assertEqual(kwargs["mode"], "probe")
        self.assertEqual(list(kwargs["root"].iterdir()), [])
        self.assertFalse(kwargs["root"].is_relative_to(kwargs["workspace"]))
        self.calls.append(kwargs)
        treatment = kwargs["arm"] == "minsky"
        evidence = {k: kwargs[k] for k in ("provider", "arm", "model", "effort")}
        evidence.update(offline=True, isolated=True, real_cli=True, allowed_write=True,
                        dev=True, clean=True, guard=treatment, feedback=treatment,
                        recovery=treatment, mcp=treatment, stock_clean=not treatment,
                        elapsed_ms=42, auth="synthetic", usage=None)
        result = dict(status="completed", reason="DO-NOT-LOG", evidence=evidence)
        self.mutate(result)
        return result

    def run_probes(self, identity=lambda: {"fingerprint": "v1"}, opener=None):
        return runner.verify(self.root, SELECTED, MODELS, "high",
                             {key: opener or self.open_case for key in CASES},
                             self.client, self.admission, identity, now=lambda: 100)

    def test_fresh_isolated_cross_product_does_not_enable_scoring_or_leak(self):
        report = self.run_probes()
        self.assertEqual(len(self.calls), 8)
        self.assertEqual(len({c["workspace"] for c in self.calls}), 8)
        self.assertEqual(self.events, ["enter", "reset", "leave"] * 8)
        self.assertTrue(report["verified"])
        self.assertFalse(report["scoring_allowed"])
        self.assertNotIn("DO-NOT-LOG", str(report))
        self.assertIsNone(report["attempts"][0]["actual_spend_usd"])
        self.assertFalse(any(c["workspace"].exists() for c in self.calls))

    def test_reject_unsafe_missing_inconsistent_and_timeout_evidence(self):
        for mutate in (lambda r: r.update(status="timeout"),
                       lambda r: r["evidence"].pop("allowed_write"),
                       lambda r: r["evidence"].update(auth="paid"),
                       lambda r: r["evidence"].update(arm="other"),
                       lambda r: r["evidence"].update(guard=None),
                       lambda r: r["evidence"].update(clean=1)):
            self.mutate = mutate
            report = self.run_probes()
            self.assertFalse(report["verified"])
            self.assertFalse(report["scoring_allowed"])
            self.assertTrue(report["missing"])
            self.assertEqual(report["attempts"][0]["outcome"], "invalid")

    def test_grade_crash_cleanup_failure_and_bad_counts_invalidate(self):
        @contextmanager
        def broken(**kwargs):
            with self.open_case(**kwargs) as case:
                case.grade = grade
                yield case
                if cleanup:
                    raise RuntimeError("DO-NOT-LOG")

        for grade, cleanup in [(lambda: 1/0, False), (lambda: Case(None).grade(), True),
                               (lambda: dict(Case(None).grade(), passed=2), False)]:
            report = self.run_probes(opener=broken)
            self.assertFalse(report["verified"])
            self.assertNotIn("DO-NOT-LOG", str(report))
            self.assertEqual(self.events[-2:], ["reset", "leave"])

    def test_environment_change_and_expired_or_partial_coverage_fail(self):
        ids = iter(range(100))
        self.assertFalse(self.run_probes(lambda: {"fingerprint": next(ids)})["verified"])
        report = self.run_probes()
        self.assertFalse(runner.current(report, report["environment"], 100 + 86401))
        report["attempts"].pop()
        self.assertFalse(runner.current(report, report["environment"], 100))
