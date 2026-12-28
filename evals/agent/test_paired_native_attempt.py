"""One staged attempt through the operator interface, with invented inputs only."""
from copy import deepcopy
from dataclasses import replace
import io
import tarfile
from unittest.mock import patch
import hashlib
import unittest

from agent import paired_controller as controller
from agent import paired_evidence as evidence
from agent import paired_native_attempt as attempt
from agent import test_paired_launch_inputs as fixture


def archive(*entries, compressed=False):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz" if compressed else "w:") as output:
        for name, content in entries:
            entry = tarfile.TarInfo(name)
            if content is None:
                entry.type, entry.linkname = tarfile.SYMTYPE, "outside"
                output.addfile(entry)
            else:
                entry.size = len(content)
                output.addfile(entry, io.BytesIO(content))
    return buf.getvalue()


def stage_archive(s):
    # Use a real tiny public archive here. The launch-only tests need only a byte digest.
    path = "mt5546/public/1/workspace.tar.gz"
    data = archive(("edit.py", b"old"), ("deleted", b"gone"), compressed=True)
    (s.root / path).write_bytes(data)
    digest = hashlib.sha256(data).hexdigest()
    s.record["publicInputs"][path] = digest
    args = fixture.comparison.example_inputs()
    args["cases"]["F1"].update(s.plan["cases"]["F1"], baseSha256=digest)
    s.plan = fixture.comparison.build_plan(**args)
    s.settings = fixture.settings_for(s.plan)
    s.settings["cases"]["F1"].update(id="demo", image_files=[], byproducts=[])
    s.args.update(settings=s.settings, commitment=fixture.comparison.commitment(s.plan),
                  record_digest=fixture.comparison.hash_json(s.record),
                  settings_digest=fixture.comparison.hash_json(s.settings))


class NativeFixture(unittest.TestCase):
    def setUp(self):
        self.stage = fixture.StagedAttempt()
        self.addCleanup(self.stage.doCleanups)
        self.stage.setUp()
        stage_archive(self.stage)
        build = patch("agent.paired_runner.submission_from_trees", return_value=(b"fixture", "0" * 40))
        self.submission = build.start()
        self.addCleanup(build.stop)
        self.select("codex", "minsky")

    def select(self, provider, arm, expected=None):
        s = self.stage
        s.row = next(r for r in s.plan["schedule"]
                     if (r["task"], r["provider"], r["arm"]) == ("F1", provider, arm)
                     and (expected is None or r["modelCandidate"] == expected))
        profile = fixture.observations(s.row, s.plan, s.settings)
        profile.pop("now_ns")
        s.args.update(profile)
        key, model = s.row["blindId"], s.row["modelCandidate"]
        self.key = key
        self.calls, self.args = s.trusted_start()
        self.args["observe_workspace"] = lambda: attempt.Workspace("sandbox-a", "/sandbox", *s.observe())
        raw = archive(("./edit.py", b"new"), ("added", b"added"), ("__pycache__/a.pyc", b"generated"))
        receipt = attempt.Retrieval(key, "sandbox-a", "client-a", self.args["record_digest"],
                                    hashlib.sha256(raw).hexdigest(), len(raw), 25)
        self.exit = attempt.ClientExit(key, "sandbox-a", "client-a", 0, receipt)
        if provider == "codex":
            events = [dict(type="turn_context", payload=dict(model=model, effort="low", text="private-text"))]
        else:
            events = [dict(type="system", subtype="init", model=model, effort="low"),
                      dict(type="assistant", message=dict(id="msg", model=model, text="private-text")),
                      dict(type="result", subtype="success", is_error=False)]
        stream = [dict(trial_id=key, phase=phase, observed_ns=i * 10, host_busy=i, host_total=i * 4,
                       docker_cpu_cores=2, containers={"other": i * 2, "idle": 0})
                  for i, phase in enumerate(("before", "before", "active", "after"), 1)]
        stream[2]["containers"]["worker"] = 7
        requests = [hashlib.sha256((key + str(i)).encode()).hexdigest() for i in range(4)]
        pins = s.plan["cases"]["F1"]
        policy = dict(toolsSha256=pins["toolsSha256"], sandboxDigest=pins["isolationSha256"],
                      imageDigest=s.settings["cases"]["F1"]["agent_image"][7:],
                      clientVersion=s.settings["trusted"]["versions"][provider],
                      codexSandbox="off" if provider == "codex" else "n/a")
        self.capture = dict(policy=policy, blindId=key, provider=provider, arm=arm, sandbox="sandbox-a", client="client-a",
                            events=events, stdout=[{"type": "turn.completed"}] if provider == "codex" else None,
                            isolated=True, fallback=False, seconds=3600,
                            treatment="verified" if arm == "minsky" else "absent",
                            casePins=deepcopy(s.plan["cases"]["F1"]), archive=raw,
                            received=requests[::-1], owned_ids=["worker"], snapshots=stream,
                            accounting=dict(admitted=requests, reasons=[], complete=True,
                                            counts=dict(model=1, nested=1, discovery=1, warmup=1)))
        self.args.update(execute=self.execute, collect=self.collect, clock_ns=self.clock,
                         limits=dict(max_gap_ns=12, max_host_load=0.5, max_docker_load=0.2))

    def clock(self):
        return 35 if ("retire", self.key) in self.calls else 25

    def execute(self, key, deadline_ns):
        self.calls.append(("client", key, deadline_ns))
        return self.exit

    def collect(self, key):
        self.calls.append(("collect", key))
        return self.capture

    def run_one(self):
        return attempt.run_attempt(self.stage.plan, self.key, **self.args)


class AttemptTests(NativeFixture):
    def test_supervised_attempt_uses_the_observed_client_and_only_releases_a_blind_handoff(self):
        for provider in ("claude", "codex"):
            for arm in ("stock", "minsky"):
                self.select(provider, arm)
                saved = deepcopy(self.capture)
                result = self.run_one()
                self.assertEqual(self.capture, saved)
                self.assertEqual([x[0] for x in self.calls], ["claim", "client", "revoke", "retire", "collect"])
                self.assertEqual(self.calls[1], ("client", self.key, 100))
                self.assertEqual(result["observation"]["status"], "completed")
                self.assertEqual(result["observation"]["model"], self.stage.row["modelCandidate"])
                self.assertEqual(result["observation"]["admittedIds"], self.capture["accounting"]["admitted"])
                self.assertNotIn("private-text", str(result))
                self.assertEqual(result["policy"], self.capture["policy"])
                self.assertIsNot(result["policy"], self.capture["policy"])
                self.assertEqual(result["timing"], dict(timing_usable=True, reasons=[], outside_ids=["idle", "other"]))
                handoff, patch = controller.release_handoff(result["handoff"], lambda key: key == self.key,
                                                            result["patch"])
                self.assertEqual(handoff["blindId"], self.key)
                self.assertEqual(patch, b"fixture")
                self.assertEqual(set(handoff), set(controller.HANDOFF_FIELDS))

    def test_real_client_success_needs_a_terminal_event_as_well_as_exit_zero(self):
        # Native stream and exit status are independent, as in paired_client_protocol.verify_trace.
        for provider, terminal, failure in (
            ("codex", {"type": "turn.completed"}, {"type": "turn.failed"}),
            ("claude", {"type": "result", "subtype": "success", "is_error": False},
             {"type": "result", "subtype": "error_max_turns", "is_error": True}),
        ):
            for state in ("complete", "absent", "non_mapping", "failed", "then_failed", "wrong_client"):
                with self.subTest(provider=provider, state=state):
                    self.select(provider, "stock")
                    field = "stdout" if provider == "codex" else "events"
                    original = [] if provider == "codex" else self.capture[field][:2]
                    other = {"type": "turn.completed"} if provider == "claude" else {
                        "type": "result", "subtype": "success", "is_error": False}
                    self.capture[field] = original + {
                        "complete": [terminal], "absent": [], "non_mapping": [None], "failed": [failure],
                        "then_failed": [terminal, failure], "wrong_client": [other],
                    }[state]
                    outcome = self.run_one()
                    self.assertEqual(outcome["handoff"] is not None, state == "complete")
                    self.assertEqual([x[0] for x in self.calls], ["claim", "client", "revoke", "retire", "collect"])

    def test_no_start_on_substitution_or_unavailable_approval(self):
        self.args["admission"]["approvals"]["launch"] = False
        with self.assertRaises(ValueError):
            self.run_one()
        self.assertFalse(self.calls)
        self.select("codex", "minsky")
        self.stage.plan["seconds"] += 1
        with self.assertRaises(controller.Rejected):
            self.run_one()
        self.assertFalse(self.calls)

    def test_missing_or_uncertain_exit_never_prevents_immediate_revocation(self):
        for code in (True, 17, 0.0, -9, None):
            self.select("codex", "stock")
            self.exit = attempt.ClientExit(self.key, "sandbox-a", "client-a", code)
            result = self.run_one()
            self.assertEqual([x[0] for x in self.calls][:4], ["claim", "client", "revoke", "retire"])
            self.assertIsNone(result["patch"])
            self.assertIsNone(result["handoff"])
        self.select("codex", "stock")
        self.args["revoke"] = lambda key: False
        result = self.run_one()
        self.assertFalse(result["cutoff"]["revoked"])
        self.assertNotIn("retire", [x[0] for x in self.calls])
        self.assertIsNone(result["handoff"])

    def test_crossed_or_untrusted_records_withhold_the_patch(self):
        for field, value in (("client", "wrong"), ("sandbox", "wrong"), ("blindId", "0" * 32),
                             ("arm", "stock"), ("provider", "gemini"), ("events", []),
                             ("fallback", None), ("isolated", 1), ("seconds", 1100),
                             ("treatment", "absent"), ("casePins", {}), ("patch", None)):
            with self.subTest(field=field):
                self.select("codex", "minsky")
                self.capture[field] = value
                result = self.run_one()
                self.assertIsNone(result["handoff"])
                self.assertIsNone(result["patch"])
                self.assertNotEqual(result["observation"]["status"], "completed")
        for field, value in (("effort", "high"), ("model", "gpt-substitute")):
            self.select("codex", "minsky")
            self.capture["events"][0]["payload"][field] = value
            self.assertIsNone(self.run_one()["handoff"])

    def test_unverified_client_policy_or_inconsistent_meter_never_releases_a_submission(self):
        for key, value in (("toolsSha256", None), ("codexSandbox", "on"), ("imageDigest", "a" * 64),
                           ("sandboxDigest", "2" * 64), ("clientVersion", "latest")):
            self.select("codex", "minsky")
            self.capture["policy"][key] = value
            self.assertIsNone(self.run_one()["handoff"])
        for counts in (None, dict(model=True, discovery=1, warmup=1, nested=1),
                       dict(model=0, discovery=1, warmup=3, nested=0),
                       dict(model=5, discovery=1, warmup=1, nested=1)):
            self.select("codex", "stock")
            self.capture["accounting"]["counts"] = counts
            self.assertIsNone(self.run_one()["handoff"])

    def test_collector_and_process_loss_and_claim_expiry(self):
        def fail(*args):
            raise RuntimeError("private-text")

        for failure in ("execute", "collect", "retire"):
            self.select("claude", "minsky")
            self.args[failure] = fail
            result = self.run_one()
            self.assertNotIn("private-text", str(result))
            self.assertIsNone(result["handoff"])
            self.assertIn(("revoke", self.key), self.calls)
        self.select("claude", "stock")
        self.args["clock_ns"] = lambda: 101 if self.calls else 5
        outcome = self.run_one()
        self.assertIsNone(outcome["handoff"])
        self.assertEqual(outcome["cutoff"]["reason"], "deadline")
        self.assertEqual([x[0] for x in self.calls][:3], ["claim", "revoke", "retire"])

    def test_closed_batch_preserves_failed_ids_and_refuses_reuse(self):
        result = self.run_one()
        observations = {r["blindId"]: dict(blindId=r["blindId"], status="unsupported")
                        for r in self.stage.plan["schedule"]}
        observations[self.key] = result["observation"]
        ready = (self.stage.plan, self.args["commitment"], observations,
                 {self.key: result["handoff"]}, {self.key: result["patch"]}, lambda key: key == self.key)
        profiles = self.args["original_profiles"]
        _, jobs = evidence.release_batch(*ready, original_profiles=profiles)
        self.assertEqual(jobs, [(result["handoff"], result["patch"])])
        self.select("claude", "stock")
        self.capture["accounting"]["admitted"][0] = result["observation"]["admittedIds"][1]
        self.capture["accounting"].update(complete=False, reasons=["pending_completion"])
        observations[self.key] = self.run_one()["observation"]
        with self.assertRaises(controller.Rejected):
            evidence.release_batch(*ready, original_profiles=profiles)

    def test_count_gap_only_and_incomplete_or_duplicate_requests(self):
        for reason in ("missing_receiver_id", "unknown_receiver_id"):
            self.select("claude", "minsky")
            if reason == "missing_receiver_id":
                self.capture["received"].pop()
            else:
                self.capture["received"].append("1" * 64)
            self.capture["accounting"].update(complete=False, reasons=[reason])
            result = self.run_one()
            self.assertEqual(result["observation"]["status"], "completed")
            self.assertFalse(result["observation"]["accountingComplete"])
            self.assertIsNotNone(result["handoff"])
        self.select("claude", "minsky")
        self.capture["accounting"].update(complete=False, reasons=["pending_completion"])
        result = self.run_one()
        self.assertIsNone(result["handoff"])
        self.assertEqual(result["observation"]["admittedIds"], self.capture["accounting"]["admitted"])
        self.select("claude", "minsky")
        self.capture["received"][0] = self.capture["received"][1]
        self.assertIsNone(self.run_one()["handoff"])

    def test_timing_must_cover_the_client_and_actual_retirement(self):
        for phase, early, late in (("before_start", 5, 35), ("ends_before_retirement", 25, 55),
                                   ("lost_final_clock", 25, None), ("reversed_clock", 25, 24)):
            with self.subTest(phase=phase):
                self.select("codex", "minsky")
                self.exit = replace(self.exit, retrieval=replace(self.exit.retrieval, retrieved_ns=early))
                self.args["clock_ns"] = lambda: late if ("retire", self.key) in self.calls else early
                result = self.run_one()
                self.assertIsNotNone(result["handoff"])
                self.assertFalse(result["timing"]["timing_usable"])
                self.assertIn("uncovered_interval", result["timing"]["reasons"])

    def test_timing_contamination_keeps_the_verified_candidate(self):
        for cause in ("owned_container_before", "sample_gap_exceeded", "outside_inventory_changed",
                      "host_load_exceeded", "owned_container_after"):
            self.select("codex", "minsky")
            samples = self.capture["snapshots"]
            if cause == "owned_container_before":
                samples[0]["containers"]["worker"] = 0
            elif cause == "sample_gap_exceeded":
                samples[0]["observed_ns"] = 1
            elif cause == "outside_inventory_changed":
                samples[2]["containers"]["unexpected"] = 0
            elif cause == "host_load_exceeded":
                samples[2]["host_busy"] = 5
                samples[3]["host_busy"] = 6
            else:
                samples[3]["containers"]["worker"] = 8
            result = self.run_one()
            self.assertFalse(result["timing"]["timing_usable"])
            self.assertIn(cause, result["timing"]["reasons"])
            self.assertIsNotNone(result["handoff"])

    def test_gemini_requires_a_separate_observation_for_each_generation(self):
        profiles = [(row["modelCandidate"], arm) for row in self.stage.plan["participants"]
                    if row["provider"] == "gemini" for arm in ("stock", "minsky")]
        self.assertEqual(len(profiles), 4)
        for expected, arm in profiles:
            for problem in ("none", "absent", "self_report", "different_attempt", "unobserved_nested",
                            "different_conversation", "effort_substitution", "failed_result", "empty"):
                with self.subTest(model=expected, arm=arm, problem=problem):
                    self.select("gemini", arm, expected)
                    model = self.stage.row["modelCandidate"]
                    conversation = "synthetic-first-case"
                    actual = dict(blindId=self.key, conversation_id=conversation, models=[model, model])
                    events = [
                        dict(event="init", conversation_id=conversation, init=dict(model=model)),
                        dict(event="step_update", step_update=dict(conversation_id=conversation, step_index=3,
                                                                  step_type="agent_response", state="DONE")),
                        dict(event="result", result=dict(conversation_id=conversation, status="SUCCESS")),
                    ]
                    self.capture["events"] = events
                    if problem == "self_report":
                        events[0]["observation"] = actual
                    elif problem != "absent":
                        self.capture["generations"] = actual
                    if problem == "different_attempt":
                        actual["blindId"] = self.stage.row["pair"]
                    elif problem == "different_conversation":
                        actual["conversation_id"] = "unrelated"
                    elif problem == "unobserved_nested":
                        actual["models"].pop()
                    elif problem == "effort_substitution":
                        actual["models"][1] = model.removesuffix("-low") + "-high"
                    elif problem == "failed_result":
                        events[2]["result"]["status"] = "ERROR"
                    elif problem == "empty":
                        events.clear()
                    outcome = self.run_one()
                    self.assertEqual(outcome["handoff"] is not None, problem == "none")
                    self.assertNotIn(conversation, str(outcome))
