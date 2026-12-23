"""pilot/screen_collect.py: grades come from the verifier's files and infrastructure is never a failed solve (mt#5456)."""
import json, shutil, sys, tempfile, unittest
from pathlib import Path

EVALS = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(EVALS/'pilot'))
import screen_collect as sc  # noqa: E402

TASK = 'instance_NodeBB__NodeBB-0000000000000000000000000000000000000000-vnan'
HELD = 'instance_element-hq__element-web-1111111111111111111111111111111111111111-vnan'


class Collect(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        self.split = self.tmp/'split.json'
        self.split.write_text(json.dumps(dict(splits=dict(discovery=[dict(task=TASK)], heldout=[dict(task=HELD)]))))

    def trial(self, job, name, task=TASK, reward='1', required=9, passed=9, outcome='completed', exc=None,
              patch='diff', metrics=True, model='gpt-6-luna', usd=0.01, arm='stock', adapter='LunaStock'):
        d = self.tmp/'jobs'/job/name
        (d/'agent').mkdir(parents=True)
        (d/'verifier').mkdir()
        (d/'config.json').write_text(json.dumps(dict(agent=dict(import_path=f'agent.adapter:{adapter}'))))
        (d/'result.json').write_text(json.dumps(dict(task_name=f'swebench-pro/{task}', exception_info=exc,
                                                     started_at='2026-12-19T10:00:00Z', finished_at='2026-12-19T10:05:00Z')))
        if metrics:
            (d/'agent/session.metrics').write_text(json.dumps(dict(
                arm=arm, provider='codex', model=model, model_requested=model, models_observed=[model], effort_requested='low',
                effort_observed='low', outcome=outcome, seconds=100, tokens=1000, input=800, cache_read=600, output=200,
                usage={}, usd=usd, usd_source='x', subscription_only=True, actual_spend_usd=0)))
        if reward is not None:
            (d/'verifier/reward.txt').write_text(reward)
            (d/'verifier/test-stdout.txt').write_text(f'Required tests: {required}\nRequired tests that passed: {passed}\n')
        if patch:
            (d/'agent/model.patch').write_text(patch)

    def record(self, job, total=None, finished=True, running=0):
        """Harbor's job-level result.json; by default it counts the trial directories present."""
        d = self.tmp/'jobs'/job
        n = sum(1 for p in d.iterdir() if p.is_dir()) if total is None else total
        (d/'result.json').write_text(json.dumps(dict(n_total_trials=n, finished_at='x' if finished else None,
                                                     stats=dict(n_running_trials=running, n_pending_trials=0))))

    def collect(self, *jobs, **kw):
        for job in jobs:
            if (self.tmp/'jobs'/job).is_dir() and not (self.tmp/'jobs'/job/'result.json').exists():
                self.record(job)
        return {r['trial']: r for r in sc.collect(self.tmp/'jobs', jobs, self.split, **kw)}

    def test_scored_failed_infra_and_no_patch_are_kept_apart(self):
        self.trial('dev-screen-a-1', 'solved')
        self.trial('dev-screen-a-1', 'failed', reward='0', passed=7)
        self.trial('dev-screen-a-2', 'nopatch', reward='0', passed=5, patch=None)
        self.trial('dev-screen-a-2', 'exception',
                   exc=dict(exception_type='AgentTimeoutError', exception_message='/Users/someone/private/path: boom'))
        self.trial('dev-screen-a-2', 'invalid', outcome='harness_invalid')
        self.trial('dev-screen-a-2', 'ungraded', reward=None)
        self.trial('dev-screen-a-2', 'heldout', task=HELD, reward='0', passed=1)
        self.trial('dev-screen-ab', 'other-job')  # a different job whose name merely shares a prefix
        rows = self.collect('dev-screen-a-1', 'dev-screen-a-2')
        self.assertNotIn('other-job', rows)
        self.assertEqual({k: (r['status'], r['solved']) for k, r in rows.items()},
                         dict(solved=('scored', True), failed=('scored', False), nopatch=('scored', False),
                              exception=('infra', False), invalid=('infra', False), ungraded=('infra', False),
                              heldout=('scored', False)))
        self.assertEqual(rows['nopatch']['reason'], 'no_patch')
        self.assertEqual(rows['exception']['reason'], 'harbor exception: AgentTimeoutError')
        self.assertEqual(rows['heldout']['split'], 'heldout')
        s = sc.summarize(list(rows.values()))['split']
        self.assertEqual((s['discovery']['scored'], s['discovery']['solved'], s['discovery']['infra']), (3, 1, 3))
        self.assertEqual(s['heldout']['rate'], 0.0)

    def test_astra_is_priced_from_its_list_price_when_the_client_leaves_it_empty(self):
        self.trial('dev-screen-b', 'astra', model='gpt-6.3-astra', usd=None)
        row = self.collect('dev-screen-b')['astra']
        self.assertEqual(row['usd_source'], 'screen_collect-astra-list-price')
        self.assertAlmostEqual(row['usd'], (200*8 + 600*0.4 + 200*40)/1e6)

    def test_a_missing_job_is_an_error_not_a_smaller_denominator(self):
        self.trial('dev-screen-c', 'one')
        self.record('dev-screen-c')
        with self.assertRaises(sc.CollectError):
            self.collect('dev-screen-c', 'dev-screen-absent')
        out = self.tmp/'out.csv'
        self.assertEqual(sc.main(['--jobs-dir', str(self.tmp/'jobs'), '--job', 'dev-screen-c', '--job', 'dev-screen-absent',
                                  '--split-file', str(self.split), '--out', str(out)]), 1)
        self.assertFalse(out.exists())

    def test_a_job_named_twice_is_counted_once(self):
        self.trial('dev-screen-d-1', 'one')
        self.trial('dev-screen-d-2', 'two')
        rows = self.collect('dev-screen-d-1', 'dev-screen-d-2', 'dev-screen-d-1')
        self.assertEqual(len(rows), 2)

    def test_a_parent_name_with_a_missing_child_is_refused(self):
        # Only the second half of a split job survives; naming the parent must not collect it as the whole.
        self.trial('dev-screen-h-2', 'two')
        self.record('dev-screen-h-2')
        with self.assertRaisesRegex(sc.CollectError, 'dev-screen-h:'):
            self.collect('dev-screen-h')
        with self.assertRaisesRegex(sc.CollectError, 'dev-screen-h-1'):
            self.collect('dev-screen-h-1', 'dev-screen-h-2')

    def test_a_job_missing_trials_or_unfinished_is_refused(self):
        self.trial('dev-screen-i', 'one')
        self.record('dev-screen-i', total=2)
        with self.assertRaisesRegex(sc.CollectError, '1 trial directories, job record counts 2'):
            self.collect('dev-screen-i')
        self.record('dev-screen-i', finished=False, running=1)
        with self.assertRaisesRegex(sc.CollectError, 'not finished'):
            self.collect('dev-screen-i')

    def test_the_frozen_plan_total_is_enforced(self):
        self.trial('dev-screen-j', 'one')
        with self.assertRaisesRegex(sc.CollectError, 'the frozen plan has 2'):
            self.collect('dev-screen-j', expect_trials=2)
        self.assertEqual(len(self.collect('dev-screen-j', expect_trials=1)), 1)

    def test_a_verifier_that_ran_no_required_tests_is_infrastructure(self):
        self.trial('dev-screen-k', 'zero', reward='0', required=0, passed=0)
        row = self.collect('dev-screen-k')['zero']
        self.assertEqual((row['status'], row['reason'], row['solved']), ('infra', 'verifier ran no required tests', False))
        s = sc.summarize([row])['split']['discovery']
        self.assertEqual((s['scored'], s['infra']), (0, 1))

    def test_a_paired_matrix_job_is_refused(self):
        self.trial('dev-matrix-e', 'stock')
        self.trial('dev-matrix-e', 'treatment', arm='minsky', adapter='LunaMinsky')
        with self.assertRaisesRegex(sc.CollectError, 'treatment'):
            self.collect('dev-matrix-e')

    def test_a_trial_on_an_unlisted_task_is_refused(self):
        self.trial('dev-screen-f', 'stray', task='instance_other__x-2222222222222222222222222222222222222222-vnan')
        with self.assertRaisesRegex(sc.CollectError, 'not in the frozen split'):
            self.collect('dev-screen-f')

    def test_summary_counts_tasks_beside_the_pooled_trial_interval(self):
        self.trial('dev-screen-g', 'a')
        self.trial('dev-screen-g', 'b', reward='0', passed=1)
        s = sc.summarize(list(self.collect('dev-screen-g').values()))['split']['discovery']
        self.assertEqual((s['scored'], s['tasks']), (2, 1))
        self.assertIn('trial_wilson95', s)

    def test_wilson_interval(self):
        self.assertIsNone(sc.wilson(0, 0))
        lo, hi = sc.wilson(5, 10)
        self.assertTrue(lo < 0.5 < hi)


if __name__ == '__main__':
    unittest.main()
