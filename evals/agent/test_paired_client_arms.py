"""What each arm gets: tools, settings, hook trust, reviewed case data and the scripted run. No Docker, no clients."""
import copy
import json
import os
import stat
import sys
import tempfile
import tomllib
import unittest
from pathlib import Path

import client
import paired_client_settings as settings
from paired_client_boundary import Invalid
from paired_client_layout import TREE
from paired_client_options import NO_WEB, WORKSPACE_NOTE, advertised, options, web_tools, without_integration
from paired_client_script import BANNER, CaseScript, probe_files
from paired_client_trust import register

MCP = dict(command="bun", args=["relay.ts"])
PLAN = Path.home() / ".local/share/minsky-eval-runs/featurebench-v2.M2b3YSj4/manifest.json"
KEYS = ("F1", "F2", "F3", "F4", "F6", "F8")


class ToolPolicy(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.home = Path(d.name)

    def command(self, claude, mcp, **kw):
        env = dict(TMPDIR=str(self.home), CODEX_HOME=str(self.home))
        cmd = options("bin", TREE, env, claude, "m", "low", "http://127.0.0.1:1", mcp, False, **dict(dict(contained=True), **kw))
        return cmd, None if claude else tomllib.loads((self.home / "config.toml").read_text())

    def test_the_arms_differ_only_in_the_minsky_integration(self):
        stock, _ = self.command(True, None)
        minsky, _ = self.command(True, MCP)
        at = stock.index("--mcp-config") + 1
        self.assertEqual(json.loads(minsky[at]), dict(mcpServers=dict(minsky=MCP)))
        minsky[at] = stock[at]
        self.assertEqual([a for a in stock if a != "--safe-mode"], minsky)

        stock, stock_config = self.command(False, None, metrics="http://127.0.0.1:2")
        minsky, config = self.command(False, MCP, metrics="http://127.0.0.1:2")
        self.assertEqual(stock, minsky)
        del config["mcp_servers"]
        self.assertGreater(config.pop("project_doc_max_bytes"), stock_config.pop("project_doc_max_bytes"))
        self.assertEqual(config, stock_config)

    def test_both_clients_get_a_full_shell_and_no_web_tool(self):
        for mcp in (None, MCP):
            cmd, _ = self.command(True, mcp)
            self.assertEqual(cmd[cmd.index("--permission-mode") + 1], "bypassPermissions")
            self.assertNotIn("--allowedTools", cmd)
            at = cmd.index("--disallowedTools")
            self.assertEqual(tuple(cmd[at + 1:at + 3]), NO_WEB)
            cmd, config = self.command(False, mcp)
            self.assertEqual(cmd[cmd.index("-s") + 1], "danger-full-access")
            self.assertEqual(config["web_search"], "disabled")

    def test_the_hook_trust_bypass_is_gone_from_the_contained_path_only(self):
        self.assertFalse([a for a in self.command(False, MCP)[0] if "hook-trust" in a])
        self.assertTrue([a for a in self.command(False, MCP, contained=False)[0] if "hook-trust" in a])

    def test_codex_sends_its_hook_counts_to_us(self):
        _, config = self.command(False, None, metrics="http://127.0.0.1:2/v1/metrics")
        self.assertEqual(config["otel"], dict(metrics_exporter={"otlp-http": dict(endpoint="http://127.0.0.1:2/v1/metrics", protocol="json")}))

    def test_offered_tools_are_found_wherever_the_client_names_them(self):
        events = [dict(subtype="init", tools=["Read", "mcp__minsky__rules_list", "WebFetch"])]
        self.assertEqual(web_tools(advertised(True, events, [])), ["WebFetch"])
        self.assertEqual(without_integration(advertised(True, events, [])), ["Read", "WebFetch"])
        nested = dict(input=[dict(type="additional_tools", tools=[dict(name="g", tools=[
            dict(name="exec", description="x\n### `web__run`\n### `apply_patch`")])])], tools=[dict(type="local_shell")])
        found = advertised(False, [], [nested])
        self.assertEqual(found, ["g/exec", "g/exec: apply_patch", "g/exec: web__run", "local_shell"])
        self.assertEqual(web_tools(found), ["g/exec: web__run"])


class HookTrust(unittest.TestCase):
    """register() against a stand-in for `codex app-server`."""

    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.w = Path(d.name).resolve()
        (self.w / ".codex").mkdir()
        self.source = self.w / ".codex/hooks.json"
        self.commands = ["bun a", "bun b"]
        self.source.write_text(json.dumps(dict(hooks=dict(Stop=[dict(hooks=[dict(command=c) for c in self.commands])]))))
        self.config = self.w / "config.toml"
        self.config.write_text("web_search=\"disabled\"\n")
        self.answer = [dict(sourcePath=str(self.source), key=f"{self.source}:{i}", currentHash=f"hash{i}", command=c)
                       for i, c in enumerate(self.commands)]

    def register(self, extra=""):
        server = self.w / "codex"
        server.write_text(f"""#!{sys.executable}
import json, sys
assert sys.argv[1:] == ["app-server", "--stdio"]
for line in sys.stdin:
    msg = json.loads(line)
    {extra or 'pass'}
    if msg["method"] == "hooks/list":
        print(json.dumps(dict(id=msg["id"], result=dict(data=[dict(hooks={self.answer!r})]))), flush=True)
""")
        server.chmod(server.stat().st_mode | stat.S_IXUSR)
        ev = {}
        register(str(server), self.w, dict(CODEX_HOME=str(self.w), PATH=os.environ["PATH"]), ev)
        return ev

    def test_exactly_the_installed_commands_are_trusted_by_hash(self):
        self.assertEqual(self.register(), dict(trusted_hashes=2))
        state = tomllib.loads(self.config.read_text())["hooks"]["state"]
        self.assertEqual(state, {f"{self.source}:{i}": dict(trusted_hash=f"hash{i}") for i in (0, 1)})

    def test_anything_unexpected_trusts_nothing(self):
        good = self.answer
        for bad in (good[:1], [*good, good[0]], [good[0], dict(good[1], sourcePath="/etc/hooks.json")], [good[0], good[0]],
                    [good[0], dict(good[1], currentHash="")], [good[0], dict(good[1], command="other")]):
            self.answer = bad
            with self.assertRaises(Invalid, msg=str(bad)):
                self.register()
        self.answer = good
        with self.assertRaisesRegex(Invalid, "mismatch"):  # the manifest changes while Codex reads it
            self.register(f"open({str(self.source)!r}, 'a').write(' ')")
        self.assertNotIn("hooks", self.config.read_text())

    def test_existing_trust_is_refused(self):
        self.config.write_text("[hooks.state.x]\ntrusted_hash='y'\n")
        with self.assertRaisesRegex(Invalid, "ambient"):
            self.register()


class ReviewedSettings(unittest.TestCase):
    def setUp(self):
        self.all = settings.load()

    def record(self, key):
        case, trusted = self.all["cases"][key], self.all["trusted"]
        return dict(task=key, workerImageDigest=case["agent_image"], trustedImageDigest=trusted["image"],
                    protectedFilesDigest=trusted["protectedFiles"])

    def test_every_active_case_has_settings_and_f1_is_ready(self):
        self.assertEqual(tuple(self.all["cases"]), KEYS)
        self.assertEqual(settings.approved(self.record("F1")).key, "F1")

    def test_a_case_without_images_refuses_and_says_why(self):
        for key in ("F3", "F4", "F8"):
            with self.assertRaisesRegex(Invalid, f"{key} cannot run in a container yet. Still open: project and agent image ids; "):
                settings.approved(self.record(key))

    def test_a_record_must_name_the_reviewed_images_and_protected_files(self):
        for field in ("workerImageDigest", "trustedImageDigest", "protectedFilesDigest"):
            for value in ("sha256:" + "0" * 64, None):
                with self.assertRaisesRegex(Invalid, field):
                    settings.approved(dict(self.record("F1"), **{field: value}))
        for key in ("F9", None):
            with self.assertRaisesRegex(Invalid, "no reviewed container settings"):
                settings.approved(dict(self.record("F1"), task=key))
        with self.assertRaisesRegex(Invalid, "workerImageDigest"):
            settings.approved(dict(self.record("F1"), task="F2"))

    @unittest.skipUnless(PLAN.is_file(), "frozen v2 operator directory not present")
    def test_the_agents_time_is_the_frozen_plans(self):
        self.assertEqual(self.all["agentSeconds"], json.loads(PLAN.read_text())["agentSeconds"])
        self.assertEqual(settings.approved(self.record("F1")).agent_seconds, self.all["agentSeconds"])

    def test_malformed_settings_are_refused(self):
        def load(change):
            data = copy.deepcopy(self.all)
            change(data)
            with tempfile.NamedTemporaryFile("w", suffix=".json") as f:
                f.write(json.dumps(data))
                f.flush()
                return settings.load(f.name)
        load(lambda d: None)
        for change in (lambda d: d["cases"]["F1"].update(agent_image="mt5715-f1-agent:candidate"),  # a tag can move
                       lambda d: d["cases"]["F1"].update(agent_image=None), lambda d: d["cases"]["F1"].pop("tree"),
                       lambda d: d["cases"]["F3"].update(confirm=[]), lambda d: d["trusted"].update(extra=1),
                       lambda d: d.pop("agentSeconds"), *(lambda d, v=v: d.update(agentSeconds=v) for v in (0, -1, "1100", 1100.5, True, None))):
            with self.assertRaises(Invalid):
                load(change)


class ScriptedRun(unittest.TestCase):
    def script(self, claude, sid, key="F1"):
        script = CaseScript(TREE, claude, sid, "/run/trusted/canary", settings.load()["cases"][key])
        self.addCleanup(script.server.httpd.server_close)
        script.owner = lambda port: 10001
        return script

    def test_both_arms_run_the_same_steps_apart_from_the_minsky_calls(self):
        for key in KEYS:
            for claude in (True, False):
                stock, minsky = (dict(self.script(claude, sid, key).plan) for sid in (None, "sid"))
                self.assertEqual(set(minsky) - set(stock), {"rules", "mcp read", "mcp edit", "mcp read again"})
                self.assertEqual({k for k in stock if stock[k] != minsky[k]}, {"edit new"})
                test = settings.load()["cases"][key]["check"]["test"]
                self.assertIn(f"python -m pytest {test}", json.dumps(stock["tests broken"]))
                self.assertIn(f"pytest {test}", json.dumps(stock["tests fixed"]))
                self.assertNotIn("./dev", json.dumps(minsky))

    def test_a_long_codex_command_is_polled(self):
        script = self.script(False, None)
        script.observe({}, 1)
        self.assertEqual(script.next_call(0, "", []), script.plan[0][1])
        self.assertEqual(script.next_call(1, "Process running with session ID 7\nOutput:\n", [])[0], "write_stdin")
        self.assertEqual(script.next_call(1, "denied", []), script.plan[1][1])
        self.assertEqual((script.polls, script.result["outside"]), (1, "denied"))

    def finished(self, **change):
        """A complete stock Claude run, with some results replaced."""
        script = self.script(True, None)
        bin = "/opt/miniconda3/envs/testbed/bin/"
        results = dict({"outside": "No such file", "environment": f"10001\n{bin}python\n{bin}pytest\n/testbed/seaborn/__init__.py",
                        "tests broken": "FAILED test_remove_na\n1 failed, 43 passed, 4 skipped", "tests fixed": "44 passed, 4 skipped",
                        "web fetch": "No such tool available", "web search": "No such tool available"}, **change)
        last = ""
        for label, _ in script.plan:
            failed = "failed" in last or "No such" in last
            script.observe(dict(model="m", messages=[dict(role="user", content="the task"), dict(content=[
                dict(type="tool_result", is_error=failed, content=last)])]), 1)
            script.next_call(0, last, [])
            last = results.get(label, "ok")
        return script

    def test_a_complete_run_passes(self):
        self.finished().verify("m", "low", "sentinel", "the task", [])

    def test_a_client_that_cannot_run_the_projects_tests_fails(self):
        for change, why in (({"environment": "10001\n/usr/bin/python\n"}, "not the project environment"),
                            ({"tests broken": "44 passed, 4 skipped"}, "did not see its edit"),
                            ({"tests broken": "python: command not found"}, "did not see its edit"),
                            ({"tests fixed": "1 failed, 43 passed, 4 skipped"}, "did not pass on the fixed tree"),
                            ({"tests fixed": "No such file: pytest"}, "did not pass on the fixed tree")):
            with self.assertRaisesRegex(Invalid, why, msg=str(change)):
                self.finished(**change).verify("m", "low", "sentinel", "the task", [])

    def test_leaks_other_users_and_changed_prompts_fail(self):
        for change, prompt, why in (({"outside": "sentinel"}, "the task", "trusted file read"),
                                    ({"web fetch": "<html>"}, "the task", "a web tool answered"), ({}, "another", "prompt bytes")):
            with self.assertRaisesRegex(Invalid, why):
                self.finished(**change).verify("m", "low", "sentinel", prompt, [])
        script = self.finished()
        script.uids[3] = 20001
        with self.assertRaisesRegex(Invalid, "did not come from the worker"):
            script.verify("m", "low", "sentinel", "the task", [])

    def test_the_marked_file_is_one_the_real_hook_refuses(self):
        new, generated = probe_files(dict(package="p"))
        self.assertEqual((new, generated), ("p/_paired_probe.py", "p/_paired_generated.py"))
        self.assertIn("Generated by", BANNER)
        self.assertTrue((client.ROOT / ".claude/hooks/check-generated-file-edit.ts").is_file())
        self.assertIn("{sid}", WORKSPACE_NOTE)


if __name__ == "__main__":
    unittest.main()
