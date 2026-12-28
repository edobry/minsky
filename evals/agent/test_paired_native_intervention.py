"""Invented operator controls and post-exit observations. No client, service or study."""

from dataclasses import asdict, replace
import unittest

from agent import paired_comparison as comparison
from agent import paired_native_intervention as activation


def observations(provider, arm, key, sandbox, client, runtime, policy, configured):
    shared = dict(blind_id=key, sandbox=sandbox, client=client, runtime_digest=runtime, tools_digest=policy,
                  ordinary_tools=("Read", "Write"), complete=True, problems=())
    if arm == "stock":
        return activation.Trace(**shared, integration_tools=(), configured=0, connected=None, served=None,
                                wrong_id_denied=None, hooks=(), client_calls=(), relay_calls=())
    # Normalized by the external observer. These are not claims about installed client support.
    hooks = (("SessionStart", "session-start.ts", 0, False),)
    if provider == "claude":
        hooks += (("SessionStart", "ensure-compiled.ts", 0, False),)
    calls = (("SessionStart", "0", len(hooks)),)
    report = (("SessionStart", "completed", 1),) if provider == "codex" else calls
    return activation.Trace(**shared, integration_tools=activation.MINSKY, configured=configured,
                            connected="d" * 64, served="d" * 64, wrong_id_denied=True,
                            hooks=hooks, client_calls=report, relay_calls=calls)


def fixture(provider="codex", arm="minsky", *, key="a" * 32, sandbox="sandbox-a", client="client-a",
            runtime="a" * 64, policy="b" * 64, scope="c" * 64, configured=4):
    def probe(side, digit):
        value = runtime if side == arm else "f" * 64
        seen = observations(provider, side, digit * 32, "box-" + digit, "client-" + digit, value, policy, configured)
        if side == "minsky":
            served = ("PreToolUse", "2", 1)
            local = ("PreToolUse", "blocked", 1) if provider == "codex" else served
            seen = replace(seen, hooks=seen.hooks + (("PreToolUse", "check-generated-file-edit.ts", 2, True),),
                           client_calls=seen.client_calls + (local,), relay_calls=seen.relay_calls + (served,))
        return activation.Probe(seen, ("1" * 64, "2" * 64), ("3" * 64, ("4" if side == "stock" else "3") * 64))

    pair = activation.Controls(scope, probe("stock", "5"), probe("minsky", "6"))
    args = dict(controls=pair, digest=comparison.hash_json(asdict(pair)), scope=scope, provider=provider,
                arm=arm, runtime_digest=runtime, tools_digest=policy, configured=configured)
    observed = observations(provider, arm, key, sandbox, client, runtime, policy, configured)
    return args, observed


def evaluate(args, seen):
    activation.preflight(**args)
    return activation.resolve(seen, blind_id="a" * 32, sandbox="sandbox-a", client="client-a", **args)


class InterventionTests(unittest.TestCase):
    def test_attested_arms_do_not_require_the_model_to_succeed_or_make_an_edit(self):
        for provider in ("codex", "claude", "gemini"):
            for arm, expected in (("minsky", "verified"), ("stock", "absent")):
                with self.subTest(provider=provider, arm=arm):
                    self.assertEqual(evaluate(*fixture(provider, arm)), expected)

    def test_missing_or_unusable_observations_never_infer_support(self):
        for side in ("minsky", "stock"):
            args, seen = fixture("gemini", side)
            for value in (None, "verified", {}, replace(seen, complete=1), replace(seen, problems=("timeout",))):
                with self.assertRaises(ValueError):
                    evaluate(args, value)
            with self.assertRaises(activation.Unsupported):
                activation.preflight(**(args | dict(controls=None)))

    def test_controls_bound_to_reviewed_configuration_and_real_trial_identity(self):
        args, seen = fixture()
        for change in (dict(digest="1" * 64), dict(scope="0" * 64), dict(runtime_digest="e" * 64),
                       dict(tools_digest="0" * 64), dict(configured=True), dict(configured=9),
                       dict(provider="other"), dict(arm="other")):
            with self.assertRaises(ValueError):
                evaluate(args | change, seen)
        for change in (dict(blind_id="e" * 32), dict(sandbox="other"), dict(client="other"),
                       dict(runtime_digest="b" * 64), dict(tools_digest="c" * 64),
                       dict(ordinary_tools=("Write",)), dict(integration_tools=("rules_list",)),
                       dict(integration_tools=activation.MINSKY + ("unapproved",))):
            with self.assertRaises(ValueError):
                evaluate(args, replace(seen, **change))

    def test_unchanged_or_mismatched_edits_and_missing_or_bypassed_guard_fail_even_if_pinned(self):
        args, seen = fixture()
        pair = args["controls"]
        plain, full = pair.stock, pair.minsky
        for bad in (replace(pair, stock=replace(plain, ordinary=("1" * 64,) * 2)),
                    replace(pair, minsky=replace(full, ordinary=("1" * 64, "9" * 64))),
                    replace(pair, stock=replace(plain, guarded=full.guarded)),
                    replace(pair, minsky=replace(full, guarded=plain.guarded)),
                    replace(pair, minsky=replace(full, trace=seen)),
                    replace(pair, stock=replace(plain, trace=replace(plain.trace, ordinary_tools=("Read",)))),
                    replace(pair, stock=replace(plain, trace=replace(plain.trace, blind_id=full.trace.blind_id)))):
            with self.assertRaises(ValueError):
                evaluate(args | dict(controls=bad, digest=comparison.hash_json(asdict(bad))), seen)

    def test_stock_requires_positive_absence_and_matched_policy(self):
        args, seen = fixture(arm="stock")
        for change in (dict(connected="d" * 64), dict(served="d" * 64), dict(configured=False),
                       dict(client_calls=(("SessionStart", "completed", 1),)),
                       dict(hooks=(("SessionStart", "session-start.ts", 0, False),)),
                       dict(integration_tools=activation.MINSKY), dict(wrong_id_denied=True),
                       dict(ordinary_tools=("Read", "WebSearch", "Write"))):
            with self.assertRaises(ValueError):
                evaluate(args, replace(seen, **change))

    def test_settings_and_matching_counts_cannot_substitute_for_guard_and_endpoint(self):
        args, seen = fixture()
        for change in (dict(connected=None), dict(served="b" * 64), dict(wrong_id_denied=1), dict(hooks=()),
                       dict(client_calls=()), dict(relay_calls=()), dict(configured=True),
                       dict(client_calls=(("SessionStart", "completed", True),)),
                       dict(relay_calls=(("SessionStart", "0", 1),) * 2),
                       dict(hooks=(("SessionStart", "wrong.ts", 0, False),)),
                       dict(hooks=(("SessionStart", "session-start.ts", False, False),)),
                       dict(client_calls=(("Stop", "completed", 1),)),
                       dict(client_calls=(("SessionStart", "failed", 1),))):
            with self.assertRaises(ValueError):
                evaluate(args, replace(seen, **change))

    def test_claude_exit_codes_bind_to_the_relay_and_startup_hooks(self):
        args, seen = fixture("claude")
        for change in (dict(hooks=seen.hooks[:1], client_calls=(("SessionStart", "0", 1),),
                            relay_calls=(("SessionStart", "0", 1),)),
                       dict(client_calls=(("SessionStart", "2", 2),)),
                       dict(relay_calls=(("SessionStart", "2", 2),), client_calls=(("SessionStart", "2", 2),))):
            with self.assertRaises(ValueError):
                evaluate(args, replace(seen, **change))
