"""Offline synthetic tests for mt#6857: Gemini model and effort identity reader."""

from copy import deepcopy
import inspect
import json
import unittest

from agent import accounting
from agent import paired_comparison
from agent import paired_gemini_identity as gemini_id


BLIND_ID = "0123456789abcdef0123456789abcdef"
OTHER_BLIND_ID = "fedcba9876543210fedcba9876543210"
CONV_ID = "conv-synthetic-0001"
OTHER_CONV_ID = "conv-synthetic-0002"
SENTINEL = "SENTINEL_RAW_PAYLOAD_DO_NOT_LEAK_7a6b5c"

_OMIT = object()


def agy_init(model="gemini-4-neon-low", conv_id=CONV_ID, *, init_extra=None, **top_extra):
    init_payload = {}
    if model is not _OMIT:
        init_payload["model"] = model
    if init_extra:
        init_payload.update(init_extra)
    event = {
        "event": "init",
        "init": init_payload,
        "account": {"email": SENTINEL},
        "raw": SENTINEL,
    }
    if conv_id is not _OMIT:
        event["conversation_id"] = conv_id
    event.update(top_extra)
    return event


def agy_step(
    step_type="agent_response",
    state="DONE",
    conv_id=CONV_ID,
    *,
    step_extra=None,
    **top_extra,
):
    payload = {
        "text": SENTINEL,
        "tool_call": {"name": "synthetic_tool", "args": SENTINEL},
    }
    if conv_id is not _OMIT:
        payload["conversation_id"] = conv_id
    if step_type is not _OMIT:
        payload["step_type"] = step_type
    if state is not _OMIT:
        payload["state"] = state
    if step_extra:
        payload.update(step_extra)
    event = {"event": "step_update", "step_update": payload, "user_text": SENTINEL}
    event.update(top_extra)
    return event


def agy_result(status="SUCCESS", conv_id=CONV_ID, *, result_extra=None, **top_extra):
    payload = {
        "text": SENTINEL,
        "usage": {"input_tokens": 120, "output_tokens": 45},
    }
    if conv_id is not _OMIT:
        payload["conversation_id"] = conv_id
    if status is not _OMIT:
        payload["status"] = status
    if result_extra:
        payload.update(result_extra)
    event = {"event": "result", "result": payload, "account": SENTINEL}
    event.update(top_extra)
    return event


def valid_stream(model="gemini-4-neon-low", conv_id=CONV_ID):
    return [
        agy_init(model=model, conv_id=conv_id),
        agy_step("thinking", "ACTIVE", conv_id=conv_id),
        agy_step("thinking", "DONE", conv_id=conv_id),
        agy_step("tool_call", "ACTIVE", conv_id=conv_id),
        agy_step("tool_call", "DONE", conv_id=conv_id),
        agy_step("agent_response", "ACTIVE", conv_id=conv_id),
        agy_step("agent_response", "ACTIVE", conv_id=conv_id),
        agy_step("agent_response", "DONE", conv_id=conv_id),
        agy_result("SUCCESS", conv_id=conv_id),
    ]


def obs(models=("gemini-4-neon-low",), blind_id=BLIND_ID, conv_id=CONV_ID):
    return {
        "blindId": blind_id,
        "conversation_id": conv_id,
        "models": list(models) if isinstance(models, tuple) else models,
    }


class GeminiIdentityPositiveTests(unittest.TestCase):
    def test_documented_stream_json_envelope(self):
        # The CLI uses event. A factory and reader using type can agree by mistake.
        model = "gemini-4-neon-low"
        step = dict(conversation_id=CONV_ID, step_index=3, step_type="agent_response", state="DONE")
        init = {"event": "init", "conversation_id": CONV_ID, "init": {"model": model}}
        update = {"event": "step_update", "step_update": step}
        result = {"event": "result", "result": {"conversation_id": CONV_ID, "status": "SUCCESS"}}
        rows = [init, update, result]
        legacy = [dict(type=row["event"], **{k: v for k, v in row.items() if k != "event"}) for row in rows]
        for stream, status in ((rows, "observed"), (legacy, "unknown"),
                               ([init, dict(update, type="result"), result], "unknown")):
            with self.subTest(stream=stream):
                identity = gemini_id.read_gemini_identity(BLIND_ID, stream, observed=obs())
                self.assertEqual(identity["status"], status)

    def assert_no_leak(self, result):
        serialized = json.dumps(result, sort_keys=True)
        self.assertNotIn(SENTINEL, serialized)

    def test_signature_requires_keyword_only_observed_and_no_expected_args(self):
        sig = inspect.signature(gemini_id.read_gemini_identity)
        self.assertEqual(list(sig.parameters), ["blind_id", "records", "observed"])
        self.assertEqual(sig.parameters["observed"].kind, inspect.Parameter.KEYWORD_ONLY)

    def test_all_installed_families_and_suffixes_with_repeated_observations(self):
        expected_catalog = [
            ("gemini-4-neon-low", "low"),
            ("gemini-4-neon-medium", "medium"),
            ("gemini-4-neon-high", "high"),
            ("gemini-4-neon-xhigh", "xhigh"),
            ("gemini-4-carbon-low", "low"),
            ("gemini-4-carbon-medium", "medium"),
            ("gemini-4-carbon-high", "high"),
        ]
        for model, effort in expected_catalog:
            with self.subTest(model=model):
                records = valid_stream(model=model)
                observed = obs([model, model, model])
                records_snap = deepcopy(records)
                observed_snap = deepcopy(observed)

                result = gemini_id.read_gemini_identity(BLIND_ID, records, observed=observed)
                self.assertEqual(
                    result,
                    {
                        "blindId": BLIND_ID,
                        "status": "observed",
                        "provider": "gemini",
                        "runtime": paired_comparison.RUNTIME["gemini"],
                        "model": model,
                        "effort": effort,
                    },
                )
                self.assertEqual(
                    set(result.keys()),
                    {"blindId", "status", "provider", "runtime", "model", "effort"},
                )
                self.assertEqual(result["runtime"], "agy")
                self.assertEqual(records, records_snap)
                self.assertEqual(observed, observed_snap)
                self.assert_no_leak(result)

    def test_accepts_list_records_and_matching_explicit_effort(self):
        # Decoded CLI records and observed models are JSON lists, never tuples.
        records = [
            agy_init("gemini-4-carbon-high", init_extra={"effort": "high"}),
            agy_step("agent_response", "ACTIVE"),
            agy_step("agent_response", "DONE"),
            agy_result("SUCCESS"),
        ]
        observed = obs(("gemini-4-carbon-high",))
        result = gemini_id.read_gemini_identity(BLIND_ID, records, observed=observed)
        self.assertEqual(result["status"], "observed")
        self.assertEqual(result["model"], "gemini-4-carbon-high")
        self.assertEqual(result["effort"], "high")
        self.assert_no_leak(result)


class GeminiIdentityObservedRefusalTests(unittest.TestCase):
    def assert_refused(self, result, expected_reason=None, *, expected_blind_id=BLIND_ID):
        self.assertEqual(set(result.keys()), {"blindId", "status", "reason"})
        self.assertEqual(result["blindId"], expected_blind_id)
        self.assertEqual(result["status"], "unknown")
        self.assertIn(result["reason"], gemini_id.REASONS)
        if expected_reason is not None:
            self.assertEqual(result["reason"], expected_reason)
        self.assertNotIn(SENTINEL, json.dumps(result, sort_keys=True))

    def test_omitted_or_none_observation_refuses(self):
        records = valid_stream("gemini-4-neon-low")
        self.assert_refused(gemini_id.read_gemini_identity(BLIND_ID, records), "missing_observation")
        self.assert_refused(
            gemini_id.read_gemini_identity(BLIND_ID, records, observed=None),
            "missing_observation",
        )

    def test_stream_cannot_supply_its_own_observation(self):
        records = [
            agy_init("gemini-4-neon-low", observed=obs(["gemini-4-neon-low"])),
            agy_step("agent_response", "DONE"),
            agy_result("SUCCESS", observed=obs(["gemini-4-neon-low"])),
        ]
        self.assert_refused(
            gemini_id.read_gemini_identity(BLIND_ID, records, observed=None),
            "missing_observation",
        )

    def test_observed_mismatches_mixes_and_unavailable_family_effort(self):
        records = valid_stream("gemini-4-neon-low")
        cases = [
            ("empty_models", obs([]), "missing_observation"),
            ("non_dict_observed", ["gemini-4-neon-low"], "malformed_observation"),
            ("missing_key", {"blindId": BLIND_ID, "conversation_id": CONV_ID}, "malformed_observation"),
            (
                "extra_key",
                {"blindId": BLIND_ID, "conversation_id": CONV_ID, "models": ["gemini-4-neon-low"], "effort": "low"},
                "malformed_observation",
            ),
            ("models_not_list", obs("gemini-4-neon-low"), "malformed_observation"),
            ("models_tuple", dict(obs(), models=("gemini-4-neon-low",)), "malformed_observation"),
            ("different_blind_id", obs(["gemini-4-neon-low"], blind_id=OTHER_BLIND_ID), "mismatched_blind_id"),
            ("malformed_obs_blind_id", obs(["gemini-4-neon-low"], blind_id="NOTHEX"), "mismatched_blind_id"),
            ("different_conversation", obs(["gemini-4-neon-low"], conv_id=OTHER_CONV_ID), "mismatched_conversation"),
            ("empty_conversation", obs(["gemini-4-neon-low"], conv_id=""), "mismatched_conversation"),
            ("mixed_two_families", obs(["gemini-4-neon-low", "gemini-4-carbon-low"]), "mixed_models"),
            ("mixed_two_efforts", obs(["gemini-4-neon-low", "gemini-4-neon-high"]), "mixed_models"),
            ("substituted_effort", obs(["gemini-4-neon-high"]), "inconsistent_observation"),
            ("different_actual_model", obs(["gemini-4-carbon-low"]), "inconsistent_observation"),
            ("carbon_xhigh_in_observed", obs(["gemini-4-carbon-xhigh"]), "unsupported_model"),
            ("alias_in_observed", obs(["gemini-4-neon"]), "unsupported_model"),
            ("auto_in_observed", obs(["auto"]), "unsupported_model"),
            ("empty_model_in_observed", obs([""]), "missing_model"),
            ("non_str_model_in_observed", obs([123]), "missing_model"),
        ]
        for label, bad_obs, reason in cases:
            with self.subTest(case=label):
                records_snap = deepcopy(records)
                obs_snap = deepcopy(bad_obs)
                result = gemini_id.read_gemini_identity(BLIND_ID, records, observed=bad_obs)
                self.assert_refused(result, reason)
                self.assertEqual(records, records_snap)
                self.assertEqual(bad_obs, obs_snap)

    def test_effort_valid_for_neon_but_unavailable_for_carbon_rejected_everywhere(self):
        records = valid_stream("gemini-4-carbon-xhigh")
        observed = obs(["gemini-4-carbon-xhigh"])
        result = gemini_id.read_gemini_identity(BLIND_ID, records, observed=observed)
        self.assert_refused(result, "unsupported_model")


class GeminiIdentityStreamAndInputRefusalTests(unittest.TestCase):
    def assert_refused(self, result, expected_reason=None, *, expected_blind_id=BLIND_ID):
        self.assertEqual(set(result.keys()), {"blindId", "status", "reason"})
        self.assertEqual(result["blindId"], expected_blind_id)
        self.assertEqual(result["status"], "unknown")
        self.assertIn(result["reason"], gemini_id.REASONS)
        if expected_reason is not None:
            self.assertEqual(result["reason"], expected_reason)
        self.assertNotIn(SENTINEL, json.dumps(result, sort_keys=True))

    def test_invalid_blind_ids(self):
        records = valid_stream("gemini-4-neon-low")
        observed = obs(["gemini-4-neon-low"])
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
                result = gemini_id.read_gemini_identity(bad_id, records, observed=observed)
                self.assert_refused(result, "invalid_blind_id", expected_blind_id=None)

    def test_malformed_record_containers_and_elements(self):
        observed = obs(["gemini-4-neon-low"])
        for bad_records in (None, SENTINEL, b"bytes", {"event": "init"}, set(), 123, tuple(valid_stream())):
            with self.subTest(container=type(bad_records).__name__):
                result = gemini_id.read_gemini_identity(BLIND_ID, bad_records, observed=observed)
                self.assert_refused(result, "malformed_records")

        for bad_list in ([agy_init(), SENTINEL], [None], [123], [["nested"]]):
            with self.subTest(elements=bad_list):
                result = gemini_id.read_gemini_identity(BLIND_ID, bad_list, observed=observed)
                self.assert_refused(result, "malformed_records")

    def test_wrong_client_events_rejected(self):
        observed = obs(["gemini-4-neon-low"])
        cases = [
            ("codex_turn_context", [{"type": "turn_context", "payload": {"model": "gpt-6-luna", "effort": "low"}}]),
            ("codex_turn_completed", [{"type": "turn.completed", "usage": {"input_tokens": 1}}]),
            ("codex_thread_started", [{"type": "thread.started", "thread_id": SENTINEL}]),
            ("claude_init", [{"type": "system", "subtype": "init", "model": "claude-sonnet-5-5", "effort": "low"}]),
            ("claude_assistant", [{"type": "assistant", "message": {"model": "claude-sonnet-5-5"}}]),
            ("claude_result", [agy_init(), agy_step("agent_response", "DONE"), {"type": "result", "subtype": "success", "is_error": False}]),
            ("mixed_codex_in_gemini", [agy_init(), agy_step("agent_response", "DONE"), {"type": "turn_context", "payload": {}}, agy_result()]),
            ("mixed_claude_in_gemini", [agy_init(), {"type": "assistant", "message": {}}, agy_step("agent_response", "DONE"), agy_result()]),
        ]
        for label, records in cases:
            with self.subTest(case=label):
                result = gemini_id.read_gemini_identity(BLIND_ID, records, observed=observed)
                self.assert_refused(result, "wrong_client")

    def test_unsupported_aliases_and_routing_models(self):
        bad_models = (
            "gemini-4-neon",
            "gemini-4-carbon",
            "gemini-4",
            "gemini",
            "auto",
            "automatic",
            "default",
            "gemini-auto",
            "gemini-4-neon-auto",
            "gemini-4-neon-unknown",
            "gemini-4-neon-fixed",
            "gemini-4-carbon-xhigh",
            "Gemini-4-Neon-Low",
            "gemini-4-neon-low ",
            "claude-sonnet-5-5",
            "gpt-6-luna",
        )
        for bad_model in bad_models:
            with self.subTest(model=bad_model):
                records = valid_stream(bad_model)
                result = gemini_id.read_gemini_identity(BLIND_ID, records, observed=obs([bad_model]))
                self.assert_refused(result, "unsupported_model")

    def test_stream_structure_ordering_conversation_and_effort_refusals(self):
        observed = obs(["gemini-4-neon-low"])
        cases = [
            ("empty_records", [], "missing_init"),
            ("missing_init", [agy_step("agent_response", "DONE"), agy_result()], "missing_init"),
            ("event_before_init", [agy_step("thinking", "ACTIVE"), agy_init(), agy_step("agent_response", "DONE"), agy_result()], "event_before_init"),
            ("duplicate_init_same", [agy_init(), agy_init(), agy_step("agent_response", "DONE"), agy_result()], "duplicate_init"),
            ("duplicate_init_diff", [agy_init("gemini-4-neon-low"), agy_init("gemini-4-carbon-low"), agy_step("agent_response", "DONE"), agy_result()], "duplicate_init"),
            ("init_missing_payload", [{"event": "init", "conversation_id": CONV_ID, "model": "gemini-4-neon-low"}, agy_step("agent_response", "DONE"), agy_result()], "malformed_record"),
            ("init_non_dict_payload", [{"event": "init", "conversation_id": CONV_ID, "init": SENTINEL}, agy_step("agent_response", "DONE"), agy_result()], "malformed_record"),
            ("init_missing_model", [agy_init(_OMIT), agy_step("agent_response", "DONE"), agy_result()], "missing_model"),
            ("init_none_model", [agy_init(None), agy_step("agent_response", "DONE"), agy_result()], "missing_model"),
            ("init_empty_model", [agy_init(""), agy_step("agent_response", "DONE"), agy_result()], "missing_model"),
            ("init_missing_top_conv_id", [agy_init(conv_id=_OMIT, init_extra={"conversation_id": CONV_ID}), agy_step("agent_response", "DONE"), agy_result()], "missing_conversation_id"),
            ("init_empty_conv_id", [agy_init(conv_id="   "), agy_step("agent_response", "DONE"), agy_result()], "missing_conversation_id"),
            ("init_conflicting_nested_conv_id", [agy_init(conv_id=CONV_ID, init_extra={"conversation_id": OTHER_CONV_ID}), agy_step("agent_response", "DONE"), agy_result()], "mixed_conversations"),
            ("step_mixed_conv_id", [agy_init(), agy_step("agent_response", "DONE", conv_id=OTHER_CONV_ID), agy_result()], "mixed_conversations"),
            ("step_missing_conv_id", [agy_init(), agy_step("agent_response", "DONE", conv_id=_OMIT), agy_result()], "missing_conversation_id"),
            ("step_conflicting_top_conv_id", [agy_init(), agy_step("agent_response", "DONE", conversation_id=OTHER_CONV_ID), agy_result()], "mixed_conversations"),
            ("result_mixed_conv_id", [agy_init(), agy_step("agent_response", "DONE"), agy_result("SUCCESS", conv_id=OTHER_CONV_ID)], "mixed_conversations"),
            ("result_missing_conv_id", [agy_init(), agy_step("agent_response", "DONE"), agy_result("SUCCESS", conv_id=_OMIT)], "missing_conversation_id"),
            ("hidden_failure", [agy_init(), agy_step(result={"status": "ERROR"}), agy_result()], "malformed_record"),
            ("extra_step", [agy_init(step_update={}), agy_step(), agy_result()], "malformed_record"),
            ("extra_init", [agy_init(), agy_step(), agy_result(init={})], "malformed_record"),
            ("step_non_dict_payload", [agy_init(), {"event": "step_update", "step_update": SENTINEL}, agy_result()], "malformed_record"),
            ("step_missing_step_type", [agy_init(), agy_step(_OMIT, "DONE"), agy_result()], "malformed_record"),
            ("step_missing_state", [agy_init(), agy_step("agent_response", _OMIT), agy_result()], "malformed_record"),
            ("result_non_dict_payload", [agy_init(), agy_step("agent_response", "DONE"), {"event": "result", "result": SENTINEL}], "malformed_record"),
            ("result_missing_status", [agy_init(), agy_step("agent_response", "DONE"), agy_result(_OMIT)], "malformed_record"),
            ("unknown_event_type", [agy_init(), {"event": "heartbeat"}, agy_step("agent_response", "DONE"), agy_result()], "malformed_record"),
            ("non_string_type", [agy_init(), {"event": ["step_update"]}, agy_step("agent_response", "DONE"), agy_result()], "malformed_record"),
            ("missing_agent_response_no_steps", [agy_init(), agy_result()], "missing_agent_response"),
            ("active_only_agent_response", [agy_init(), agy_step("agent_response", "ACTIVE"), agy_step("agent_response", "ACTIVE"), agy_result()], "missing_agent_response"),
            ("only_thinking_done", [agy_init(), agy_step("thinking", "DONE"), agy_result()], "missing_agent_response"),
            ("missing_result", [agy_init(), agy_step("agent_response", "DONE")], "missing_result"),
            ("failed_result_error", [agy_init(), agy_step("agent_response", "DONE"), agy_result("ERROR")], "failed_result"),
            ("failed_result_cancelled", [agy_init(), agy_step("agent_response", "DONE"), agy_result("CANCELLED")], "failed_result"),
            ("failed_result_lowercase", [agy_init(), agy_step("agent_response", "DONE"), agy_result("success")], "failed_result"),
            ("duplicate_result", [agy_init(), agy_step("agent_response", "DONE"), agy_result(), agy_result()], "duplicate_result"),
            ("response_after_termination", [agy_init(), agy_step("agent_response", "DONE"), agy_result(), agy_step("agent_response", "DONE")], "event_after_result"),
            ("contradictory_init_effort", [agy_init("gemini-4-neon-low", init_extra={"effort": "high"}), agy_step("agent_response", "DONE"), agy_result()], "contradictory_effort"),
            ("contradictory_top_effort", [agy_init("gemini-4-neon-low", effort="medium"), agy_step("agent_response", "DONE"), agy_result()], "contradictory_effort"),
            ("contradictory_step_effort", [agy_init("gemini-4-neon-low"), agy_step("agent_response", "DONE", step_extra={"effort": "high"}), agy_result()], "contradictory_effort"),
            ("contradictory_result_effort", [agy_init("gemini-4-neon-low"), agy_step("agent_response", "DONE"), agy_result("SUCCESS", result_extra={"effort": "xhigh"})], "contradictory_effort"),
            ("fixed_effort_contradicts_suffix", [agy_init("gemini-4-neon-low", init_extra={"effort": "fixed"}), agy_step("agent_response", "DONE"), agy_result()], "contradictory_effort"),
            ("unknown_effort_label", [agy_init("gemini-4-neon-low", init_extra={"effort": "unknown"}), agy_step("agent_response", "DONE"), agy_result()], "unknown_effort"),
            ("unverified_effort_label", [agy_init("gemini-4-neon-low", init_extra={"effort": accounting.UNVERIFIED}), agy_step("agent_response", "DONE"), agy_result()], "unknown_effort"),
            ("unavailable_effort_label", [agy_init("gemini-4-neon-low", init_extra={"effort": accounting.UNAVAILABLE}), agy_step("agent_response", "DONE"), agy_result()], "unknown_effort"),
            ("none_effort_label", [agy_init("gemini-4-neon-low", init_extra={"effort": None}), agy_step("agent_response", "DONE"), agy_result()], "unknown_effort"),
            ("step_conflicting_model", [agy_init("gemini-4-neon-low"), agy_step("agent_response", "DONE", step_extra={"model": "gemini-4-carbon-low"}), agy_result()], "mixed_models"),
            ("result_conflicting_model", [agy_init("gemini-4-neon-low"), agy_step("agent_response", "DONE"), agy_result("SUCCESS", result_extra={"model": "gemini-4-neon-high"})], "mixed_models"),
        ]
        for label, records, reason in cases:
            with self.subTest(case=label):
                snapshot = deepcopy(records)
                result = gemini_id.read_gemini_identity(BLIND_ID, records, observed=observed)
                self.assert_refused(result, reason)
                self.assertEqual(records, snapshot)


if __name__ == "__main__":
    unittest.main()
