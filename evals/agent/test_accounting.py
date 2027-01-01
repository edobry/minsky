"""Trace-fixture tests for mt#5428: usage, outcomes, observed model/effort, limits, frozen harness."""
import json, os, tempfile, unittest
from pathlib import Path
from unittest import mock
from agent import accounting as acct
from agent import client

ARMS = json.loads((Path(__file__).resolve().parent.parent / 'pilot/arms.json').read_text())


def claude_msg(mid, model, inp=10, out=5, cr=100, cw=7):
    return dict(type='assistant', message=dict(id=mid, model=model, usage=dict(
        input_tokens=inp, output_tokens=out, cache_read_input_tokens=cr, cache_creation_input_tokens=cw)))


INIT = dict(type='system', subtype='init', model='claude-haiku-5-5', apiKeySource='none',
            claude_code_version='2.1.347', per_turn_effort_active=True, session_id='s1', tools=[], mcp_servers=[])


def result(subtype='success', **usage):
    u = dict(input_tokens=20, output_tokens=10, cache_read_input_tokens=200, cache_creation_input_tokens=14)
    u.update(usage)
    return dict(type='result', subtype=subtype, is_error=subtype != 'success', num_turns=3, usage=u,
                total_cost_usd=0.0123, modelUsage={'claude-haiku-5-5': {}})


class ClaudeTraces(unittest.TestCase):
    def test_model_fallback_is_detected_from_messages(self):
        ev = [INIT, claude_msg('a', 'claude-haiku-5-5'), claude_msg('b', 'claude-sonnet-5-5'), result()]
        obs = acct.claude_observed(ev)
        self.assertEqual(obs['message_models'], ['claude-haiku-5-5', 'claude-sonnet-5-5'])
        self.assertTrue(acct.model_fallback('haiku', obs['message_models']))
        self.assertFalse(acct.model_fallback('haiku', ['claude-haiku-5-5']))
        self.assertIsNone(acct.model_fallback('haiku', []))

    def test_effort_is_unverified_when_client_does_not_report_it(self):
        self.assertEqual(acct.claude_observed([INIT])['effort'], acct.UNVERIFIED)
        self.assertEqual(acct.claude_observed([dict(INIT, effort='high')])['effort'], 'high')

    def test_turn_cap_is_a_scored_outcome_with_usage(self):
        ev = [INIT, claude_msg('a', 'claude-haiku-5-5'), result('error_max_turns')]
        self.assertEqual(acct.classify_claude(ev, False), 'turn_cap')
        u = acct.claude_usage(ev)
        self.assertEqual(u['source'], 'result')
        self.assertEqual(u['usage']['input_tokens'], 20 + 200 + 14)

    def test_timeout_keeps_deduplicated_message_usage(self):
        # The stream repeats a message's usage per content block; count each id once.
        ev = [INIT, claude_msg('a', 'claude-haiku-5-5'), claude_msg('a', 'claude-haiku-5-5'),
              claude_msg('b', 'claude-haiku-5-5', out=7)]
        self.assertEqual(acct.classify_claude(ev, True), 'timeout')
        u = acct.claude_usage(ev)
        self.assertEqual(u['source'], 'assistant.messages')
        self.assertEqual(u['usage']['output_tokens'], 12)
        self.assertEqual(u['usage']['input_tokens'], 2 * (10 + 100 + 7))
        self.assertIsNone(u['usd'])

    def test_failed_trial_without_result_is_infra_error(self):
        self.assertEqual(acct.classify_claude([INIT], False), 'infra_error')
        self.assertEqual(acct.claude_usage([INIT])['source'], acct.UNAVAILABLE)

    def test_overage_must_be_affirmatively_off(self):
        self.assertFalse(acct.claude_overage_ok([]))
        self.assertFalse(acct.claude_overage_ok([dict(isUsingOverage=False, overageEnabled=True)]))
        self.assertTrue(acct.claude_overage_ok([dict(isUsingOverage=False, overageEnabled=False)]))


def turn(inp, cached, out, reasoning=0):
    return dict(type='turn.completed', usage=dict(input_tokens=inp, cached_input_tokens=cached,
                                                  output_tokens=out, reasoning_output_tokens=reasoning))


def ctx(model, effort):
    return dict(type='turn_context', payload=dict(model=model, effort=effort))


def meter(has_credits=False):
    return dict(type='event_msg', payload=dict(type='token_count', rate_limits=dict(credits=dict(has_credits=has_credits)),
                                               info=dict(total_token_usage=dict(input_tokens=900, cached_input_tokens=300,
                                                                                output_tokens=40))))


class CodexTraces(unittest.TestCase):
    def test_multiple_turns_are_summed(self):
        u = acct.codex_usage([turn(100, 40, 10), turn(300, 200, 30, 5)])
        self.assertEqual(u['turns'], 2)
        self.assertEqual(u['usage']['input_tokens'], 400)
        self.assertEqual(u['usage']['cached_input_tokens'], 240)
        self.assertEqual(u['usage']['reasoning_output_tokens'], 5)

    def test_failed_trial_keeps_session_usage(self):
        self.assertEqual(acct.classify_codex([dict(type='thread.started')], False), 'infra_error')
        u = acct.codex_usage([], [meter()])
        self.assertEqual(u['source'], 'session.token_count')
        self.assertEqual(u['usage']['input_tokens'], 900)
        self.assertEqual(acct.codex_usage([], [])['source'], acct.UNAVAILABLE)

    def test_timeout_outcome(self):
        self.assertEqual(acct.classify_codex([turn(1, 0, 1)], True), 'timeout')

    def test_observed_model_and_effort(self):
        self.assertEqual(acct.codex_observed([ctx('gpt-6-luna', 'high')])['effort'], 'high')
        self.assertEqual(acct.codex_observed([])['effort'], acct.UNVERIFIED)
        mixed = acct.codex_observed([ctx('gpt-6-luna', 'high'), ctx('gpt-6-mini', 'low')])
        self.assertTrue(mixed['effort'].startswith('mixed:'))
        self.assertTrue(acct.model_fallback('gpt-6-luna', mixed['models']))

    def test_paid_credits_refused_or_unknown(self):
        self.assertIsNone(acct.codex_paid_credits([]))
        self.assertTrue(acct.codex_paid_credits([meter(True)['payload']['rate_limits']]))
        self.assertFalse(acct.codex_paid_credits([meter()['payload']['rate_limits']]))

    def test_paid_credits_only_explicit_false_clears(self):
        def m(**kw):
            return dict(credits=kw)
        unknown = [
            [{}], [dict(credits=None)], [dict(credits={})], [m(has_credits=None)],
            [m(balance='0')], [m(has_credits='false')], [m(has_credits=0)], ['not-a-dict'],
            [m(has_credits=False), {}], [m(has_credits=False), m(has_credits=None)],
            [m(has_credits=False), m(has_credits='no')],
        ]
        for meters in unknown:
            self.assertIsNone(acct.codex_paid_credits(meters), meters)
        self.assertTrue(acct.codex_paid_credits([m(has_credits=True)]))
        self.assertTrue(acct.codex_paid_credits([m(has_credits=False), m(has_credits=True)]))
        self.assertTrue(acct.codex_paid_credits([{}, m(has_credits=True)]))
        self.assertIs(acct.codex_paid_credits([m(has_credits=False), m(has_credits=False)]), False)

    def test_incomplete_meter_records_are_kept_not_discarded(self):
        def tc(rl):
            return dict(type='event_msg', payload=dict(type='token_count', rate_limits=rl))
        good = dict(credits=dict(has_credits=False))
        for bad in ({}, None):
            meters = acct.codex_observed([tc(bad), tc(good)])['meters']
            self.assertEqual(len(meters), 2, bad)
            self.assertIsNone(acct.codex_paid_credits(meters), bad)

    def test_unknown_credit_evidence_never_claims_zero_spend(self):
        """Raw session records -> codex_observed -> the client gate -> metrics."""
        def tc(rl):
            return dict(type='event_msg', payload=dict(type='token_count', rate_limits=rl))
        good = dict(credits=dict(has_credits=False))
        client.arm = 'stock'
        for records in ([tc({})], [tc(None)], [tc(good), tc({})], [tc(good), tc(None)],
                        [tc(dict(credits=dict(has_credits=True)))], []):
            client.RECORD.clear()
            with self.assertRaises(client.HarnessInvalid, msg=records):
                client.confirm_codex_subscription_only(acct.codex_observed(records)['meters'])
            self.assertNotIn('subscription_only', client.RECORD)
            self.assertIsNone(client.metrics({'model': 'm'})['actual_spend_usd'])

    def test_explicit_false_credit_evidence_confirms_zero_spend(self):
        client.arm = 'stock'
        client.RECORD.clear()
        good = dict(type='event_msg', payload=dict(type='token_count', rate_limits=dict(credits=dict(has_credits=False))))
        client.confirm_codex_subscription_only(acct.codex_observed([good, good])['meters'])
        self.assertIs(client.RECORD['subscription_only'], True)
        self.assertEqual(client.metrics({'model': 'm'})['actual_spend_usd'], 0)

    def test_api_equivalent_is_labelled(self):
        usd, prov = acct.codex_api_equivalent('gpt-6-luna', acct.codex_usage([turn(1_000_000, 0, 0)])['usage'])
        self.assertAlmostEqual(usd, 0.1)
        self.assertEqual(prov, 'list-price-cited')
        self.assertEqual(acct.codex_api_equivalent('unknown-model', {'input_tokens': 1})[1], acct.UNAVAILABLE)


class Limits(unittest.TestCase):
    def select_provider(self, level):
        # The comparison tests can leave the client set to Claude. Use each provider's real limits
        # regardless of test order and restore the previous client settings on cleanup.
        self.enterContext(mock.patch.multiple(client, arm='stock', LEVEL=level, MODEL=client.MODELS[level]))

    def test_claude_limits_match_table_and_arms_share_budget(self):
        self.select_provider('haiku')
        spec = ARMS['claude']
        stock = client.claude_limits(client.claude_options(Path('/nonexistent'), False, Path('/tmp/x')))
        minsky_opts = [o for o in client.claude_options(Path('/nonexistent'), False, Path('/tmp/x')) if o != '--safe-mode']
        minsky = client.claude_limits(minsky_opts + spec['differences']['minsky']['extra_tools'])
        for k, v in spec['shared'].items():
            if k == 'base_tools':
                continue
            self.assertEqual(stock[k], v, k)
            self.assertEqual(minsky[k], v, k)
        self.assertEqual(stock['tools'], spec['shared']['base_tools'])
        self.assertEqual(sorted(set(minsky['tools']) - set(stock['tools'])),
                         sorted(spec['differences']['minsky']['extra_tools']))

    def test_codex_limits_match_table(self):
        self.select_provider('luna')
        spec = ARMS['codex']
        for arm, full in (('stock', False), ('minsky', True)):
            got = client.codex_limits(full)
            for k, v in spec['shared'].items():
                if k != 'base_tools':
                    self.assertEqual(got[k], v, (arm, k))
            self.assertEqual(got['tools'], spec['shared']['base_tools'] + spec['differences'][arm]['extra_tools'])
            self.assertEqual(got['delegation'], spec['differences'][arm]['delegation'])


class Frozen(unittest.TestCase):
    def test_changed_fingerprint_is_rejected(self):
        client.arm = 'stock'
        client.RECORD.clear()
        with tempfile.TemporaryDirectory() as frozen, tempfile.TemporaryDirectory() as t:
            d = Path(t) / 'sessions' / 'task'
            d.mkdir(parents=True)
            os.environ['HARBOR_FROZEN_DIR'] = frozen
            try:
                first = client.freeze(d, 'config A ' + t, 'v1', {'max_turns': 50})
                # The trial path is normalised, so a second trial with the same harness matches.
                with tempfile.TemporaryDirectory() as t2:
                    d2 = Path(t2) / 'sessions' / 'task'
                    d2.mkdir(parents=True)
                    self.assertEqual(client.freeze(d2, 'config A ' + t2, 'v1', {'max_turns': 50})['sha256'], first['sha256'])
                with self.assertRaises(client.HarnessInvalid):
                    client.freeze(d, 'config B ' + t, 'v1', {'max_turns': 50})
                with self.assertRaises(client.HarnessInvalid):
                    client.freeze(d, 'config A ' + t, 'v2', {'max_turns': 50})
            finally:
                del os.environ['HARBOR_FROZEN_DIR']


class Metrics(unittest.TestCase):
    def test_invalid_trial_keeps_usage_and_claims_no_spend(self):
        client.arm = 'stock'
        client.RECORD.clear()
        client.RECORD.update(client.usage_fields(acct.codex_usage([turn(100, 0, 10)])))
        row = client.metrics({}, client.HarnessInvalid('overage'))
        self.assertEqual(row['outcome'], 'harness_invalid')
        self.assertEqual(row['tokens'], 110)
        self.assertIsNone(row['actual_spend_usd'])
        self.assertEqual(row['effort_observed'], acct.UNVERIFIED)
        self.assertEqual(row['effort_requested'], client.EFFORT)

    def test_confirmed_subscription_trial_reports_zero_spend(self):
        client.arm = 'minsky'
        client.RECORD.clear()
        client.RECORD.update(outcome='completed', subscription_only=True)
        row = client.metrics({'model': 'm'})
        self.assertEqual(row['actual_spend_usd'], 0)
        self.assertEqual(row['outcome'], 'completed')


def load_matrix():
    import importlib.util
    spec = importlib.util.spec_from_file_location('matrix', Path(__file__).resolve().parent.parent / 'pilot/matrix.py')
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


class Matrix(unittest.TestCase):
    def test_api_key_and_paid_usage_are_refused_before_launch(self):
        m = load_matrix()
        with tempfile.TemporaryDirectory() as h:
            home = Path(h)
            (home / '.codex').mkdir()
            (home / '.codex/auth.json').write_text(json.dumps({'auth_mode': 'apikey'}))
            (home / '.claude.json').write_text(json.dumps({'oauthAccount': {'hasExtraUsageEnabled': True}}))
            codex = m.preflight('codex', env={'OPENAI_API_KEY': 'x'}, home=home)
            self.assertTrue(any('OPENAI_API_KEY' in b for b in codex))
            self.assertTrue(any('auth_mode' in b for b in codex))
            claude = m.preflight('claude', env={}, home=home)
            self.assertTrue(any('extra (paid) usage' in b for b in claude))

    def test_plan_counts_and_cap(self):
        m = load_matrix()
        cfg = m.job_config('claude', ['haiku', 'sonnet'], ['medium', 'high'], 3, ['t'], 4)
        self.assertEqual(len(cfg['agents']), 8)
        self.assertEqual(cfg['n_samples'], 3)
        self.assertEqual(m.check_plan(cfg, range(24), 24), [])
        self.assertTrue(m.check_plan(cfg, range(23), 24))
        self.assertTrue(m.check_plan(m.job_config('codex', ['a'], ['high'], 1, ['t'], 5), range(2), 2))


if __name__ == '__main__':
    unittest.main()
