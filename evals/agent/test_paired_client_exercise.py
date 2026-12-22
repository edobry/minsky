"""The comparison of the two arms of one client. Run from evals/ with the other package tests."""
import copy
import unittest

from agent import paired_client_exercise as ex


def result(arm, tools=()):
    evidence = dict(prompt_sha256="p", client_tools=sorted(["Bash", "Read", *tools]), tests={"tests fixed": ["44 passed"]},
                    handed_over={"README.md": ["a", False], "p/_paired_generated.py": [arm, False]}, request_uids=[10001, 10001],
                    hooks=[] if arm == "stock" else [dict(event="Stop")])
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
        self.assertEqual(change(1, lambda r, e: e["handed_over"].update({"README.md": ["b", False]})), ["change"])
        self.assertEqual(change(1, lambda r, e: e.update(request_uids=[10001, 20001])), ["worker"])
        self.assertEqual(change(1, lambda r, e: r["record"].update(workerImageDigest="v")), ["record"])


if __name__ == "__main__":
    unittest.main()
