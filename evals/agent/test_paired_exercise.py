"""Which runs of paired_exercise start, with which client images, and what a run of the controls alone may claim.

The exercise uses synthetic inputs and an in-memory native-command stand-in. Run from evals/.
"""
import contextlib
import json
import os
import socket
import threading
import time
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from agent.paired_supervisor import Refused
from agent.test_paired_supervisor import STUDY, receipt
from agent import paired_client, paired_client_settings, paired_controller as pc, paired_exercise as ex

SETTINGS = paired_client_settings.load()
NOT_READY = [k for k, c in SETTINGS["cases"].items() if c["confirm"]]
IMAGE = dict(id="sha256:" + "a" * 64, repo="repo@sha256:" + "b" * 64, manifest="sha256:" + "b" * 64, tag="mt5653-0123456789abcdef:probe")
TREE, PROMPT, SECONDS = "6" * 40, "fix café\n", SETTINGS["agentSeconds"]
ARCHIVE = b"synthetic archive"
GOOD = dict(join=dict(ok=True), negativeControl=None,
            wholeSubmission={"reference-with-extras": dict(ok=True), "unchanged-with-tampering": dict(ok=True)})


class Exercise(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.base = Path(d.name).resolve()
        self.out = self.base / "out"
        self.docker, self.entries, self.purged = [], [], []
        self.control_load_events = []
        self.controls = GOOD
        self.native_prompt = PROMPT
        self.launch = True
        self.setup_ns = self.starts = 0
        self.leftover = False
        self.client_raises = False
        self.seals = []
        self.real_process = paired_client.process
        self.native_process = self.native
        self.launches = []
        self.decisions = []
        self.refuse = self.stopped = None
        self.inventory = {}
        self.fail_after_load = False
        self.held = False
        self.supervisor = lambda *a, **kw: contextlib.nullcontext(self)

    def frozen(self, key, seconds=SECONDS):
        """A frozen operator folder with this one synthetic case."""
        inputs = {"instruction.md": PROMPT.encode(), "workspace.tar.gz": ARCHIVE}
        for name, data in inputs.items():
            (self.base / name).write_bytes(data)
        for name, value in (
                ("manifest.json", dict(agentSeconds=seconds, tasks=[dict(key=key, id="case", tree=TREE)])),
                (f"offline-prep/grader/{key}.json", dict(baseArchiveSha256=ex.bh.sha256(ARCHIVE), graderImage=IMAGE["repo"])),
                (f"offline-prep/controller/{key}.json", dict(task=key, launch=False, baseRevision="9" * 40,
                                                            publicInputs={k: ex.bh.sha256(v) for k, v in inputs.items()}))):
            path = self.base / "v2" / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(value))

    @contextlib.contextmanager
    def locks(self, path, *, wait_s):
        self.held = True
        self.docker.append(("locks", path, wait_s))
        try:
            yield
        finally:
            self.held = False
            self.docker.append(("unlocked",))

    def check(self, phase, **kw):
        self.assertTrue(self.held)
        self.decisions.append(phase)
        if phase == self.refuse:
            self.stopped = Refused("cancelled")
            raise self.stopped
        if phase not in ("cleanup", "handback"):
            self.ensure()

    def consume(self, phase):
        self.assertEqual(phase, self.decisions[-1])

    def ensure(self):
        if self.stopped:
            raise self.stopped

    @property
    def events(self):
        return list(self.decisions)

    def snapshot(self):
        self.assertTrue(self.held)
        return ("fixture", dict(self.inventory))

    def loader(self, evidence):
        def load(rank, *, receipt, reviewed):
            self.assertEqual(reviewed, IMAGE["repo"])
            layers = ("sha256:" + "d"*64,)
            receipt.plan(IMAGE, layers, 1024)
            receipt.started(SimpleNamespace(poll=lambda: 0))
            self.inventory[IMAGE["id"]] = ((IMAGE["tag"],), (), "amd64", layers, ())
            self.docker.append(("loaded", rank))
            if self.fail_after_load:
                raise ValueError("synthetic identity verification failure")
            return IMAGE

        def cleanup(image, purge):
            self.assertEqual(image, IMAGE)
            self.inventory.pop(IMAGE["id"])
            self.docker.append(("cleaned", purge))
            self.purged.append(purge)

        self.docker.append(("loader", evidence))
        return dict(load=load, cleanup=cleanup, snapshot=self.snapshot)

    def control(self, *args, **kwargs):
        self.assertEqual(args[-2:], (TREE, ARCHIVE))
        self.control_load_events.append(self.docker[-1])
        return dict(tree=TREE, reference=b"r", defective=b"d"), dict(hold=[]), self.controls

    def grade_candidate(self, handoff, candidate, **kw):
        sealed = dict(verdict=dict(verdict="fail"), digest="d")
        self.seals.append(sealed)
        return dict(blindId=handoff["blindId"], sealed=sealed)

    def commit(self):
        return ex.bg.commit_seals(self.seals)

    @contextlib.contextmanager
    def native(self, command):
        self.starts += 1
        self.assertIs(paired_client.process, self.real_process)
        self.assertEqual(command[:2], ["synthetic-client", "--"])
        if self.client_raises:
            raise RuntimeError("synthetic launch failed")
        yield None

    def client(self, launcher, *, prompt, provider, model, effort, arm, mode, exact_task, before_native=None, **kw):
        self.launches.append((provider, model, effort, arm, mode, exact_task, paired_client.CONTAINER.get().agent_seconds))
        self.assertEqual(prompt, PROMPT)
        trial = f"{len(self.launches):032x}"
        on_trial = kw.get("on_trial")
        if on_trial:
            on_trial(trial, None)
        try:
            if self.launch:
                self.setup_ns += 31 * 10**9  # Container setup can outlast its 30-second decision.
                if before_native:
                    before_native()
                with launcher(["synthetic-client", "--", self.native_prompt]):
                    pass
            status = "completed"
        except Refused:
            status = "invalid"  # The contained adapter reports an invalid client after a refusal.
        finally:
            if on_trial:
                on_trial(trial, not self.leftover)
        return dict(status="invalid" if self.leftover else status, evidence=dict(trial=trial, removed=not self.leftover))

    def run_entry(self, entry, *, records, client_extra, opener, submission, **kw):
        contained = paired_client.CONTAINER.get()
        self.entries.append(dict(record=records[entry["task"]], contained=contained and contained.key, extra=client_extra))

        def open_case(*, root, **options):
            return contextlib.nullcontext(SimpleNamespace(workspace=root, prompt=PROMPT, dev=False))

        return ex.pr.run_entry(
            entry, records=records, client_extra=client_extra, opener=open_case, submission=lambda case: (b"candidate", None),
            retired=lambda root, workspace: True, observed_tree=lambda workspace: TREE, **kw,
        )

    def main(self, key, *flags, seconds=SECONDS, production=False):
        """(exit code, evidence)"""
        self.frozen(key, seconds)
        self.out = self.base / f"out-{len(self.docker)}"
        self.seals.clear()
        argv = ["--evidence", str(self.base), "--v2", str(self.base / "v2"), "--runs", str(self.base),
                "--out", str(self.out), "--task", key, *flags]
        if production:
            code = ex.main(argv)
        else:
            self.dependencies = ex.ExerciseDependencies(
                supervisor=self.supervisor,
                revision=lambda: dict(commit="a" * 40, evalsTree="b" * 40), loader=self.loader, spec_for=lambda *a: {},
                locks=self.locks, measure=lambda *a: (TREE, PROMPT), controls=self.control, grader=lambda *a: self,
                client=self.client, native_process=self.native_process, run_entry=self.run_entry,
            )
            code = ex.main(argv, dependencies=self.dependencies)
        return code, json.loads((self.out / "evidence.json").read_text())

    def test_the_clients_run_in_the_reviewed_containers_and_the_grader_keeps_its_own_image(self):
        code, evidence = self.main("F1", "--lock-wait", "29")
        self.assertEqual(code, 0, evidence.get("error"))
        self.assertEqual(len(self.entries), 4)
        self.assertCountEqual(self.launches, [
            (provider, model, "low", arm, "probe", True, SECONDS)
            for provider, model in (("claude", "claude-haiku-5-5"), ("codex", "gpt-6-luna"))
            for arm in ("stock", "minsky")
        ])
        case, trusted = SETTINGS["cases"]["F1"], SETTINGS["trusted"]
        for e in self.entries:
            self.assertEqual((e["contained"], e["extra"]), ("F1", dict(exact_task=True)))
            self.assertEqual({k: e["record"][k] for k in pc.STAGING_PINS}, dict(
                workerImageDigest=case["agent_image"], trustedImageDigest=trusted["image"], protectedFilesDigest=trusted["protectedFiles"],
                stagedTreeDigest=TREE, baselineTreeOid=TREE))
        self.assertEqual((evidence["imageId"], evidence["scope"]), (IMAGE["id"], "controls and clients"))
        self.assertEqual(evidence["clientImages"]["workerImageDigest"], case["agent_image"])
        self.assertIsNone(paired_client.CONTAINER.get())
        self.assertIs(paired_client.process, self.real_process)
        self.assertIs(self.dependencies.native_process, self.native_process)
        self.assertEqual(self.purged, [True])
        self.assertEqual(self.docker, [
            ("locks", str(self.base), 29), ("loader", str(self.base)), ("loaded", ex.brp.RANKS["F1"]),
            ("cleaned", True), ("unlocked",),
        ])
        self.assertEqual(self.control_load_events, [("loaded", ex.brp.RANKS["F1"])])
        self.assertEqual(len(evidence["probes"]["surface"]), 4)
        self.assertEqual(evidence["probes"]["leaks"], [])
        observed = dict(sha256=ex.bh.sha256(PROMPT.encode()), length=len(PROMPT.encode()), afterSeparator=True)
        self.assertEqual(evidence["probes"]["argvPrompts"], dict.fromkeys(evidence["probes"]["outcomes"], observed))
        self.assertEqual(evidence["probes"]["argvExact"], dict.fromkeys(evidence["probes"]["outcomes"], True))

    def exchange(self, cancelled=None, stale=None):
        worker, supervisor = socket.socketpair()
        supervisor.settimeout(3)
        requests, errors = [], []
        fd = worker.detach()
        os.set_inheritable(fd, True)
        self.supervisor = lambda *a, **kw: ex.Gate(*a, **kw, clock=lambda: time.monotonic_ns() + self.setup_ns)

        def serve():
            try:
                with supervisor, supervisor.makefile("rb") as frames:
                    for frame in frames:
                        self.assertTrue(self.held)
                        self.assertFalse(os.get_inheritable(fd))
                        request = json.loads(frame)
                        requests.append(request)
                        reply = receipt(request)
                        if request["phase"] == cancelled:
                            reply["decision"] = "cancelled"
                        if request["phase"] == stale:
                            reply["observed_ns"] = request["requested_ns"]
                        supervisor.sendall(json.dumps(reply).encode() + b"\n")
            except Exception as error:
                errors.append(error)

        thread = threading.Thread(target=serve)
        thread.start()
        try:
            result = self.main("F1", "--owner", STUDY["owner"], "--run-id", STUDY["run"],
                               "--supervisor-fd", str(fd))
        finally:
            thread.join(4)
        self.assertFalse(thread.is_alive())
        self.assertEqual(errors, [])
        return *result, requests

    def test_cli_receipts_cover_the_actual_four_arms_without_blind_or_private_data(self):
        code, evidence, requests = self.exchange()
        self.assertEqual(code, 0)
        expected = (["preflight", "load", "post_load", "measure", "measure"] +
                    ["arm", "client", "native", "grade"] * 4 + ["cleanup", "handback"])
        self.assertEqual([item["phase"] for item in requests], expected)
        self.assertEqual([item["status"] for item in evidence["checks"]], ["accepted"] * len(expected))
        self.assertEqual(evidence["supervision"]["pins"], requests[0]["pins"])
        self.assertEqual(evidence["supervision"]["run"], STUDY["run"])
        self.assertEqual(len(evidence["probes"]["scored"]), 2)
        for item in requests:
            self.assertEqual(set(item), set(STUDY) | {"phase", "nonce", "requested_ns", "sequence", "asset", "overlap"})
            self.assertEqual(item["commit"], evidence["revision"]["commit"])
        for label in ["codex", "claude", "stock", "minsky", "synthetic", "candidate", *evidence["probes"]["outcomes"]]:
            self.assertNotIn(label, json.dumps(requests))

    def test_cancellation_after_setup_never_invokes_the_native_launcher(self):
        code, evidence, requests = self.exchange(cancelled="native")
        self.assertEqual((self.starts, len(self.entries), len(self.seals)), (0, 1, 0))
        self.assertEqual((code, evidence["admission"]), (1, "cancelled"))
        self.assertEqual([r["phase"] for r in requests[-4:]], ["client", "native", "cleanup", "handback"])
        self.assertGreater(requests[-3]["requested_ns"] - requests[-4]["requested_ns"], 30 * 10**9)
        self.assertEqual(evidence["recovery"]["state"], "retired")

    def test_native_refusal_with_a_leftover_volume_requires_manual_recovery(self):
        self.leftover = True
        code, ev, requests = self.exchange(cancelled="native")
        self.assertEqual((code, ev["admission"], self.starts), (1, "cancelled", 0))
        self.assertEqual(ev["recovery"]["state"], "manual")
        self.assertEqual(ev["recovery"]["trials"], {f"{1:032x}": False})
        self.assertFalse(ev["teardown"]["ok"])
        self.assertEqual((self.purged, len(self.entries), self.seals), ([], 1, []))
        self.assertEqual(requests[-1]["phase"], "native")
        self.assertNotIn("probes", ev)
        events = [json.loads(row) for row in (self.out / "ownership.jsonl").read_text().splitlines()]
        self.assertEqual([e["state"] for e in events[-3:]], ["trial_started", "trial_unverified", "manual"])
        self.assertIsNone(events[-3]["trials"][f"{1:032x}"])

    def test_unverified_removal_without_cancellation_also_stops_the_next_arm(self):
        self.leftover = True
        code, ev = self.main("F1")
        self.assertEqual((code, len(self.entries), self.purged, self.seals), (1, 1, [], []))
        self.assertEqual(ev["recovery"]["state"], "manual")
        self.assertNotIn("probes", ev)

    def test_a_stale_reading_before_measuring_aborts_without_a_client(self):
        code, evidence, requests = self.exchange(stale="measure")
        self.assertEqual((code, evidence["admission"], self.entries), (1, "stale", []))
        self.assertEqual([item["phase"] for item in requests][-3:], ["measure", "cleanup", "handback"])
        self.assertEqual(evidence["recovery"]["state"], "retired")

    def test_handback_cancellation_records_the_actual_retirement_and_withholds_results(self):
        code, evidence, requests = self.exchange(cancelled="handback")
        self.assertEqual((code, evidence["admission"], self.inventory), (1, "cancelled", {}))
        self.assertEqual(evidence["recovery"]["state"], "manual")
        self.assertTrue(evidence["recovery"]["retirementVerified"])
        self.assertNotIn("scored", evidence.get("probes", {}))
        self.assertEqual(requests[-1]["phase"], "handback")

    def test_no_supervisor_cannot_launch(self):
        self.supervisor = ex.Gate
        code, evidence = self.main("F1")
        self.assertEqual((code, evidence["admission"], self.entries), (1, "missing", []))
        self.assertEqual(self.docker, [("locks", str(self.base), 900), ("unlocked",)])

    def test_post_load_refusal_precedes_all_controls_and_blocks_probes(self):
        self.refuse = "post_load"
        code, record = self.main("F1")
        self.assertEqual((code, self.control_load_events, self.entries), (1, [], []))
        self.assertEqual(record["admission"], "cancelled")
        self.assertNotIn("probes", record)
        self.assertEqual(self.purged, [False])
        self.assertEqual(self.decisions, ["preflight", "load", "post_load", "cleanup", "handback"])
        self.assertFalse(self.held)

    def test_loader_failure_before_return_is_reconciled_under_the_locks(self):
        self.fail_after_load = True
        code, record = self.main("F1")
        self.assertEqual((code, self.inventory, self.entries), (1, {}, []))
        self.assertEqual(self.purged, [False])
        self.assertEqual(record["recovery"]["state"], "retired")
        self.assertEqual(self.docker[-1], ("unlocked",))

    def test_grade_cancellation_is_terminal_even_when_entry_reports_invalid(self):
        self.refuse = "grade"
        code, record = self.main("F1")
        self.assertEqual((code, len(self.entries), len(self.seals)), (1, 1, 0))
        self.assertNotIn("probes", record)
        self.assertEqual(record["admission"], "cancelled")
        self.assertEqual(self.decisions.count("arm"), 1)
        self.assertEqual(self.purged, [False])

    def test_a_native_prompt_mismatch_prevents_grading(self):
        self.native_prompt += " different"
        code, evidence = self.main("F1")
        self.assertEqual(code, 1)
        probes = evidence["probes"]
        self.assertEqual(len(probes["outcomes"]), 4)
        self.assertEqual(probes["surface"], [])
        self.assertEqual(self.seals, [])
        self.assertEqual(probes["argvExact"], dict.fromkeys(probes["outcomes"], False))
        for outcome in probes["outcomes"].values():
            self.assertEqual(outcome["status"], "invalid")
            self.assertEqual(outcome["activation"]["reason"], "native task argument differs from the frozen bytes")
        self.assertEqual(self.purged, [False])

    def test_a_failed_native_launch_leaves_no_observer_for_the_next_invocation(self):
        self.client_raises = True
        code, failed = self.main("F1")
        self.assertEqual(code, 1)
        self.assertEqual(len(failed["probes"]["argvPrompts"]), 4)
        self.assertEqual(failed["probes"]["surface"], [])
        self.assertIsNone(paired_client.CONTAINER.get())
        self.assertIs(paired_client.process, self.real_process)
        self.assertIs(self.dependencies.native_process, self.native_process)
        self.client_raises = False
        self.launch = False
        code, subsequent = self.main("F1")
        self.assertEqual(code, 1)
        self.assertEqual(subsequent["probes"]["argvPrompts"], {})
        self.assertEqual(subsequent["probes"]["surface"], [])
        self.assertIs(self.dependencies.native_process, self.native_process)
        self.assertEqual(self.purged, [False, False])
        self.assertTrue(failed["teardown"]["ok"])
        self.assertTrue(subsequent["teardown"]["ok"])

    def test_a_case_without_reviewed_images_is_refused_before_docker_and_leaves_nothing(self):
        self.assertTrue(NOT_READY)
        for key in NOT_READY:
            with self.subTest(key), self.assertRaises(SystemExit) as refused:
                self.main(key, production=True)
            self.assertRegex(str(refused.exception), f"^{key} cannot run in a container yet. Still open: .*--controls-only")
        self.assertEqual((self.docker, self.entries, self.out.exists()), ([], [], False))

    def test_a_plan_with_another_time_limit_is_refused_before_docker(self):
        with self.assertRaisesRegex(SystemExit, "agentSeconds is not the frozen plan's"):
            self.main("F1", seconds=SECONDS + 1, production=True)
        self.assertEqual((self.docker, self.out.exists()), ([], False))

    def test_the_controls_alone_run_for_every_case_without_a_client(self):
        for key in SETTINGS["cases"]:
            with self.subTest(key):
                code, evidence = self.main(key, "--controls-only")
                self.assertEqual((code, evidence["scope"], evidence["clientImages"]), (0, "controls only", None))
                self.assertNotIn("probes", evidence)
                self.assertEqual(evidence["teardown"], dict(ok=True, layersPurged=False))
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
