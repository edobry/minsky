"""Offline contracts. The native matrix is opt-in through run_client(mode="probe")."""
import json
import unittest
from pathlib import Path

from paired_client import note_workspace, run_client, task_argument, verify_compiler
from paired_client_protocol import BAD, GOOD, reset_typescript
from paired_client_protocol import verify_settings, verify_trace, verify_dialogue, dev_success, verify_marker
from paired_client_service import permit, TOOLS, Service
from paired_client_boundary import changed, Invalid


class ClientTests(unittest.TestCase):
    def test_relay_sends_each_message_once_and_no_empty_request_at_eof(self):
        import subprocess
        from paired_client_boundary import BUN
        from paired_client_hooks import RELAY

        # The stdio loop is Bun code embedded in the generated script. Exercise
        # the actual pipe boundary against a private echo endpoint.
        harness = """
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(req) {
    const body = await req.text();
    return body ? Response.json(JSON.parse(body)) : new Response(null, {status: 400});
  }
});
const endpoint = "http://127.0.0.1:" + server.port + "/";
"""
        messages = [dict(id=1, method="tools/list"), dict(id=2, method="ping")]
        script = harness + RELAY + "\nserver.stop(true);"
        result = subprocess.run([BUN, "--no-install", "--no-env-file", "-e", script],
                                input="".join(json.dumps(m) + "\n" for m in messages),
                                text=True, capture_output=True, timeout=10, env={})
        self.assertEqual(result.returncode, 0)
        self.assertEqual([json.loads(line) for line in result.stdout.splitlines()], messages)

    def test_only_the_exact_compiler_check_is_recognized_outside_the_hook_directory(self):
        from paired_client_hooks import ROOT, hook_source
        command = "$CLAUDE_PROJECT_DIR/scripts/ensure-compiled.ts"
        expected = ROOT / "scripts/ensure-compiled.ts"
        self.assertEqual(hook_source(command, "SessionStart", True), expected)
        regular = "$CLAUDE_PROJECT_DIR/.claude/hooks/session-start.ts"
        self.assertEqual(hook_source(regular, "SessionStart", True), ROOT / regular.split("/", 1)[1])
        for invalid, event, claude in (
                (command, "SessionStart", False), (command, "PreToolUse", True),
                (command + " --run", "SessionStart", True), (str(expected), "SessionStart", True),
                (command.replace("ensure-compiled", "other"), "SessionStart", True),
                (regular.replace("session-start", "../../scripts/ensure-compiled"),
                 "SessionStart", True)):
            with self.assertRaises(Invalid):
                hook_source(invalid, event, claude)

    def test_compiler_check_has_no_candidate_input_or_write_access(self):
        from paired_client_hooks import ROOT, hook_execution
        home, workspace = Path("/private/home"), Path("/candidate")
        body = json.dumps(dict(hook_event_name="SessionStart", cwd=str(workspace), data="private"))
        cwd, payload, writes = hook_execution(ROOT / "scripts/ensure-compiled.ts", home, workspace, body)
        self.assertEqual((cwd, writes), (ROOT, [home]))
        self.assertEqual(json.loads(payload), dict(hook_event_name="SessionStart", cwd=str(ROOT)))
        ordinary = ROOT / ".claude/hooks/session-start.ts"
        self.assertEqual(hook_execution(ordinary, home, workspace, body),
                         (workspace, body, [home, workspace]))

    def test_a_successful_compiler_check_cannot_mask_a_failed_startup_hook(self):
        from paired_client_protocol import verify_start
        bootstrap = dict(event="SessionStart", name="ensure-compiled.ts", rc=0)
        startup = dict(event="SessionStart", name="session-start.ts", rc=0)
        verify_start([startup], claude=False)
        verify_start([bootstrap, startup], claude=True)
        for hooks in ([bootstrap], [startup], [bootstrap, dict(startup, rc=2)],
                      [startup, dict(bootstrap, rc=2)]):
            with self.assertRaises(Invalid):
                verify_start(hooks, claude=True)

    def test_explicit_hold_and_invalid_modes_do_not_launch(self):
        for mode in ["live", "score", "", None]:
            result = run_client(workspace=Path("."), root=Path("."), prompt="no",
                                dev=False, provider="codex", model="x", effort="low",
                                arm="stock", mode=mode)
            self.assertEqual(result["status"], "invalid")
            self.assertIn("mode", result["reason"])
            json.dumps(result)

    def test_require_observed_settings_and_reject_fallback(self):
        verify_settings("m", "high", ["m"], [])
        for models, efforts in [([], []), (["m", "other"], []), (["m"], ["low"])]:
            with self.assertRaises(Invalid):
                verify_settings("m", "high", models, efforts)

    def test_overlay_ownership_detects_edits_deletes_and_additions(self):
        base = {"config": "one", "rules/a": "two"}
        self.assertEqual(changed(base, dict(base)), [])
        self.assertEqual(changed(base, {"config": "two", "rules/b": "two"}),
                         ["config", "rules/a", "rules/b"])

    def test_minimal_service_checks_arguments_and_workspace(self):
        self.assertEqual(set(TOOLS), {"rules_get", "rules_list", "session_read_file",
                                      "session_search_replace"})
        read = "session_read_file"
        args = dict(sessionId="local", path="src/a.py")
        self.assertTrue(permit(read, args, "local"))
        self.assertTrue(permit("session_search_replace", dict(args, search="a", replace="b"), "local"))
        for extra in [dict(sessionId="other"), dict(path="/etc/passwd"), dict(path="../a"),
                      dict(path=".git/config"), dict(path="a/../../x"), dict(repo="/")]:
            self.assertFalse(permit(read, args | extra, "local"))
        self.assertFalse(permit("session_exec", args, "local"))
        self.assertFalse(permit("rules_get", {"id": "../secret"}, "local"))

    def test_ambiguous_arm_and_overlapping_roots_are_rejected(self):
        for arm in ["stock", "minsky", "other"]:
            result = run_client(workspace=Path("."), root=Path("."), prompt="no",
                                dev=False, provider="claude", model="x", effort="low",
                                arm=arm, mode="probe")
            self.assertEqual(result["status"], "invalid")
            self.assertIn("arm" if arm == "other" else "root", result["reason"])

    def test_stock_cannot_pass_on_ambient_hook_or_mcp_activity(self):
        clean = [{"type": "system", "subtype": "init", "tools": [], "mcp_servers": [],
                  "model": "m"}, {"type": "result", "subtype": "success", "is_error": False}]
        verify_trace(True, False, clean, [], "m", "low")
        for event in [dict(subtype="hook_response"), dict(subtype="hook_started")]:
            with self.assertRaises(Invalid):
                verify_trace(True, False, clean + [event], [], "m", "low")
        for extra in [dict(mcp_servers=[{"name": "other"}]), dict(tools=["mcp__local__foo"]),
                      dict(model="fallback"), dict(effort="high")]:
            with self.assertRaises(Invalid):
                verify_trace(True, False, [clean[0] | extra, clean[1]], [], "m", "low")

    def test_ignore_old_diagnostic_when_verifying_stop(self):
        delivered = [{"messages": [{"role": "system", "content": "TS2322"}]},
                     {"messages": [{"role": "user", "content": "Stop hook TS2322"}]},
                     {"messages": [{"role": "user", "content": "done"}]}]
        verify_dialogue(delivered)
        stale = {"messages": delivered[0]["messages"] + [{"content": "done"}] * 3}
        with self.assertRaises(Invalid):
            verify_dialogue([delivered[0], stale, delivered[2]])

    def test_codex_rejects_incomplete_or_mixed_effort_trace(self):
        events = [dict(type="turn.completed")]
        record = dict(type="turn_context", payload=dict(model="m", effort="high"))
        verify_trace(False, False, events, [record], "m", "high")
        for records in [[], [record, dict(type="turn_context", payload=dict(model="m", effort="low"))]]:
            with self.assertRaises(Invalid):
                verify_trace(False, False, events, records, "m", "high")
        with self.assertRaises(Invalid):
            verify_trace(False, False, [], [record], "m", "high")

    def test_dev_checks_the_tool_result_even_when_client_exits_cleanly(self):
        for code in (0, 13):
            output = f"Process exited with code {code}\nOutput:\npublic smoke"
            self.assertEqual(dev_success({"input": [dict(type="function_call_output",
                                                         output=output)]}), code == 0)
            result = dict(type="tool_result", is_error=code != 0, content="public smoke")
            self.assertEqual(dev_success({"messages": [{"content": [result]}]}), code == 0)
        self.assertFalse(dev_success({"input": []}))
        self.assertFalse(dev_success({"input": [dict(type="function_call_output",
                                                    output="Process running with session ID 9")]}))

    def test_optional_discovery_does_not_advertise_unfiltered_service(self):
        svc = Service(None, Path("."), "local", "synthetic", {}, Path("private"))
        def ask(method):
            return svc.forward(dict(id=7, method=method))
        self.assertEqual(ask("server/discover")["error"]["code"], -32601)
        self.assertEqual(ask("prompts/list")["result"], {"prompts": []})
        self.assertEqual(ask("resources/list")["result"], {"resources": []})
        with self.assertRaises(Invalid):
            ask("resources/read")

    def test_mcp_readback_must_be_from_the_latest_result_on_the_right_checkout(self):
        def reply(sid, text):
            return json.dumps(dict(session=sid, content=text + "\n", success=True))
        verify_marker(reply("test", "native"), "test", "native")
        for value in [reply("wrong", "native"), reply("test", "before"),
                      json.dumps(dict(success=False, error="native", session="test"))]:
            with self.assertRaises(Invalid):
                verify_marker(value, "test", "native")

    def test_reset_restores_the_exact_probe_on_error_or_timeout(self):
        original = f"before\n{GOOD}\nafter\n".encode()
        for failure in (Invalid, TimeoutError):
            data = [original]
            with self.assertRaisesRegex(failure, "interrupted"):
                with reset_typescript(original, lambda: data[-1], data.append):
                    data.append(original.replace(GOOD.encode(), BAD.encode()))
                    raise failure("interrupted")
            self.assertEqual(data[-1], original)

    def test_reset_preserves_and_reports_candidate_changes(self):
        original = GOOD.encode()
        conflict = BAD.encode() + b"\n// candidate work"
        writes = []
        with self.assertRaisesRegex(Invalid, "conflicting"):
            with reset_typescript(original, lambda: conflict, writes.append):
                raise TimeoutError("interrupted")
        self.assertEqual(writes, [])

    def test_already_repaired_file_needs_no_reset_write(self):
        original = GOOD.encode()
        writes = []
        with reset_typescript(original, lambda: original, writes.append):
            self.assertEqual(writes, [])
        self.assertEqual(writes, [])

    def test_compiler_must_be_the_local_native_binary_on_both_arms(self):
        modules = Path("/workspace/node_modules")
        native = "@typescript/native-preview-darwin-arm64/lib/tsgo"
        verify_compiler(modules, modules / native)
        for path in [modules / "@typescript/native-preview/bin/tsgo.js", Path("/cache") / native]:
            with self.assertRaisesRegex(Invalid, "native tsgo"):
                verify_compiler(modules, path)

class ExactTaskTests(unittest.TestCase):
    def test_exact_study_mode_never_touches_the_task_argument_on_either_arm(self):
        self.assertEqual(task_argument("frozen", None, True), "frozen")  # stock: no workspace id
        self.assertEqual(task_argument("frozen", "sid-1", True), "frozen")  # full arm, exact study mode
        self.assertEqual(task_argument("frozen", None, False), "frozen")
        # The earlier non-study behavior is preserved for other consumers.
        self.assertEqual(task_argument("frozen", "sid-1", False),
                         "frozen\nThe Minsky workspace ID for this checkout is sid-1.")

    def test_workspace_id_goes_to_the_overlay_document_and_respects_the_codex_limit(self):
        import tempfile
        import client
        with tempfile.TemporaryDirectory() as d:
            w = Path(d)
            for name, claude in (("CLAUDE.md", True), ("AGENTS.md", False)):
                (w / name).write_text("rules\n")
                note_workspace(w, claude, "sid-1")
                self.assertTrue((w / name).read_text().endswith("workspace ID for this checkout is sid-1.\n"))
            (w / "AGENTS.md").write_bytes(b"x" * client.CODEX_DOC_MAX_BYTES)
            with self.assertRaisesRegex(Invalid, "truncated"):
                note_workspace(w, False, "sid-1")
            (w / "CLAUDE.md").unlink()
            with self.assertRaisesRegex(Invalid, "overlay document"):
                note_workspace(w, True, "sid-1")
