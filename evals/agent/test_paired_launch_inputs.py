"""Match a disabled proposal to reviewed client inputs without opening images or accounts."""
from copy import deepcopy
import hashlib
from pathlib import Path
import tempfile
import unittest

from agent import paired_comparison as comparison
from agent import paired_launch_inputs as inputs


def image(seed):
    return "sha256:" + comparison.hash_json(seed)


def settings_for(plan):
    cases = {}
    for task, pins in plan["cases"].items():
        public = "mt5546/public/" + task[1:] + "/"
        cases[task] = dict(archive=[public + "workspace.tar.gz", pins["baseSha256"]],
                           prompt=[public + "instruction.md", pins["promptSha256"]], tree=pins["treeOid"],
                           source_image="test/fixture@" + image(task), project_image=image(["project", task]),
                           agent_image=image(["agent", task]), confirm=[])
    return dict(agentSeconds=plan["seconds"], cases=cases, trusted=dict(
        image=image("trusted"), protectedFiles=comparison.hash_json("protected"),
        versions={provider: "1.2.3" for provider in comparison.RUNTIME},
        hooks={provider: 2 for provider in comparison.RUNTIME}))


def observations(row, plan, settings):
    key, provider = row["blindId"], row["provider"]
    profile = dict(blindId=key, provider=provider, runtime=row["runtime"], arm=row["arm"],
                   model=row["modelCandidate"], effort=row["effort"], seconds=plan["seconds"])
    route = dict(client=provider, model=profile["model"], effort=profile["effort"], arm=row["arm"],
                 image_digest=settings["cases"][row["task"]]["agent_image"][7:], trial_id=key,
                 sandbox_digest=plan["cases"][row["task"]]["isolationSha256"],
                 plan_digest=comparison.commitment(plan), issued_ns=1, expires_ns=100,
                 allowed=True, subscription=True, paid_fallback=False, credits=False,
                 overage=False, api_key=False, login_in_sandbox=False, native_access=True,
                 hooks_enabled=row["arm"] == "minsky")
    return dict(profile=profile, approval=deepcopy(route), observed=route, now_ns=5)


class Inputs(unittest.TestCase):
    def setUp(self):
        args = comparison.example_inputs()
        self.plan = comparison.build_plan(**args)
        self.settings = settings_for(self.plan)
        self.fixed = dict(commitment=comparison.commitment(self.plan), original_profiles=args["original_profiles"],
                          settings_digest=comparison.hash_json(self.settings), approved_seconds=3600)

    def select(self, provider="gemini", task="F1"):
        return next(row for row in self.plan["schedule"] if row["provider"] == provider and row["task"] == task)

    def check(self, row, evidence=None):
        if evidence is None:
            evidence = observations(row, self.plan, self.settings)
        return inputs.prepare_trial(self.plan, row["blindId"], settings=self.settings, **self.fixed, **evidence)

    def test_exact_images_profile_and_attempt_without_launch_authority(self):
        initial = deepcopy((self.plan, self.settings, self.fixed))
        for row in self.plan["schedule"]:
            with self.subTest(task=row["task"], provider=row["provider"], arm=row["arm"]):
                result = self.check(row)
                self.assertIs(result["launch"], False)
                self.assertEqual(result["blindId"], row["blindId"])
                self.assertEqual(result["seconds"], 3600)
                self.assertEqual(result["profile"], {k: row[k] for k in comparison.PROFILE})
                case = self.settings["cases"][row["task"]]
                self.assertEqual(result["images"], dict(
                    workerImageDigest=case["agent_image"], trustedImageDigest=self.settings["trusted"]["image"],
                    protectedFilesDigest=self.settings["trusted"]["protectedFiles"],
                    projectImageDigest=case["project_image"], sourceImageDigest=case["source_image"].split("@")[1]))
                self.assertFalse({"schedule", "settings", "approval", "observed", "cases"} & result.keys())
        self.assertEqual(initial, (self.plan, self.settings, self.fixed))

    def test_preflight_refuses_unconfirmed_images_even_if_settings_match_their_digest(self):
        for key in ("F3", "F4", "F8"):
            for field, value in (("project_image", None), ("agent_image", None), ("confirm", ["pending"]),
                                 ("source_image", "test/fixture:latest"), ("confirm", False), ("agent_image", "unknown")):
                with self.subTest(key=key, field=field, value=value), self.assertRaises(ValueError):
                    row = self.select("codex", key)
                    evidence = observations(row, self.plan, self.settings)
                    case = self.settings["cases"][key]
                    original = case[field]
                    try:
                        case[field] = value
                        self.fixed["settings_digest"] = comparison.hash_json(self.settings)
                        self.check(row, evidence)
                    finally:
                        case[field] = original

    def test_refuses_pin_substitutions_even_when_images_exist(self):
        row = self.select("claude")
        for field in ("archive", "prompt", "tree"):
            for replacement in (None, self.settings["cases"]["F2"][field]):
                changed = deepcopy(self.settings)
                changed["cases"]["F1"][field] = replacement
                with self.subTest(field=field), self.assertRaises(ValueError):
                    inputs.worker_inputs(changed, "F1", self.plan["cases"]["F1"])
        self.settings["cases"]["F1"]["agent_image"] = image("replacement")
        with self.assertRaises(ValueError):
            self.check(row)

    def test_unamended_duration_and_missing_gemini_support_are_visible(self):
        row = self.select()
        for key in ("versions", "hooks"):
            original = self.settings["trusted"][key].pop("gemini")
            self.fixed["settings_digest"] = comparison.hash_json(self.settings)
            with self.subTest(key=key), self.assertRaises(ValueError):
                self.check(row)
            self.settings["trusted"][key]["gemini"] = original
        self.settings["agentSeconds"] = 1100
        self.fixed["settings_digest"] = comparison.hash_json(self.settings)
        with self.assertRaises(ValueError):
            self.check(row)

    def test_observed_substitution_and_both_billing_snapshots_checked(self):
        row = self.select()
        for source, key, wrong in (
            ("profile", "model", "gemini-other"), ("profile", "seconds", 1100),
            ("approval", "credits", True), ("observed", "paid_fallback", True),
            ("approval", "trial_id", "0" * 32), ("observed", "sandbox_digest", "0" * 64),
            ("approval", "image_digest", image("trusted")[7:]), ("observed", "plan_digest", "0" * 64),
            ("observed", "expires_ns", 5), ("approval", "issued_ns", 6),
        ):
            evidence = observations(row, self.plan, self.settings)
            evidence[source][key] = wrong
            with self.subTest(source=source, key=key), self.assertRaises(ValueError):
                self.check(row, evidence)

    def test_changed_selection_or_plan_cannot_issue_a_prepared_record(self):
        row = self.select()
        with self.assertRaises(ValueError):
            self.check(dict(row, blindId="bad"))
        original = deepcopy(self.plan)
        self.plan["cases"]["F1"]["toolsSha256"] = "d" * 64
        with self.assertRaises(ValueError):
            self.check(row)
        self.plan = original
        self.plan["launch"] = True
        self.fixed["commitment"] = comparison.commitment(self.plan)
        with self.assertRaises(ValueError):
            self.check(row)


class StagedAttempt(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        self.addCleanup(self.root.rmdir)
        folder = self.root
        for component in ("mt5546", "public", "1"):
            folder = folder / component
            folder.mkdir()
            self.addCleanup(folder.rmdir)
        files = {"instruction.md": b"make the change\n", "workspace.tar.gz": b"archive fixture"}
        public = {}
        for name, body in files.items():
            path = "mt5546/public/1/" + name
            target = self.root / path
            target.write_bytes(body)
            self.addCleanup(target.unlink)
            public[path] = hashlib.sha256(body).hexdigest()
        args = comparison.example_inputs()
        pins = args["cases"]["F1"]
        pins.update(promptSha256=public["mt5546/public/1/instruction.md"],
                    baseSha256=public["mt5546/public/1/workspace.tar.gz"])
        self.plan = comparison.build_plan(**args)
        self.settings = settings_for(self.plan)
        self.row = next(r for r in self.plan["schedule"] if r["task"] == "F1" and r["provider"] == "codex")
        self.record = dict(task="F1", ready=True, launch=False, publicInputs=public,
                           baseRevision="9" * 40, stagedTreeDigest="8" * 40, baselineTreeOid=pins["treeOid"],
                           workerImageDigest=self.settings["cases"]["F1"]["agent_image"],
                           trustedImageDigest=self.settings["trusted"]["image"],
                           protectedFilesDigest=self.settings["trusted"]["protectedFiles"])
        route = observations(self.row, self.plan, self.settings)
        route.pop("now_ns")
        self.arrivals = []
        self.args = dict(record=self.record, record_digest=comparison.hash_json(self.record), public_root=self.root,
                         commitment=comparison.commitment(self.plan), original_profiles=args["original_profiles"],
                         settings=self.settings, settings_digest=comparison.hash_json(self.settings),
                         approved_seconds=3600, clock_ns=lambda: 5, observe_workspace=self.observe, **route)

    def observe(self):
        self.arrivals.append("observe")
        return "8" * 40, "make the change\n"

    def stage(self, **changes):
        return inputs.stage_trial(self.plan, self.row["blindId"], **(self.args | changes))

    def test_bound_to_actual_public_bytes_and_workspace_without_exposing_prompt(self):
        staged = self.stage()
        self.assertEqual(self.arrivals, ["observe"])
        self.assertEqual(staged["blindId"], self.row["blindId"])
        self.assertEqual(staged["stagingSha256"], self.args["record_digest"])
        self.assertNotIn("make the change", str(staged))
        self.assertIs(staged["launch"], False)
        self.assertFalse(self.plan["launch"])

    def test_reject_stage_substitutions_before_touching_workspace(self):
        for key, value in (("task", "F2"), ("ready", 1), ("launch", True), ("baselineTreeOid", "0" * 40),
                           ("workerImageDigest", image("alternate")), ("trustedImageDigest", image("different")),
                           ("protectedFilesDigest", "a" * 64)):
            changed = self.record | {key: value}
            with self.subTest(key=key), self.assertRaises(ValueError):
                self.stage(record=changed, record_digest=comparison.hash_json(changed))
        with self.assertRaises(ValueError):
            self.stage(record=self.record | {"baseRevision": "0" * 40})
        with self.assertRaises(ValueError):
            self.stage(observed=self.args["observed"] | {"overage": True})
        self.assertFalse(self.arrivals)

    def test_coherent_but_different_file_and_stale_bytes_are_rejected(self):
        for name in ("instruction.md", "workspace.tar.gz"):
            key = "mt5546/public/1/" + name
            path = self.root / key
            original = path.read_bytes()
            path.write_bytes(b"substitute")
            with self.subTest(name=name), self.assertRaises(ValueError):
                self.stage()
            changed = self.record | {"publicInputs": self.record["publicInputs"] | {
                key: hashlib.sha256(b"substitute").hexdigest()}}
            with self.subTest(updated=name), self.assertRaises(ValueError):
                self.stage(record=changed, record_digest=comparison.hash_json(changed))
            path.write_bytes(original)
        self.assertFalse(self.arrivals)

    def test_changed_prompt_or_tree_and_expiry_during_inspection(self):
        for sample in (("9" * 40, "make the change\n"), ("8" * 40, "make the change")):
            with self.subTest(sample=sample[0]), self.assertRaises(ValueError):
                self.stage(observe_workspace=lambda: sample)
        for last in (4, 100, True):
            with self.subTest(last=last), self.assertRaises(ValueError):
                self.stage(clock_ns=iter((5, last)).__next__)

    def trusted_start(self):
        calls = []
        used = set()

        def claim(attempt):
            blind_id = attempt["blindId"]
            self.assertEqual(attempt["planSha256"], self.args["commitment"])
            self.assertEqual(attempt["settingsSha256"], self.args["settings_digest"])
            self.assertEqual(attempt["stagingSha256"], self.args["record_digest"])
            self.assertIs(attempt["launch"], False)
            if blind_id in used:
                return False
            used.add(blind_id)
            calls.append(("claim", blind_id))
            return True

        def execute(blind_id, deadline_ns):
            calls.append(("execute", blind_id, deadline_ns))
            return "completed"

        def record(action):
            def effect(key):
                calls.append((action, key))
                return True
            return effect

        pins = {"settings": self.args["settings_digest"], "plan": self.args["commitment"],
                "stage": self.args["record_digest"]}
        approval = dict(approver="fixture", launch=True, scheduleSha256=self.plan["scheduleSha256"])
        admission = dict(manifest=dict(launch=True, pins=pins), approvals=approval, pins_now=pins.copy(),
                         evidence=dict(isolation=dict(complete=True), accounting=dict(complete=True)))
        return calls, dict(self.args, admission=admission, claim=claim, execute=execute,
                           revoke=record("revoke"), retire=record("retire"))

    def supervise(self, fields):
        return inputs.supervise_trial(self.plan, self.row["blindId"], **fields)

    def test_approval_is_separate_and_one_use_bound_to_this_trial(self):
        calls, fields = self.trusted_start()
        key = self.row["blindId"]
        outcome = self.supervise(fields)
        self.assertTrue(outcome["complete"])
        self.assertEqual(calls, [("claim", key), ("execute", key, 100), ("revoke", key), ("retire", key)])
        with self.assertRaises(ValueError):
            self.supervise(fields)
        self.assertEqual(len(calls), 4)
        self.assertFalse(self.plan["launch"])

    def test_bad_approval_or_workspace_never_calls_execution_or_cleanup(self):
        calls, fields = self.trusted_start()
        for group, key, value in (("manifest", "launch", False), ("approvals", "launch", 1),
                                  ("approvals", "approver", ""), ("approvals", "scheduleSha256", "0" * 64),
                                  ("pins_now", "stage", "a" * 64), ("evidence", "isolation", {"complete": False})):
            changed = deepcopy(fields["admission"])
            changed[group][key] = value
            with self.subTest(group=group, key=key), self.assertRaises(ValueError):
                self.supervise(fields | {"admission": changed})
        with self.assertRaises(ValueError):
            self.supervise(fields | {"observe_workspace": lambda: ("f" * 40, "wrong")})
        for refusal in (False, 1, None):
            with self.subTest(refusal=refusal), self.assertRaises(ValueError):
                self.supervise(fields | {"claim": lambda trial: refusal})
        self.assertEqual(calls, [])

    def test_expiry_during_claim_still_closes_the_owned_attempt(self):
        calls, fields = self.trusted_start()
        clock = [5]
        claim = fields["claim"]

        def consume(subject):
            clock[0] = 100
            return claim(subject)

        result = self.supervise(fields | {"clock_ns": lambda: clock[0], "claim": consume})
        self.assertEqual(result["reason"], "deadline")
        self.assertFalse(result["complete"])
        self.assertEqual([c[0] for c in calls], ["claim", "revoke", "retire"])

    def test_loss_revokes_immediately_and_unproven_cutoff_cannot_release_resources(self):
        def fail(key, end):
            calls.append(("failure", key))
            raise RuntimeError("private message")

        for cause in ("lost", "cancelled", "failure"):
            calls, fields = self.trusted_start()
            action = fail if cause == "failure" else lambda key, end: cause
            outcome = self.supervise(fields | {"execute": action})
            self.assertNotIn("private message", str(outcome))
            self.assertFalse(outcome["complete"])
            self.assertTrue(outcome["revoked"])
            self.assertEqual([c[0] for c in calls[-2:]], ["revoke", "retire"])
        calls, fields = self.trusted_start()
        outcome = self.supervise(fields | {"revoke": lambda key: None})
        self.assertFalse(outcome["revoked"])
        self.assertFalse(outcome["retired"])
        self.assertNotIn("retire", [c[0] for c in calls])

    def test_runtime_deadline_uses_the_earlier_cap_and_no_clock_regression(self):
        calls, fields = self.trusted_start()
        for route in ("approval", "observed"):
            fields[route] = fields[route] | {"expires_ns": 9_000_000_000_000}
        self.assertTrue(self.supervise(fields)["complete"])
        self.assertEqual(calls[1][2], 5 + 3600 * 1_000_000_000)
        calls, fields = self.trusted_start()
        clock = [5]
        claim = fields["claim"]

        def rollback(attempt):
            clock[0] = 3
            return claim(attempt)

        result = self.supervise(fields | {"clock_ns": lambda: clock[0], "claim": rollback})
        self.assertFalse(result["complete"])
        self.assertEqual([c[0] for c in calls], ["claim", "revoke", "retire"])
