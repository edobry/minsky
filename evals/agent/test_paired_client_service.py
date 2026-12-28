"""The service's file rules, with the Minsky process replaced by a stand-in that answers from the tree."""
import errno
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import paired_client_boundary as boundary
from paired_client_boundary import Invalid
from paired_client_service import Service

SID = "local"


class FileService(Service):
    """Reads and edits like the real one: it opens the path it was given and follows links."""

    def __init__(self, w, before_answer=lambda: None, **kw):
        super().__init__(None, w, SID, "synthetic", dict(calls=[]), w.parent / "private", **kw)
        self.before_answer = before_answer

    def rpc(self, method, params):
        args = params["arguments"]
        self.before_answer()
        target = self.private / args["path"]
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
        """The path check passes on a plain file. The worker then swaps in a link before the service answers."""
        secret = self.base / "config.yaml"
        secret.write_text("password: outside the tree\n")
        (self.w / "notes.txt").write_text("plain\n")

        def swap():
            (self.w / "link").symlink_to(secret)
            os.replace(self.w / "link", self.w / "notes.txt")
        self.assertEqual(FileService(self.w, swap).call("notes.txt")["content"], "plain\n")
        with self.assertRaisesRegex(Invalid, "unsafe tool path"):
            FileService(self.w).call("notes.txt")

    def test_a_parent_folder_swapped_for_a_link_changes_nothing_outside(self):
        outside = self.base / "outside"
        outside.mkdir()
        for d in (outside, self.w / "docs"):
            d.mkdir(exist_ok=True)
            (d / "a.txt").write_text("same bytes\n")

        def swap():
            os.rename(self.w / "docs", self.w / "old")
            (self.w / "docs").symlink_to(outside)
        with self.assertRaisesRegex(Invalid, "left the tree"):
            FileService(self.w, swap).call("docs/a.txt", search="same", replace="evil")
        self.assertEqual((outside / "a.txt").read_text(), "same bytes\n")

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
        (self.w / "pkg").mkdir()
        (self.w / "pkg/run.py").write_bytes(b"one\r\n")
        (self.w / "pkg/run.py").chmod(0o775)
        before = (self.w / "pkg/run.py").stat()
        svc = FileService(self.w, protected={".codex"})
        self.assertTrue(svc.call("pkg/run.py", search="one", replace="two")["edited"])
        self.assertEqual((self.w / "pkg/run.py").read_bytes(), b"two\r\n")
        after = (self.w / "pkg/run.py").stat()
        self.assertEqual((after.st_ino, after.st_mode, after.st_uid), (before.st_ino, before.st_mode, before.st_uid))
        self.assertEqual(svc.call("pkg/run.py")["content"], "two\r\n")
        self.assertEqual([p for p in svc.private.rglob("*") if p.is_file()], [], "a copy was left")

    def test_a_file_swapped_for_a_link_during_an_edit_changes_nothing_outside(self):
        outside = self.base / "config.yaml"
        for p in (outside, self.w / "notes.txt"):
            p.write_text("safe\n")

        def swap():
            (self.w / "link").symlink_to(outside)
            os.replace(self.w / "link", self.w / "notes.txt")
        with self.assertRaisesRegex(Invalid, "left the tree"):
            FileService(self.w, swap).call("notes.txt", search="safe", replace="evil")
        self.assertEqual(outside.read_text(), "safe\n")

    def test_a_failed_write_leaves_the_old_content(self):
        for after in (b"longer than before\n", b"x"):
            (self.w / "a.py").write_bytes(b"one\ntwo\n")
            real, calls = os.write, []

            def full_disk(fd, data):
                calls.append(1)
                if len(calls) == 2:
                    raise OSError(errno.ENOSPC, "no space")
                return real(fd, data[:1] if len(calls) == 1 else data)
            with mock.patch.object(boundary.os, "write", full_disk), self.assertRaises(OSError):
                boundary.replace_beneath(self.w, "a.py", b"one\ntwo\n", after if len(after) > 1 else b"xy")
            self.assertEqual((self.w / "a.py").read_bytes(), b"one\ntwo\n")

    def test_an_edit_never_overwrites_what_the_client_wrote_meanwhile(self):
        (self.w / "a.py").write_text("one\n")
        svc = FileService(self.w, lambda: (self.w / "a.py").write_text("one, newer\n"))
        with self.assertRaisesRegex(Invalid, "changed during the edit"):
            svc.call("a.py", search="one", replace="two")
        self.assertEqual((self.w / "a.py").read_text(), "one, newer\n")

    def test_a_second_name_for_an_outside_file_is_refused_at_the_write(self):
        outside = self.base / "outside.txt"
        outside.write_text("one\n")
        (self.w / "a.py").write_text("one\n")

        def swap():
            (self.w / "a.py").unlink()
            os.link(outside, self.w / "a.py")
        with self.assertRaisesRegex(Invalid, "unsafe tool path"):
            FileService(self.w, swap).call("a.py", search="one", replace="two")
        self.assertEqual(outside.read_text(), "one\n")
        # Also when the swap comes before the copy, after the path was checked: the opened file is what counts.
        svc = FileService(self.w)
        with self.assertRaisesRegex(Invalid, "unsafe tool path"), svc.lend("a.py"):
            self.fail("copied")
        self.assertEqual([p for p in svc.private.rglob("*") if p.is_file()], [])


if __name__ == "__main__":
    unittest.main()
