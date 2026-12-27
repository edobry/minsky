"""Exercise the disabled real comparison contract using only short local synthetic senders."""

from copy import deepcopy
import os
from pathlib import Path
from types import SimpleNamespace
import signal
import tempfile
import unittest
from unittest.mock import patch

from agent import paired_comparison as comparison
from agent.paired_launch_controls import ScriptedClient
from agent.paired_cutoff import supervise
from agent.paired_launcher import _Control, _expected, _result, fixture, run_control
from agent.paired_local_lease import Lease, retired, recover
from agent.paired_meter import Meter


NOW = 1_000_000_000
HOUR = 3_600_000_000_000


class LauncherTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.plan = comparison.build_plan(**comparison.example_inputs())
        self.profiles = comparison.example_originals()
        self.digest = comparison.commitment(self.plan)
        self.key = self.select('gemini', 'minsky')

    def select(self, client, arm):
        return next(e['blindId'] for e in self.plan['schedule']
                    if e['task'] == 'F1' and e['provider'] == client and e['arm'] == arm
                    and (client != 'gemini' or 'neon' in e['modelCandidate']))

    def inputs(self, key):
        return fixture(self.plan, key, now_ns=NOW, approve_synthetic=True)

    def launch(self, key=None, controls=None, clock=lambda: NOW):
        key = key or self.key
        return run_control(self.root, self.plan, key, commitment=self.digest,
                           original_profiles=self.profiles, clock_ns=clock,
                           **(controls if controls is not None else self.inputs(key)))

    def test_each_client_and_condition_preserves_limits_and_reconciles_after_close(self):
        request_ids = set()
        for client in ('claude', 'codex', 'gemini'):
            policies = []
            for arm in ('stock', 'minsky'):
                with self.subTest(client=client, arm=arm):
                    key = self.select(client, arm)
                    result = self.launch(key)
                    self.assertTrue(result['synthetic'])
                    self.assertIs(result['launch'], False)
                    self.assertIs(result['scored'], False)
                    record = result['observation']
                    self.assertEqual(record['status'], 'completed')
                    self.assertEqual(record['provider'], client)
                    self.assertEqual(record['arm'], arm)
                    self.assertEqual(record['treatment'], 'verified' if arm == 'minsky' else 'absent')
                    self.assertEqual(record['seconds'], 3600)
                    self.assertEqual(record['admittedIds'], record['observedIds'])
                    self.assertEqual(len(set(record['observedIds'])), 4)
                    self.assertTrue(request_ids.isdisjoint(record['observedIds']))
                    request_ids.update(record['observedIds'])
                    self.assertEqual(result['accounting']['counts'],
                                     dict(warmup=1, discovery=1, model=1, nested=1))
                    self.assertTrue(result['accounting']['complete'])
                    self.assertTrue(result['timing']['timing_usable'])
                    self.assertTrue(retired(self.root, key))
                    self.assertEqual(result['handoff']['blindId'], key)
                    self.assertEqual(result['patch'], b'control edit\n')
                    self.assertIsNone(result['tokenUsage'])
                    policies.append(result['policy'])
            self.assertEqual(policies[0], policies[1])
            self.assertEqual(policies[0]['codexSandbox'], 'off' if client == 'codex' else 'n/a')
        self.assertEqual(len(request_ids), 24)
        self.assertFalse(self.plan['launch'])

    def test_denied_before_allocation_or_send(self):
        with self.assertRaises(ValueError):
            fixture(self.plan, self.key, now_ns=NOW, approve_synthetic=False)
        for changes in ({'approval': None}, {'observed': None}, {'approval': {'scope': 'live'}}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.launch(controls=self.inputs(self.key) | changes)
        for field, value in (('allowed', False), ('image_digest', '0' * 64),
                             ('native_access', False), ('paid_fallback', True),
                             ('credits', None), ('api_key', True), ('overage', True),
                             ('subscription', None), ('login_in_sandbox', True),
                             ('model', 'gemini-4-carbon-low'), ('effort', 'medium'),
                             ('sandbox_digest', '1' * 64), ('hooks_enabled', False),
                             ('expires_ns', NOW), ('trial_id', '3' * 32)):
            data = self.inputs(self.key)
            data['observed'][field] = value
            with self.subTest(field=field), self.assertRaises(ValueError):
                self.launch(controls=data)
        data = self.inputs(self.key)
        data['approval']['route']['expires_ns'] = NOW
        with self.assertRaises(ValueError):
            self.launch(controls=data)
        with self.assertRaises(ValueError):
            self.launch(controls=self.inputs(self.select('claude', 'stock')))
        self.assertEqual(list(self.root.iterdir()), [])

    def test_changed_plan_and_changed_originals_are_independently_refused(self):
        data = self.inputs(self.key)
        saved = deepcopy(self.plan)
        self.plan['launch'] = True
        with self.assertRaises(ValueError):
            self.launch(controls=data)
        self.plan = saved
        self.plan['cases']['F1']['toolsSha256'] = 'a' * 64
        with self.assertRaises(ValueError):
            self.launch(controls=data)
        self.plan['cases']['F1'] = comparison.example_inputs()['cases']['F1']
        self.profiles[0]['modelCandidate'] = 'claude-changed'
        with self.assertRaises(ValueError):
            self.launch(controls=data)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_unusable_timing_preserves_correctness_inputs(self):
        data = self.inputs(self.key)
        data['samples'][1]['docker_load'] = 1.0
        result = self.launch(controls=data)
        self.assertFalse(result['timing']['timing_usable'])
        self.assertEqual(result['timing']['reasons'], ['docker_load_exceeded'])
        self.assertEqual(result['observation']['status'], 'completed')
        self.assertIsNotNone(result['handoff'])

    def test_forced_client_loss_closes_an_incomplete_journal_and_refuses_late_requests(self):
        original = ScriptedClient.wait

        def interrupted(client, budget_ns, admit, complete, decide):
            def admit_then_kill(kind):
                admit(kind)
                if kind == 'model':
                    os.kill(client.pid, signal.SIGKILL)
            return original(client, budget_ns, admit_then_kill, complete, decide)

        with patch.object(ScriptedClient, 'wait', interrupted):
            result = self.launch()
        self.assertEqual(result['observation']['status'], 'interrupted')
        self.assertTrue(result['cutoff']['revoked'])
        self.assertTrue(result['cutoff']['retired'])
        self.assertFalse(result['accounting']['complete'])
        self.assertEqual(result['accounting']['reasons'], ['pending_completion'])
        self.assertEqual(len(result['accounting']['admitted']), 3)
        self.assertIsNone(result['handoff'])
        self.assertTrue(retired(self.root, self.key))
        with self.assertRaises(ValueError):
            Meter(self.root / self.key / 'meter.db', self.key).admit('1' * 64, 'nested')

    def test_one_hour_supervisory_deadline_does_not_release_an_incomplete_trial(self):
        times = iter((NOW, NOW + HOUR))
        result = self.launch(clock=lambda: next(times, NOW + HOUR))
        self.assertEqual(result['cutoff']['reason'], 'deadline')
        self.assertTrue(result['cutoff']['retired'])
        self.assertEqual(result['observation']['status'], 'timeout')
        self.assertEqual(result['accounting']['admitted'], [])
        self.assertIsNone(result['patch'])

    def test_failed_retirement_holds_next_start_and_requires_explicit_recovery(self):
        with patch('agent.paired_local_lease.retirement_plan', side_effect=ValueError('drift')):
            result = self.launch()
        self.assertTrue(result['cutoff']['revoked'])
        self.assertFalse(result['cutoff']['retired'])
        self.assertEqual(result['observation']['status'], 'invalid')
        self.assertIsNone(result['handoff'])
        with self.assertRaises(ValueError):
            self.launch(self.select('claude', 'minsky'))
        self.assertFalse(recover(self.root, self.key)['complete'])
        self.assertTrue(retired(self.root, self.key))

    def test_unknown_request_does_not_disappear_into_a_successful_trial(self):
        def unknown(_client, _budget, admit, _complete, _decide):
            admit('other')
            return 'completed'

        with patch.object(ScriptedClient, 'wait', unknown):
            result = self.launch()
        self.assertTrue(result['cutoff']['revoked'])
        self.assertTrue(result['cutoff']['retired'])
        self.assertEqual(result['observation']['status'], 'invalid')
        self.assertIsNone(result['handoff'])
        self.assertEqual(result['accounting']['admitted'], [])

    def test_failed_attempt_keeps_its_own_identifiers_for_cross_attempt_checks(self):
        with patch.object(Meter, 'complete', return_value=None):
            result = self.launch()
        self.assertEqual(result['observation']['status'], 'invalid')
        self.assertEqual(result['accounting']['reasons'], ['pending_completion'])
        self.assertEqual(result['observation']['admittedIds'], result['accounting']['admitted'])
        self.assertEqual(result['observation']['observedIds'], result['accounting']['admitted'])
        self.assertIsNone(result['handoff'])

    def test_cannot_infer_an_empty_meter_when_revocation_fails(self):
        with patch.object(Meter, 'close_access', side_effect=ValueError('unconfirmed')):
            result = self.launch()
        self.assertFalse(result['cutoff']['revoked'])
        self.assertFalse(result['cutoff']['retired'])
        self.assertIsNone(result['accounting']['admitted'])
        self.assertIsNone(result['accounting']['counts'])
        self.assertFalse(retired(self.root, self.key))
        self.assertEqual(len(recover(self.root, self.key)['admitted']), 4)

    def test_guard_must_have_observable_effect_even_if_advertised_as_active(self):
        original = ScriptedClient.wait

        def ignore_guard(client, budget_ns, admit, complete, decide):
            return original(client, budget_ns, admit, complete, lambda action: True)

        with patch.object(ScriptedClient, 'wait', ignore_guard):
            result = self.launch()
        self.assertTrue(result['cutoff']['retired'])
        self.assertEqual(result['observation']['status'], 'invalid')
        self.assertIsNone(result['handoff'])

    def test_loss_while_journaling_holds_the_request_before_delivery(self):
        # A durable intention can outlast the approval or the observed client route.
        admit = Meter.admit
        for arm, kind, flag, count in (('stock', 'model', 'allowed', 3),
                                        ('minsky', 'nested', 'native_access', 4)):
            with self.subTest(kind=kind):
                key = self.select('gemini', arm)
                controls = self.inputs(key)
                route = controls['approval']['route'] if flag == 'allowed' else controls['observed']

                def record_then_lose_access(meter, request_id, request_kind):
                    admit(meter, request_id, request_kind)
                    if request_kind == kind:
                        route[flag] = False

                with patch.object(Meter, 'admit', record_then_lose_access):
                    result = self.launch(key, controls)
                observation = result['observation']
                self.assertIs(route[flag], False)
                self.assertEqual(len(observation['admittedIds']), count)
                self.assertEqual(observation['observedIds'], observation['admittedIds'][:-1])
                self.assertEqual(result['accounting']['reasons'], ['missing_receiver_id', 'pending_completion'])
                self.assertFalse(result['accounting']['complete'])
                self.assertEqual(observation['status'], 'invalid')
                self.assertIsNone(result['handoff'])
                self.assertIsNone(result['patch'])
                self.assertTrue(result['cutoff']['revoked'])
                self.assertTrue(retired(self.root, key))

    def test_lost_approval_before_edit_never_releases_an_edit(self):
        controls = self.inputs(self.key)
        wait = ScriptedClient.wait
        requested, released = [], []

        def lose_approval(client, budget_ns, admit, complete, decide):
            def revoked(action):
                requested.append(action)
                controls['approval']['route']['allowed'] = False
                allowed = decide(action)
                if allowed:
                    released.append(action)
                return allowed
            return wait(client, budget_ns, admit, complete, revoked)

        with patch.object(ScriptedClient, 'wait', lose_approval):
            result = self.launch(controls=controls)
        self.assertTrue(requested)
        self.assertEqual(released, [])
        self.assertTrue(result['accounting']['complete'])
        self.assertTrue(result['cutoff']['revoked'])
        self.assertTrue(retired(self.root, self.key))
        self.assertEqual(result['observation']['status'], 'invalid')
        self.assertIsNone(result['handoff'])

    def test_clock_regression_during_requests_stops_later_delivery(self):
        readings = iter((NOW, NOW + 100, NOW + 101, NOW + 100))
        result = self.launch(clock=lambda: next(readings, NOW + 102))
        self.assertEqual(result['observation']['status'], 'invalid')
        self.assertTrue(result['cutoff']['retired'])
        self.assertEqual(len(result['accounting']['admitted']), 1)

    def test_stale_approval_during_first_call_holds_remaining_requests(self):
        readings = iter((NOW, NOW + 1, NOW + 2))
        result = self.launch(clock=lambda: next(readings, NOW + HOUR))
        self.assertEqual(result['observation']['status'], 'timeout')
        self.assertEqual(len(result['accounting']['admitted']), 1)
        self.assertIsNone(result['handoff'])

    def test_invalid_large_load_is_only_a_timing_failure(self):
        data = self.inputs(self.key)
        data['samples'][1]['host_load'] = 10 ** 400
        result = self.launch(controls=data)
        self.assertEqual(result['observation']['status'], 'completed')
        self.assertEqual(result['timing']['reasons'], ['invalid_host_load'])

    def result_with_receipts(self, change, *, pending=False, retire=True):
        entry = next(e for e in self.plan['schedule'] if e['blindId'] == self.key)
        pins = self.plan['cases'][entry['task']]
        expected = _expected(entry, pins, self.digest)
        received = []
        receiver = SimpleNamespace(deliver=lambda _, rid, kind: received.append(rid),
                                   close=lambda: change(received), exited=True)
        with Lease(self.root, self.key) as lease:
            control = _Control(self.key, lease, receiver, True, lambda: None)
            for kind in ('warmup', 'discovery', 'model', 'nested'):
                control._admit(kind)
                if kind != 'nested' or not pending:
                    control._complete(kind)
            control.patch = b'control edit\n'
            cutoff = supervise(trial_id=self.key, deadline_ns=NOW + HOUR, clock_ns=lambda: NOW,
                               wait_event=lambda budget: 'completed', revoke=control.revoke,
                               retire=control.retire if retire else lambda _: False)
            result = _result(entry, pins, expected, control, cutoff, self.inputs(self.key)['samples'])
            if not retire:
                self.assertTrue(lease.retire())
            return result

    def test_short_receiver_list_preserves_patch_with_unknown_usage(self):
        result = self.result_with_receipts(lambda ids: ids[:-1])
        self.assertEqual(result['observation']['status'], 'completed')
        self.assertIs(result['observation']['accountingComplete'], False)
        self.assertTrue(result['observation']['revoked'])
        self.assertEqual(result['observation']['accountingReasons'], ['missing_receiver_id'])
        self.assertEqual(result['patch'], b'control edit\n')
        self.assertEqual(result['handoff']['blindId'], self.key)
        self.assertIsNone(result['tokenUsage'])

    def test_extra_receipt_preserves_patch_without_claiming_exact_usage(self):
        result = self.result_with_receipts(lambda ids: ids + ['f' * 64])
        self.assertEqual(result['observation']['status'], 'completed')
        self.assertEqual(result['observation']['accountingReasons'], ['unknown_receiver_id'])
        self.assertEqual(result['observation']['observed'], 5)
        self.assertFalse(result['accounting']['complete'])

    def test_gap_does_not_override_unconfirmed_teardown(self):
        result = self.result_with_receipts(lambda ids: ids[:-1], retire=False)
        self.assertFalse(result['cutoff']['retired'])
        self.assertIsNone(result['handoff'])
        self.assertIsNone(result['patch'])

    def test_gap_does_not_hide_a_pending_completion(self):
        result = self.result_with_receipts(lambda ids: ids[:-1], pending=True)
        self.assertIn('pending_completion', result['accounting']['reasons'])
        self.assertIsNone(result['handoff'])
        self.assertIsNone(result['patch'])
