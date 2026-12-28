"""Native arguments from the actual staging fixture. No child or provider."""

from dataclasses import asdict, replace
import json
import unittest

from agent import paired_client_layout as layout
from agent import paired_comparison as comparison
from agent import paired_native_command as command
from agent import paired_native_capture as capture
from agent import test_paired_native_capture as streams
from agent import test_paired_native_intervention as interventions
from agent.paired_native_intervention import scope_digest
from agent.paired_native_attempt import Workspace
from agent.test_paired_native_attempt import NativeFixture


class CommandTests(NativeFixture):
    def inputs(self, provider, arm, model=None):
        self.select(provider, arm, model)
        trial = self.stage.stage()
        tree, prompt = self.stage.observe()
        client = command.Project("mount-a", (4, 52), (4, 52), tree, True)
        editor = replace(client, root=(7, 52), alias=(7, 52))
        runtime = command.Runtime(
            provider, arm, self.stage.settings["trusted"]["versions"][provider],
            layout.BINARY.get(provider, "/opt/invented/bin/agy"), "a" * 64, "b" * 64,
            "/opt/invented/bin/bun" if (provider, arm) == ("claude", "minsky") else None,
        )
        return dict(plan=self.stage.plan, original_profiles=self.stage.args["original_profiles"],
                    commitment=self.stage.args["commitment"], settings=self.stage.settings,
                    trial=trial, record=self.stage.record, blind_id=self.key, sandbox="sandbox-a",
                    workspace=Workspace("sandbox-a", "/sandbox", tree, prompt),
                    runtime=runtime, runtime_digest=comparison.hash_json(asdict(runtime)),
                    worker=client, editor=editor, now_ns=25, deadline_ns=80)

    def test_each_profile_and_arm_uses_the_reviewed_input(self):
        for profile in self.stage.plan["participants"]:
            for arm in ("stock", "minsky"):
                provider = profile["provider"]
                with self.subTest(provider=provider, arm=arm, model=profile["modelCandidate"]):
                    inputs = self.inputs(provider, arm, profile["modelCandidate"])
                    value = command.prepare(**inputs)
                    argv = value.argv
                    prompt = inputs["workspace"].prompt
                    self.assertEqual((value.blind_id, value.sandbox, value.deadline_ns),
                                     (self.key, "sandbox-a", 80))
                    self.assertEqual((value.cwd, value.uid, value.gid), ("/sandbox", 10001, 10002))
                    self.assertEqual(argv[0], inputs["runtime"].binary)
                    self.assertNotIn(prompt.strip(), repr(value))
                    self.assertNotIn("scripted", repr(argv))
                    self.assertNotIn("--dangerously-bypass-hook-trust", argv)
                    flag = "-m" if provider == "codex" else "--model"
                    self.assertEqual(argv[argv.index(flag) + 1], profile["modelCandidate"])
                    if provider == "gemini":
                        self.assertNotIn(prompt, argv)
                        self.assertEqual(json.loads(value.stdin), {"event": "user", "message": {"content": prompt}})
                        self.assertEqual(value.stdin.count(b"\n"), 1)
                        self.assertEqual(argv[-4:], ("--output-format", "stream-json",
                                                     "--input-format", "stream-json"))
                        self.assertNotIn("--effort", argv)
                        self.assertEqual(json.loads(argv[argv.index("--settings") + 1]), {"useG1Credits": False})
                        continue
                    self.assertEqual(argv[-2:], ("--", prompt))
                    self.assertEqual(value.stdin, b"")
                    if provider == "claude":
                        self.assertEqual(argv[argv.index("--effort") + 1], "low")
                        self.assertIn("--strict-mcp-config", argv)
                        servers = json.loads(argv[argv.index("--mcp-config") + 1])["mcpServers"]
                        self.assertEqual(set(servers), {"minsky"} if arm == "minsky" else set())
                        self.assertEqual("--safe-mode" in argv, arm == "stock")
                        self.assertIn("WebSearch", argv)
                        self.assertIn("WebFetch", argv)
                    else:
                        self.assertIn('model_reasoning_effort="low"', argv)
                        self.assertEqual(argv[argv.index("-s") + 1], "danger-full-access")
                        self.assertIn("--json", argv)

    def test_wrong_task_workspace_or_deadline_never_prepares(self):
        args = self.inputs("codex", "minsky")
        view, trial = args["workspace"], args["trial"]
        bad = (dict(workspace=replace(view, sandbox="other")), dict(workspace=replace(view, root="/testbed")),
               dict(workspace=replace(view, tree="d" * 40)), dict(workspace=replace(view, prompt=view.prompt.rstrip())),
               dict(blind_id="f" * 32), dict(commitment="c" * 64), dict(now_ns=True),
               dict(now_ns=80), dict(deadline_ns=101), dict(trial=dict(trial, launch=True)),
               dict(trial=dict(trial, arm="stock")), dict(trial=dict(trial, stagingSha256="a" * 64)),
               dict(trial=dict(trial, profile=dict(trial["profile"], effort="high"))),
               dict(settings=dict(args["settings"], agentSeconds=1100)))
        for index, change in enumerate(bad):
            with self.subTest(index=index), self.assertRaises(ValueError):
                command.prepare(**(args | change))

    def test_runtime_substitution_and_unreviewed_config(self):
        args = self.inputs("claude", "minsky")
        runtime = args["runtime"]
        for field in ("binary_sha256", "config_sha256"):
            with self.subTest(field=field), self.assertRaises(ValueError):
                command.prepare(**(args | dict(runtime=replace(runtime, **{field: "c" * 64}))))
        for change in (dict(version="unknown"), dict(version="1.2.4"), dict(arm="stock"),
                       dict(binary="/sandbox/claude"), dict(binary_sha256="not a digest"),
                       dict(provider="gemini"), dict(relay=None), dict(relay="/opt/../sandbox/bun")):
            bad = replace(runtime, **change)
            with self.subTest(change=change), self.assertRaises(ValueError):
                command.prepare(**(args | dict(runtime=bad, runtime_digest=comparison.hash_json(asdict(bad)))))

    def test_same_mount_and_both_aliases_are_required(self):
        args = self.inputs("claude", "stock")
        view = args["editor"]
        for change in (dict(alias=(7, 51)), dict(root=(7, 53)), dict(project="other"), dict(immutable=1),
                       dict(immutable=False), dict(tree="e" * 40), dict(alias=(True, 1), root=(True, 1))):
            with self.subTest(change=change), self.assertRaises(ValueError):
                command.prepare(**(args | dict(editor=replace(view, **change))))

    def test_completion_allows_task_edits_but_refuses_a_replaced_root_or_copy(self):
        args = self.inputs("gemini", "minsky")
        value = command.prepare(**args)
        worker, editor = (replace(args[k], tree="9" * 40) for k in ("worker", "editor"))
        self.assertTrue(command.same_project(value, worker, editor))
        for bad in (args["editor"], replace(editor, root=(7, 53), alias=(7, 53)),
                    replace(editor, project="other"), replace(editor, immutable=False)):
            with self.assertRaises(ValueError):
                command.same_project(value, worker, bad)

    def test_real_supervisor_binds_command_and_return_to_the_claimed_workspace(self):
        for provider in ("codex", "claude", "gemini"):
            for fault in ("", "wrong-client", "replaced", "no-confirm", "replay", "late", "no-claim", "rewind"):
                with self.subTest(provider=provider, fault=fault):
                    a = self.inputs(provider, "minsky")
                    review, observed = self.intervention(a)
                    records = streams.RetainedTests.records(self)
                    # The original test double supplied a verdict. Feed the independent observations instead.
                    records["evidence"].pop("treatment")
                    inputs = self.args.copy()
                    inputs.update(controls=review["controls"], controls_digest=review["digest"],
                                  intervention=lambda _: observed)
                    del inputs["collect"]
                    del inputs["execute"]
                    if fault == "no-claim":
                        inputs["claim"] = lambda trial: False

                    if fault == "rewind":
                        after_claim = iter((25, 24))

                        def reversed_at_start():
                            if self.calls and self.calls[-1][0] == "claim":
                                return next(after_claim, 25)
                            return self.clock()

                        inputs["clock_ns"] = reversed_at_start

                    def inspect(key, sandbox, deadline):
                        self.assertEqual((key, sandbox, deadline), (self.key, "sandbox-a", 100))
                        self.calls.append(("inspect", key))
                        runtime, worker, editor = a["runtime"], a["worker"], a["editor"]
                        if fault == "wrong-client":
                            runtime = replace(runtime, binary_sha256="e" * 64)
                        if fault == "replaced" and any(c[0] == "client" for c in self.calls):
                            editor = replace(editor, root=(9, 99), alias=(9, 99))
                        return runtime, worker, editor

                    def execute(value, confirm):
                        self.calls.append(("client", value.blind_id))
                        self.assertEqual(value.blind_id, self.key)
                        if fault != "no-confirm":
                            confirm()
                        if fault == "replay":
                            with self.assertRaises(ValueError):
                                confirm()
                        if fault == "late":
                            return replace(self.exit, retrieval=replace(self.exit.retrieval, retrieved_ns=100))
                        return self.exit

                    def read(key):
                        self.calls.append(("read", key))
                        return capture.Retained(**records)

                    def deliver():
                        return command.run_command(
                            self.stage.plan, self.key, runtime_digest=a["runtime_digest"],
                            inspect=inspect, execute=execute, read=read, **inputs)

                    if fault == "no-claim":
                        with self.assertRaises(ValueError):
                            deliver()
                        self.assertFalse(self.calls)
                        continue
                    result = deliver()
                    actions = [call[0] for call in self.calls]
                    if fault == "rewind":
                        self.assertEqual(actions, ["claim", "revoke", "retire", "read"])
                        self.assertIsNone(result["handoff"])
                        continue
                    self.assertEqual(actions[:2], ["claim", "inspect"])
                    self.assertEqual(actions[-3:], ["revoke", "retire", "read"])
                    self.assertEqual(actions.count("client"), int(fault != "wrong-client"))
                    if fault:
                        self.assertIsNone(result["handoff"])
                        self.assertIsNone(result["patch"])
                        self.assertEqual(result["observation"]["observedIds"], self.capture["received"])
                    else:
                        self.assertEqual(actions[2:4], ["client", "inspect"])
                        self.assertEqual(result["handoff"]["blindId"], self.key)
                        self.assertEqual(result["observation"]["status"], "completed")

    def intervention(self, args):
        row = self.stage.row
        return interventions.fixture(
            row["provider"], row["arm"], key=self.key, runtime=args["runtime_digest"],
            policy=self.stage.plan["cases"]["F1"]["toolsSha256"],
            scope=scope_digest(row, self.args["settings_digest"]),
            configured=self.stage.settings["trusted"]["hooks"][row["provider"]])

    def test_control_pair_before_claim_and_independent_observation_after_retirement(self):
        for provider in ("claude", "codex", "gemini"):
            for side in ("stock", "minsky"):
                for fault in ("", "missing", "client", "unsupported", "asserted", "changed", "unreadable"):
                    with self.subTest(provider=provider, arm=side, fault=fault):
                        args = self.inputs(provider, side)
                        review, actual = self.intervention(args)
                        records = streams.RetainedTests.records(self)
                        expected = records["evidence"].pop("treatment")
                        if fault == "asserted":
                            records["evidence"]["treatment"] = expected
                        inputs = self.args.copy()
                        del inputs["collect"]

                        def execute(child, confirm):
                            self.calls.append(("child", child.blind_id))
                            confirm()
                            return self.exit

                        def witness(key):
                            self.assertEqual(key, self.key)
                            self.assertIn(("retire", key), self.calls)
                            if fault == "unreadable":
                                raise OSError("invented unavailable witness")
                            if fault == "client":
                                return replace(actual, client="different")
                            return None if fault == "missing" else actual

                        def deliver():
                            inputs.update(
                                runtime_digest=args["runtime_digest"], execute=execute,
                                inspect=lambda *_: (args["runtime"], args["worker"], args["editor"]),
                                read=lambda _: capture.Retained(**records), intervention=witness,
                                controls=None if fault == "unsupported" else review["controls"],
                                controls_digest="0" * 64 if fault == "changed" else review["digest"])
                            return command.run_command(self.stage.plan, self.key, **inputs)

                        if fault in {"unsupported", "changed"}:
                            with self.assertRaises(ValueError):
                                deliver()
                            self.assertEqual(self.calls, [])
                            continue
                        result = deliver()
                        self.assertEqual([x[0] for x in self.calls], ["claim", "child", "revoke", "retire"])
                        self.assertEqual(result["observation"]["observedIds"], self.capture["received"])
                        if fault:
                            self.assertIsNone(result["handoff"])
                            self.assertIsNone(result["patch"])
                        else:
                            self.assertEqual(result["observation"]["treatment"], expected)
                            self.assertEqual(result["handoff"]["blindId"], self.key)
