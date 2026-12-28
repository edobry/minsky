"""Offline synthetic tests for mt#6849: native Codex and Claude model/effort reader."""

from copy import deepcopy
import inspect
import json
import unittest

from agent import accounting
from agent import paired_comparison
from agent import paired_native_identity as native_id


BLIND_ID = "0123456789abcdef0123456789abcdef"
SENTINEL = "SENTINEL_RAW_PAYLOAD_DO_NOT_LEAK_9f8e7d"


def codex_ctx(model="gpt-6-luna", effort="low", **extra_payload):
    payload = {}
    if model is not _OMIT:
        payload["model"] = model
    if effort is not _OMIT:
        payload["effort"] = effort
    payload.update(extra_payload)
    return {
        "type": "turn_context",
        "payload": payload,
        "account": {"email": SENTINEL},
        "raw": SENTINEL,
    }


def claude_init(model="claude-sonnet-5-5", effort="low", **extra):
    event = {
        "type": "system",
        "subtype": "init",
        "apiKeySource": SENTINEL,
        "claude_code_version": "2.1.347",
        "per_turn_effort_active": True,
        "session_id": SENTINEL,
        "tools": [SENTINEL],
        "mcp_servers": [],
    }
    if model is not _OMIT:
        event["model"] = model
    if effort is not _OMIT:
        event["effort"] = effort
    event.update(extra)
    return event


def claude_assistant(model="claude-sonnet-5-5", mid="msg_1", **extra_msg):
    message = {
        "id": mid,
        "content": [{"type": "text", "text": SENTINEL}],
        "usage": {"input_tokens": 10, "output_tokens": 5},
    }
    if model is not _OMIT:
        message["model"] = model
    message.update(extra_msg)
    return {"type": "assistant", "message": message, "account": SENTINEL}


_OMIT = object()


class NativeIdentityPositiveTests(unittest.TestCase):
    def assert_no_leak(self, result):
        serialized = json.dumps(result, sort_keys=True)
        self.assertNotIn(SENTINEL, serialized)

    def test_signature_takes_no_expected_model_or_effort(self):
        params = list(inspect.signature(native_id.read_native_identity).parameters)
        self.assertEqual(params, ["blind_id", "client", "records"])

    def test_codex_positive_minimal_result_and_unmodified_inputs(self):
        records = [
            {"type": "thread.started", "thread_id": SENTINEL},
            codex_ctx("gpt-6-luna", "low", prompt=SENTINEL, cwd="/tmp/secret"),
            {"type": "event_msg", "payload": {"type": "token_count", "rate_limits": {"credits": {"has_credits": False}}}},
            codex_ctx("gpt-6-luna", "low", extra_field=SENTINEL),
            {"type": "turn.completed", "usage": {"input_tokens": 100, "output_tokens": 10}},
        ]
        snapshot = deepcopy(records)
        result = native_id.read_native_identity(BLIND_ID, "codex", records)
        actual = accounting.codex_observed(records)
        self.assertEqual(result["effort"], actual["effort"])
        self.assertEqual([result["model"]], actual["models"])
        self.assertEqual(
            result,
            {
                "blindId": BLIND_ID,
                "status": "observed",
                "provider": "codex",
                "runtime": paired_comparison.RUNTIME["codex"],
                "model": "gpt-6-luna",
                "effort": "low",
            },
        )
        self.assertEqual(records, snapshot)
        self.assert_no_leak(result)

    def test_claude_positive_minimal_result_and_unmodified_inputs(self):
        records = [
            {"type": "system", "subtype": "hook_response", "output": SENTINEL},
            claude_init("claude-sonnet-5-5", "low"),
            {"type": "user", "content": SENTINEL},
            claude_assistant("claude-sonnet-5-5", mid="m1"),
            claude_assistant("claude-sonnet-5-5", mid="m2"),
            {"type": "result", "subtype": "success", "is_error": False, "result": SENTINEL},
        ]
        snapshot = deepcopy(records)
        result = native_id.read_native_identity(BLIND_ID, "claude", records)
        actual = accounting.claude_observed(records)
        self.assertEqual(result["effort"], actual["effort"])
        self.assertEqual([result["model"]], actual["message_models"])
        self.assertEqual(
            result,
            {
                "blindId": BLIND_ID,
                "status": "observed",
                "provider": "claude",
                "runtime": paired_comparison.RUNTIME["claude"],
                "model": "claude-sonnet-5-5",
                "effort": "low",
            },
        )
        self.assertEqual(records, snapshot)
        self.assert_no_leak(result)

    def test_preserves_native_labels_literally_and_accepts_tuple(self):
        codex_records = (codex_ctx("GPT-6-Luna-Preview", "none"),)
        codex_result = native_id.read_native_identity(BLIND_ID, "codex", codex_records)
        self.assertEqual(codex_result["status"], "observed")
        self.assertEqual(codex_result["model"], "GPT-6-Luna-Preview")
        self.assertEqual(codex_result["effort"], "none")

        claude_records = (
            claude_init("Claude-Haiku-5-5-20260101", "Max"),
            claude_assistant("Claude-Haiku-5-5-20260101"),
        )
        claude_result = native_id.read_native_identity(BLIND_ID, "claude", claude_records)
        self.assertEqual(claude_result["status"], "observed")
        self.assertEqual(claude_result["model"], "Claude-Haiku-5-5-20260101")
        self.assertEqual(claude_result["effort"], "Max")


class NativeIdentityRefusalTests(unittest.TestCase):
    def assert_refused(self, result, expected_reason=None, *, expected_blind_id=BLIND_ID):
        self.assertEqual(set(result.keys()), {"blindId", "status", "reason"})
        self.assertEqual(result["blindId"], expected_blind_id)
        self.assertEqual(result["status"], "unknown")
        self.assertIn(result["reason"], native_id.REASONS)
        if expected_reason is not None:
            self.assertEqual(result["reason"], expected_reason)
        self.assertNotIn(SENTINEL, json.dumps(result, sort_keys=True))

    def test_codex_refusals(self):
        cases = [
            ("empty", [], "missing_turn_context"),
            ("no_turn_context", [{"type": "turn.completed", "usage": {"input_tokens": 1}}], "missing_turn_context"),
            ("mixed_models", [codex_ctx("gpt-6-luna", "low"), codex_ctx("gpt-6-sol", "low")], "mixed_models"),
            ("substring_model", [codex_ctx("gpt-6-luna", "low"), codex_ctx("gpt-6", "low")], "mixed_models"),
            ("mixed_efforts", [codex_ctx("gpt-6-luna", "low"), codex_ctx("gpt-6-luna", "high")], "mixed_efforts"),
            ("missing_model_later_turn", [codex_ctx("gpt-6-luna", "low"), codex_ctx(_OMIT, "low")], "missing_model"),
            ("none_model_later_turn", [codex_ctx("gpt-6-luna", "low"), codex_ctx(None, "low")], "missing_model"),
            ("empty_model", [codex_ctx("", "low")], "missing_model"),
            ("non_string_model", [codex_ctx(123, "low")], "missing_model"),
            ("omitted_effort", [codex_ctx("gpt-6-luna", _OMIT)], "unknown_effort"),
            ("none_effort_later_turn", [codex_ctx("gpt-6-luna", "low"), codex_ctx("gpt-6-luna", None)], "unknown_effort"),
            ("empty_effort", [codex_ctx("gpt-6-luna", "   ")], "unknown_effort"),
            ("unverified_effort", [codex_ctx("gpt-6-luna", accounting.UNVERIFIED)], "unknown_effort"),
            ("unknown_effort", [codex_ctx("gpt-6-luna", "unknown")], "unknown_effort"),
            ("unavailable_effort", [codex_ctx("gpt-6-luna", accounting.UNAVAILABLE)], "unknown_effort"),
            ("non_string_effort", [codex_ctx("gpt-6-luna", True)], "unknown_effort"),
            ("non_dict_payload", [{"type": "turn_context", "payload": SENTINEL}], "malformed_record"),
            ("none_payload", [{"type": "turn_context", "payload": None}], "malformed_record"),
            ("bad_event_msg_payload", [codex_ctx("gpt-6-luna", "low"), {"type": "event_msg", "payload": 7}], "malformed_record"),
            ("mixed_claude_init", [codex_ctx("gpt-6-luna", "low"), claude_init()], "mixed_clients"),
            ("mixed_claude_assistant", [codex_ctx("gpt-6-luna", "low"), claude_assistant()], "mixed_clients"),
        ]
        for label, records, reason in cases:
            with self.subTest(case=label):
                snapshot = deepcopy(records)
                result = native_id.read_native_identity(BLIND_ID, "codex", records)
                self.assert_refused(result, reason)
                self.assertEqual(records, snapshot)

    def test_claude_refusals(self):
        cases = [
            ("empty", [], "missing_init"),
            ("missing_init", [claude_assistant("claude-sonnet-5-5")], "missing_init"),
            ("init_after_response", [claude_assistant(), claude_init()], "ambiguous_event"),
            ("responses_straddle_init", [claude_assistant(), claude_init(), claude_assistant(mid="m2")],
             "ambiguous_event"),
            ("missing_assistant", [claude_init("claude-sonnet-5-5", "low")], "missing_assistant"),
            ("duplicate_init_same", [claude_init(), claude_init(), claude_assistant()], "duplicate_init"),
            ("duplicate_init_diff", [claude_init("claude-sonnet-5-5", "low"), claude_init("claude-haiku-5-5", "low"), claude_assistant()], "duplicate_init"),
            ("ambiguous_init_type", [{"type": "assistant", "subtype": "init", "model": "claude-sonnet-5-5", "effort": "low", "message": {"model": "claude-sonnet-5-5"}}], "ambiguous_event"),
            ("ambiguous_init_missing_type", [{"subtype": "init", "model": "claude-sonnet-5-5", "effort": "low"}, claude_assistant()], "ambiguous_event"),
            ("init_missing_model", [claude_init(_OMIT, "low"), claude_assistant()], "missing_model"),
            ("init_none_model", [claude_init(None, "low"), claude_assistant()], "missing_model"),
            ("init_empty_model", [claude_init("", "low"), claude_assistant()], "missing_model"),
            ("init_missing_effort", [claude_init("claude-sonnet-5-5", _OMIT), claude_assistant()], "unknown_effort"),
            ("init_none_effort", [claude_init("claude-sonnet-5-5", None), claude_assistant()], "unknown_effort"),
            ("init_unverified_effort", [claude_init("claude-sonnet-5-5", accounting.UNVERIFIED), claude_assistant()], "unknown_effort"),
            ("init_unknown_effort", [claude_init("claude-sonnet-5-5", "UNKNOWN"), claude_assistant()], "unknown_effort"),
            ("assistant_missing_model_later", [claude_init(), claude_assistant(), claude_assistant(_OMIT, mid="m2")], "missing_model"),
            ("assistant_none_model_later", [claude_init(), claude_assistant(), claude_assistant(None, mid="m2")], "missing_model"),
            ("assistant_empty_model", [claude_init(), claude_assistant("")], "missing_model"),
            ("assistant_mixed_model", [claude_init("claude-sonnet-5-5", "low"), claude_assistant("claude-sonnet-5-5"), claude_assistant("claude-haiku-5-5", mid="m2")], "mixed_models"),
            ("assistant_alias_substring", [claude_init("claude-sonnet", "low"), claude_assistant("claude-sonnet-5-5")], "mixed_models"),
            ("init_alias_substring", [claude_init("claude-sonnet-5-5", "low"), claude_assistant("claude-sonnet")], "mixed_models"),
            ("assistant_non_dict_message", [claude_init(), {"type": "assistant", "message": SENTINEL}], "malformed_record"),
            ("assistant_none_message", [claude_init(), {"type": "assistant", "message": None}], "malformed_record"),
            ("assistant_conflicting_effort", [claude_init("claude-sonnet-5-5", "low"), claude_assistant("claude-sonnet-5-5", effort="high")], "mixed_efforts"),
            ("mixed_codex_turn_context", [claude_init(), claude_assistant(), codex_ctx()], "mixed_clients"),
            ("mixed_codex_turn_completed", [claude_init(), claude_assistant(), {"type": "turn.completed"}], "mixed_clients"),
        ]
        for label, records, reason in cases:
            with self.subTest(case=label):
                snapshot = deepcopy(records)
                result = native_id.read_native_identity(BLIND_ID, "claude", records)
                self.assert_refused(result, reason)
                self.assertEqual(records, snapshot)

    def test_inconsistent_accounting_observation_cannot_identify_the_client(self):
        # An extractor disagreeing with an otherwise valid trace is a real refusal.
        for reader, records in (
            (native_id._read_codex, [codex_ctx()]),
            (native_id._read_claude, [claude_init(), claude_assistant()]),
        ):
            with self.subTest(client=reader.__name__):
                result = reader(BLIND_ID, records, observe=lambda events: {"effort": "low"})
                self.assert_refused(result, "inconsistent_observation")

    def test_unsupported_clients_including_gemini(self):
        for client in ("gemini", "agy", "CODEX", "CLAUDE", "", None, 42, SENTINEL):
            with self.subTest(client=client):
                result = native_id.read_native_identity(BLIND_ID, client, [codex_ctx()])
                self.assert_refused(result, "unsupported_client")

    def test_invalid_blind_ids(self):
        bad_ids = (
            "A" * 32,
            "a" * 31,
            "a" * 33,
            "a" * 64,
            "g" * 32,
            BLIND_ID + "\n",
            SENTINEL,
            "",
            None,
            12345,
        )
        for bad_id in bad_ids:
            with self.subTest(blind_id=bad_id):
                result = native_id.read_native_identity(bad_id, "codex", [codex_ctx()])
                self.assert_refused(result, "invalid_blind_id", expected_blind_id=None)

    def test_malformed_record_containers_and_elements(self):
        for bad_records in (None, SENTINEL, b"bytes", {"type": "turn_context"}, set(), 123):
            with self.subTest(container=type(bad_records).__name__):
                result = native_id.read_native_identity(BLIND_ID, "codex", bad_records)
                self.assert_refused(result, "malformed_records")

        for bad_list in ([codex_ctx(), SENTINEL], [None], [123], [["nested"]]):
            with self.subTest(elements=bad_list):
                result = native_id.read_native_identity(BLIND_ID, "codex", bad_list)
                self.assert_refused(result, "malformed_records")

        for bad_type_record in ([{"type": ["turn_context"]}], [{"type": "system", "subtype": ["init"]}]):
            with self.subTest(record=bad_type_record):
                result = native_id.read_native_identity(BLIND_ID, "claude", bad_type_record)
                self.assert_refused(result, "malformed_record")


if __name__ == "__main__":
    unittest.main()
