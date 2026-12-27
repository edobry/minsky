"""Behavioral checks on synthetic submissions and Bun transcripts."""
import json
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

if __package__:
    from . import paired_minsky as adapter
    from .paired_minsky_process import Observation
else:
    import paired_minsky as adapter
    from paired_minsky_process import Observation


PASS = """bun test v1.4.2 (123)

check.test.ts:
(pass) first [0.04ms]
(pass) second

 2 pass
 0 fail
 2 expect() calls
Ran 2 tests across 1 file. [30.00ms]
"""
FAIL = PASS.replace("(pass) second", "error: expect(received).toBe(expected)\n(fail) second")
FAIL = FAIL.replace("2 pass", "1 pass").replace("0 fail", "1 fail")


class GradeTests(unittest.TestCase):
    def grade(self, log, code):
        return adapter.verdict(log, code, ["first", "second"], 1)

    def test_complete_solve(self):
        result = self.grade(PASS, 0)
        self.assertEqual(result["outcome"], "solved")
        self.assertEqual(result["passed"], 2)
        self.assertEqual(result["required"], 2)
        json.dumps(result)

    def test_behavioral_failure(self):
        result = self.grade(FAIL, 1)
        self.assertEqual(result["outcome"], "unsolved")
        self.assertEqual(result["evidence"]["fails"], ["second"])
        self.assertEqual(result["passed"], 1)

    def test_invalid_is_never_a_negative(self):
        for log, code in [
            ("", 0), (PASS, -9), (FAIL, 0), (PASS, 1), (FAIL, 2),
            (PASS.replace("second", "first"), 0),
            (PASS.replace("across 1", "across 2"), 0),
            (PASS.replace("2 pass", "3 pass"), 0),
            (PASS.split("Ran")[0], 0), (PASS + PASS, 0),
            (FAIL.replace("expect(received)", "Cannot find module"), 1),
            (FAIL + "\nUnhandled rejection\n", 1),
            (FAIL + "\n 1 error\n", 1),
        ]:
            with self.subTest(log=log, code=code):
                result = self.grade(log, code)
                self.assertEqual(result["outcome"], "invalid")
                self.assertIn("reason", result)


class SubmissionTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.work = self.root / "work"
        self.fresh = self.root / "fresh"
        for tree in (self.work, self.fresh):
            (tree / "src").mkdir(parents=True)
            (tree / "src/a.ts").write_text("old")
            (tree / "src/b.ts").write_text("delete")
            (tree / "bunfig.toml").write_text("trusted")
        self.original = adapter.inventory(self.work)

    def replay(self):
        return adapter.replay(self.original, self.work, self.fresh)

    def test_replay_preserves_bytes_deletions_and_new_directories(self):
        (self.work / "src/a.ts").write_bytes(b"new\r\n")
        (self.work / "src/b.ts").unlink()
        (self.work / "src/new").mkdir()
        (self.work / "src/new/c.test.ts").write_text("test")
        changes = self.replay()
        self.assertEqual(set(changes), {"src/a.ts", "src/b.ts", "src/new/c.test.ts"})
        self.assertEqual(adapter.inventory(self.fresh), adapter.inventory(self.work))

    def test_rejects_protected_and_shadow_paths_before_replay(self):
        for name in ("dev", ".git/config", ".claude/settings.json", ".minsky/config.yaml",
                     "tests/setup.ts", "src/test-utils/fake.ts", "src/a.held.test.ts",
                     "src/node_modules/x.ts", "src/generated/help.ts", "scripts/run.ts",
                     "src/AGENTS.md", "src/a.ts.js", "src/.hidden.ts"):
            with self.subTest(name=name):
                target = self.work / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text("tamper")
                with self.assertRaises(ValueError):
                    self.replay()
                target.unlink()
        (self.work / "bunfig.toml").unlink()
        with self.assertRaises(ValueError):
            self.replay()

    def test_does_not_follow_links_or_import_private_bytes(self):
        secret = self.root / "private"
        secret.write_text("outside")
        link = self.work / "src/add.ts"
        link.symlink_to(secret)
        with self.assertRaises(ValueError):
            self.replay()
        link.unlink()
        link.hardlink_to(secret)
        with self.assertRaises(ValueError):
            self.replay()
        link.unlink()
        link.symlink_to(self.root, target_is_directory=True)
        with self.assertRaises(ValueError):
            self.replay()

    def test_cannot_overwrite_unexposed_input(self):
        (self.fresh / "src/extra.ts").write_text("private")
        (self.work / "src/extra.ts").write_text("overwrite")
        with self.assertRaises(ValueError):
            self.replay()

    def test_stock_retains_hook_source_without_activation(self):
        self.assertTrue(adapter.visible(".minsky/hooks/guard.ts"))
        for name in (".minsky/rules/rule.mdc", ".minsky/skills/x/skill.ts",
                     ".claude/hooks/guard.ts", ".codex/config.toml", "nested/AGENTS.md",
                     "CLAUDE.md", ".mcp.json", "handoff.md"):
            self.assertFalse(adapter.visible(name))

    def test_bad_inputs_leave_caller_state_intact(self):
        for root in (self.work, self.root / "empty"):
            root.mkdir(exist_ok=True)
            manifest = self.root / "manifest.json"
            manifest.write_text('{"schema":1,"cases":[]}')
            with self.assertRaises(ValueError):
                with adapter.open_case(manifest=manifest, case_id="1", root=root):
                    self.fail("unverified manifest accepted")
            self.assertEqual(adapter.inventory(self.work), self.original)
        self.assertEqual(list(root.iterdir()), [])

    def test_client_dependency_changes_invalidate_submission(self):
        modules = self.work / "node_modules"
        modules.mkdir()
        module = modules / "library"
        module.write_text("original")
        baseline = adapter.module_stamp(modules)
        module.write_text("modified")
        self.assertNotEqual(adapter.module_stamp(modules), baseline)
        module.unlink()
        module.symlink_to(self.root)
        with self.assertRaises(ValueError):
            adapter.module_stamp(modules)

    def test_hidden_directories_cannot_replace_source(self):
        for name in ("src/.claude/hook.ts", "packages/domain/src/.git/foo.ts",
                     ".minsky/hooks/node_modules/dependency.ts", "src/../secret.ts"):
            self.assertFalse(adapter.editable(name))

    def test_frozen_test_inventory_checks_assertion_failures(self):
        report = FAIL.replace("error: expect(received).toBe(expected)", "Error: crash")
        self.assertEqual(adapter.verdict(report, 1, ["first", "second"], 1)["outcome"], "invalid")

    def test_file_directory_transitions_in_both_directions(self):
        old = self.work / "src/a.ts"
        old.unlink()
        old.mkdir()
        (old / "child.ts").write_text("nested")
        self.replay()
        nested = adapter.inventory(self.work)
        self.assertEqual(adapter.inventory(self.fresh), nested)
        (old / "child.ts").unlink()
        old.rmdir()
        old.write_text("replacement")
        adapter.replay(nested, self.work, self.fresh)
        self.assertEqual(adapter.inventory(self.fresh), adapter.inventory(self.work))

    def test_unrelated_directory_is_not_justified_by_an_allowed_edit(self):
        (self.work / "src/a.ts").write_text("valid")
        (self.work / "src/empty").mkdir()
        with self.assertRaises(ValueError):
            self.replay()

    def test_rejected_directories_are_invalid_and_recoverable(self):
        case = self.fake_case()
        for directory in (case.workspace, case.workspace / "src"):
            mode = directory.stat().st_mode
            directory.chmod(mode ^ 0o010)
            self.assert_invalid(case, "directory")
            directory.chmod(mode)
        empty = case.workspace / ".claude"
        empty.mkdir()
        self.assert_invalid(case, "directory")
        empty.rmdir()
        result = case.grade()
        self.assertEqual(result["outcome"], "solved", result)

    def observed_case(self, value):
        def run(tree, cache, home, args):
            if args[1] != "test":
                return (0, "1.4.2")
            if isinstance(value, Exception):
                raise value
            return value
        return self.fake_case(run)

    def test_timeout_after_trusted_start_is_a_miss_even_with_a_complete_log(self):
        case = self.observed_case(Observation(0, PASS, b"SBEBEA", True))
        result = case.grade()
        self.assertEqual(result["outcome"], "unsolved")
        self.assertEqual(result["passed"], 0)
        self.assertIn("timeout", result["reason"])
        self.assertTrue(result["evidence"]["timed_out"])

    def test_complete_log_cannot_stand_in_for_a_missing_runner_start(self):
        self.assert_invalid(self.observed_case(Observation(0, PASS, b"", False)), "start")

    def test_preload_observation_alone_does_not_prove_a_submission_fault(self):
        self.assert_invalid(self.observed_case(Observation(1, "setup failed", b"C", False)), "start")

    def test_loss_of_marker_evidence_is_invalid(self):
        self.assert_invalid(self.observed_case(Observation(1, FAIL, b"SB?A", False)), "marker")

    def test_trusted_evidence_collection_exception_is_invalid(self):
        self.assert_invalid(self.observed_case(OSError("synthetic read fault")), "bun: OSError")

    def test_reference_inventory_drift_is_invalid_even_on_failed_attempt(self):
        case = self.observed_case(Observation(1, "candidate threw", b"SBEBEA", False))
        case.study.names = ["first", "substitute"]
        self.assert_invalid(case, "inventory")

    def test_incomplete_lifecycle_cannot_solve_with_a_forged_complete_log(self):
        case = self.observed_case(Observation(0, PASS, b"SBEB", False))
        result = case.grade()
        self.assertEqual(result["outcome"], "unsolved")
        self.assertEqual(result["passed"], 0)
        self.assertEqual(result["required"], 2)
        self.assertIn("incomplete", result["reason"])

    def test_undecodable_transcript_keeps_byte_digest_and_can_never_solve(self):
        digest = "a" * 64
        result = self.observed_case(Observation(0, PASS, b"SBEBEA", False, digest)).grade()
        self.assertEqual(result["outcome"], "unsolved")
        self.assertEqual(result["passed"], 0)
        self.assertEqual(result["evidence"]["log_sha256"], digest)
        self.assertFalse(result["evidence"]["log_decoded"])

    def test_diagnostic_digits_cannot_turn_an_attempt_into_setup_failure(self):
        log = PASS.replace("2 expect()", "9" * 5000 + " expect()")
        case = self.observed_case(Observation(0, log, b"SBEBEA", False))
        result = case.grade()
        self.assertEqual(result["outcome"], "unsolved")
        self.assertEqual(result["passed"], 0)

    def test_attempt_marker_cannot_replace_missing_frozen_inputs(self):
        case = self.observed_case(Observation(0, PASS, b"SBEBEA", False))
        case.study.tests = []
        self.assert_invalid(case, "inventory")

    def test_noisy_grader_is_invalid_and_does_not_leak_a_reset(self):
        def noisy(*_):
            return adapter.bounded_run(
                [sys.executable, "-c", "while True: print('x'*4096)"],
                self.root, {}, limit=8192,
            )

        case = self.fake_case(noisy)
        before = set(self.root.iterdir())
        self.assert_invalid(case, "output limit")
        self.assertEqual(set(self.root.iterdir()), before)

    def assert_invalid(self, case, reason):
        result = case.grade()
        self.assertEqual(result["outcome"], "invalid", result)
        self.assertIn(reason, result["reason"])

    def test_native_compiler_is_local_and_stamped_before_client_access(self):
        case = self.fake_case()
        modules = case.workspace / "node_modules"
        link = modules / ".bin/tsgo"
        native = modules / "@typescript/native-preview-darwin-arm64/lib/tsgo"
        self.assertEqual(link.readlink(), Path("..") / native.relative_to(modules))
        self.assertEqual(link.resolve(strict=True), native)
        self.assertEqual(link.read_bytes(), b"native compiler")
        cached = case.study.cache / "node_modules"
        self.assertFalse(native.samefile(cached / native.relative_to(modules)))
        self.assertEqual((cached / ".bin/tsgo").read_bytes(), b"wrapper")
        self.assertEqual(case.grade()["outcome"], "solved")
        link.unlink()
        link.symlink_to((cached / ".bin/tsgo").readlink())
        self.assert_invalid(case, "dependency edits")

    def test_nonexecutable_native_compiler_prevents_client_access(self):
        with self.assertRaisesRegex(ValueError, "native compiler"):
            self.fake_case(executable=False)

    def fake_case(self, runner=None, *, executable=True, held=None, setup=None, suite_flags=(), configured=True,
                  original="initial", dom=None):
        class Fixture:
            projects = []
            tests = ["src/check.held.test.ts"]
            names = ["first", "second"]
            flags = list(suite_flags)
            case = {"base": "fixture"}

            def __init__(self, root):
                self.root = root
                self.cache = root / "cache"
                modules = self.cache / "node_modules"
                (modules / "@minsky").mkdir(parents=True)
                (modules / ".bin").mkdir()
                wrapper = modules / "@typescript/native-preview/bin/tsgo.js"
                wrapper.parent.mkdir(parents=True)
                wrapper.write_bytes(b"wrapper")
                (modules / ".bin/tsgo").symlink_to(Path("..") / wrapper.relative_to(modules))
                native = modules / "@typescript/native-preview-darwin-arm64/lib/tsgo"
                native.parent.mkdir(parents=True)
                native.write_bytes(b"native compiler")
                native.chmod(0o700 if executable else 0o600)
                self.meta = {"pin": "fixture", "bun": "1.4.2",
                             "deps": {"sha256": adapter.fingerprint(self.cache)}}

            def input(self, name):
                if held is not None and name == "grade/src/check.held.test.ts":
                    return held
                return self.root / "work/src/a.ts"

            def extract(self, tree):
                (tree / "src").mkdir()
                (tree / "src/a.ts").write_text(original)
                if setup is not None:
                    (tree / "tests").mkdir()
                    (tree / "tests/dom-setup.ts").write_text(
                        dom if dom is not None else 'globalThis.order = (globalThis.order ?? "") + "D";'
                    )
                    (tree / "tests/setup.ts").write_text(setup)
                    if configured:
                        (tree / "bunfig.toml").write_text('[test]\npreload = ["./tests/setup.ts"]\n')

        def complete(tree, cache, home, args):
            return (0, PASS) if args[1] == "test" else (0, "1.4.2")

        return adapter.Case(Fixture(self.root), self.root, runner=runner or complete)
