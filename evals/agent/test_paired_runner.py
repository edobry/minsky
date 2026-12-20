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
        evidence = {"private": "DO-NOT-LOG"}
        if self.prompt.startswith("TypeScript"):
            evidence.update(changes={}, types=[{"exit": 0}], fails=["held"], exit=1)
        else:
            evidence.update(dev_checks=1, changes=0, image="sha256:" + "b" * 64, reward=0)
        return dict(outcome="unsolved", reason="base", passed=1, required=2,
                    evidence=evidence)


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
        (workspace / "dev").write_text("public")
        try:
            case = Case(workspace)
            if manifest == runner.manifest("minsky"):
                case.prompt = "TypeScript " + case.prompt
            yield case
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
                        dev=True, dev_ok=True, clean=True, guard=treatment, feedback=treatment,
                        recovery=treatment, mcp=treatment, stock_clean=not treatment,
                        elapsed_s=0.042, auth="synthetic", usage=None, rc=0,
                        denied=6 if treatment else 5, requests=14, overlay_changes=[],
                        hooks=[], event_types=["result"], ts_repaired=False)
        if treatment:
            evidence.update(removed=True, ledger_clear=True, same_tree=True, image="sha256:" + "a" * 64, wrong_id_denied=True,
                            relay_errors=[], configured=6, calls=[
                                "rules_list", "session_read_file", "session_search_replace",
                                "session_read_file"])
            evidence["hooks"] = [
                dict(event="SessionStart", name="start", rc=0),
                dict(event="PreToolUse", name="check-generated-file-edit.ts", denied=True)]
            if kwargs["prompt"].startswith("TypeScript"):
                evidence["ts_repaired"] = True
                for broken in (True, False):
                    evidence["hooks"].extend([
                        dict(name="typecheck-on-edit.ts", event="PostToolUse",
                             diagnostic=broken, rc=0),
                        dict(name="typecheck-on-stop.ts", event="Stop",
                             diagnostic=broken, rc=2 if broken else 0)])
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
                       lambda r: r["evidence"].update(clean=1),
                       lambda r: r["evidence"].update(removed=False),
                       lambda r: r["evidence"].pop("same_tree"),
                       lambda r: r["evidence"].update(dev_ok=False),
                       lambda r: r["evidence"].update(ledger_clear=False),
                       lambda r: r["evidence"].update(calls=[]),
                       lambda r: r["evidence"].update(overlay_changes=[".git"]),
                       lambda r: r["evidence"].update(hooks=[]),
                       lambda r: r["evidence"].update(denied=0)):
            self.mutate = mutate
            report = self.run_probes()
            self.assertFalse(report["verified"])
            self.assertFalse(report["scoring_allowed"])
            self.assertTrue(report["missing"])
            self.assertEqual(report["attempts"][0]["outcome"], "invalid")

    def test_guard_and_cleanup_proof_required_in_each_arm(self):
        for arm in runner.ARMS:
            for field in ("guard", "clean", "overlay_changes", "ledger_clear"):
                if arm == "stock" and field == "ledger_clear":
                    continue  # No relay starts in stock.
                with self.subTest(arm=arm, field=field):
                    def drop(result):
                        if result["evidence"]["arm"] == arm:
                            result["evidence"].pop(field)

                    self.mutate = drop
                    report = self.run_probes()
                    self.assertFalse(report["verified"])
                    self.assertEqual(report["attempts"][-1]["arm"], arm)
                    self.assertNotIn("grade", report["attempts"][-1])

    def test_native_binding_observes_actual_guard_bytes_and_every_reserved_path(self):
        class Protocol:
            GUARD = "generated"
            INIT = "before"
            EDIT = "after"

        reserved = [Protocol.GUARD, "nested/overlay"]
        workspace = self.root / "work"
        workspace.mkdir()

        def native(**kwargs):
            saved = kwargs["root"] / "overlays"
            (saved / "nested").mkdir(parents=True)
            (saved / Protocol.GUARD).write_text("header\n" + observed + "\n")
            if not missing:
                (saved / "nested/overlay").mkdir()
            if residue:
                (workspace / "nested").mkdir(exist_ok=True)
                (workspace / "nested/overlay").symlink_to("absent")
            return dict(status="completed", evidence={"overlay_changes": []})

        bound = runner.bind_client(native, lambda *_: reserved, Protocol)
        for index, (observed, missing, residue, guard, clean) in enumerate([
            ("after", False, False, False, True),
            ("before", False, False, True, True),
            ("unknown", False, False, None, True),
            ("after", True, False, False, False),
            ("after", False, True, False, False),
        ]):
            result = bound(workspace=workspace, root=self.root / str(index),
                           provider="claude", arm="minsky")
            self.assertIs(result["evidence"]["guard"], guard)
            self.assertIs(result["evidence"]["clean"], clean)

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

    def test_dev_command_drift_and_mismatched_grades_break_the_pair(self):
        for change in ("command", "counts"):
            seen = []

            @contextmanager
            def different(**kwargs):
                with self.open_case(**kwargs) as case:
                    if seen:
                        if change == "command":
                            (case.workspace / "dev").write_text("changed")
                        else:
                            case.grade = lambda: dict(Case(None).grade(), required=3)
                    seen.append(case)
                    yield case

            report = self.run_probes(opener=different)
            self.assertFalse(report["verified"])
            self.assertEqual(len(report["attempts"]), 2)
            self.assertEqual(report["attempts"][-1]["failure"],
                             "unmatched-inputs" if change == "command" else "unmatched-grade")

    def test_failed_attempt_cannot_be_counted_as_zero_spend_or_as_a_solve(self):
        self.mutate = lambda r: r.update(status="invalid", reason="DO-NOT-LOG")
        report = self.run_probes()
        self.assertEqual(len(report["attempts"]), 1)
        attempt = report["attempts"][0]
        self.assertEqual(attempt["cost_status"], "unavailable")
        self.assertIsNone(attempt["failed_attempt_cost_usd"])
        self.assertEqual(attempt["failure"], "client-status")
        self.assertNotIn("DO-NOT-LOG", str(report))

    def test_refuse_workspace_outside_case_and_never_call_client(self):
        @contextmanager
        def unsafe(**kwargs):
            yield Case(self.root)

        report = self.run_probes(opener=unsafe)
        self.assertFalse(report["verified"])
        self.assertEqual(self.calls, [])
        self.assertEqual(report["attempts"][0]["failure"], "workspace")

    def test_no_probe_on_capacity_failure_and_next_run_starts_fresh(self):
        @contextmanager
        def unavailable(family):
            raise BlockingIOError("DO-NOT-LOG")
            yield

        blocked = runner.verify(self.root, SELECTED, MODELS, "high",
                                {key: self.open_case for key in CASES}, self.client,
                                unavailable, lambda: {"fingerprint": "v1"})
        self.assertFalse(blocked["verified"])
        self.assertEqual(blocked["attempts"][0]["stage"], "admission")
        self.assertEqual(len(blocked["missing"]), 8)
        self.assertEqual(self.calls, [])
        self.assertTrue(self.run_probes()["verified"])

    def test_incomplete_recovery_or_contaminated_stock_rejected(self):
        def break_repair(result):
            hooks = result["evidence"]["hooks"]
            if len(hooks) > 2:
                hooks.pop()

        def contaminate(result):
            ev = result["evidence"]
            if ev["arm"] == "stock":
                ev["calls"] = ["rules_list"]

        for self.mutate in (break_repair, contaminate):
            self.assertFalse(self.run_probes()["verified"])

    def test_no_wrong_baseline_or_missing_observed_effort_passes_as_verified(self):
        self.mutate = lambda r: r["evidence"].update(effort=None)
        report = self.run_probes()
        self.assertFalse(report["verified"])
        self.assertEqual(report["attempts"][0]["failure"], "effort")

        self.mutate = lambda r: None
        report = runner.verify(self.root, SELECTED, MODELS, "high",
                               {key: self.open_case for key in CASES}, self.client, self.admission,
                               lambda: {"fingerprint": "v1"}, controls={k: (0, 2) for k in CASES})
        self.assertFalse(report["verified"])
        self.assertEqual(report["attempts"][0]["failure"], "baseline")

    def test_require_independent_public_execution_and_restored_tree(self):
        for change in ({"dev_checks": 0}, {"dev_checks": True}, {"changes": 1}, {"reward": 1}):
            grade = Case(None).grade()
            grade["evidence"].update(change)
            with self.assertRaises(ValueError):
                runner.grade_checks(grade, "featurebench")

        case = Case(None)
        case.prompt = "TypeScript"
        for change in ({"changes": {"path": None}}, {"types": []}, {"types": [{"exit": 1}]}):
            grade = case.grade()
            grade["evidence"].update(change)
            with self.assertRaises(ValueError):
                runner.grade_checks(grade, "minsky")

    def test_invalid_client_preserves_sanitized_cleanup_evidence_without_grading(self):
        def unconsumed(result):
            result.update(status="invalid", reason="DO-NOT-LOG")
            result["evidence"].update(ledger_clear=False, overlay_changes=["DO-NOT-LOG"])

        self.mutate = unconsumed
        report = self.run_probes()
        attempt = report["attempts"][0]
        self.assertFalse(report["verified"])
        self.assertNotIn("grade", attempt)
        self.assertNotIn("DO-NOT-LOG", str(report))
        self.assertEqual(attempt["client_status"], "invalid")
        self.assertEqual(attempt["cleanup_evidence"],
                         dict(ledger_clear=False, database_removed=True, overlay_conflicts=1))

    def test_require_treatment_repair_and_ledger_clearance(self):
        for field in ("ts_repaired", "ledger_clear"):
            def omit(result):
                ev = result["evidence"]
                if ev["ts_repaired"]:
                    ev.pop(field)
            self.mutate = omit
            self.assertFalse(self.run_probes()["verified"])

    def test_retain_only_safe_cleanup_and_dev_evidence_for_each_attempt(self):
        report = self.run_probes()
        for row in report["attempts"]:
            self.assertTrue(row["cleanup"])
            self.assertEqual(row["grade"]["changes"], 0)
            if row["family"] == "featurebench":
                self.assertEqual(row["grade"]["dev_checks"], 1)
            if row["arm"] == "minsky":
                self.assertTrue(row["checks"]["database_removed"])
                self.assertTrue(row["checks"]["wrong_id_denied"])


class Locks(unittest.TestCase):
    def test_queue_releases_first_lock_before_waiting_and_releases_both_on_error(self):
        held, waits = [], []

        @contextmanager
        def acquire(name):
            if held and not waits:
                raise BlockingIOError
            held.append(name)
            try:
                yield
            finally:
                self.assertEqual(held.pop(), name)

        def pause(delay):
            self.assertEqual(held, [])
            waits.append(delay)

        with self.assertRaisesRegex(RuntimeError, "trial"):
            with runner.study_locks(acquire, pause, lambda: 0):
                self.assertEqual(held, ["architecture-probes.lock", "hard51-tools.lock"])
                raise RuntimeError("trial")
        self.assertEqual(len(waits), 1)
        self.assertEqual(held, [])

    def test_lock_timeout_never_runs_trial(self):
        def busy(name):
            raise BlockingIOError

        clock = iter([0, 3600])
        with self.assertRaises(TimeoutError):
            with runner.study_locks(busy, self.fail, lambda: next(clock)):
                self.fail("unexpected admission")
