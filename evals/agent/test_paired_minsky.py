"""Behavioral checks on synthetic submissions and Bun transcripts."""
import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

if __package__:
    from . import paired_minsky as adapter
else:
    import paired_minsky as adapter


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
