"""The service's file rules, with the Minsky process replaced by a stand-in that answers from the tree."""
import json
import os
import tempfile
import unittest
from pathlib import Path

from paired_client_boundary import Invalid
from paired_client_service import Service

SID = "local"


class FileService(Service):
    """Reads and edits like the real one: it opens the path it was given and follows links."""

    def __init__(self, w, before_answer=lambda: None, **kw):
        super().__init__(None, w, SID, "synthetic", dict(calls=[]), **kw)
        self.before_answer = before_answer

    def rpc(self, method, params):
        args = params["arguments"]
        self.before_answer()
        target = self.workspace / args["path"]
        data = dict(success=True, session=SID)
        if "replace" in args:
            target.write_bytes(target.read_bytes().replace(args["search"].encode(), args["replace"].encode()))
            data.update(edited=True, replaced=True)
        else:
            data["content"] = target.read_bytes().decode()
        return dict(result=dict(content=[dict(text=json.dumps(data))]))

    def call(self, path, **edit):
        name = "session_search_replace" if edit else "session_read_file"
        reply = self.forward(dict(id=1, method="tools/call", params=dict(
            name=name, arguments=dict(sessionId=SID, path=path, **edit))))
        return json.loads(reply["result"]["content"][0]["text"])


class FileRules(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.base = Path(d.name).resolve()
        self.w = self.base / "work"
        self.w.mkdir()

    def test_windows_line_endings_are_read_as_they_are(self):
        (self.w / "make.bat").write_bytes(b"@echo off\r\nrem x\r\n")
        self.assertEqual(FileService(self.w).call("make.bat")["content"], "@echo off\r\nrem x\r\n")

    def test_a_file_swapped_for_a_link_during_the_read_gives_nothing_away(self):
        """The path check passes on a plain file. The worker then swaps in a link before the service opens it."""
        secret = self.base / "config.yaml"
        secret.write_text("password: outside the tree\n")
        (self.w / "notes.txt").write_text("plain\n")

        def swap():
            (self.w / "link").symlink_to(secret)
            os.replace(self.w / "link", self.w / "notes.txt")
        with self.assertRaisesRegex(Invalid, "left the tree"):
            FileService(self.w, swap).call("notes.txt")

    def test_a_linked_parent_folder_is_refused_too(self):
        outside = self.base / "outside"
        outside.mkdir()
        for d in (outside, self.w / "docs"):
            d.mkdir(exist_ok=True)
            (d / "a.txt").write_text("same bytes\n")

        def swap():
            os.rename(self.w / "docs", self.w / "old")
            (self.w / "docs").symlink_to(outside)
        with self.assertRaisesRegex(Invalid, "left the tree"):
            FileService(self.w, swap).call("docs/a.txt")

    def test_protected_files_are_never_edited_and_can_be_read(self):
        (self.w / ".codex").mkdir()
        (self.w / ".codex/hooks.json").write_text("{}\n")
        (self.w / "AGENTS.md").write_text("rules\n")
        svc = FileService(self.w, protected={".codex", "AGENTS.md"})
        for path in (".codex/hooks.json", "AGENTS.md"):
            with self.assertRaisesRegex(Invalid, "protected path"):
                svc.call(path, search="r", replace="x")
        self.assertEqual((self.w / "AGENTS.md").read_text(), "rules\n")
        self.assertEqual(svc.call("AGENTS.md")["content"], "rules\n")

    def test_ordinary_edits_still_work(self):
        (self.w / "a.py").write_text("one\n")
        self.assertTrue(FileService(self.w, protected={".codex"}).call("a.py", search="one", replace="two")["edited"])
        self.assertEqual((self.w / "a.py").read_text(), "two\n")


if __name__ == "__main__":
    unittest.main()
