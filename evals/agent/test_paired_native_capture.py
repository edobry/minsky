"""Invented streams from the trusted owner, without a runtime or client."""

from copy import deepcopy
from dataclasses import replace
import hashlib
import json
import unittest

from agent import paired_native_capture as capture
from agent.paired_native_attempt import ClientExit
from agent.test_paired_native_attempt import NativeFixture


KEY = "a" * 32
CLIENT = ClientExit(KEY, "sandbox-id", "process-id", 0)
CODEX = dict(blindId=KEY, provider="codex", runtime="codex", modelCandidate="gpt-6-luna", effort="low")
CLAUDE = dict(CODEX, provider="claude", runtime="claude", modelCandidate="claude-example")
GEMINI = dict(CODEX, provider="gemini", runtime="agy", modelCandidate="gemini-4-neon-low")


def encoded(*rows):
    return b"".join(json.dumps(item).encode() + b"\n" for item in rows)


def stream(body, entry=CODEX, source="stdout"):
    receipt = capture.StreamReceipt(KEY, CLIENT.sandbox, CLIENT.client, entry["provider"],
                                    source, len(body), hashlib.sha256(body).hexdigest())
    return receipt, body


CONTEXT = dict(type="turn_context", payload=dict(model=CODEX["modelCandidate"], effort="low"))
DONE = dict(type="turn.completed")


class CaptureTests(unittest.TestCase):
    def setUp(self):
        self.stdout = stream(encoded(dict(type="thread.started"), DONE))
        self.trace = stream(encoded(CONTEXT), source="trace")

    def read(self, **change):
        inputs = dict(entry=CODEX, exit_record=CLIENT, stdout=self.stdout, trace=self.trace)
        return capture.capture_events(**(inputs | change))

    def test_codex_keeps_native_trace_and_stdout_separate(self):
        result = self.read()
        self.assertEqual(result, dict(events=[CONTEXT], stdout=[dict(type="thread.started"), DONE]))
        self.assertNotIn("archive", result)
        self.assertNotIn("patch", result)

    def test_stdout_cannot_stand_for_missing_codex_trace(self):
        with self.assertRaises(ValueError):
            self.read(stdout=stream(encoded(CONTEXT, DONE)), trace=None)
        with self.assertRaises(ValueError):
            self.read(trace=self.stdout)

    def test_last_codex_outcome_must_be_positive(self):
        for last in ({"type": "turn.failed"}, {"type": "error"}):
            with self.subTest(last=last), self.assertRaises(ValueError):
                self.read(stdout=stream(encoded(DONE, last)))

    def test_refuse_incomplete_or_ambiguous_json_even_after_success(self):
        for tail in (b"not-json\n", b"{", b"\xff", b'{"type":"turn.failed","type":"turn.completed"}\n',
                     b'{"type":"turn.completed","usage":{"a":1,"a":2}}\n',
                     b'{"type":"turn.completed","usage":NaN}\n', b"null\n", b"[]\n", b"{}\n"):
            with self.subTest(tail=tail), self.assertRaises(ValueError):
                self.read(stdout=stream(encoded(DONE) + tail))
        with self.assertRaises(ValueError):
            self.read(trace=stream(b'invalid\n' + encoded(CONTEXT), source="trace"))

    def test_identity_and_exit_are_checked_before_accepting_a_stream(self):
        for key, value in (("blind_id", "b" * 32), ("sandbox", "other"), ("client", "replacement"),
                           ("provider", "claude"), ("source", "trace"), ("size", True),
                           ("sha256", "f" * 64)):
            with self.subTest(key=key), self.assertRaises(ValueError):
                self.read(stdout=(replace(self.stdout[0], **{key: value}), self.stdout[1]))
        for delta in (dict(code=1), dict(code=False), dict(code=-9), dict(client="other"),
                      dict(sandbox="other"), dict(blind_id="b" * 32)):
            with self.subTest(delta=delta), self.assertRaises(ValueError):
                self.read(exit_record=replace(CLIENT, **delta))

    def test_byte_changes_and_missing_evidence(self):
        for altered in (None, b"", self.stdout[1] + b" ", self.stdout[1][:-1],
                        bytearray(self.stdout[1]), self.stdout[1].replace(b"started", b"changed")):
            with self.assertRaises(ValueError):
                self.read(stdout=(self.stdout[0], altered))
        with self.assertRaises(ValueError):
            self.read(stdout=stream(b""))

    def test_profile_drift_does_not_become_the_requested_identity(self):
        for delta in (dict(modelCandidate="gpt-other"), dict(runtime="other"), dict(effort="high"),
                      dict(blindId=""), dict(provider="other")):
            with self.subTest(delta=delta), self.assertRaises(ValueError):
                self.read(entry=CODEX | delta)

    def test_no_output_in_parse_failure(self):
        with self.assertRaises(ValueError) as error:
            self.read(stdout=stream(b"private-fixture\xff" + encoded(DONE)))
        self.assertNotIn("private-fixture", str(error.exception))
        self.assertIsNone(error.exception.__context__)

    def test_claude_uses_one_event_stream(self):
        model = CLAUDE["modelCandidate"]
        rows = [dict(type="system", subtype="init", model=model, effort="low"),
                dict(type="assistant", message={"model": model}),
                dict(type="result", subtype="success", is_error=False)]
        def read(*events, **changes):
            return self.read(entry=CLAUDE, stdout=stream(encoded(*events), CLAUDE),
                             **(dict(trace=None) | changes))
        self.assertEqual(read(*rows), {"events": rows})
        for changed in (rows[:-1], rows + [dict(type="result", subtype="error", is_error=True)],
                        rows[:-1] + [dict(rows[-1], is_error=0)]):
            with self.assertRaises(ValueError):
                read(*changed)
        with self.assertRaises(ValueError):
            read(*rows, trace=self.trace)

    def test_gemini_joins_independently_observed_models(self):
        model = GEMINI["modelCandidate"]
        conversation = "fixture"
        observations = dict(blindId=KEY, conversation_id=conversation, models=[model, model])
        rows = [dict(event="init", conversation_id=conversation, init=dict(model=model)),
                dict(event="step_update", step_update=dict(conversation_id=conversation,
                                                          step_type="agent_response", state="DONE")),
                dict(event="result", result=dict(conversation_id=conversation, status="SUCCESS"))]
        def read(observed):
            return self.read(entry=GEMINI, stdout=stream(encoded(*rows), GEMINI),
                             trace=None, generations=observed)
        for invalid in (None, dict(observations, conversation_id="other"),
                        dict(observations, models=[model, "gemini-4-neon-high"])):
            with self.assertRaises(ValueError):
                read(invalid)
        saved = deepcopy(observations)
        result = read(observations)
        observations["models"].clear()
        self.assertEqual(result, dict(events=rows, generations=saved))

    def test_cross_client_observations_rejected(self):
        with self.assertRaises(ValueError):
            self.read(generations={"models": ["other"]})


class RetainedTests(NativeFixture):
    """Run the ordinary controller against the external owner's original streams."""

    def records(self):
        def sealed(rows, source):
            raw = encoded(*rows)
            receipt = capture.StreamReceipt(self.key, "sandbox-a", "client-a", self.stage.row["provider"],
                                            source, len(raw), hashlib.sha256(raw).hexdigest())
            return receipt, raw

        evidence = deepcopy(self.capture)
        events, stdout = evidence.pop("events"), evidence.pop("stdout")
        if evidence["provider"] == "codex":
            return dict(evidence=evidence, stdout=sealed(stdout, "stdout"), trace=sealed(events, "trace"))
        if evidence["provider"] == "gemini":
            model = self.stage.row["modelCandidate"]
            conversation = "synthetic-conversation"
            events = [dict(event="init", conversation_id=conversation, init=dict(model=model)),
                      dict(event="step_update", step_update=dict(conversation_id=conversation,
                                                                step_type="agent_response", state="DONE")),
                      dict(event="result", result=dict(conversation_id=conversation, status="SUCCESS"))]
            observed = dict(blindId=self.key, conversation_id=conversation, models=[model, model])
            return dict(evidence=evidence, stdout=sealed(events, "stdout"), generations=observed)
        return dict(evidence=evidence, stdout=sealed(events, "stdout"))

    def deliver(self, fields):
        def read(key):
            self.calls.append(("read", key))
            return capture.Retained(**fields)

        inputs = self.args.copy()
        del inputs["collect"]
        return capture.run_retained(self.stage.plan, self.key, read=read, **inputs)

    def test_owner_streams_reach_normal_attempt_after_retirement(self):
        for provider in ("codex", "claude", "gemini"):
            for arm in ("stock", "minsky"):
                with self.subTest(provider=provider, arm=arm):
                    self.select(provider, arm)
                    fields = self.records()
                    original = deepcopy(fields)
                    result = self.deliver(fields)
                    self.assertEqual(fields, original)
                    self.assertEqual([call[0] for call in self.calls], ["claim", "client", "revoke", "retire", "read"])
                    self.assertEqual(self.calls[-1][1], self.key)
                    self.assertEqual(result["observation"]["status"], "completed")
                    self.assertEqual(result["handoff"]["blindId"], self.key)
                    self.assertEqual(result["policy"], fields["evidence"]["policy"])
                    self.assertNotIn("private-text", str(result))
                    self.assertNotIn("synthetic-conversation", str(result))

    def test_unverified_stream_never_loses_external_ids_or_supplies_a_candidate(self):
        for reason in ("missing", "changed", "decoded", "crossed", "exit", "generation"):
            with self.subTest(reason=reason):
                self.select("gemini" if reason == "generation" else "codex", "stock")
                fields = self.records()
                if reason == "missing":
                    fields.pop("trace")
                elif reason == "changed":
                    receipt, raw = fields["stdout"]
                    fields["stdout"] = receipt, raw + b"\n"
                elif reason == "decoded":
                    fields["evidence"]["events"] = self.capture["events"]
                elif reason == "crossed":
                    receipt, raw = fields["trace"]
                    fields["trace"] = replace(receipt, client="another-client"), raw
                elif reason == "exit":
                    self.exit = replace(self.exit, code=1)
                else:
                    fields.pop("generations")
                result = self.deliver(fields)
                self.assertEqual(result["observation"]["admittedIds"], self.capture["accounting"]["admitted"])
                self.assertEqual(result["observation"]["observedIds"], self.capture["received"])
                self.assertIsNone(result["handoff"])
                self.assertIsNone(result["patch"])
                self.assertEqual([call[0] for call in self.calls][-3:], ["revoke", "retire", "read"])

    def test_count_discrepancy_is_distinct_from_failed_access_revocation(self):
        self.select("claude", "stock")
        record = self.records()
        record["evidence"]["received"].pop()
        record["evidence"]["accounting"].update(complete=False, reasons=["missing_receiver_id"])
        result = self.deliver(record)
        self.assertFalse(result["observation"]["accountingComplete"])
        self.assertIsNotNone(result["handoff"])
        self.select("claude", "stock")
        self.args["revoke"] = lambda key: False
        result = self.deliver(self.records())
        self.assertFalse(result["cutoff"]["revoked"])
        self.assertIsNone(result["handoff"])

    def test_refused_before_start_without_capture_reader(self):
        inputs = self.args.copy()
        del inputs["collect"]
        with self.assertRaises(ValueError):
            capture.run_retained(self.stage.plan, self.key, read=None, **inputs)
        self.assertFalse(self.calls)
