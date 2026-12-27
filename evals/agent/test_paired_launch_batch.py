"""The synthetic acceptance round exercises the real release and reconciliation functions."""

from copy import deepcopy
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from agent import paired_comparison as comparison
from agent import paired_evidence, paired_launch_batch as batch, paired_launch_cli as cli
from agent.paired_launch_batch import exercise_round
from agent.paired_launcher import fixture


NOW = 10_000_000_000


class BatchTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.plan = comparison.build_plan(**comparison.example_inputs(two_gemini=False))
        self.digest = comparison.commitment(self.plan)
        self.originals = comparison.example_originals()
        self.keys = [e['blindId'] for e in self.plan['schedule']]
        self.inputs = {key: fixture(self.plan, key, now_ns=NOW, approve_synthetic=True)
                       for key in self.keys}

    def exercise(self):
        return exercise_round(self.root, self.plan, self.inputs, commitment=self.digest,
                              original_profiles=self.originals, clock_ns=lambda: NOW)

    def test_full_synthetic_round_keeps_timing_separate_from_the_blind_join(self):
        self.inputs[self.keys[3]]['samples'][1]['host_load'] = 0.9
        trace = []
        release = paired_evidence.release_batch
        reconcile = paired_evidence.reconcile

        def on_release(*args, **kwargs):
            self.assertEqual(set(args[2]), set(self.keys))
            self.assertFalse((self.root / 'order.json').exists())
            order, jobs = release(*args, **kwargs)
            trace.append(('release', len(jobs)))
            return order, jobs

        def on_join(*args, **kwargs):
            order = json.loads((self.root / 'order.json').read_bytes())
            ordered = sorted(self.keys, key=lambda key: comparison.hash_json([order['nonce'], key]))
            self.assertEqual(order['orderSha256'], comparison.hash_json(ordered))
            self.assertEqual(list(args[4]), ordered)
            self.assertEqual(json.loads((self.root / 'evidence.json').read_bytes()), args[5])
            self.assertEqual(len({i for row in args[2].values() for i in row['admittedIds']}), 240)
            trace.append(('join', len(args[4])))
            return reconcile(*args, **kwargs)

        with patch.object(paired_evidence, 'release_batch', on_release), \
                patch.object(paired_evidence, 'reconcile', on_join):
            result = self.exercise()
        self.assertEqual(trace, [('release', 60), ('join', 60)])
        self.assertEqual(result['jobs'], 60)
        self.assertEqual(result['matched'], 30)
        self.assertEqual(result['timingUsable'], 29)
        self.assertEqual(result['withheld'], 0)
        self.assertEqual(result['admissions'], 240)
        self.assertTrue(result['synthetic'])
        self.assertFalse(result['scored'])
        self.assertFalse(result['launch'])
        self.assertEqual(result['byClient'], dict(claude=24, codex=24, gemini=12))
        self.assertEqual((self.root / 'order.json').stat().st_mode & 0o077, 0)
        self.assertEqual((self.root / 'evidence.json').stat().st_mode & 0o077, 0)

    def test_all_approvals_are_checked_before_first_trial(self):
        self.inputs[self.keys[-1]]['observed']['credits'] = None
        with self.assertRaises(ValueError):
            self.exercise()
        self.assertEqual(list(self.root.iterdir()), [])

    def test_missing_arm_and_changed_plan_do_not_create_a_receipt(self):
        inputs = deepcopy(self.inputs)
        del self.inputs[self.keys[-1]]
        with self.assertRaises(ValueError):
            self.exercise()
        self.inputs = inputs
        self.plan['schedule'].reverse()
        with self.assertRaises(ValueError):
            self.exercise()
        self.assertEqual(list(self.root.iterdir()), [])

    def test_unavailable_client_is_explicit_and_never_becomes_a_partial_score(self):
        self.inputs = {key: {'unavailable': True} for key in self.keys}
        key = next(e['blindId'] for e in self.plan['schedule'] if e['provider'] == 'gemini')
        self.inputs[key] = fixture(self.plan, key, now_ns=NOW, approve_synthetic=True)
        result = self.exercise()
        self.assertEqual(result['jobs'], 1)
        self.assertEqual(result['admissions'], 4)
        self.assertEqual(result['matched'], 0)
        self.assertEqual(result['withheld'], 30)
        self.assertEqual(result['unsupported'], 59)

    def test_no_job_on_an_unresolved_retirement(self):
        self.inputs = {key: {'unavailable': True} for key in self.keys}
        key = self.keys[-1]
        self.inputs[key] = fixture(self.plan, key, now_ns=NOW, approve_synthetic=True)
        with patch('agent.paired_local_lease.retirement_plan', side_effect=ValueError('held')):
            with self.assertRaises(ValueError):
                self.exercise()
        self.assertFalse((self.root / 'order.json').exists())

    def test_report_keeps_unknown_usage_out_of_the_comparable_total(self):
        joined = dict(matched=['x', 'y', 'z'], withheld={'w': {'stock': 'interrupted'}},
                      usageUnknown={'x': {'stock': 'request count mismatch',
                                          'minsky': 'request count mismatch'},
                                    'w': {'minsky': 'request count mismatch'}})
        report = batch._report(self.plan, joined, jobs=7, admissions=28, unsupported=0,
                               bad_timing={'y'})
        self.assertEqual(report['matched'], 3)
        self.assertEqual(report['withheld'], 1)
        self.assertEqual(report['timingUsable'], 2)
        self.assertIsNone(report['admissions'])
        self.assertEqual(report['usage'], 'unknown')
        self.assertEqual(report['usageComparable'], 2)
        self.assertEqual(report['usageUnknown'], 1)

    def test_single_report_keeps_both_counts_without_claiming_usage(self):
        args = SimpleNamespace(case='F1', arm='minsky', client='gemini', tier=2)
        record = dict(status='completed', admitted=4, observed=3, accountingComplete=False)
        result = dict(observation=record, cutoff=dict(retired=True), timing=dict(timing_usable=True))
        report = cli._report(args, result)
        self.assertEqual(report['usage'], 'unknown')
        self.assertEqual((report['admitted'], report['received']), (4, 3))
        self.assertEqual(report['status'], 'completed')
        self.assertFalse(report['scored'])

    def test_exact_usage_keeps_the_existing_admission_count(self):
        joined = dict(matched=['x'], withheld={})
        report = batch._report(self.plan, joined, jobs=2, admissions=8, unsupported=0, bad_timing=set())
        self.assertEqual(report['admissions'], 8)
        self.assertEqual(report['usageComparable'], 1)
        self.assertEqual(report['usageUnknown'], 0)
        self.assertNotIn('usage', report)
