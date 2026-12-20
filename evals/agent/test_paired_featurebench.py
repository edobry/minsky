"""Hermetic controls for the opt-in adapter. Real controls use paired_featurebench_probe."""
import json
import unittest
from types import SimpleNamespace

from . import paired_featurebench as fb


BASE = {"lib/a.py": (False, b"old"), "tests/test_ok.py": (False, b"pass")}
HIDDEN = "tests/test_private.py"
F2P = "=== Running FAIL_TO_PASS tests ===\n"
P2P = "=== Running PASS_TO_PASS tests ===\n"
PASS = "PASSED t.py::test_one\n=== 1 passed in 0.2s ===\n"
FAIL = "FAILED t.py::test_one - short\n=== 1 failed in 0.1s ===\n"
EXPECTED = [{"counts": {"passed": 1}, "passed": ["t.py::test_one"]}] * 2


class Transfer(unittest.TestCase):
    def test_tracks_deletion_binary_creation_and_mode(self):
        new = {"lib/b.py": (True, b"\x00\n"), "tests/test_ok.py": BASE["tests/test_ok.py"]}
        patch = fb.delta(BASE, new, [HIDDEN])
        self.assertEqual(patch, {"lib/a.py": None, "lib/b.py": (True, b"\x00\n")})
        self.assertEqual(fb.delta(BASE, BASE, [HIDDEN]), {})
        self.assertEqual(fb.delta(BASE, {**BASE, "lib/a.py": (True, b"old")}, [HIDDEN]),
                         {"lib/a.py": (True, b"old")})

    def test_rejects_hidden_test_and_harness_injection(self):
        for path in [HIDDEN, HIDDEN.upper(), ".git/config", "../outside", "/file", ".bench/key",
                     "tests/test_ok.py", "conftest.py", "lib/.git/hooks/pre-commit", ".mcp.json"]:
            with self.subTest(path=path), self.assertRaises(ValueError):
                fb.delta(BASE, {**BASE, path: (False, b"replace")}, [HIDDEN])

    def test_public_requests_cannot_select_private_inputs_or_options(self):
        self.assertEqual(fb.targets(["tests/test_ok.py"], BASE), ["tests/test_ok.py"])
        for args in ([HIDDEN], ["-c", "/tmp/evil"], ["../lib/a.py"], ["lib/a.py"],
                     ["/testbed/tests/test_ok.py"], ["tests/test_ok.py;id"], [1], "pytest"):
            with self.subTest(args=args), self.assertRaises(ValueError):
                fb.targets(args, BASE)

    def test_public_smoke_has_no_private_grading_inputs(self):
        calls = []

        def observe(artifact, files, script, timeout):
            calls.append((files, script))
            return "pytest available\nPUBLIC_EXIT=0\n"

        artifact = SimpleNamespace(dirs=[], inputs={"test.sh": b"private"})
        rc, log = fb.runtime.public_check(artifact, BASE, [], execute=observe)
        self.assertEqual((rc, log), (0, "pytest available"))
        files, script = calls[0]
        self.assertEqual(set(files), {"tree.json", "blob-0", "blob-1"})
        self.assertNotIn("private", script)
        self.assertNotIn(HIDDEN, files["tree.json"].decode())

    def test_public_test_and_mode_transfer_index(self):
        patch = {"lib/a.py": None, "lib/new.py": (True, b"new")}
        files = fb.runtime.transfer(BASE, patch)
        base, edits, dirs, public = json.loads(files["tree.json"])
        self.assertEqual(set(base), set(BASE))
        self.assertFalse(public)
        self.assertEqual(dirs, [])
        self.assertIsNone(edits["lib/a.py"])
        index, (executable, digest) = edits["lib/new.py"]
        self.assertTrue(executable)
        self.assertEqual(files[f"blob-{index}"], b"new")
        self.assertEqual(digest, "11507a0e2f5e69d5dfa40a62a1bd7b6ee57e6bcd85c67c9b8431b36fff21c437")

    def test_rejects_wrong_image_and_extra_volume(self):
        image = {"Id": "digest", "Architecture": "amd64", "Os": "linux",
                 "RootFS": {"Layers": ["a", "b"]}, "Config": {}}
        load = {"image": "digest", "diff_ids": ["a", "b"]}
        fb.check_image(image, load)
        for change in [{"Architecture": "arm64"}, {"Id": "other"}, {"RootFS": {"Layers": ["b"]}},
                       {"Config": {"Volumes": {"/testbed": {}}}}]:
            with self.assertRaises(ValueError):
                fb.check_image({**image, **change}, load)


class Grading(unittest.TestCase):
    def grade(self, output, reward=0, changed=True):
        result = fb.verdict(output, reward, changed, EXPECTED)
        json.dumps(result)
        return result

    def test_guard_and_failure_are_not_solves(self):
        self.assertEqual(self.grade("no_agent_code_change", changed=False)["outcome"], "unsolved")
        for log in (F2P + FAIL, F2P + PASS + P2P + FAIL):
            self.assertEqual(self.grade(log)["outcome"], "unsolved")

    def test_pretty_splits_progress_on_failure(self):
        expected = {"pretty_progress": [["t.py", ".."]], "counts": {"passed": 2}}
        log = "t.py F [ 50%]\nt.py . [100%]\nResults (0.1s):\n  1 failed\n  1 passed\n"
        result = fb.verdict(F2P + log, 0, True, [expected, EXPECTED[1]])
        self.assertEqual((result["outcome"], result["passed"]), ("unsolved", 1))

    def test_both_phases_required(self):
        result = self.grade(F2P + PASS + P2P + PASS, 1)
        self.assertEqual((result["outcome"], result["passed"], result["required"]),
                         ("solved", 2, 2))

    def test_crashes_missing_or_forged_results_are_invalid(self):
        for log, reward in [("no_agent_code_change", 0), ("", 0), (F2P + PASS, 1),
                            (F2P + "1 error in 0.2s", 0), (F2P + FAIL, 1),
                            (F2P + PASS + P2P + PASS, 0), (F2P + PASS + P2P + PASS, 2),
                            (F2P + PASS.replace("one", "other") + P2P + PASS, 1),
                            (F2P + FAIL + "INTERNALERROR\n", 0)]:
            with self.subTest(log=log):
                self.assertEqual(self.grade(log, reward)["outcome"], "invalid")

    def test_setup_output_cannot_substitute_for_grader(self):
        def execute(_artifact, _files, _script, _timeout):
            return F2P + PASS + P2P + PASS + "\nOFFICIAL_REWARD=1\n"

        artifact = SimpleNamespace(
            base=BASE, inputs={}, steps=[], task={"commit": "commit"},
            run={"tests": [HIDDEN], "load": {"image": "digest"},
                 "results": {"exact": {"phases": dict(zip(("f2p", "p2p"), EXPECTED))}}},
        )
        with self.assertRaises(ValueError):
            fb.runtime.grade(artifact, {"lib/a.py": None}, execute=execute)

    def test_reward_needs_independent_phase_exits(self):
        def execute(_artifact, _files, _script, _timeout):
            return ("=== OFFICIAL OUTPUT ===\n" + F2P + PASS + P2P + PASS
                    + "\nOFFICIAL_REWARD=1\n")

        artifact = SimpleNamespace(
            base=BASE, inputs={}, steps=[], task={"commit": "commit"},
            run={"tests": [HIDDEN], "load": {"image": "digest"},
                 "results": {"exact": {"phases": dict(zip(("f2p", "p2p"), EXPECTED))}}},
        )
        with self.assertRaises(ValueError):
            fb.runtime.grade(artifact, {"lib/a.py": None}, execute=execute)

    def test_malformed_manifest_never_starts_docker(self):
        with self.assertRaises(ValueError):
            fb.catalog(b"{}", b"")
