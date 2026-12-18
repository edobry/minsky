"""mt#5432: the harness runs from any checkout, and a run on a fresh checkout cannot
overwrite the archived pilot tables."""
import json, shutil, subprocess, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LAUNCHERS = ['controls', 'live', 'dev-pilot', 'screen', 'pilot/screen-controls', 'pilot/allocator/recheck']
TABLES = ['all-attempts.csv', 'summary.csv', 'excluded.tsv', 'accounting.csv', 'comparisons.csv']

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

if __name__ == '__main__':
    unittest.main()
