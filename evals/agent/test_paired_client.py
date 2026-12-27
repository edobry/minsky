"""Offline contracts. The native matrix is opt-in through run_client(mode="probe")."""
import json
import unittest
from dataclasses import replace
from datetime import datetime, timedelta
from pathlib import Path

from paired_client import options, note_workspace, run_client, task_argument, verify_compiler
from paired_client_protocol import BAD, GOOD, reset_typescript
from paired_client_protocol import verify_settings, verify_trace, verify_dialogue, dev_success, verify_marker
from paired_client_service import permit, TOOLS, Service
from paired_client_boundary import changed, Invalid
from memory.pilot import Evidence
from memory.run import assign
from memory.test_run import digest, manifest


class MemoryReadTests(unittest.TestCase):
    PROMPT = "Which convention applies?"
    OTHER = "00000000-0000-4000-8000-000000000003"
    QUERY = "private probe query"
    BODY = "use the amber fixture"

    @classmethod
    def trial(cls, provider="codex", policy="E"):
        from paired_client_memory import FrozenPage, MemoryTrial, RankedHit
        data = json.loads(manifest())
        case = data["inputs"][0]
        case["request_digest"] = digest(cls.PROMPT)
        raw = json.dumps(data)
        order = assign(raw)["orders"][provider][case["family"]]
        at = datetime.fromisoformat(case["corpus_at"])
        first = Evidence("00000000-0000-4000-8000-000000000001", "r1", at, "past_work", "older")
        second = replace(first, key=first.key[:-1] + "2", revision="r2", source="correction",
                         body=cls.BODY)
        active = (first, second, replace(first, key=cls.OTHER))
        hits = (RankedHit(first.key, first.revision, 1, "first"),
                RankedHit(second.key, second.revision, .8, "second"))
        page = FrozenPage(case["family"], case["corpus_digest"], cls.QUERY, 3,
                          active, hits, issue="index-gap")
        return MemoryTrial(raw, digest(raw), case["family"], provider, order.index(policy) + 1,
                           None if policy == "A" else page)

    @staticmethod
    def bind(trial, **changes):
        from paired_client_memory import bind
        args = dict(provider=trial.provider, arm="minsky", prompt=MemoryReadTests.PROMPT,
                    exact_task=True)
        return bind(trial, **(args | changes))

    @staticmethod
    def service(reads=None):
        class PrivateService(Service):
            def rpc(self, method, params):
                if method != "tools/list":
                    raise AssertionError("memory must never reach ambient MCP")
                # A broad registry must not supply either the schema or the results for memory.
                names = [*TOOLS, "memory_search", "memory_get", "memory_delete", "session_exec"]
                return dict(result=dict(tools=[dict(name=n, description="ambient") for n in names]))
        return PrivateService(None, Path("."), "local", "synthetic", dict(calls=[]), reads=reads)

    @staticmethod
    def call(service, name, args):
        req = dict(id=13, method="tools/call", params=dict(name=name, arguments=args))
        reply = service.forward(req)
        if (reply["jsonrpc"], reply["id"]) != ("2.0", 13):
            raise AssertionError("wrong MCP envelope")
        return reply["result"]["content"][0]["text"]

    @staticmethod
    def listing(service):
        reply = service.forward(dict(id=11, method="tools/list"))
        return {t["name"]: t for t in reply["result"]["tools"]}

    def test_default_and_control_do_not_register_or_accept_reads(self):
        for reads in (None, self.bind(self.trial(policy="A"))):
            svc = self.service(reads)
            self.assertEqual(set(self.listing(svc)), set(TOOLS))
            for name in ("memory_search", "memory_get", "memory_patch"):
                with self.assertRaises(Invalid):
                    self.call(svc, name, {})
            self.assertEqual(svc.evidence["calls"], [])

    def test_only_eligible_clients_see_local_schemas_and_the_second_record(self):
        for provider, policy in (("codex", "E"), ("claude", "E"), ("claude", "B")):
            with self.subTest(provider=provider, policy=policy):
                reads = self.bind(self.trial(provider, policy))
                svc = self.service(reads)
                schemas = self.listing(svc)
                self.assertEqual(set(schemas), {*TOOLS, "memory_search", "memory_get"})
                for name, keys in (("memory_search", {"query", "limit"}), ("memory_get", {"id"})):
                    schema = schemas[name]["inputSchema"]
                    self.assertEqual(set(schema["properties"]), keys)
                    self.assertEqual(set(schema["required"]), keys)
                    self.assertFalse(schema["additionalProperties"])
                prefix = "mcp__minsky__" if provider == "claude" else "mcp__minsky/"
                steps = reads.steps(prefix)
                self.assertEqual(steps[0], (prefix + "memory_search", dict(query=self.QUERY, limit=3)))
                search = self.call(svc, "memory_search", steps[0][1])
                page = json.loads(search)
                self.assertNotIn("success", page)
                self.assertEqual(page["issue"], "index-gap")
                self.assertEqual([row["score"] for row in page["results"]], [1, .8])
                second = page["results"][1]["record"]
                self.assertEqual(steps[1], (prefix + "memory_get", dict(id=second["id"])))
                detail = self.call(svc, "memory_get", steps[1][1])
                self.assertEqual(json.loads(detail), second)
                self.assertEqual(second["content"], self.BODY)
                reads.verify([search, detail])
                for outputs in ([search], [search, "{}"], [detail, search],
                                [search.replace("amber", "green"), detail], [search, detail + "x"]):
                    with self.assertRaises(Invalid):
                        reads.verify(outputs)
                self.assertEqual(svc.evidence["calls"], ["memory_search", "memory_get"])
                for secret in (self.BODY, self.QUERY, second["id"], "private_comment"):
                    self.assertNotIn(secret, json.dumps(svc.evidence))
                    self.assertNotIn(secret, json.dumps(schemas))

    def test_claude_permission_matches_the_local_registry(self):
        def tools(reads):
            argv = options("claude", Path("."), {"TMPDIR": "."}, True, "m", "low",
                           "http://127.0.0.1", {"command": "relay"}, False, reads=reads)
            return {s for s in argv if s.startswith("mcp__")}
        default = {"mcp__minsky__" + t for t in TOOLS}
        self.assertEqual(tools(None), default)
        self.assertEqual(tools(self.bind(self.trial("claude", "B"))),
                         default | {"mcp__minsky__memory_get", "mcp__minsky__memory_search"})

    def test_scope_is_local_to_the_service_and_depends_on_the_returned_ids(self):
        reads = self.bind(self.trial())
        svc = self.service(reads)
        search, detail = [step[1] for step in reads.steps("")]
        for args in (dict(search, allProjects=True), dict(search, limit=4), dict(search, limit=3.0),
                     dict(query="elsewhere", limit=3), dict(search, queryStdin=True), [], None):
            with self.assertRaises(Invalid):
                self.call(svc, "memory_search", args)
        with self.assertRaises(Invalid):
            self.call(svc, "memory_get", detail)
        self.call(svc, "memory_search", search)
        with self.assertRaises(Invalid):
            self.call(self.service(reads), "memory_get", detail)
        for args in (dict(id=self.OTHER), dict(id=detail["id"][:8]), dict(detail, sessionId="local"),
                     dict(id=[]), {}):
            with self.assertRaises(Invalid):
                self.call(svc, "memory_get", args)
        for name in ("memory_create", "memory_update", "memory_patch", "memory_delete",
                     "memory_similar", "session_exec"):
            with self.assertRaises(Invalid):
                self.call(svc, name, detail)
        self.assertEqual(svc.evidence["calls"], ["memory_search"])

    def test_binding_rejects_missing_unassigned_or_divergent_sources_before_launch(self):
        trial = self.trial()
        control = self.trial(policy="A")
        for changes in (dict(provider="claude"), dict(prompt="different"), dict(arm="stock"),
                        dict(exact_task=False)):
            with self.assertRaises(Invalid):
                self.bind(trial, **changes)
        for bad in (replace(trial, page=None), replace(control, page=trial.page),
                    replace(trial, family="F2"), replace(trial, raw=trial.raw + " "),
                    replace(trial, position=0), replace(trial, position=True),
                    replace(trial, position=3), replace(trial, digest="0"*64)):
            with self.assertRaises(Invalid):
                self.bind(bad)
        for mode, arm in (("live", "minsky"), ("probe", "stock")):
            result = run_client(workspace=Path("."), root=Path("."), prompt=self.PROMPT,
                                dev=False, provider="codex", model="x", effort="low",
                                arm=arm, mode=mode, memory=trial, exact_task=True)
            self.assertEqual(result["status"], "invalid")
            self.assertIn("mode" if mode == "live" else "memory", result["reason"])
            self.assertNotIn(self.QUERY, json.dumps(result))

    def test_detail_keeps_the_search_warning_and_missing_annotations_stay_absent(self):
        trial = self.trial()
        first, second = trial.page.hits
        warning = dict(outcome="stale", note="The original constraint was lifted.")
        page = replace(trial.page, hits=(first, replace(second, **warning)))
        reads = self.bind(replace(trial, page=page))
        svc = self.service(reads)
        outputs = [self.call(svc, name, args) for name, args in reads.steps("")]
        hits = json.loads(outputs[0])["results"]
        self.assertNotIn("staleness", hits[0])
        self.assertEqual(hits[1]["staleness"], warning)
        self.assertEqual(json.loads(outputs[1])["staleness"], warning)
        reads.verify(outputs)
        self.assertNotIn(warning["note"], json.dumps(svc.evidence))

    def test_latest_outputs_cannot_hide_a_second_conflicting_value(self):
        reads = self.bind(self.trial())
        svc = self.service(reads)
        search, detail = [self.call(svc, name, args) for name, args in reads.steps("")]
        with self.assertRaises(Invalid):
            reads.verify([search, '{"content":"substituted",' + detail[1:]])

    def test_probe_does_not_return_the_disposable_service_secret(self):
        trial = self.trial()
        current, *remaining = trial.page.active
        page = replace(trial.page, active=(replace(current, body="synthetic"), *remaining))
        svc = self.service(self.bind(replace(trial, page=page)))
        with self.assertRaises(Invalid):
            self.call(svc, "memory_search", dict(query=self.QUERY, limit=3))
        self.assertEqual(svc.evidence["calls"], [])
        self.assertNotIn("synthetic", json.dumps(svc.evidence))

    def test_one_shot_iterators_cannot_skip_the_snapshot_check(self):
        trial = self.trial()
        first, second, _ = trial.page.active
        later = replace(second, as_of=second.as_of + timedelta(minutes=1))
        with self.assertRaises(Invalid):
            self.bind(replace(trial, page=replace(trial.page, active=iter([first, later]))))

    def test_rejects_ambiguous_stale_future_and_malformed_results(self):
        trial = self.trial()
        page = trial.page
        first, second, other = page.active
        a, b = page.hits
        for changes in (dict(family="F2"), dict(corpus_digest="d"*64), dict(query=" "),
                        dict(active=(first, first, second)), dict(active=(first, other)),
                        dict(active=(first, replace(second, as_of=second.as_of + timedelta(hours=2)))),
                        dict(hits=(a, replace(b, revision="old"))), dict(hits=(a, a)),
                        dict(hits=(a, replace(b, outcome="unsupported"))),
                        dict(hits=(a, replace(b, note="unclassified"))),
                        dict(hits=(a, replace(b, score=float("nan")))), dict(hits=(b, a)),
                        dict(hits=(a,)), dict(hits=[a, b]), dict(limit=1), dict(issue="raw text"),
                        dict(active=(first, replace(second, body=None)))):
            with self.subTest(keys=list(changes)), self.assertRaises(Invalid):
                self.bind(replace(trial, page=replace(page, **changes)))


class ClientTests(unittest.TestCase):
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
        svc = Service(None, Path("."), "local", "synthetic", {})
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
