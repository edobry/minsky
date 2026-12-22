"""The comparison of the two arms of one client. Run from evals/ with the other package tests."""
import copy
import tempfile
import unittest
from pathlib import Path

from agent import paired_client_exercise as ex


def result(arm, tools=()):
    evidence = dict(prompt_sha256="p", client_tools=sorted(["Bash", "Read", *tools]), tests={"tests fixed": ["44 passed"]},
                    handed_over={"README.md": ["a", False], "p/_paired_generated.py": [arm, False]}, request_uids=[10001, 10001],
                    hooks=[] if arm == "stock" else [dict(event="Stop")], limits=dict(agent=1100))
    return dict(record=dict(workerImageDigest="w"), received=[dict(handoff=dict(patchSha256="x"))],
                outcome=dict(status="completed", activation=dict(evidence=evidence)))


class Arms(unittest.TestCase):
    def setUp(self):
        self.stock, self.minsky = result("stock"), result("minsky", ["mcp__minsky__rules_list"])

    def test_a_fair_pair_differs_in_nothing(self):
        self.assertEqual(ex.differences(self.stock, self.minsky), [])

    def test_each_unfair_difference_is_named(self):
        def change(which, edit):
            pair = [copy.deepcopy(self.stock), copy.deepcopy(self.minsky)]
            edit(pair[which], pair[which]["outcome"]["activation"]["evidence"])
            return ex.differences(*pair)
        self.assertEqual(change(1, lambda r, e: e["client_tools"].append("WebFetch")), ["tools"])
        self.assertEqual(change(1, lambda r, e: e["client_tools"].remove("Bash")), ["tools"])
        self.assertEqual(change(0, lambda r, e: e["client_tools"].append("mcp__minsky__rules_get")), ["stock", "tools"])
        self.assertEqual(change(0, lambda r, e: e["hooks"].append(1)), ["stock"])
        self.assertEqual(change(1, lambda r, e: e.update(prompt_sha256="q")), ["prompt"])
        self.assertEqual(change(1, lambda r, e: e.update(tests={})), ["tests"])
        self.assertEqual(change(1, lambda r, e: e.update(limits=dict(agent=360))), ["time"])
        self.assertEqual(change(1, lambda r, e: e["handed_over"].update({"README.md": ["b", False]})), ["change"])
        self.assertEqual(change(1, lambda r, e: e.update(request_uids=[10001, 20001])), ["worker"])
        self.assertEqual(change(1, lambda r, e: r["record"].update(workerImageDigest="v")), ["record"])


class OutputFolder(unittest.TestCase):
    def test_only_a_private_folder_outside_the_checkout_is_accepted(self):
        with tempfile.TemporaryDirectory() as d:
            base = Path(d).resolve()
            self.assertEqual(ex.private_folder(base / "new/out"), base / "new/out")
            self.assertEqual((base / "new/out").stat().st_mode & 0o777, 0o700)
            shared = base / "shared"
            shared.mkdir()
            shared.chmod(0o755)
            (base / "link").symlink_to(base / "new/out")
            for bad in (shared, base / "link", Path(ex.__file__).parent):
                with self.assertRaises(SystemExit, msg=str(bad)):
                    ex.private_folder(bad)

    def test_a_result_is_private_and_never_written_through_a_link(self):
        with tempfile.TemporaryDirectory() as d:
            other, result = Path(d, "other"), Path(d, "F1.json")
            other.write_text("keep")
            result.symlink_to(other)
            for text in ("one", "two"):
                ex.write_private(result, text)
                self.assertEqual((result.read_text(), result.is_symlink(), result.stat().st_mode & 0o777), (text, False, 0o600))
            self.assertEqual(other.read_text(), "keep")


if __name__ == "__main__":
    unittest.main()
