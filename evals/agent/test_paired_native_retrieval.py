"""Retain exactly the owner's single pre-retirement transfer, using only invented archives."""
from dataclasses import replace
from unittest.mock import patch
import hashlib

from agent import paired_native_attempt as attempt
from agent.test_paired_native_attempt import NativeFixture, archive, stage_archive


class RetrievalTests(NativeFixture):
    def test_staged_identity_and_actual_root_must_survive_through_export(self):
        for uid, path in (("sandbox-b", "/sandbox"), ("sandbox-a", "/testbed"), ("", "/sandbox")):
            self.select("codex", "stock")
            self.args["observe_workspace"] = lambda: attempt.Workspace(uid, path, *self.stage.observe())
            if not uid or path != "/sandbox":
                with self.assertRaises(ValueError):
                    self.run_one()
                self.assertFalse(self.calls)
            else:
                self.assertIsNone(self.run_one()["handoff"])
                self.assertIn(("revoke", self.key), self.calls)

    def test_post_retirement_bytes_alone_cannot_establish_retrieval_before_deletion(self):
        # A clean exit without the owner's earlier receipt is still insufficient.
        for forged in (False, True):
            with self.subTest(forged=forged):
                self.select("codex", "stock")
                self.exit = attempt.ClientExit(self.key, "sandbox-a", "client-a", 0)
                if forged:
                    self.capture["retrieved"] = dict(blindId=self.key, client="client-a", sandbox="sandbox-a",
                                                     retrieved_ns=25, stagingSha256=self.args["record_digest"],
                                                     archiveSha256=hashlib.sha256(self.capture["archive"]).hexdigest())
                result = self.run_one()
                self.assertEqual([call[0] for call in self.calls], ["claim", "client", "revoke", "retire", "collect"])
                self.assertIsNone(result["handoff"])
                self.assertIsNone(result["patch"])
                self.assertEqual(result["observation"]["admittedIds"], self.capture["accounting"]["admitted"])

    def test_only_retrieved_content_reaches_the_patch_builder_after_disposal(self):
        for issue in ("clean", "client_patch", "truncated", "changed", "late", "wrong_input", "no_retirement"):
            with self.subTest(issue=issue):
                self.select("codex", "stock")
                self.submission.reset_mock()
                saved = {}
                raw = self.capture.pop("archive")
                revoke = self.args["revoke"]

                def execute(key, deadline):
                    saved[key] = raw
                    if issue == "wrong_input":
                        (self.stage.root / "mt5546/public/1/workspace.tar.gz").write_bytes(b"changed")
                    return self.exit

                def remove(key):
                    if issue == "truncated":
                        saved[key] = raw[:-1]
                    elif issue == "changed":
                        saved[key] = raw[:-1] + b"x"
                    return revoke(key)

                def collect(key):
                    self.assertIn(("revoke", key), self.calls)
                    return dict(self.capture, archive=saved[key])

                self.args.update(execute=execute, collect=collect, revoke=remove)
                if issue == "client_patch":
                    self.capture["patch"] = b"provided"
                if issue == "late":
                    self.args["clock_ns"] = lambda: 100 if saved else 25
                if issue == "no_retirement":
                    self.args["retire"] = lambda key: False
                outcome = self.run_one()
                if issue == "wrong_input":
                    stage_archive(self.stage)
                self.assertEqual(outcome["patch"], b"fixture" if issue == "clean" else None)
                if issue == "clean":
                    self.submission.assert_called_once_with(
                        {"edit.py": (False, b"old"), "deleted": (False, b"gone")},
                        {"edit.py": (False, b"new"), "added": (False, b"added")})
                else:
                    self.submission.assert_not_called()

    def test_retained_transfer_must_be_the_one_finished_before_revocation(self):
        for key, value in (("blind_id", "a"*32), ("client", "other"), ("sandbox", "other"),
                           ("staging_sha256", "f"*64), ("archive_bytes", True), ("archive_bytes", 1),
                           ("archive_sha256", "0"*64), ("retrieved_ns", 24), ("retrieved_ns", 26),
                           ("retrieved_ns", 100), ("retrieved_ns", True)):
            with self.subTest(key=key, value=value):
                self.select("claude", "stock")
                self.exit = replace(self.exit, retrieval=replace(self.exit.retrieval, **{key: value}))
                result = self.run_one()
                self.assertIsNone(result["handoff"])
                self.assertTrue(result["cutoff"]["revoked"])
                self.submission.assert_not_called()

    def test_trusted_side_rejects_unreadable_workspace_without_losing_teardown(self):
        for raw in (b"broken", archive(("link", None)), archive(("../escape", b"data")),
                    archive(("a", b"1"), ("./a", b"2")), archive(("a", b"1"), ("a/file", b"2")),
                    archive((".git/config", b"bad")), archive(("a", b"1"), compressed=True),
                    archive(("a", b"1")) + archive(("b", b"2"))):
            self.select("codex", "minsky")
            self.capture["archive"] = raw
            self.exit = replace(self.exit, retrieval=replace(self.exit.retrieval,
                                archive_bytes=len(raw), archive_sha256=hashlib.sha256(raw).hexdigest()))
            result = self.run_one()
            self.assertIsNone(result["handoff"])
            self.assertTrue(result["cutoff"]["retired"])
            self.submission.assert_not_called()

    def test_reject_exported_client_setup_before_blind_grading(self):
        for name in ("CLAUDE.md", "AGENTS.md", ".agents/skills/instruction.md",
                     "node_modules/tool.js", ".minsky/file", ".codex/config", ".claude/config",
                     "./agents.MD", "./.Agents/skill.md", "./NODE_MODULES/lib/index.js"):
            with self.subTest(name=name):
                self.select("codex", "minsky")
                self.submission.reset_mock()
                raw = archive(("edit.py", b"new"), (name, b"not task content"))
                self.capture["archive"] = raw
                self.exit = replace(self.exit, retrieval=replace(
                    self.exit.retrieval, archive_bytes=len(raw), archive_sha256=hashlib.sha256(raw).hexdigest()))
                result = self.run_one()
                self.assertIsNone(result["patch"])
                self.assertIsNone(result["handoff"])
                self.assertTrue(result["cutoff"]["retired"])
                self.submission.assert_not_called()

    def test_allow_nested_project_files_that_share_a_setup_basename(self):
        raw = archive(("docs/AGENTS.md", b"project notes"), ("src/.agents/file", b"task content"))
        self.assertEqual(attempt._workspace_files(raw),
                         {"docs/AGENTS.md": (False, b"project notes"), "src/.agents/file": (False, b"task content")})

    def test_reserved_public_path_cannot_be_submitted_as_an_apparent_deletion(self):
        self.select("codex", "stock")
        base = archive(("edit.py", b"old"), ("AGENTS.md", b"original task file"), compressed=True)
        with patch.object(attempt.runner, "load_base_archive", return_value=base):
            outcome = self.run_one()
        self.assertIsNone(outcome["patch"])
        self.assertIsNone(outcome["handoff"])
        self.submission.assert_not_called()
