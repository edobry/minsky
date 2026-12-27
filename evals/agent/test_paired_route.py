"""Synthetic offline preflight tests for exact paired model routes."""
from copy import deepcopy
import unittest

from agent.paired_route import require_route

IMAGE_DIGEST = "0" * 64
SANDBOX_DIGEST = "a" * 64
PLAN_DIGEST = "f" * 64
ISSUED_NS = 1_000_000_000
NOW_NS = 1_500_000_000
EXPIRES_NS = 2_000_000_000


_UNSET = object()


def _route_pair(
    *,
    client="claude",
    model="claude-opus-4-7",
    effort="high",
    arm="minsky",
    image_digest=IMAGE_DIGEST,
    trial_id="trial-001",
    sandbox_digest=SANDBOX_DIGEST,
    plan_digest=PLAN_DIGEST,
    issued_ns=ISSUED_NS,
    expires_ns=EXPIRES_NS,
    hooks_enabled=_UNSET,
):
    expected = {
        "client": client,
        "model": model,
        "effort": effort,
        "arm": arm,
        "image_digest": image_digest,
        "trial_id": trial_id,
        "sandbox_digest": sandbox_digest,
        "plan_digest": plan_digest,
    }
    observed = {
        **expected,
        "issued_ns": issued_ns,
        "expires_ns": expires_ns,
        "allowed": True,
        "subscription": True,
        "paid_fallback": False,
        "credits": False,
        "overage": False,
        "api_key": False,
        "login_in_sandbox": False,
        "native_access": True,
        "hooks_enabled": (arm == "minsky") if hooks_enabled is _UNSET else hooks_enabled,
    }
    return expected, observed


class PairedRoutePreflightTests(unittest.TestCase):
    def test_positives_for_all_three_clients_in_both_arms(self):
        cases = (
            ("claude", "claude-opus-4-7", "high"),
            ("codex", "gpt-5.4", "xhigh"),
            ("gemini", "gemini-3.1-pro", "medium"),
        )
        for client, model, effort in cases:
            for arm in ("stock", "minsky"):
                with self.subTest(client=client, arm=arm):
                    expected, observed = _route_pair(
                        client=client,
                        model=model,
                        effort=effort,
                        arm=arm,
                    )
                    expected_before = deepcopy(expected)
                    observed_before = deepcopy(observed)
                    result = require_route(expected, observed, now_ns=NOW_NS)
                    self.assertIsNone(result)
                    self.assertEqual(expected, expected_before)
                    self.assertEqual(observed, observed_before)

    def test_timestamp_boundaries_allow_zero_and_equal_issued_and_strict_expiry(self):
        expected, observed = _route_pair(issued_ns=0, expires_ns=1)
        self.assertIsNone(require_route(expected, observed, now_ns=0))

        expected, observed = _route_pair(issued_ns=NOW_NS, expires_ns=NOW_NS + 1)
        self.assertIsNone(require_route(expected, observed, now_ns=NOW_NS))

    def test_now_ns_is_keyword_only(self):
        expected, observed = _route_pair()
        with self.assertRaises(TypeError):
            require_route(expected, observed, NOW_NS)

    def test_rejects_changed_model_effort_image_plan_arm_client_trial_and_sandbox(self):
        changes = (
            ("client", "codex"),
            ("model", "claude-sonnet-4-6"),
            ("effort", "low"),
            ("arm", "stock"),
            ("image_digest", "1" * 64),
            ("trial_id", "trial-002"),
            ("sandbox_digest", "b" * 64),
            ("plan_digest", "e" * 64),
        )
        for field, bad_value in changes:
            with self.subTest(field=field):
                expected, observed = _route_pair()
                observed[field] = bad_value
                if field == "arm":
                    observed["hooks_enabled"] = False
                with self.assertRaises(ValueError):
                    require_route(expected, observed, now_ns=NOW_NS)

    def test_rejects_unknown_activation_and_wrong_hooks_polarity(self):
        for arm, bad_hooks in (
            ("minsky", False),
            ("minsky", None),
            ("minsky", "unknown"),
            ("minsky", "true"),
            ("stock", True),
            ("stock", None),
            ("stock", "unknown"),
            ("stock", "false"),
        ):
            with self.subTest(arm=arm, hooks_enabled=bad_hooks):
                expected, observed = _route_pair(arm=arm, hooks_enabled=bad_hooks)
                with self.assertRaises(ValueError):
                    require_route(expected, observed, now_ns=NOW_NS)

    def test_rejects_unknown_or_ambiguous_evidence(self):
        for field in (
            "allowed",
            "subscription",
            "native_access",
            "paid_fallback",
            "credits",
            "overage",
            "api_key",
            "login_in_sandbox",
        ):
            for bad_value in (None, "unknown", "ambiguous", "true", "false"):
                with self.subTest(field=field, value=bad_value):
                    expected, observed = _route_pair()
                    observed[field] = bad_value
                    with self.assertRaises(ValueError):
                        require_route(expected, observed, now_ns=NOW_NS)

        for field in ("allowed", "subscription", "native_access"):
            with self.subTest(required_true_false=field):
                expected, observed = _route_pair()
                observed[field] = False
                with self.assertRaises(ValueError):
                    require_route(expected, observed, now_ns=NOW_NS)

        for field in ("model", "effort", "trial_id"):
            for bad_value in ("unknown", "UNKNOWN", "ambiguous"):
                with self.subTest(field=field, value=bad_value):
                    expected, observed = _route_pair(**{field: bad_value})
                    with self.assertRaises(ValueError):
                        require_route(expected, observed, now_ns=NOW_NS)

        for bad_client in ("unknown", "CLAUDE", "openai"):
            with self.subTest(client=bad_client):
                expected, observed = _route_pair(client=bad_client)
                with self.assertRaises(ValueError):
                    require_route(expected, observed, now_ns=NOW_NS)

        for bad_arm in ("unknown", "MINSKY", "baseline"):
            with self.subTest(arm=bad_arm):
                expected, observed = _route_pair(arm=bad_arm, hooks_enabled=False)
                with self.assertRaises(ValueError):
                    require_route(expected, observed, now_ns=NOW_NS)

    def test_rejects_paid_fallback_and_disallowed_boolean_flags(self):
        for field in ("paid_fallback", "credits", "overage", "api_key", "login_in_sandbox"):
            with self.subTest(field=field):
                expected, observed = _route_pair()
                observed[field] = True
                with self.assertRaises(ValueError):
                    require_route(expected, observed, now_ns=NOW_NS)

    def test_rejects_stale_approval_and_non_monotonic_timestamps(self):
        cases = (
            ("expired_at_boundary", ISSUED_NS, EXPIRES_NS, EXPIRES_NS),
            ("stale_past_expiry", ISSUED_NS, EXPIRES_NS + 1, EXPIRES_NS),
            ("before_issued", ISSUED_NS, ISSUED_NS - 1, EXPIRES_NS),
            ("negative_issued", -1, 0, 10),
            ("negative_now", 0, -1, 10),
            ("zero_expiry", 0, 0, 0),
            ("inverted_window", EXPIRES_NS, EXPIRES_NS, ISSUED_NS),
        )
        for name, issued_ns, now_ns, expires_ns in cases:
            with self.subTest(case=name):
                expected, observed = _route_pair(issued_ns=issued_ns, expires_ns=expires_ns)
                with self.assertRaises(ValueError):
                    require_route(expected, observed, now_ns=now_ns)

    def test_rejects_bool_coercion_on_booleans_and_timestamps(self):
        for field in ("allowed", "subscription", "native_access", "hooks_enabled"):
            with self.subTest(true_int_coercion=field):
                expected, observed = _route_pair(arm="minsky")
                observed[field] = 1
                with self.assertRaises(ValueError):
                    require_route(expected, observed, now_ns=NOW_NS)

        for field in (
            "paid_fallback",
            "credits",
            "overage",
            "api_key",
            "login_in_sandbox",
            "hooks_enabled",
        ):
            with self.subTest(false_int_coercion=field):
                expected, observed = _route_pair(arm="stock")
                observed[field] = 0
                with self.assertRaises(ValueError):
                    require_route(expected, observed, now_ns=NOW_NS)

        expected, observed = _route_pair(issued_ns=False, expires_ns=2)
        with self.assertRaises(ValueError):
            require_route(expected, observed, now_ns=1)

        expected, observed = _route_pair(issued_ns=0, expires_ns=2)
        with self.assertRaises(ValueError):
            require_route(expected, observed, now_ns=True)

        expected, observed = _route_pair(issued_ns=0, expires_ns=True)
        with self.assertRaises(ValueError):
            require_route(expected, observed, now_ns=0)

    def test_rejects_malformed_data_extra_fields_and_missing_fields(self):
        expected, observed = _route_pair()
        for bad_expected in (None, [], "dict"):
            with self.subTest(bad_expected=bad_expected):
                with self.assertRaises(ValueError):
                    require_route(bad_expected, observed, now_ns=NOW_NS)
        for bad_observed in (None, [], "dict"):
            with self.subTest(bad_observed=bad_observed):
                with self.assertRaises(ValueError):
                    require_route(expected, bad_observed, now_ns=NOW_NS)

        expected_extra, observed_extra = _route_pair()
        expected_extra["extra"] = "nope"
        with self.assertRaises(ValueError):
            require_route(expected_extra, observed_extra, now_ns=NOW_NS)

        expected_extra, observed_extra = _route_pair()
        observed_extra["extra"] = "nope"
        with self.assertRaises(ValueError):
            require_route(expected_extra, observed_extra, now_ns=NOW_NS)

        for key in tuple(_route_pair()[0].keys()):
            with self.subTest(missing_expected=key):
                expected_missing, observed_ok = _route_pair()
                del expected_missing[key]
                with self.assertRaises(ValueError):
                    require_route(expected_missing, observed_ok, now_ns=NOW_NS)

        for key in tuple(_route_pair()[1].keys()):
            with self.subTest(missing_observed=key):
                expected_ok, observed_missing = _route_pair()
                del observed_missing[key]
                with self.assertRaises(ValueError):
                    require_route(expected_ok, observed_missing, now_ns=NOW_NS)

        for field in ("model", "effort", "trial_id"):
            for bad_str in ("", " ", " x", "x ", "\tx", "x\n", 123, None):
                with self.subTest(field=field, bad_str=bad_str):
                    expected_bad, observed_bad = _route_pair(**{field: bad_str})
                    with self.assertRaises(ValueError):
                        require_route(expected_bad, observed_bad, now_ns=NOW_NS)

        for field in ("image_digest", "sandbox_digest", "plan_digest"):
            for bad_digest in (
                "",
                "a" * 63,
                "a" * 65,
                "A" * 64,
                "g" * 64,
                "sha256:" + "a" * 64,
                "a" * 64 + "\n",
                123,
                None,
            ):
                with self.subTest(field=field, bad_digest=bad_digest):
                    expected_bad, observed_bad = _route_pair(**{field: bad_digest})
                    with self.assertRaises(ValueError):
                        require_route(expected_bad, observed_bad, now_ns=NOW_NS)

        for bad_ts in (float(NOW_NS), str(NOW_NS), None):
            with self.subTest(bad_now=bad_ts):
                expected_ok, observed_ok = _route_pair()
                with self.assertRaises(ValueError):
                    require_route(expected_ok, observed_ok, now_ns=bad_ts)


if __name__ == "__main__":
    unittest.main()
