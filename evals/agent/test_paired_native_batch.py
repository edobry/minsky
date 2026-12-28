"""Closed native results and an injected grading ledger. No runtime or grader process."""

from copy import deepcopy
import hashlib
import unittest
from unittest.mock import patch

from agent import blind_grader as blind
from agent import paired_comparison as comparison
from agent import paired_controller as controller
from agent import paired_evidence as evidence
from agent.paired_native_batch import grade_round
from agent.test_paired_evidence import fixture
from agent import test_paired_native_command as native


class NativeBatchTests(unittest.TestCase):
    def setUp(self):
        self.reset_round(comparison.build_plan(**comparison.example_inputs(two_gemini=True)))

    def reset_round(self, plan):
        self.plan = plan
        self.commitment = comparison.commitment(self.plan)
        obs, handoffs, self.seals = fixture(self.plan)
        self.records = {}
        for key, row in obs.items():
            candidate = ("synthetic " + key).encode()
            digest = hashlib.sha256(candidate).hexdigest()
            row["patchSha256"] = handoffs[key]["patchSha256"] = digest
            stop = dict(trial_id=key, reason="completed", revoked=True, retired=True, complete=True)
            self.records[key] = dict(observation=row, cutoff=stop, timing=dict(timing_usable=True),
                                     handoff=handoffs[key], patch=candidate, policy={})
        self.first, self.second = tuple(self.records)[:2]
        self.pair = self.plan["schedule"][0]["pair"]
        self.arm = self.plan["schedule"][0]["arm"]
        self.claimed, self.jobs, self.ledger, self.saved, self.checked = [], [], {}, {}, []

    def claim(self, key):
        self.assertEqual(key, self.commitment)
        if key in self.claimed:
            return False
        self.claimed.append(key)
        return True

    def retired(self, key):
        self.checked.append(key)
        return key in self.records

    def store(self, kind, data):
        self.assertNotIn(kind, self.saved)
        self.saved[kind] = deepcopy(data)
        return deepcopy(data)

    def storage(self, key):
        return dict(grader_writable=["/invented/grader/" + key], worker_writable=["/invented/worker/" + key])

    def grade(self, handoff, candidate, *, retirement, grader_writable, worker_writable):
        key = handoff["blindId"]
        self.assertEqual(self.claimed, [self.commitment])
        self.assertIn("order", self.saved)
        self.assertEqual(set(self.checked), set(self.records))
        self.assertEqual(tuple(handoff), controller.HANDOFF_FIELDS)
        self.assertEqual(retirement, dict(blindId=key, workerRetired=True))
        self.assertEqual(self.storage(key), dict(grader_writable=grader_writable, worker_writable=worker_writable))
        self.assertEqual(hashlib.sha256(candidate).hexdigest(), handoff["patchSha256"])
        self.jobs.append(key)
        seal = deepcopy(self.seals[key])
        self.ledger.setdefault(handoff["task"], []).append(seal)
        return dict(blindId=key, sealed=seal)

    def close(self, task):
        self.assertNotIn("evidence", self.saved)
        return blind.commit_seals(self.ledger[task])

    def run_round(self, **change):
        args = dict(original_profiles=comparison.example_originals(), verify_retired=self.retired,
                    claim_round=self.claim, storage=self.storage, grade_candidate=self.grade,
                    close_grader=self.close, retain=self.store)
        return grade_round(self.plan, self.commitment, self.records, **(args | change))

    def test_complete_round_shuffles_jobs_and_commits_before_unblinding(self):
        original = deepcopy(self.records)
        join = evidence.reconcile

        def reconcile(*args, **kwargs):
            self.assertEqual(self.saved["evidence"]["operator"], args[5])
            self.assertEqual(self.saved["evidence"]["graders"],
                             {k: blind.commit_seals(v) for k, v in self.ledger.items()})
            return join(*args, **kwargs)

        with patch.object(evidence, "reconcile", side_effect=reconcile) as joined:
            result = self.run_round()
        joined.assert_called_once()
        self.assertEqual(len(result["matched"]), 36)
        self.assertEqual(len(self.jobs), 72)
        self.assertEqual(set(self.jobs), set(self.records))
        self.assertEqual(set(self.ledger), set(self.plan["cases"]))
        order = self.saved["order"]
        expected = sorted(self.records, key=lambda key: comparison.hash_json([order["nonce"], key]))
        self.assertEqual(self.jobs, expected)
        self.assertEqual(order["orderSha256"], comparison.hash_json(self.jobs))
        self.assertEqual(self.records, original)
        with self.assertRaises(ValueError):
            self.run_round()
        self.assertEqual(len(self.jobs), 72)

    def test_uncertain_access_wrong_identity_or_unretired_worker_stop_all_jobs(self):
        stop = self.records[self.first]["cutoff"]
        for field, value in (("revoked", False), ("revoked", 1), ("retired", None),
                             ("trial_id", self.second), ("complete", False), ("reason", "lost")):
            with self.subTest(field=field), patch.dict(stop, {field: value}), self.assertRaises(ValueError):
                self.run_round()
        with self.assertRaises(ValueError):
            self.run_round(verify_retired=lambda key: True if key != self.second else 1)
        with self.assertRaises(ValueError):
            self.run_round(storage=lambda key: dict(grader_writable=["/same"], worker_writable=["/same/worker"]))
        self.assertFalse(self.jobs or self.claimed)

    def test_wrong_candidate_crossed_observation_and_missing_record(self):
        first = self.records[self.first]
        for item in (dict(patch=b"changed"), dict(observation=self.records[self.second]["observation"]),
                     dict(handoff=self.records[self.second]["handoff"])):
            with patch.dict(first, item), self.assertRaises((ValueError, controller.Rejected)):
                self.run_round()
        with patch.dict(self.records), self.assertRaises((ValueError, controller.Rejected)):
            del self.records[self.second]
            self.run_round()
        self.assertFalse(self.jobs or self.claimed)

    def test_interruption_after_cleanup_retains_failed_ids_without_a_candidate(self):
        row = self.records[self.first]
        row["observation"]["status"] = "interrupted"
        row["cutoff"].update(complete=False, reason="lost")
        with self.assertRaises((ValueError, controller.Rejected)):
            self.run_round()
        row.update(handoff=None, patch=None)
        result = self.run_round()
        self.assertNotIn(self.first, self.jobs)
        self.assertIn(self.first, self.checked)
        self.assertNotIn(self.pair, result["matched"])
        self.assertEqual(result["withheld"][self.pair][self.arm], "interrupted")

    def test_usage_gap_only_and_outside_load_do_not_erase_correctness(self):
        row = self.records[self.first]["observation"]
        row["observedIds"].pop()
        row.update(observed=2, accountingComplete=False, accountingReasons=["missing_receiver_id"])
        self.records[self.first]["timing"]["timing_usable"] = False
        result = self.run_round()
        self.assertIn(self.pair, result["matched"])
        self.assertIn(self.arm, result["usageUnknown"][self.pair])
        self.assertIn(self.pair, result["timingUnknown"])

    def test_wrong_response_or_unconfirmed_commitment_never_reaches_join(self):
        with patch.object(evidence, "reconcile") as join:
            for rejected in (None, {}, dict(blindId="crossed", sealed={}), dict(blindId=self.first)):
                with self.subTest(rejected=rejected), self.assertRaises(ValueError):
                    self.run_round(grade_candidate=lambda *a, **k: rejected)
                self.claimed.clear()
                self.saved.clear()
            for change in (dict(close_grader=lambda task: "0"*64),
                           dict(retain=lambda kind, value: None),
                           dict(retain=lambda kind, value: self.store(kind, value) if kind == "order" else {})):
                with self.subTest(fields=tuple(change)), self.assertRaises(ValueError):
                    self.run_round(**change)
                self.claimed.clear()
                self.saved.clear()
                self.ledger.clear()
            join.assert_not_called()

    def test_substituted_seal_and_hold_are_distinct(self):
        self.seals[self.first]["digest"] = "0"*64
        with self.assertRaises(ValueError):
            self.run_round()
        self.claimed.clear()
        self.saved.clear()
        self.ledger.clear()
        self.seals[self.first] = blind.seal(self.first, dict(verdict="hold", reasons=["synthetic hold"]))
        result = self.run_round()
        self.assertEqual(result["withheld"][self.pair][self.arm], "hold from grader")
        self.assertNotIn(self.pair, result["matched"])

    def test_native_command_handoff_reaches_one_independent_job_in_a_closed_round(self):
        client = native.CommandTests()
        self.addCleanup(client.doCleanups)
        client.setUp()
        self.reset_round(client.stage.plan)
        for profile in client.stage.plan["participants"]:
            for arm in ("stock", "minsky"):
                cfg = client.inputs(profile["provider"], arm, profile["modelCandidate"])
                controls, observation = client.intervention(cfg)
                saved = native.streams.RetainedTests.records(client)
                trusted = saved["evidence"]
                trusted.pop("treatment")
                ids = [comparison.hash_json([client.key, "operation", i])
                       for i, _ in enumerate(trusted["accounting"]["admitted"])]
                trusted["accounting"]["admitted"] = ids
                trusted["received"] = ids[::-1]
                inputs = client.args.copy()
                del inputs["execute"], inputs["collect"]

                def complete(command, confirm):
                    self.assertEqual(command.blind_id, client.key)
                    self.assertIs(confirm(), True)
                    return client.exit

                result = native.command.run_command(
                    client.stage.plan, client.key, **inputs, execute=complete,
                    runtime_digest=cfg["runtime_digest"], controls=controls["controls"],
                    controls_digest=controls["digest"], intervention=lambda _: observation,
                    inspect=lambda *_: (cfg["runtime"], cfg["worker"], cfg["editor"]),
                    read=lambda _: native.capture.Retained(**saved))
                self.assertEqual(result["observation"]["status"], "completed")
                self.assertEqual(result["patch"], b"fixture")
                self.records[client.key] = result
        self.assertEqual(len(self.run_round()["matched"]), 36)
        self.assertEqual(len(self.jobs), 72)
        self.assertEqual(sum(r["patch"] == b"fixture" for r in self.records.values()), 12)

    def test_incomplete_outcome_must_agree_with_independent_stop(self):
        row = self.records[self.first]
        row.update(patch=None, handoff=None)
        row["observation"] = dict(blindId=self.first, status="interrupted", admittedIds=[], observedIds=[])
        for complete, reason in ((True, "completed"), (False, "deadline"), (False, None)):
            row["cutoff"].update(complete=complete, reason=reason)
            with self.subTest(reason=reason), self.assertRaises(ValueError):
                self.run_round()
        self.assertFalse(self.jobs or self.claimed)
