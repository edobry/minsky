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
        self.case = fixtures.SubmissionTests.fake_case(self, runner=adapter.run_checked)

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

        original_input = self.case.study.input

        def fixture_input(name):
            if name == "grade/src/check.held.test.ts":
                return self.held
            return original_input(name)

        self.case.study.input = fixture_input

    def assert_grade(self, source, outcome, *, passed=None):
        self.held.write_text(
            """import { expect, test } from "bun:test";
import { attempt } from "./a";
test("first", () => expect(1).toBe(1));
test("second", attempt, 25);
""",
            encoding="utf-8",
        )
        (self.case.workspace / "src/a.ts").write_text(source, encoding="utf-8")
        result = self.case.grade()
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

    def test_genuine_setup_fault_is_invalid(self):
        self.case.study.meta["bun"] = "0.0.0"
        result = self.case.grade()
        self.assertEqual(result["outcome"], "invalid", result)
        self.assertIn("sandbox or runtime check failed (0)", result["reason"], result)
