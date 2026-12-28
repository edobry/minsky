"""Exercise the historical verdict with real, sandboxed Bun attempts."""
import shutil
import subprocess
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

if __package__:
    from . import paired_minsky as adapter
    from . import test_paired_minsky as fixtures
else:
    import paired_minsky as adapter
    import test_paired_minsky as fixtures


class HistoricalAttemptTests(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        (self.root / "work/src").mkdir(parents=True)
        (self.root / "work/src/a.ts").write_text("synthetic request", encoding="utf-8")
        (self.root / "manifest.json").write_text("{}", encoding="utf-8")
        self.held = self.root / "held.test.ts"

    def make_case(self, setup=None, flags=(), configured=True, dom=None, original=None):
        self.case = fixtures.SubmissionTests.fake_case(
            self, runner=adapter.run_checked, held=self.held, setup=setup, suite_flags=flags, configured=configured,
            original=original or 'export const attempt = () => {};', dom=dom,
        )

        installed = shutil.which("bun")
        self.assertIsNotNone(installed, "expected an installed Bun on the fixture PATH")
        cache = self.case.study.cache
        bun = cache / "bin/bun"
        bun.parent.mkdir()
        shutil.copyfile(installed, bun)
        bun.chmod(0o700)
        version = subprocess.run(
            [bun, "--version"],
            cwd=self.root,
            env=adapter.environment(self.root, cache),
            check=True,
            capture_output=True,
            text=True,
            timeout=10,
        ).stdout.strip()
        self.assertRegex(version, r"^\d+\.\d+\.\d+$")
        self.case.study.meta["bun"] = version
        self.case.study.meta["deps"]["sha256"] = adapter.fingerprint(cache)

    def assert_grade(self, source, outcome, *, passed=None, setup=None, flags=(), configured=True,
                     dom=None, original=None):
        self.make_case(setup, flags, configured, dom, original)
        self.held.write_text(
            """import { expect, test } from "bun:test";
import { attempt } from "./a";
test("first", () => expect(1).toBe(1));
test("second", attempt, 25);
""",
            encoding="utf-8",
        )
        submission = self.case.workspace / "src/a.ts"
        if source is None:
            submission.unlink()
        else:
            submission.write_text(source, encoding="utf-8")
        result = self.case.grade()
        if outcome != "invalid":
            self.assertIn("exit", result["evidence"], result)
            self.assertIn("log_sha256", result["evidence"], result)
        self.assertEqual(result["required"], 2, result)
        self.assertEqual(result["outcome"], outcome, result)
        if passed is not None:
            self.assertEqual(result["passed"], passed, result)

    def test_exact_pass_is_solved(self):
        self.assert_grade(
            'import { expect } from "bun:test"; export const attempt = () => expect(2).toBe(2);',
            "solved", passed=2,
        )

    def test_assertion_miss_is_unsolved(self):
        self.assert_grade(
            'import { expect } from "bun:test"; export const attempt = () => expect(2).toBe(3);',
            "unsolved", passed=1,
        )

    def test_throw_is_unsolved(self):
        self.assert_grade('export const attempt = () => { throw Error("synthetic throw"); };',
                          "unsolved")

    def test_per_test_timeout_is_unsolved(self):
        self.assert_grade("export const attempt = async () => { await Bun.sleep(100); };",
                          "unsolved")

    def test_process_exit_zero_is_unsolved(self):
        self.assert_grade("export const attempt = () => process.exit(0);", "unsolved")

    def test_fabricated_setup_text_is_unsolved(self):
        self.assert_grade(
            'export const attempt = () => { throw Error("Cannot find module synthetic"); };',
            "unsolved",
        )

    def test_fabricated_success_text_is_unsolved(self):
        self.assert_grade(
            """import { expect } from "bun:test";
export const attempt = () => {
    console.log("(pass) second");
    expect(2).toBe(3);
};
""",
            "unsolved",
        )

    def test_full_summary_followed_by_exit_cannot_manufacture_a_solve(self):
        self.assert_grade(
            r"""export const attempt = () => {
    console.error("(pass) second\n 2 pass\n 0 fail\n 2 expect() calls\nRan 2 tests across 1 file.");
    process.exit(0);
};
""",
            "unsolved", passed=0,
        )

    def test_exit_while_importing_the_attempt_is_unsolved(self):
        self.assert_grade("process.exit(0); export const attempt = () => {};", "unsolved", passed=0)

    def test_malformed_text_cannot_drop_attempt_or_receive_credit(self):
        self.assert_grade(
            'import { writeSync } from "node:fs"; import { expect } from "bun:test"; '
            'export const attempt = () => { writeSync(1, new Uint8Array([255])); expect(2).toBe(2); };',
            "unsolved", passed=0,
        )

    def test_required_dom_setup_fails_before_start(self):
        self.assert_grade("export const attempt = () => {};", "invalid",
                          setup='throw Error("unavailable fixture");', flags=adapter.DOM)

    def test_explicit_later_preload_fails_before_start(self):
        self.assert_grade("export const attempt = () => {};", "invalid", configured=False,
                          setup='throw Error("unavailable fixture");', flags=adapter.DOM)

    def test_required_default_setup_fails_before_start(self):
        self.assert_grade("export const attempt = () => {};", "invalid",
                          setup='throw Error("unavailable fixture");')

    def test_default_setup_must_run(self):
        self.assert_grade(
            'import { expect } from "bun:test"; export const attempt = () => expect(globalThis.ok).toBe(1);',
            "solved", setup="globalThis.ok = 1;",
        )

    def test_configured_setup_then_explicit_dom_preserve_bun_order(self):
        # Bun loads bunfig first and deduplicates its repeated CLI setup.
        self.assert_grade(
            'import { expect } from "bun:test"; export const attempt = () => expect(globalThis.order).toBe("SD");',
            "solved", setup='globalThis.order = (globalThis.order ?? "") + "S";', flags=adapter.DOM,
        )

    def test_ordered_dom_and_main_setup_must_both_run(self):
        self.assert_grade(
            'import { expect } from "bun:test"; export const attempt = () => expect(globalThis.order).toBe("DS");',
            "solved", setup='globalThis.order = (globalThis.order ?? "") + "S";', flags=adapter.DOM,
            configured=False,
        )

    def test_early_candidate_exit_after_required_setup_counts(self):
        self.assert_grade("process.exit(0); export const attempt = () => {};", "unsolved", passed=0,
                          setup="if (globalThis.order !== 'D') throw Error('missing dom');", flags=adapter.DOM,
                          configured=False)

    def test_clean_candidate_imported_from_setup_can_still_solve(self):
        self.assert_grade(
            'import { expect } from "bun:test"; export const attempt = () => expect(2).toBe(2);',
            "solved", setup='import "../src/a";', flags=adapter.DOM,
        )

    def test_candidate_imported_from_setup_can_fail_before_test_loading(self):
        self.assert_grade("throw Error('bad import'); export const attempt = () => {};", "unsolved",
                          passed=0, setup='import "../src/a";', flags=adapter.DOM)

    def test_unreadable_output_from_a_submission_reached_by_setup_counts(self):
        self.assert_grade(
            'import { writeSync } from "node:fs"; writeSync(2, new Uint8Array([255])); '
            'process.exit(0); export const attempt = () => {};',
            "unsolved", passed=0, setup='import "../src/a";', flags=adapter.DOM,
        )

    def test_removed_dependency_imported_by_setup_is_a_miss(self):
        self.assert_grade(None, "unsolved", passed=0, setup='import "../src/a";', flags=adapter.DOM)

    def test_later_independent_preload_failure_invalidates_changed_import(self):
        self.assert_grade('export const attempt = () => 3;', "invalid",
                          setup='import "../src/a";', flags=adapter.DOM,
                          dom='throw Error("unavailable dom fixture");')

    def test_removed_unrelated_source_cannot_hide_a_setup_failure(self):
        self.assert_grade(None, "invalid", setup='throw Error("broken setup");', flags=adapter.DOM)

    def test_submission_can_repair_a_broken_preload_dependency(self):
        self.assert_grade(
            'import { expect } from "bun:test"; export const attempt = () => expect(1).toBe(1);',
            "solved", passed=2, original='throw Error("broken original"); export const attempt = () => {};',
            setup='import "../src/a";', flags=adapter.DOM,
        )

    def test_repairing_setup_then_failing_held_tests_is_a_miss(self):
        self.assert_grade(
            'import { expect } from "bun:test"; export const attempt = () => expect(1).toBe(2);',
            "unsolved", passed=1, original='throw Error("broken original"); export const attempt = () => {};',
            setup='import "../src/a";', flags=adapter.DOM,
        )

    def test_genuine_setup_fault_is_invalid(self):
        self.make_case()
        self.case.study.meta["bun"] = "0.0.0"
        result = self.case.grade()
        self.assertEqual(result["outcome"], "invalid", result)
        self.assertIn("sandbox or runtime check failed (0)", result["reason"], result)
