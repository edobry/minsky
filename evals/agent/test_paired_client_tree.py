"""The task tree on its way into and out of the containers."""
import io
import os
import subprocess as sp
import tarfile
import tempfile
import unittest
from pathlib import Path

import paired_client_tree as tree
from paired_client_boundary import Invalid

FILES = {"README": (b"title\n", False), "p/__init__.py": (b"", False), "p/run.sh": (b"#!/bin/sh\n", True)}


def write(w, files):
    for name, (data, executable) in files.items():
        (w / name).parent.mkdir(parents=True, exist_ok=True)
        (w / name).write_bytes(data)
        (w / name).chmod(0o755 if executable else 0o644)


class Trees(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.w = Path(d.name).resolve() / "w"
        write(self.w, FILES)
        (self.w / "dev").write_text("helper")
        (self.w / ".bench").mkdir()

    def test_the_workspace_is_read_without_the_case_adapters_helpers(self):
        (self.w / "tests/empty").mkdir(parents=True)
        self.assertEqual(tree.read(self.w), (FILES, ["tests/empty"]))

    def test_links_and_names_of_ours_are_refused(self):
        for make in (lambda p: (p / "x").symlink_to("/etc/hosts"), lambda p: (p / "d").symlink_to("/etc"),
                     lambda p: (p / ".codex").mkdir(), lambda p: (p / "node_modules").mkdir(), lambda p: (p / "AGENTS.md").touch()):
            with tempfile.TemporaryDirectory() as d:
                w = Path(d).resolve()
                write(w, FILES)
                make(w)
                with self.assertRaises(Invalid):
                    tree.read(w)

    def test_the_tree_id_is_gits_own(self):
        with tempfile.TemporaryDirectory() as d:
            write(Path(d), FILES)
            env = dict(PATH=os.environ["PATH"], GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL="/dev/null")
            for a in (["init", "-q"], ["add", "-A"]):
                sp.run(["git", *a], cwd=d, env=env, check=True)
            got = sp.run(["git", "write-tree"], cwd=d, env=env, check=True, capture_output=True, text=True).stdout.strip()
        self.assertEqual(tree.git_tree(FILES), got)

    def test_reviewed_pin_differences_are_undone_and_nothing_else(self):
        stored = {"a.bat": ("é\r\n".encode("cp1252"), False), "link": (b"../t", "symlink"), "b": (b"x", False)}
        case = dict(tree=tree.git_tree({**stored, "a.bat": ("é\n".encode(), False)}),
                    pin_differences=[dict(path="a.bat", index="lf", encoding="cp1252"), dict(path="link", index="symlink", target="../t")])
        files = {"a.bat": stored["a.bat"], "b": stored["b"]}
        tree.verify_case(files, ["link"], case)
        for bad_files, bad_empty, bad_case in ((files, [], case), ({**files, "b": (b"y", False)}, ["link"], case),
                                               (files, ["link"], dict(case, pin_differences=[]))):
            with self.assertRaises(Invalid):
                tree.verify_case(bad_files, bad_empty, bad_case)

    def test_a_worker_made_tar_brings_only_plain_files(self):
        self.assertEqual(tree.unpack(tree.pack(FILES, ["e"])), FILES)
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode="w") as t:
            link = tarfile.TarInfo("x")
            link.type, link.linkname = tarfile.SYMTYPE, "/etc/passwd"
            t.addfile(link)
        with self.assertRaisesRegex(Invalid, "link or special"):
            tree.unpack(buffer.getvalue())
        for name in ("../x", "/x"):
            with self.assertRaisesRegex(Invalid, "unsafe name"):
                tree.pack({name: (b"", False)})

    def test_a_change_covers_edits_deletions_and_modes_and_leaves_out_what_tests_make(self):
        after = {"README": (b"new\n", False), "p/run.sh": (b"#!/bin/sh\n", False), "p/__pycache__/x.pyc": (b"", False),
                 "p.egg-info/PKG": (b"", False), "report.xml": (b"", False), "p/new.py": (b"1", False)}
        self.assertEqual(tree.change(FILES, after, ["p.egg-info/PKG", "report.xml"]), {
            "README": (b"new\n", False), "p/__init__.py": None, "p/new.py": (b"1", False), "p/run.sh": (b"#!/bin/sh\n", False)})

    def test_applying_a_change_gives_the_clients_tree(self):
        after = {"README/now/a/folder": (b"x", True), "p": (b"now a file", False)}
        tree.apply(self.w, tree.change(FILES, after))
        self.assertEqual(tree.read(self.w)[0], after)
        self.assertEqual((self.w / "dev").read_text(), "helper")
        for name in ("../x", ".codex/x", "dev", ".bench/x", ".git/config"):
            with self.assertRaisesRegex(Invalid, "unsafe name"):
                tree.apply(self.w, {name: (b"", False)})


if __name__ == "__main__":
    unittest.main()
