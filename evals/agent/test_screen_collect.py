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
              patch='diff', metrics=True, model='gpt-6-luna', usd=0.01):
        d = self.tmp/'jobs'/job/name
        (d/'agent').mkdir(parents=True)
        (d/'verifier').mkdir()
        (d/'config.json').write_text('{}')
        (d/'result.json').write_text(json.dumps(dict(task_name=f'swebench-pro/{task}', exception_info=exc,
                                                     started_at='2026-12-19T10:00:00Z', finished_at='2026-12-19T10:05:00Z')))
        if metrics:
            (d/'agent/session.metrics').write_text(json.dumps(dict(
                provider='codex', model=model, model_requested=model, models_observed=[model], effort_requested='low',
                effort_observed='low', outcome=outcome, seconds=100, tokens=1000, input=800, cache_read=600, output=200,
                usage={}, usd=usd, usd_source='x', subscription_only=True, actual_spend_usd=0)))
        if reward is not None:
            (d/'verifier/reward.txt').write_text(reward)
            (d/'verifier/test-stdout.txt').write_text(f'Required tests: {required}\nRequired tests that passed: {passed}\n')
        if patch:
            (d/'agent/model.patch').write_text(patch)

    def collect(self, *jobs):
        return {r['trial']: r for r in sc.collect(self.tmp/'jobs', jobs, self.split)}

    def test_scored_failed_infra_and_no_patch_are_kept_apart(self):
        self.trial('dev-screen-a-1', 'solved')
        self.trial('dev-screen-a-1', 'failed', reward='0', passed=7)
        self.trial('dev-screen-a-2', 'nopatch', reward='0', passed=5, patch=None)
        self.trial('dev-screen-a-2', 'exception', exc=dict(exception_type='AgentTimeoutError', exception_message='timed out'))
        self.trial('dev-screen-a-2', 'invalid', outcome='harness_invalid')
        self.trial('dev-screen-a-2', 'ungraded', reward=None)
        self.trial('dev-screen-a-2', 'heldout', task=HELD, reward='0', passed=1)
        self.trial('dev-screen-ab', 'other-job')  # a different job whose name merely shares a prefix
        rows = self.collect('dev-screen-a')
        self.assertNotIn('other-job', rows)
        self.assertEqual({k: (r['status'], r['solved']) for k, r in rows.items()},
                         dict(solved=('scored', True), failed=('scored', False), nopatch=('scored', False),
                              exception=('infra', False), invalid=('infra', False), ungraded=('infra', False),
                              heldout=('scored', False)))
        self.assertEqual(rows['nopatch']['reason'], 'no_patch')
        self.assertIn('AgentTimeoutError', rows['exception']['reason'])
        self.assertEqual(rows['heldout']['split'], 'heldout')
        s = sc.summarize(list(rows.values()))['split']
        self.assertEqual((s['discovery']['scored'], s['discovery']['solved'], s['discovery']['infra']), (3, 1, 3))
        self.assertEqual(s['heldout']['rate'], 0.0)

    def test_astra_is_priced_from_its_list_price_when_the_client_leaves_it_empty(self):
        self.trial('dev-screen-b', 'astra', model='gpt-6.3-astra', usd=None)
        row = self.collect('dev-screen-b')['astra']
        self.assertEqual(row['usd_source'], 'screen_collect-astra-list-price')
        self.assertAlmostEqual(row['usd'], (200*8 + 600*0.4 + 200*40)/1e6)

    def test_wilson_interval(self):
        self.assertIsNone(sc.wilson(0, 0))
        lo, hi = sc.wilson(5, 10)
        self.assertTrue(lo < 0.5 < hi)


if __name__ == '__main__':
    unittest.main()
