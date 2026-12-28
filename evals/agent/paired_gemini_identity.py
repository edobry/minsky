"""Read observed Gemini model and effort from decoded Antigravity CLI stream-json events.

Pure, offline evidence boundary for a single independently identified attempt.
Cross-checks the decoded stream against separately supplied generation
observations, never infers effective execution from startup selection alone,
never mutates inputs, and never emits raw payloads, user text, tool data,
account metadata, or authorization signals.
"""

from agent import accounting
from agent import paired_comparison as comparison


PROVIDER = "gemini"
RUNTIME = comparison.RUNTIME[PROVIDER]

SUPPORTED_FAMILIES = {
    "gemini-4-neon": frozenset(("low", "medium", "high", "xhigh")),
    "gemini-4-carbon": frozenset(("low", "medium", "high")),
}
SUPPORTED_MODELS = {
    f"{family}-{effort}": effort
    for family, efforts in SUPPORTED_FAMILIES.items()
    for effort in efforts
}

EVENTS = frozenset(("init", "step_update", "result"))
OBSERVED_KEYS = frozenset(("blindId", "conversation_id", "models"))
UNKNOWN_EFFORT_LABELS = frozenset((accounting.UNVERIFIED, accounting.UNAVAILABLE, "unknown"))

CODEX_EVENT_TYPES = frozenset((
    "turn_context",
    "turn.completed",
    "turn.started",
    "thread.started",
    "event_msg",
    "session_meta",
))
CLAUDE_EVENT_TYPES = frozenset(("system", "assistant", "user"))

REASONS = frozenset((
    "invalid_blind_id",
    "malformed_records",
    "malformed_record",
    "wrong_client",
    "missing_init",
    "duplicate_init",
    "event_before_init",
    "missing_conversation_id",
    "mixed_conversations",
    "missing_model",
    "unsupported_model",
    "mixed_models",
    "unknown_effort",
    "contradictory_effort",
    "missing_agent_response",
    "missing_result",
    "duplicate_result",
    "event_after_result",
    "failed_result",
    "missing_observation",
    "malformed_observation",
    "mismatched_blind_id",
    "mismatched_conversation",
    "inconsistent_observation",
))


def _refuse(blind_id, reason):
    return {"blindId": blind_id, "status": "unknown", "reason": reason}


def _observe(blind_id, model, effort):
    return {
        "blindId": blind_id,
        "status": "observed",
        "provider": PROVIDER,
        "runtime": RUNTIME,
        "model": model,
        "effort": effort,
    }


def _is_valid_label(value):
    return type(value) is str and bool(value.strip())


def _is_valid_effort(value):
    return _is_valid_label(value) and value.strip().lower() not in UNKNOWN_EFFORT_LABELS


def _has_valid_tags(record):
    for key in ("type", "subtype"):
        if key in record and record[key] is not None and type(record[key]) is not str:
            return False
    return True


def _is_wrong_client(record):
    rec_type = record.get("type")
    if rec_type in CODEX_EVENT_TYPES or rec_type in CLAUDE_EVENT_TYPES:
        return True
    if record.get("subtype") == "init" or "claude_code_version" in record:
        return True
    if rec_type == "result" and ("subtype" in record or "is_error" in record):
        return True
    return False


def _check_optional_model_and_effort(containers, expected_model, expected_effort):
    for container in containers:
        if "model" in container:
            model = container["model"]
            if not _is_valid_label(model):
                return "missing_model"
            if model != expected_model:
                return "mixed_models"
        if "effort" in container:
            effort = container["effort"]
            if not _is_valid_effort(effort):
                return "unknown_effort"
            if effort != expected_effort:
                return "contradictory_effort"
    return None


def _check_observed(blind_id, conversation_id, expected_model, observed):
    if observed is None:
        return "missing_observation"
    if not isinstance(observed, dict) or set(observed.keys()) != OBSERVED_KEYS:
        return "malformed_observation"

    obs_blind_id = observed["blindId"]
    if type(obs_blind_id) is not str or not comparison.is_digest(obs_blind_id, 32) or obs_blind_id != blind_id:
        return "mismatched_blind_id"

    obs_conv_id = observed["conversation_id"]
    if not _is_valid_label(obs_conv_id) or obs_conv_id != conversation_id:
        return "mismatched_conversation"

    models = observed["models"]
    if type(models) is not list:
        return "malformed_observation"
    if not models:
        return "missing_observation"

    for model in models:
        if not _is_valid_label(model):
            return "missing_model"
        if model not in SUPPORTED_MODELS:
            return "unsupported_model"

    unique_models = set(models)
    if len(unique_models) != 1:
        return "mixed_models"
    if next(iter(unique_models)) != expected_model:
        return "inconsistent_observation"
    return None


def read_gemini_identity(blind_id, records, *, observed=None):
    """Extract minimal observed model and effort for one Gemini (agy) attempt.

    Accepts a lowercase 32-hex blind ID, one ordered list
    of already-decoded Antigravity CLI stream-json event dicts, and the
    independently supplied generation observation dict `observed`.
    Returns either an observed identity dict or an unknown refusal dict with a
    fixed categorical reason from REASONS.
    """
    if type(blind_id) is not str or not comparison.is_digest(blind_id, 32):
        return _refuse(None, "invalid_blind_id")
    if type(records) is not list or not all(isinstance(r, dict) for r in records):
        return _refuse(blind_id, "malformed_records")
    if not records:
        return _refuse(blind_id, "missing_init")

    for record in records:
        if not _has_valid_tags(record):
            return _refuse(blind_id, "malformed_record")
        if _is_wrong_client(record):
            return _refuse(blind_id, "wrong_client")
        # Antigravity uses event and one matching payload. A sibling result
        # could otherwise conceal a failed terminal event.
        event = record.get("event")
        if type(event) is not str or "type" in record or EVENTS.intersection(record) != {event}:
            return _refuse(blind_id, "malformed_record")

    first = records[0]
    if first.get("event") != "init":
        if any(record.get("event") == "init" for record in records[1:]):
            return _refuse(blind_id, "event_before_init")
        return _refuse(blind_id, "missing_init")

    conversation_id = first.get("conversation_id")
    if not _is_valid_label(conversation_id):
        return _refuse(blind_id, "missing_conversation_id")

    init_payload = first.get("init")
    if not isinstance(init_payload, dict):
        return _refuse(blind_id, "malformed_record")
    if "conversation_id" in init_payload and init_payload["conversation_id"] != conversation_id:
        return _refuse(blind_id, "mixed_conversations")

    init_model = init_payload.get("model")
    if not _is_valid_label(init_model):
        return _refuse(blind_id, "missing_model")
    if init_model not in SUPPORTED_MODELS:
        return _refuse(blind_id, "unsupported_model")

    effort = SUPPORTED_MODELS[init_model]
    conflict = _check_optional_model_and_effort((first, init_payload), init_model, effort)
    if conflict is not None:
        return _refuse(blind_id, conflict)

    completed_agent_response = False
    saw_result = False

    for record in records[1:]:
        rec_type = record.get("event")
        if saw_result:
            if rec_type == "result":
                return _refuse(blind_id, "duplicate_result")
            return _refuse(blind_id, "event_after_result")

        if rec_type == "init":
            return _refuse(blind_id, "duplicate_init")

        if rec_type == "step_update":
            payload = record.get("step_update")
            if not isinstance(payload, dict):
                return _refuse(blind_id, "malformed_record")
            step_conv_id = payload.get("conversation_id")
            if not _is_valid_label(step_conv_id):
                return _refuse(blind_id, "missing_conversation_id")
            if step_conv_id != conversation_id:
                return _refuse(blind_id, "mixed_conversations")
            if "conversation_id" in record and record["conversation_id"] is not None:
                if record["conversation_id"] != conversation_id:
                    return _refuse(blind_id, "mixed_conversations")

            step_type = payload.get("step_type")
            state = payload.get("state")
            if not _is_valid_label(step_type) or not _is_valid_label(state):
                return _refuse(blind_id, "malformed_record")

            conflict = _check_optional_model_and_effort((record, payload), init_model, effort)
            if conflict is not None:
                return _refuse(blind_id, conflict)

            if step_type == "agent_response" and state == "DONE":
                completed_agent_response = True
        elif rec_type == "result":
            payload = record.get("result")
            if not isinstance(payload, dict):
                return _refuse(blind_id, "malformed_record")
            res_conv_id = payload.get("conversation_id")
            if not _is_valid_label(res_conv_id):
                return _refuse(blind_id, "missing_conversation_id")
            if res_conv_id != conversation_id:
                return _refuse(blind_id, "mixed_conversations")
            if "conversation_id" in record and record["conversation_id"] is not None:
                if record["conversation_id"] != conversation_id:
                    return _refuse(blind_id, "mixed_conversations")

            status = payload.get("status")
            if not _is_valid_label(status):
                return _refuse(blind_id, "malformed_record")
            if status != "SUCCESS":
                return _refuse(blind_id, "failed_result")

            conflict = _check_optional_model_and_effort((record, payload), init_model, effort)
            if conflict is not None:
                return _refuse(blind_id, conflict)

            saw_result = True
        else:
            return _refuse(blind_id, "malformed_record")

    if not completed_agent_response:
        return _refuse(blind_id, "missing_agent_response")
    if not saw_result:
        return _refuse(blind_id, "missing_result")

    obs_error = _check_observed(blind_id, conversation_id, init_model, observed)
    if obs_error is not None:
        return _refuse(blind_id, obs_error)

    return _observe(blind_id, init_model, effort)
