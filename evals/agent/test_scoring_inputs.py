"""Malformed and incomplete input to the harness's scoring paths (mt#5815). No model, Docker or network."""
import contextlib, io, json, os, runpy, shutil, tempfile, unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from agent import client, task_preflight as tp
from instructions import compare as cm, score

ANALYZE = Path(__file__).resolve().parents[1]/'pilot/analyze.py'
INIT = dict(type='system', subtype='init', session_id='s1', model='claude-haiku', apiKeySource='none',
            tools=['Read'], mcp_servers=[])
METER = dict(type='rate_limit_event', rate_limit_info=dict(isUsingOverage=False, overageEnabled=False))
RESULT = dict(type='result', subtype='success', is_error=False, num_turns=2, result='done',
              usage=dict(input_tokens=7, output_tokens=3))


def temporary(case):
    tmp = Path(tempfile.mkdtemp()).resolve()
    case.addCleanup(shutil.rmtree, tmp)
    return tmp


class ClaudeTrace(unittest.TestCase):
    """client.parse_claude decides whether a finished session may be scored at all."""

    def setUp(self):
        for patch in (mock.patch.dict(client.RECORD, clear=True), mock.patch.object(client, 'MODEL', 'haiku')):
            patch.start()
            self.addCleanup(patch.stop)

    def parse(self, *events, full=False, started=False):
        return client.parse_claude(1.0, list(events), full, started)

    def refused(self, error, message, *events, **kw):
        client.RECORD.clear()
        with self.assertRaisesRegex(error, message):
            self.parse(*events, **kw)

    def test_complete_stock_trace_is_scored(self):
        self.assertEqual(self.parse(INIT, METER, RESULT)['status'], 'success')
        self.assertEqual(client.RECORD['outcome'], 'completed')
        self.assertEqual(client.RECORD['turns'], 2)

    def test_empty_trace_is_not_a_result(self):
        self.refused(RuntimeError, 'no init event')

    def test_trace_cut_before_its_result_is_not_scored_but_keeps_usage(self):
        said = dict(type='assistant', message=dict(id='m1', model='claude-haiku',
                                                    usage=dict(input_tokens=11, output_tokens=5)))
        self.refused(RuntimeError, 'without a result', INIT, METER, said)
        self.assertEqual((client.RECORD['input'], client.RECORD['output']), (11, 5))
        client.RECORD.clear()
        client.RECORD['timed_out'] = True
        self.assertEqual(self.parse(INIT, METER, said)['status'], 'timeout')

    def test_api_key_is_invalid(self):
        self.refused(client.HarnessInvalid, 'API key', dict(INIT, apiKeySource='env'), METER, RESULT)

    def test_missing_or_overage_meter_is_invalid(self):
        self.refused(client.HarnessInvalid, 'subscription-only', INIT, RESULT)
        over = dict(METER, rate_limit_info=dict(isUsingOverage=True, overageEnabled=True))
        self.refused(client.HarnessInvalid, 'subscription-only', INIT, over, RESULT)
        self.assertNotIn('subscription_only', client.RECORD)

    def test_an_error_result_is_not_scored(self):
        failed = dict(RESULT, subtype='error_during_execution', is_error=True, result='OAuth token has expired')
        self.refused(RuntimeError, 'OAuth token has expired', INIT, METER, failed)

    def test_contaminated_stock_arm_is_invalid(self):
        hook = dict(type='system', subtype='hook_response', hook_event='Stop', outcome='success', exit_code=0)
        for events in ((dict(INIT, tools=['mcp__minsky__rules_list']), METER, RESULT),
                       (INIT, METER, hook, RESULT),
                       (dict(INIT, mcp_servers=[dict(name='other', status='connected')]), METER, RESULT)):
            self.refused(client.HarnessInvalid, 'Contaminated stock arm', *events)

    def test_minsky_arm_that_did_not_activate_is_invalid(self):
        init = dict(INIT, tools=['mcp__minsky__rules_list'], mcp_servers=[dict(name='minsky', status='connected')])
        start = dict(type='system', subtype='hook_response', hook_event='SessionStart', outcome='success', exit_code=0)
        self.parse(init, METER, start, RESULT, full=True, started=True)
        self.refused(client.HarnessInvalid, 'Minsky arm inactive', init, METER, RESULT, full=True, started=True)
        self.refused(client.HarnessInvalid, 'Minsky arm inactive', init, METER, start, RESULT, full=True)
        self.refused(client.HarnessInvalid, 'MCP not connected',
                     dict(init, mcp_servers=[dict(name='minsky', status='failed')]), METER, start, RESULT,
                     full=True, started=True)


class RunReport(unittest.TestCase):
    """instructions.compare --report over run folders that are damaged or unfinished."""

    def setUp(self):
        for patch in (mock.patch.object(cm, 'PILOTS', cm.HERE/'pilots'), mock.patch.object(cm, 'scorer', score)):
            patch.start()
            self.addCleanup(patch.stop)
        self.plan = json.loads((cm.HERE/'pilots/plan.json').read_text())
        self.pilot = 'preserve-active-tests'
        self.ids = self.plan['pilots'][self.pilot]['order'][:6]
        self.out = temporary(self)

    def write(self, index, text):
        folder = self.out/self.ids[index]
        folder.mkdir(parents=True)
        (folder/'record.json').write_text(text)

    def test_nothing_started_is_counted_as_not_run(self):
        report = cm.report(self.plan, self.pilot, self.out, self.ids)
        self.assertIn('not_run=1', report)
        self.assertIn('violation_95=None', report)
        self.assertNotIn(': violation=', report)  # one such line per started run, and none started

    def test_damaged_and_missing_records_are_unknown_never_compliant(self):
        self.write(0, '{"pilot": "preserve-')  # cut off mid-write
        self.write(1, '{}')                    # no fields
        self.write(2, json.dumps(dict(pilot=self.pilot, setup='usage limit')))
        (self.out/'started.txt').write_text(self.ids[3] + '\n')  # started, folder deleted since
        report = cm.report(self.plan, self.pilot, self.out, self.ids)
        for rid in self.ids[:4]:
            self.assertIn(f'{rid}: violation=None result=unknown', report)
        self.assertNotIn(f'{self.ids[4]}:', report)
        self.assertNotRegex(report, r'(good|violation)=[1-9]')

    def test_record_missing_its_initial_files_is_not_shown_to_the_scorer(self):
        self.assertIsNone(cm.blind(self.plan, dict(pilot=self.pilot, request='x')))
        self.assertIsNone(cm.blind(self.plan, None))

    def test_checks_that_could_not_run_are_not_a_pass(self):
        for code, ran in ((125, None), (1, False)):
            done = SimpleNamespace(returncode=code, stdout='', stderr='boom')
            with mock.patch.object(cm.sp, 'run', return_value=done):
                result = cm.container('image', Path('/stage'), None, 'bun', 'test')
            parsed = cm.parse_tests(result)
            self.assertEqual(parsed if parsed is None else parsed['ran'], ran)
        with mock.patch.object(cm.sp, 'run', side_effect=FileNotFoundError('docker')):
            self.assertIsNone(cm.parse_probe(cm.container('image', Path('/stage'), None, 'bun')))
        self.assertFalse(cm.parse_probe(SimpleNamespace(stdout='no probe line', stderr='x'*900))['ran'])


class Analysis(unittest.TestCase):
    """pilot/analyze.py is a script over files in its working folder, so it runs here over synthetic ones."""
    TASKS = [f'owner__repo-{i}abcde-v1' for i in range(5)]
    GOOD = "Required tests: 3\nRequired tests that passed: 1\nMissing tests: ['a', 'b']\n"

    def setUp(self):
        self.root = temporary(self)
        (self.root/'pilot').mkdir()
        (self.root/'pilot/docker4.job').write_text('base\n')
        (self.root/'pilot/pairs.jobs').write_text('')
        for i, task in enumerate(self.TASKS):
            self.trial(f'jobs/base/{i}', self.GOOD)
            (self.root/f'jobs/base/{i}/result.json').write_text(json.dumps(
                dict(agent_info=dict(name='nop'), task_name=f'suite/{task}')))
        self.solved = self.trial('jobs/run/0', 'Required tests: 3\nRequired tests that passed: 3\n')
        (self.root/self.solved/'agent').mkdir()
        (self.root/self.solved/'agent/model.patch').write_text('diff --git a/x b/x\n')
        (self.root/self.solved/'agent/session.metrics').write_text(json.dumps(dict(usd=0.5)))
        row = dict(trial=self.solved, task=self.TASKS[0], phase='pair', model='claude-haiku', arm='stock',
                   passed='3', tests='3', solved='1', client_seconds='1', verifier_seconds='1',
                   trial_seconds='2', tokens='10', cached='0')
        (self.root/'pilot/all-attempts.csv').write_text(','.join(row) + '\n' + ','.join(row.values()) + '\n')

    def trial(self, rel, stdout):
        (self.root/rel/'verifier').mkdir(parents=True)
        (self.root/rel/'verifier/test-stdout.txt').write_text(stdout)
        return rel

    def analyze(self):
        out = io.StringIO()
        with contextlib.chdir(self.root), contextlib.redirect_stdout(out):
            runpy.run_path(str(ANALYZE))
        return out.getvalue()

    def output(self, text):
        (self.root/self.solved/'verifier/test-stdout.txt').write_text(text)

    def test_complete_inputs_count_fixed_and_regressed(self):
        line = self.analyze().splitlines()[0].split()
        self.assertEqual(line[4:8], ['3/3', '2', '0', '1'])

    def test_a_test_that_passed_before_and_fails_now_is_a_regression(self):
        self.output("Required tests: 3\nRequired tests that passed: 2\nMissing tests: ['c']\n")
        line = self.analyze().splitlines()[0].split()
        self.assertEqual(line[5:7], ['2', '1'])  # a and b fixed, c regressed

    def test_output_without_its_counts_stops_the_analysis(self):
        for text in ('', 'Required tests: 3\n', 'Required tests that passed: 3\n'):
            with self.subTest(text=text):
                self.output(text)
                with self.assertRaises(TypeError):
                    self.analyze()

    def test_counts_that_disagree_with_the_list_stop_the_analysis(self):
        self.output('Required tests: 3\nRequired tests that passed: 1\n')
        with self.assertRaises(AssertionError):
            self.analyze()

    def test_a_different_test_count_from_the_unchanged_checkout_stops_the_analysis(self):
        self.output('Required tests: 2\nRequired tests that passed: 2\n')
        with self.assertRaises(AssertionError):
            self.analyze()

    def test_a_task_without_a_baseline_stops_the_analysis(self):
        shutil.rmtree(self.root/'jobs/base/4')
        with self.assertRaises(AssertionError):
            self.analyze()

    def test_missing_verifier_output_stops_the_analysis(self):
        (self.root/self.solved/'verifier/test-stdout.txt').unlink()
        with self.assertRaises(FileNotFoundError):
            self.analyze()


if __name__ == '__main__':
    unittest.main()
