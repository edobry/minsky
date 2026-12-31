"""The paired controller's scoped memory source and read-only MCP calls."""
import json
import unittest
from collections import Counter
from dataclasses import replace
from datetime import datetime, timedelta
from pathlib import Path

from memory.pilot import Evidence
from memory.run import assign
from memory.test_run import digest, manifest
from paired_client import options, run_client
from paired_client_boundary import Invalid
from paired_client_memory import FrozenPage, MemoryTrial, RankedHit, bind
from paired_client_service import TOOLS, Service


class MemoryReadTests(unittest.TestCase):
    PROMPT = "Which convention applies?"
    OTHER = "00000000-0000-4000-8000-000000000003"
    QUERY = "private probe query"
    BODY = "use the amber fixture"

    @classmethod
    def trial(cls, provider="codex", policy="E"):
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
        return PrivateService(None, Path("."), "local", "synthetic", dict(calls=[]), private=Path("private"), reads=reads)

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

    def test_container_cannot_silently_drop_a_requested_memory_trial(self):
        from paired_client import CONTAINER
        token = CONTAINER.set({"synthetic": True})
        try:
            result = run_client(workspace=Path("."), root=Path("."), prompt=self.PROMPT,
                                dev=False, provider="codex", model="x", effort="low",
                                arm="minsky", mode="probe", memory=self.trial(), exact_task=True)
        finally:
            CONTAINER.reset(token)
        self.assertEqual(result["status"], "invalid")
        self.assertIn("memory", result["reason"])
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

    def test_every_scheduled_position_has_the_expected_read_permissions(self):
        data = json.loads(manifest())
        for case in data["inputs"]:
            case["request_digest"] = digest("prompt " + case["family"])
            case["corpus_digest"] = digest("source " + case["family"])
        raw = json.dumps(data)
        schedule = assign(raw)
        controls = self.trial()
        counts = Counter()
        for case in data["inputs"]:
            family = case["family"]
            for provider, orders in schedule["orders"].items():
                for position, policy in enumerate(orders[family], start=1):
                    with self.subTest(provider=provider, family=family, position=position):
                        page = None if policy == "A" else replace(
                            controls.page, family=family, corpus_digest=case["corpus_digest"])
                        trial = MemoryTrial(raw, digest(raw), family, provider, position, page)
                        reads = self.bind(trial, prompt="prompt " + family)
                        svc = self.service(reads)
                        names = set(self.listing(svc))
                        if policy == "A":
                            self.assertEqual(names, set(TOOLS))
                            for name in ("memory_search", "memory_get"):
                                with self.assertRaises(Invalid):
                                    self.call(svc, name, {})
                        else:
                            self.assertEqual(names, {*TOOLS, "memory_search", "memory_get"})
                            outputs = [self.call(svc, name, args) for name, args in reads.steps("")]
                            reads.verify(outputs)
                            self.assertEqual(json.loads(outputs[1])["content"], self.BODY)
                        counts[provider, policy] += 1
        self.assertEqual(counts, {("codex", "A"): 24, ("codex", "E"): 24, ("claude", "A"): 24,
                                  ("claude", "E"): 24, ("claude", "B"): 24})
