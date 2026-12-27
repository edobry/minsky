"""Which runs of paired_exercise start, with which client images, and what a run of the controls alone may claim.

No Docker and no client: the loader, the controls and run_entry are replaced. Run from evals/ with the other package tests.
"""
import contextlib
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from agent import paired_client, paired_client_settings, paired_controller as pc, paired_exercise as ex

SETTINGS = paired_client_settings.load()
NOT_READY = [k for k, c in SETTINGS["cases"].items() if c["confirm"]]
IMAGE = dict(id="sha256:" + "a" * 64, repo="repo@sha256:" + "b" * 64, manifest="sha256:" + "b" * 64, tag="t")
TREE, PROMPT, SECONDS = "6" * 40, "fix it", SETTINGS["agentSeconds"]
GOOD = dict(join=dict(ok=True), negativeControl=None,
            wholeSubmission={"reference-with-extras": dict(ok=True), "unchanged-with-tampering": dict(ok=True)})


class Exercise(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.base = Path(d.name).resolve()
        self.out = self.base / "out"
        self.docker, self.entries, self.purged = [], [], []
        self.controls = GOOD

    def frozen(self, key, seconds=SECONDS):
        """A frozen operator folder with this one case."""
        for name, value in (("manifest.json", dict(agentSeconds=seconds, tasks=[dict(key=key, id="case", tree=TREE)])),
                            (f"offline-prep/grader/{key}.json", dict(baseArchiveSha256="c" * 64)),
                            (f"offline-prep/controller/{key}.json", dict(task=key, launch=False, baseRevision="9" * 40, publicInputs={}))):
            path = self.base / "v2" / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(value))

    def run_entry(self, entry, *, records, client_extra, **kw):
        contained = paired_client.CONTAINER.get()
        self.entries.append(dict(record=records[entry["task"]], contained=contained and contained.key, extra=client_extra,
                                 recorded=paired_client.process is ex.recording_process))
        ex.ARGV_PROMPTS[entry["blindId"]] = dict(sha256=ex.bh.sha256(PROMPT.encode()))
        return dict(blindId=entry["blindId"], status="completed", sealed=dict(verdict=dict(verdict="fail"), digest="d"))

    def main(self, key, *flags, seconds=SECONDS):
        """(exit code, evidence)"""
        self.frozen(key, seconds)

        def touch(value):
            def call(*args, **kw):
                self.docker.append(args)
                return value
            return call
        loader = dict(load=touch(IMAGE), cleanup=lambda image, purge: self.purged.append(purge))
        prepared = dict(tree=TREE, reference=b"r", defective=b"d")
        grader = mock.Mock(commit=lambda: "commitment")
        with contextlib.ExitStack() as stack:
            for target, name, value in (
                    (ex, "code_revision", lambda: dict(commit="a" * 40)), (ex.brp, "mt5546", touch(loader)), (ex.brp, "spec_for", touch({})),
                    (ex.pr, "study_locks", touch(contextlib.nullcontext())), (ex, "measure_case", touch((TREE, PROMPT))),
                    (ex.pr, "load_base_archive", lambda *a: b"archive"), (ex.pr, "frozen_prompt", lambda *a: PROMPT.encode()),
                    (ex, "controls", touch((prepared, dict(hold=[]), dict(self.controls)))), (ex, "make_grader", lambda *a: grader),
                    (ex.bg, "commit_seals", lambda seals: "commitment"), (ex.pr, "run_entry", self.run_entry)):
                stack.enter_context(mock.patch.object(target, name, value))
            code = ex.main(["--evidence", str(self.base), "--v2", str(self.base / "v2"), "--runs", str(self.base), "--out", str(self.out),
                            "--task", key, *flags])
        return code, json.loads((self.out / "evidence.json").read_text())

    def test_the_clients_run_in_the_reviewed_containers_and_the_grader_keeps_its_own_image(self):
        code, evidence = self.main("F1")
        self.assertEqual(code, 0, evidence.get("error"))
        self.assertEqual(len(self.entries), 4)
        case, trusted = SETTINGS["cases"]["F1"], SETTINGS["trusted"]
        for e in self.entries:
            self.assertEqual((e["contained"], e["recorded"], e["extra"]), ("F1", True, dict(exact_task=True)))
            self.assertEqual({k: e["record"][k] for k in pc.STAGING_PINS}, dict(
                workerImageDigest=case["agent_image"], trustedImageDigest=trusted["image"], protectedFilesDigest=trusted["protectedFiles"],
                stagedTreeDigest=TREE, baselineTreeOid=TREE))
        self.assertEqual((evidence["imageId"], evidence["scope"]), (IMAGE["id"], "controls and clients"))
        self.assertEqual(evidence["clientImages"]["workerImageDigest"], case["agent_image"])
        self.assertIsNone(paired_client.CONTAINER.get())
        self.assertIs(paired_client.process, ex.real_process)
        self.assertEqual(self.purged, [True])

    def test_a_case_without_reviewed_images_is_refused_before_docker_and_leaves_nothing(self):
        self.assertTrue(NOT_READY)
        for key in NOT_READY:
            with self.subTest(key), self.assertRaises(SystemExit) as refused:
                self.main(key)
            self.assertRegex(str(refused.exception), f"^{key} cannot run in a container yet. Still open: .*--controls-only")
        self.assertEqual((self.docker, self.entries, self.out.exists()), ([], [], False))

    def test_a_plan_with_another_time_limit_is_refused_before_docker(self):
        with self.assertRaisesRegex(SystemExit, "agentSeconds is not the frozen plan's"):
            self.main("F1", seconds=SECONDS + 1)
        self.assertEqual((self.docker, self.out.exists()), ([], False))

    def test_the_controls_alone_run_for_every_case_without_a_client(self):
        for key in SETTINGS["cases"]:
            with self.subTest(key):
                code, evidence = self.main(key, "--controls-only")
                self.assertEqual((code, evidence["scope"], evidence["clientImages"]), (0, "controls only", None))
                self.assertNotIn("probes", evidence)
        self.assertEqual(self.entries, [])
        self.assertFalse(any(self.purged), "the case is not finished, so its layers stay")

    def test_no_failed_control_passes_either_way_and_none_lets_a_client_start(self):
        extras, tampering = GOOD["wholeSubmission"].items()
        for change in (dict(join=dict(ok=False)), dict(expectationHold=["unstable"]),
                       dict(negativeControl=dict(expectedHold=False)),
                       dict(wholeSubmission=dict([extras, (tampering[0], dict(ok=False))])),
                       dict(wholeSubmission=dict([(extras[0], dict(ok=False)), tampering]))):
            self.controls = dict(GOOD, **change)
            for flags in ((), ("--controls-only",)):
                with self.subTest(change=change, flags=flags):
                    self.assertEqual(self.main("F6", *flags)[0], 1)
        self.assertEqual(self.entries, [])
        self.assertFalse(any(self.purged))


if __name__ == "__main__":
    unittest.main()
