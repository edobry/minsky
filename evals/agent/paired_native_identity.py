"""Read observed model and effort from decoded native Codex and Claude traces.

Pure, offline evidence boundary for a single independently identified attempt.
Never infers effective effort from requested settings, never mutates inputs,
and never emits raw payloads, account metadata, or authorization signals.
"""

from agent import accounting
from agent import paired_comparison as comparison


SUPPORTED_PROVIDERS = frozenset(("claude", "codex"))
RUNTIME = {provider: comparison.RUNTIME[provider] for provider in SUPPORTED_PROVIDERS}

UNKNOWN_EFFORT_LABELS = frozenset((accounting.UNVERIFIED, accounting.UNAVAILABLE, "unknown"))

CODEX_EVENT_TYPES = frozenset((
    "turn_context",
    "turn.completed",
    "turn.started",
    "thread.started",
    "event_msg",
    "session_meta",
))
CLAUDE_EVENT_TYPES = frozenset(("assistant", "result"))

REASONS = frozenset((
    "invalid_blind_id",
    "unsupported_client",
    "malformed_records",
    "malformed_record",
    "mixed_clients",
    "ambiguous_event",
    "missing_turn_context",
    "missing_init",
    "duplicate_init",
    "missing_assistant",
    "missing_model",
    "unknown_effort",
    "mixed_models",
    "mixed_efforts",
    "inconsistent_observation",
))


def _refuse(blind_id, reason):
    return {"blindId": blind_id, "status": "unknown", "reason": reason}


def _observe(blind_id, provider, model, effort):
    return {
        "blindId": blind_id,
        "status": "observed",
        "provider": provider,
        "runtime": RUNTIME[provider],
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


def _is_claude_marker(record):
    return (
        record.get("subtype") == "init"
        or record.get("type") in CLAUDE_EVENT_TYPES
        or "claude_code_version" in record
    )


def _is_codex_marker(record):
    return record.get("type") in CODEX_EVENT_TYPES


def _read_codex(blind_id, records, *, observe):
    turns = []
    for record in records:
        if not _has_valid_tags(record):
            return _refuse(blind_id, "malformed_record")
        if _is_claude_marker(record):
            return _refuse(blind_id, "mixed_clients")
        rec_type = record.get("type")
        if rec_type == "event_msg":
            payload = record.get("payload")
            if payload is not None and not isinstance(payload, dict):
                return _refuse(blind_id, "malformed_record")
        elif rec_type == "turn_context":
            payload = record.get("payload")
            if not isinstance(payload, dict):
                return _refuse(blind_id, "malformed_record")
            turns.append(payload)

    if not turns:
        return _refuse(blind_id, "missing_turn_context")

    models = set()
    efforts = set()
    for payload in turns:
        model = payload.get("model")
        if not _is_valid_label(model):
            return _refuse(blind_id, "missing_model")
        effort = payload.get("effort")
        if not _is_valid_effort(effort):
            return _refuse(blind_id, "unknown_effort")
        models.add(model)
        efforts.add(effort)

    if len(models) != 1:
        return _refuse(blind_id, "mixed_models")
    if len(efforts) != 1:
        return _refuse(blind_id, "mixed_efforts")

    model = next(iter(models))
    effort = next(iter(efforts))

    observed = observe(records)
    if observed.get("models") != [model] or observed.get("effort") != effort:
        return _refuse(blind_id, "inconsistent_observation")

    return _observe(blind_id, "codex", model, effort)


def _read_claude(blind_id, records, *, observe):
    inits = []
    assistants = []
    for record in records:
        if not _has_valid_tags(record):
            return _refuse(blind_id, "malformed_record")
        if _is_codex_marker(record):
            return _refuse(blind_id, "mixed_clients")
        rec_type = record.get("type")
        subtype = record.get("subtype")
        if subtype == "init":
            if rec_type != "system" or (not inits and assistants):
                return _refuse(blind_id, "ambiguous_event")
            inits.append(record)
        elif rec_type == "assistant":
            message = record.get("message")
            if not isinstance(message, dict):
                return _refuse(blind_id, "malformed_record")
            assistants.append((record, message))

    if not inits:
        return _refuse(blind_id, "missing_init")
    if len(inits) > 1:
        return _refuse(blind_id, "duplicate_init")
    if not assistants:
        return _refuse(blind_id, "missing_assistant")

    init = inits[0]
    init_model = init.get("model")
    if not _is_valid_label(init_model):
        return _refuse(blind_id, "missing_model")
    init_effort = init.get("effort")
    if not _is_valid_effort(init_effort):
        return _refuse(blind_id, "unknown_effort")

    for record, message in assistants:
        msg_model = message.get("model")
        if not _is_valid_label(msg_model):
            return _refuse(blind_id, "missing_model")
        if msg_model != init_model:
            return _refuse(blind_id, "mixed_models")
        for container in (record, message):
            if "effort" in container:
                ev_effort = container["effort"]
                if not _is_valid_effort(ev_effort):
                    return _refuse(blind_id, "unknown_effort")
                if ev_effort != init_effort:
                    return _refuse(blind_id, "mixed_efforts")

    observed = observe(records)
    if (
        observed.get("init_model") != init_model
        or observed.get("message_models") != [init_model]
        or observed.get("effort") != init_effort
    ):
        return _refuse(blind_id, "inconsistent_observation")

    return _observe(blind_id, "claude", init_model, init_effort)


def read_native_identity(blind_id, client, records):
    """Extract minimal observed model and effort for one Codex or Claude attempt.

    Accepts a lowercase 32-hex blind ID, native client name ('codex' or 'claude'),
    and one ordered sequence (list or tuple) of already-decoded trace dicts.
    Returns either an observed identity dict or an unknown refusal dict with a
    fixed categorical reason from REASONS.
    """
    if type(blind_id) is not str or not comparison.is_digest(blind_id, 32):
        return _refuse(None, "invalid_blind_id")
    if type(client) is not str or client not in SUPPORTED_PROVIDERS:
        return _refuse(blind_id, "unsupported_client")
    if not isinstance(records, (list, tuple)) or not all(isinstance(r, dict) for r in records):
        return _refuse(blind_id, "malformed_records")
    if client == "codex":
        return _read_codex(blind_id, records, observe=accounting.codex_observed)
    return _read_claude(blind_id, records, observe=accounting.claude_observed)
