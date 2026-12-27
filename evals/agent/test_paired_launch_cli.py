"""Only the local scripted command exists. It cannot activate a real proposal."""

from contextlib import redirect_stdout, redirect_stderr
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from agent import paired_launch_cli as cli


class ControlCommandTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.one = ['one', '--approve-synthetic', '--directory', str(self.root), '--case', 'F1',
                    '--client', 'gemini', '--arm', 'minsky', '--tier', '2']

    def test_invocation_runs_one_selection_and_retains_no_candidate_in_the_report(self):
        command = [sys.executable, '-I', '-B', '-S', '-c',
                   'import runpy,sys;sys.path.insert(0,sys.argv.pop(1));'
                   'runpy.run_module("agent.paired_launch_cli",run_name="__main__")',
                   str(Path(__file__).resolve().parents[1]), *self.one]
        result = subprocess.run(command, env={}, cwd='/', stdout=subprocess.PIPE,
                                timeout=10, check=False)
        self.assertEqual(result.returncode, 0)
        output = json.loads(result.stdout)
        self.assertEqual(output, dict(synthetic=True, launch=False, scored=False, case='F1', arm='minsky',
                                      client='gemini', tier=2, status='completed', admitted=4, received=4,
                                      timingUsable=True, retired=True))
        self.assertEqual(len(list(self.root.glob('*/closed'))), 1)

    def test_missing_approval_partial_selector_and_live_flag_do_not_allocate(self):
        for args in (self.one[:-2], self.one + ['--live'],
                     [s for s in self.one if s != '--approve-synthetic'],
                     self.one[:-1] + ['3'], self.one[:-1] + ['0'], [],
                     ['round', '--directory', str(self.root), '--gemini-profiles', '2']):
            with self.subTest(args=len(args)), redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                cli.main(args)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_round_offers_both_gemini_profiles_without_sending_a_plan_to_a_sender(self):
        for n in (1, 2):
            with patch.object(cli, 'exercise_round', return_value={'synthetic': True}) as run:
                with redirect_stdout(io.StringIO()):
                    self.assertEqual(cli.main(['round', '--directory', str(self.root), '--approve-synthetic',
                                               '--gemini-profiles', str(n)]), 0)
                args, kwargs = run.call_args
                self.assertIs(args[1]['launch'], False)
                self.assertEqual(len(args[1]['schedule']), 48 + n * 12)
                self.assertEqual(len(args[2]), 48 + n * 12)
                self.assertEqual(len(kwargs['original_profiles']), 4)
                self.assertEqual(len(kwargs['commitment']), 64)

    def test_a_bad_result_is_never_reported_as_a_successful_control(self):
        with patch.object(cli, 'run_control', side_effect=ValueError('private diagnostic')):
            with redirect_stdout(io.StringIO()) as out, redirect_stderr(io.StringIO()) as err:
                self.assertNotEqual(cli.main(self.one), 0)
            self.assertEqual(out.getvalue(), '')
            self.assertNotIn('private diagnostic', err.getvalue())
            self.assertIn('withheld', err.getvalue())
