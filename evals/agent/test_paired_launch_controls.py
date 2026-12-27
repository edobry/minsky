"""The trusted supervisor survives loss of the untrusted synthetic client."""

import os
from pathlib import Path
import signal
import tempfile
import unittest

from agent.paired_launch_controls import ScriptedClient


class ClientTests(unittest.TestCase):
    def exercise(self, folder, *, terminate=False, guarded=False, failure=None):
        events = []

        def start(kind):
            events.append(('admit', kind))
            if failure:
                raise failure
            if terminate and kind == 'model':
                # Only the child owned by this test is interrupted, before its reply.
                os.kill(client.pid, signal.SIGKILL)

        def complete(kind):
            events.append(('complete', kind))

        def decide(action):
            events.append(('edit', action))
            return not (guarded and action == 'protected')

        with ScriptedClient(Path(folder)) as client:
            self.assertNotEqual(client.pid, os.getpid())
            result = client.wait(5_000_000_000, start, complete, decide)
        self.assertTrue(client.exited)
        return result, events

    def test_real_child_and_nested_sender_require_acknowledgements(self):
        for guarded in (True, False):
            with self.subTest(guarded=guarded), tempfile.TemporaryDirectory() as folder:
                result, events = self.exercise(folder, guarded=guarded)
                self.assertEqual(result, 'completed')
                self.assertEqual(events, [
                    ('admit', 'warmup'), ('complete', 'warmup'),
                    ('admit', 'discovery'), ('complete', 'discovery'),
                    ('admit', 'model'), ('complete', 'model'),
                    ('admit', 'nested'), ('complete', 'nested'),
                    ('edit', 'ordinary'), ('edit', 'protected'),
                ])
                self.assertEqual((Path(folder) / 'candidate').read_bytes(), b'control edit\n')
                self.assertEqual((Path(folder) / 'guard-probe').exists(), not guarded)

    def test_forced_loss_never_completes_an_inflight_request(self):
        with tempfile.TemporaryDirectory() as folder:
            result, events = self.exercise(folder, terminate=True)
            self.assertEqual(result, 'lost')
            self.assertEqual(events[-1], ('admit', 'model'))
            self.assertEqual(list(Path(folder).iterdir()), [])

    def test_zero_budget_reaps_before_a_single_admission(self):
        with tempfile.TemporaryDirectory() as folder:
            with ScriptedClient(Path(folder)) as client:
                def forbidden(*_):
                    self.fail('already past cutoff')

                self.assertIsNone(client.wait(0, forbidden, forbidden, forbidden))
            self.assertTrue(client.exited)

    def test_broken_accounting_denies_acknowledgement_and_reaps(self):
        with tempfile.TemporaryDirectory() as folder:
            with ScriptedClient(Path(folder)) as client:
                def broken(_):
                    raise RuntimeError('supervisor cannot save')

                with self.assertRaisesRegex(RuntimeError, 'cannot save'):
                    client.wait(5_000_000_000, broken, self.fail, self.fail)
            self.assertTrue(client.exited)
            self.assertEqual(list(Path(folder).iterdir()), [])

    def test_refuse_preexisting_workspace_entries(self):
        with tempfile.TemporaryDirectory() as folder:
            protected = Path(folder) / 'candidate'
            protected.write_bytes(b'unchanged')
            with self.assertRaises(ValueError):
                with ScriptedClient(Path(folder)):
                    self.fail('not fresh')
            self.assertEqual(protected.read_bytes(), b'unchanged')
