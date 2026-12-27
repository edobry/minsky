"""The fake endpoint sees IDs over a private pipe, separately from the request meter."""

import os
import tempfile
import unittest
from pathlib import Path

from agent.paired_local_receiver import Receiver, ReceiverError
from agent.paired_meter import Meter


TRIAL = 'a' * 32
IDS = [char * 64 for char in '1234']


class LocalReceiverTest(unittest.TestCase):
    def test_child_attests_admitted_ids_and_closes_before_reconciliation(self):
        with tempfile.TemporaryDirectory() as folder:
            meter = Meter(Path(folder) / 'meter.db', TRIAL)
            with Receiver(TRIAL) as receiver:
                self.assertNotEqual(receiver.pid, os.getpid())
                for key, kind in zip(IDS, ('warmup', 'discovery', 'model', 'nested')):
                    meter.admit(key, kind)
                    receiver.deliver(TRIAL, key, kind)
                    meter.complete(key)
                meter.close_access()
                received = receiver.close()
                self.assertEqual(received, IDS)
                received.clear()
                self.assertEqual(receiver.close(), IDS)
                with self.assertRaises(ReceiverError):
                    receiver.deliver(TRIAL, '5' * 64, 'model')
            self.assertTrue(receiver.exited)
            self.assertTrue(meter.reconcile(receiver.close())['complete'])

    def test_wrong_trial_duplicate_unknown_kind_or_invalid_id_stays_incomplete(self):
        for bad in [('b' * 32, IDS[1], 'model'), (TRIAL, IDS[0], 'model'),
                    (TRIAL, IDS[1], 'unknown'), (TRIAL, 'not-an-id', 'nested')]:
            with self.subTest(bad=bad), Receiver(TRIAL) as receiver:
                receiver.deliver(TRIAL, IDS[0], 'model')
                with self.assertRaises(ReceiverError):
                    receiver.deliver(*bad)
                with self.assertRaises(ReceiverError):
                    receiver.close()
            self.assertTrue(receiver.exited)

    def test_unchanged_counts_do_not_hide_a_different_delivery(self):
        with tempfile.TemporaryDirectory() as folder:
            meter = Meter(Path(folder) / 'meter.db', TRIAL)
            meter.admit(IDS[0], 'model')
            with Receiver(TRIAL) as receiver:
                receiver.deliver(TRIAL, IDS[1], 'model')
                meter.complete(IDS[0])
                meter.close_access()
                report = meter.reconcile(receiver.close())
            self.assertFalse(report['complete'])
            self.assertEqual(set(report['reasons']), {'missing_receiver_id', 'unknown_receiver_id'})

    def test_aborted_caller_reaps_the_endpoint_and_leaves_no_receipt(self):
        with self.assertRaisesRegex(RuntimeError, 'controller disappeared'):
            with Receiver(TRIAL) as receiver:
                receiver.deliver(TRIAL, IDS[0], 'model')
                raise RuntimeError('controller disappeared')
        self.assertTrue(receiver.exited)
        with self.assertRaises(ReceiverError):
            receiver.close()

    def test_invalid_trial_id_is_refused_before_creation(self):
        for invalid in ('', 'x', 'a' * 33, 123, None, 'A' * 32):
            with self.subTest(identity=invalid), self.assertRaises(ValueError):
                Receiver(invalid)
