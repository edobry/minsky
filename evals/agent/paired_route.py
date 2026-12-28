"""Offline preflight validation for one exact paired model route."""

from agent import paired_comparison as comparison
from agent import paired_controller as controller

EXPECTED_KEYS = frozenset(
    {
        "client",
        "model",
        "effort",
        "arm",
        "image_digest",
        "trial_id",
        "sandbox_digest",
        "plan_digest",
    }
)

OBSERVED_EXTRA_KEYS = frozenset(
    {
        "issued_ns",
        "expires_ns",
        "allowed",
        "subscription",
        "paid_fallback",
        "credits",
        "overage",
        "api_key",
        "login_in_sandbox",
        "native_access",
        "hooks_enabled",
    }
)

OBSERVED_KEYS = EXPECTED_KEYS | OBSERVED_EXTRA_KEYS

_ALLOWED_CLIENTS = frozenset({"claude", "codex", "gemini"})
_ALLOWED_ARMS = frozenset({"stock", "minsky"})
_AMBIGUOUS_VALUES = frozenset({"unknown", "ambiguous"})
_HEX_DIGITS = frozenset("0123456789abcdef")

_NAME_FIELDS = ("client", "model", "effort", "arm", "trial_id")
_DIGEST_FIELDS = ("image_digest", "sandbox_digest", "plan_digest")
_REQUIRED_TRUE_FLAGS = ("allowed", "subscription", "native_access")
_REQUIRED_FALSE_FLAGS = (
    "paid_fallback",
    "credits",
    "overage",
    "api_key",
    "login_in_sandbox",
)


def _require_exact_dict(value: object, expected_keys: frozenset[str], label: str) -> dict[str, object]:
    if type(value) is not dict:
        raise ValueError(f"{label} must be a dict")
    if not all(type(key) is str for key in value):
        raise ValueError(f"{label} keys must be strings")
    actual_keys = set(value.keys())
    if actual_keys != expected_keys:
        missing = sorted(expected_keys - actual_keys)
        extra = sorted(actual_keys - expected_keys)
        raise ValueError(f"{label} keys mismatch (missing={missing}, extra={extra})")
    return value


def _require_name(value: object, label: str) -> str:
    if type(value) is not str or not value or value != value.strip():
        raise ValueError(f"{label} must be a nonempty stripped string")
    if value.lower() in _AMBIGUOUS_VALUES:
        raise ValueError(f"{label} must not be unknown or ambiguous")
    return value


def _require_digest(value: object, label: str) -> str:
    if type(value) is not str or len(value) != 64 or not all(ch in _HEX_DIGITS for ch in value):
        raise ValueError(f"{label} must be a 64-character lowercase hex digest")
    return value


def _require_strict_int(value: object, label: str) -> int:
    if type(value) is not int:
        raise ValueError(f"{label} must be a strict int")
    return value


def _require_strict_bool(value: object, expected: bool, label: str) -> None:
    if type(value) is not bool:
        raise ValueError(f"{label} must be a strict bool")
    if value is not expected:
        raise ValueError(f"{label} must be {expected}")


def require_route(
    expected: dict[str, object],
    observed: dict[str, object],
    *,
    now_ns: int,
) -> None:
    """Validate that observed route evidence strictly matches expected route policy."""
    exp = _require_exact_dict(expected, EXPECTED_KEYS, "expected")
    obs = _require_exact_dict(observed, OBSERVED_KEYS, "observed")

    for field in _NAME_FIELDS:
        exp_val = _require_name(exp[field], f"expected.{field}")
        obs_val = _require_name(obs[field], f"observed.{field}")
        if field == "client":
            if exp_val not in _ALLOWED_CLIENTS or obs_val not in _ALLOWED_CLIENTS:
                raise ValueError(f"unsupported client: expected={exp_val!r}, observed={obs_val!r}")
        elif field == "arm":
            if exp_val not in _ALLOWED_ARMS or obs_val not in _ALLOWED_ARMS:
                raise ValueError(f"unsupported arm: expected={exp_val!r}, observed={obs_val!r}")
        if obs_val != exp_val:
            raise ValueError(f"route mismatch for {field}")

    for field in _DIGEST_FIELDS:
        exp_digest = _require_digest(exp[field], f"expected.{field}")
        obs_digest = _require_digest(obs[field], f"observed.{field}")
        if obs_digest != exp_digest:
            raise ValueError(f"route mismatch for {field}")

    issued_ns = _require_strict_int(obs["issued_ns"], "observed.issued_ns")
    current_ns = _require_strict_int(now_ns, "now_ns")
    expires_ns = _require_strict_int(obs["expires_ns"], "observed.expires_ns")
    if not (0 <= issued_ns <= current_ns < expires_ns):
        raise ValueError("route approval timestamps must satisfy 0 <= issued_ns <= now_ns < expires_ns")

    for field in _REQUIRED_TRUE_FLAGS:
        _require_strict_bool(obs[field], True, f"observed.{field}")

    for field in _REQUIRED_FALSE_FLAGS:
        _require_strict_bool(obs[field], False, f"observed.{field}")

    expected_hooks = exp["arm"] == "minsky"
    _require_strict_bool(obs["hooks_enabled"], expected_hooks, "observed.hooks_enabled")


def require_profile(entry, *, observed, seconds, approved_seconds):
    """Check independently observed native settings for one verified schedule entry."""
    row = _require_exact_dict(entry, frozenset(comparison.ENTRY), "schedule entry")
    for key in comparison.ENTRY:
        _require_name(row[key], key)
    if (row["task"] not in controller.ACTIVE_KEYS or row["arm"] not in controller.ARMS
            or not comparison.is_digest(row["blindId"], 32) or not comparison.is_digest(row["pair"], 32)
            or row["blindId"] == row["pair"]):
        raise ValueError("invalid attempt identity")
    # Apply the same model family, runtime and explicit effort rules as the frozen proposal.
    provider, runtime, model, effort = comparison._profile(row)
    duration = _require_strict_int(seconds, "seconds")
    if duration <= 0 or duration != _require_strict_int(approved_seconds, "approved_seconds"):
        raise ValueError("unapproved attempt duration")
    expected = dict(provider=provider, runtime=runtime, model=model, effort=effort,
                    arm=row["arm"], blindId=row["blindId"], seconds=duration)
    actual = _require_exact_dict(observed, frozenset(expected), "observed profile")
    for key, value in expected.items():
        if type(actual[key]) is not type(value) or actual[key] != value:
            raise ValueError(f"observed profile differs in {key}")
