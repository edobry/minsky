"""mt#5432: the harness runs from any checkout, and a run on a fresh checkout cannot
overwrite the archived pilot tables."""
import contextlib, hashlib, json, os, shutil, subprocess, tempfile, unittest
from types import SimpleNamespace
from unittest import mock
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LAUNCHERS = ['controls', 'live', 'dev-pilot', 'screen', 'pilot/screen-controls', 'pilot/allocator/recheck']
TABLES = ['all-attempts.csv', 'summary.csv', 'excluded.tsv', 'accounting.csv', 'comparisons.csv']

def scored_trial(work, rel, session):
    """A trial summary.ts scores: valid reward, recorded session and matching patch digest."""
    d = work/rel
    for sub in ('agent', 'verifier'): (d/sub).mkdir(parents=True, exist_ok=True)
    patch = f'patch {session}\n'.encode()
    (d/'agent/model.patch').write_bytes(patch)
    (d/'agent/session.jsonl').write_text('{"type": "note"}\n')
    (d/'verifier/output.json').write_text(json.dumps({'tests': [{'name': 'a'}]}))
    (d/'verifier/test-stdout.txt').write_text('Required tests: 1\nRequired tests that passed: 1\nRESULT: PASSED\n')
    span = {'started_at': '2026-12-18T00:00:00Z', 'finished_at': '2026-12-18T00:00:05Z'}
    (d/'result.json').write_text(json.dumps({**span, 'verifier': span, 'reward_valid': True, 'task_name': 'suite/v2/tasks/t',
        'agent_info': {'name': 'luna-stock'}, 'verifier_result': {'rewards': {'reward': 1}},
        'agent_result': {'metadata': {'session': session, 'arm': 'stock', 'auth': 'chatgpt', 'model': 'm', 'usd': 0.1,
            'patch_sha256': hashlib.sha256(patch).hexdigest(), 'tokens': 30, 'input': 20, 'output': 10, 'cache_read': 0,
            'hooks': False, 'mcp_tools': False, 'seconds': 1, 'source_revision': 'r'}}}))

def excluded_trial(work, rel):
    (work/rel).mkdir(parents=True)
    (work/rel/'result.json').write_text(json.dumps({'agent_info': {'name': 'haiku-stock'}, 'exception_info': {'exception_type': 'RuntimeError'}}))

def summarize(work):
    r = subprocess.run(['bun', 'pilot/summary.ts'], cwd=work, capture_output=True, text=True)
    if r.returncode: raise AssertionError(r.stderr)
    return r

class PreflightEnvironmentTests(unittest.TestCase):
    def test_preflight_controls_pass_the_evals_root_to_harbor(self):
        from agent import task_preflight as tp
        seen = []
        def run(argv, **kw):
            seen.append(kw['env'])
            return SimpleNamespace(stdout=b'', returncode=1)
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict('os.environ', {}, clear=True), \
             mock.patch.object(tp, 'ROOT', Path(tmp)), mock.patch.object(tp, 'controls_config', lambda p, path: path):
            with self.assertRaises(tp.Failed):
                tp.run_controls(SimpleNamespace(repository='NodeBB', task='t'), run=run, lock=contextlib.nullcontext)
        self.assertEqual(seen[0]['MINSKY_EVALS_ROOT'], tmp)

class MachinePathTests(unittest.TestCase):
    def test_configs_and_launchers_name_no_machine_path(self):
        files = [*ROOT.glob('*.yaml'), *(ROOT/'pilot').glob('*.yaml'), *(ROOT/'pilot').rglob('compose.yaml'),
                 *(ROOT/name for name in LAUNCHERS)]
        self.assertTrue(files)
        for f in files:
            text = f.read_text()
            self.assertNotIn('/Users/', text, f.name)
            self.assertNotIn('minsky-harbor', text, f.name)

    def test_every_launcher_sets_the_root_the_allocator_overlay_needs(self):
        self.assertIn('${MINSKY_EVALS_ROOT:?', (ROOT/'pilot/allocator/compose.yaml').read_text())
        for name in LAUNCHERS:
            text = (ROOT/name).read_text()
            for line in text.splitlines():
                if 'env -i' in line:
                    self.assertIn('MINSKY_EVALS_ROOT="$PWD"', line, name)

@unittest.skipUnless(shutil.which('bun'), 'bun not installed')
class SummaryArchiveTests(unittest.TestCase):
    """summary.ts against a copy of evals/ whose jobs/ lacks the archived trials."""
    def run_summary(self, jobs):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            (work/'pilot').mkdir()
            shutil.copy(ROOT/'pilot/summary.ts', work/'pilot/summary.ts')
            for name in TABLES:
                shutil.copy(ROOT/'pilot'/name, work/'pilot'/name)
            (work/'jobs').mkdir()
            for rel, result in jobs.items():
                (work/rel).mkdir(parents=True)
                (work/rel/'result.json').write_text(json.dumps(result))
            r = subprocess.run(['bun', 'pilot/summary.ts'], cwd=work, capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stderr)
            for name in TABLES:
                self.assertEqual((work/'pilot'/name).read_bytes(), (ROOT/'pilot'/name).read_bytes(), name)
            self.assertIn('leaving the archive unchanged', r.stderr)
            return {p.name for p in (work/'pilot/local').iterdir()}

    def test_empty_jobs_leaves_archive_unchanged(self):
        self.assertEqual(self.run_summary({}), {'excluded.tsv', 'accounting.csv', 'comparisons.csv'})

    def test_one_new_trial_leaves_archive_unchanged(self):
        trial = {'agent_info': {'name': 'haiku-stock'}, 'exception_info': {'exception_type': 'RuntimeError'}}
        written = self.run_summary({'jobs/new-job/new-trial': trial})
        self.assertIn('accounting.csv', written)

    def test_without_an_archive_it_regenerates_in_place(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            (work/'pilot').mkdir()
            shutil.copy(ROOT/'pilot/summary.ts', work/'pilot/summary.ts')
            trial = work/'jobs/new-job/new-trial'
            trial.mkdir(parents=True)
            (trial/'result.json').write_text(json.dumps({'agent_info': {'name': 'haiku-stock'}, 'exception_info': {'exception_type': 'RuntimeError'}}))
            r = subprocess.run(['bun', 'pilot/summary.ts'], cwd=work, capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertFalse((work/'pilot/local').exists())
            self.assertIn('jobs/new-job/new-trial', (work/'pilot/accounting.csv').read_text())

    def test_full_coverage_regenerates_in_place(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            (work/'pilot').mkdir()
            shutil.copy(ROOT/'pilot/summary.ts', work/'pilot/summary.ts')
            scored_trial(work, 'jobs/a/one', 's1')
            excluded_trial(work, 'jobs/a/two')
            summarize(work)
            first = {n: (work/'pilot'/n).read_bytes() for n in TABLES}
            self.assertIn(b'jobs/a/one', first['summary.csv'])
            scored_trial(work, 'jobs/b/three', 's3')
            r = summarize(work)
            self.assertFalse((work/'pilot/local').exists(), r.stderr)
            self.assertIn(b'jobs/b/three', (work/'pilot/summary.csv').read_bytes())

    def test_formerly_scored_trial_now_excluded_redirects(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            (work/'pilot').mkdir()
            shutil.copy(ROOT/'pilot/summary.ts', work/'pilot/summary.ts')
            scored_trial(work, 'jobs/a/one', 's1')
            scored_trial(work, 'jobs/a/two', 's2')
            summarize(work)
            archive = {n: (work/'pilot'/n).read_bytes() for n in TABLES}
            shutil.rmtree(work/'jobs/a/one')
            excluded_trial(work, 'jobs/a/one')   # same path, now fails to score
            r = summarize(work)
            self.assertIn('leaving the archive unchanged', r.stderr)
            for n in TABLES: self.assertEqual((work/'pilot'/n).read_bytes(), archive[n], n)
            self.assertNotIn(b'jobs/a/one', (work/'pilot/local/summary.csv').read_bytes())

    def test_empty_dev_checkout_leaves_dev_archive_unchanged(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            (work/'pilot/dev').mkdir(parents=True)
            (work/'jobs').mkdir()
            shutil.copy(ROOT/'pilot/summary.ts', work/'pilot/summary.ts')
            archived = [n for n in TABLES if (ROOT/'pilot/dev'/n).exists()]
            self.assertIn('summary.csv', archived)
            for n in archived: shutil.copy(ROOT/'pilot/dev'/n, work/'pilot/dev'/n)
            r = subprocess.run(['bun', 'pilot/summary.ts'], cwd=work, capture_output=True, text=True, env={**os.environ, 'HARBOR_DEV': '1'})
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertIn('leaving the archive unchanged', r.stderr)
            for n in archived: self.assertEqual((work/'pilot/dev'/n).read_bytes(), (ROOT/'pilot/dev'/n).read_bytes(), n)
            self.assertFalse((work/'pilot/dev/accounting.csv').exists())
            self.assertTrue((work/'pilot/dev/local/accounting.csv').exists())

if __name__ == '__main__':
    unittest.main()
