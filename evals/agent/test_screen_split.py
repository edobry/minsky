"""pilot/screen_split.py: a deterministic, non-overlapping discovery/held-out split (mt#5456). No Docker or model."""
import json, sys, tempfile, unittest
from pathlib import Path

EVALS = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(EVALS/'pilot'))
import screen_split as ss  # noqa: E402
from agent import profile  # noqa: E402

SUITE = profile.SUITE.is_dir()


class FakeProfiles:
    """agent.profile's two functions the split reads, over a synthetic suite."""
    Unsupported = profile.Unsupported
    patch_files = staticmethod(profile.patch_files)

    def __init__(self, repos, unsupported=()):
        self.repos, self.unsupported = repos, set(unsupported)

    def resolve(self, task):
        if task in self.unsupported:
            raise profile.Unsupported('No development toolchain for repository x')
        return type('P', (), dict(repository=self.repos[task], public_tests=['t'], hidden_tests=[]))()


def diff(*paths):
    return ''.join(f'diff --git a/{p} b/{p}\n--- a/{p}\n+++ b/{p}\n@@ -1 +1 @@\n-a\n+b\n' for p in paths)


class Synthetic(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(__import__('shutil').rmtree, self.tmp)
        self.repos = {}
        for i in range(12):
            fam = f'src/area{i % 6}'
            self.task(f'instance_o__repo-{i:040x}', 'repo', f'{fam}/a.ts', f'{fam}/b.ts')
        self.task('instance_o__repo-single', 'repo', 'src/one.ts')
        self.task('instance_o__repo-unsupported', 'repo', 'src/x/a.ts', 'src/x/b.ts')
        for name in list(ss.CONTROLS)[:1] + list(ss.PRIOR_MODEL_RUNS)[:1]:
            self.task(name, 'repo', 'src/c/a.ts', 'src/c/b.ts')

    def task(self, name, repo, *files):
        d = self.tmp/name
        (d/'solution').mkdir(parents=True)
        (d/'solution/gold_patch.diff').write_text(diff(*files))
        (d/'instruction.md').write_text('text')
        self.repos[name] = repo

    def build(self):
        return ss.build(self.tmp, FakeProfiles(self.repos, ['instance_o__repo-unsupported']), hard51=[])

    def test_split_is_deterministic_disjoint_and_records_every_exclusion(self):
        a, b = self.build(), self.build()
        self.assertEqual(json.dumps(a), json.dumps(b))
        self.assertEqual(ss.overlap(a), [])
        kept = {r['task'] for rows in a['splits'].values() for r in rows}
        dropped = {e['task']: e['reason'] for e in a['excluded']}
        self.assertEqual(len(kept), 12)
        self.assertEqual(kept | set(dropped), set(self.repos))
        self.assertIn('single-file', dropped['instance_o__repo-single'])
        self.assertIn('unsupported', dropped['instance_o__repo-unsupported'])
        self.assertTrue(any(r.startswith('control:') for r in dropped.values()))
        self.assertTrue(any(r.startswith('already attempted') for r in dropped.values()))
        # Whole families: six families of two, dealt to balance the splits.
        self.assertEqual(sorted(len(v) for v in a['splits'].values()), [6, 6])

    def test_a_family_shared_across_splits_is_reported(self):
        m = self.build()
        stolen = dict(m['splits']['discovery'][0], split='heldout', task='instance_o__other')
        m['splits']['heldout'].append(stolen)
        self.assertTrue(any('family' in p for p in ss.overlap(m)))
        m['splits']['heldout'][-1] = dict(m['splits']['discovery'][0])
        self.assertTrue(any("'task'" in p for p in ss.overlap(m)))

    def test_batch_takes_frozen_order_and_replaces_a_failed_preflight(self):
        m = self.build()
        first = ss.batch(m, 'discovery', 2)
        ordered = [r['task'] for r in sorted(m['splits']['discovery'], key=lambda r: r['order'])]
        self.assertEqual(first, ordered[:2])
        self.assertEqual(ss.batch(m, 'discovery', 2, skip={ordered[0]}), ordered[1:3])


class Check(Synthetic):
    """`check` judges a committed manifest against what it froze, not against today's profile."""

    def names(self):
        return [p.name for p in self.tmp.iterdir() if p.is_dir()]

    def test_a_frozen_manifest_passes(self):
        m = self.build()
        self.assertEqual(ss.check(m, m, self.names()), [])

    def test_eligibility_drift_is_reported_not_failed(self):
        frozen = self.build()
        widened = ss.build(self.tmp, FakeProfiles(self.repos), hard51=[])
        self.assertEqual(ss.check(frozen, widened, self.names()), [])
        self.assertEqual(ss.drift(frozen, widened), (['instance_o__repo-unsupported'], []))

    def test_a_task_moved_between_splits_fails(self):
        m = self.build()
        m['splits']['heldout'].append(dict(m['splits']['discovery'].pop(0), split='heldout'))
        self.assertTrue(ss.check(m, m, self.names()))

    def test_a_reordered_split_fails(self):
        m = self.build()
        rows = m['splits']['discovery']
        rows[0]['order'], rows[1]['order'] = rows[1]['order'], rows[0]['order']
        self.assertIn('splits do not re-derive from the frozen pool with this seed and rule',
                      ss.check(m, m, self.names()))

    def test_a_changed_seed_or_suite_commit_fails(self):
        m = self.build()
        self.assertTrue(ss.check(dict(m, seed='other'), m, self.names()))
        self.assertTrue(ss.check(m, dict(m, suite_commit='other'), self.names()))

    def test_a_suite_task_neither_pooled_nor_excluded_fails(self):
        m = self.build()
        m['excluded'] = m['excluded'][1:]
        self.assertTrue(any('do not cover the suite' in p for p in ss.check(m, m, self.names())))

    def test_a_consistent_edit_to_the_frozen_manifest_fails_the_digest(self):
        # Moving a pooled task to the exclusions and re-deriving the splits passes check() on its own; the digest
        # pin is what rejects it.
        m = json.loads((EVALS/'pilot/screen/split.json').read_text()) if SUITE else self.build()
        moved = m['splits']['heldout'].pop()
        m['excluded'].append(dict(task=moved['task'], reason='edited'))
        m['splits'] = ss.assign([r for rows in m['splits'].values() for r in rows])
        self.assertEqual(ss.overlap(m), [])
        out = self.tmp/'edited.json'
        out.write_text(json.dumps(m, indent=2) + '\n')
        self.assertNotEqual(ss.digest(out.read_bytes()), ss.FROZEN_SHA256)
        if SUITE:
            self.assertEqual(ss.main(['--check', '--out', str(out)]), 1)

    def test_write_never_replaces_a_frozen_manifest(self):
        out = self.tmp/'split.json'
        out.write_text('{}')
        self.assertEqual(ss.main(['--write', '--out', str(out)]), 1)
        self.assertEqual(out.read_text(), '{}')


@unittest.skipUnless(SUITE, 'needs the pinned suite checkout under evals/suite')
class Committed(unittest.TestCase):
    def test_committed_manifest_matches_the_pinned_suite(self):
        self.assertEqual(ss.main(['--check']), 0)

    def test_committed_manifest_is_the_pre_inference_one(self):
        self.assertEqual(ss.digest((EVALS/'pilot/screen/split.json').read_bytes()), ss.FROZEN_SHA256)
        frozen = ss.frozen_bytes()
        if frozen is not None:
            self.assertEqual(ss.digest(frozen), ss.FROZEN_SHA256)

    def test_committed_manifest_has_no_overlap_and_keeps_controls_out(self):
        m = json.loads((EVALS/'pilot/screen/split.json').read_text())
        self.assertEqual(ss.overlap(m), [])
        screened = {r['task'] for rows in m['splits'].values() for r in rows}
        self.assertFalse(screened & (set(ss.CONTROLS) | set(ss.PRIOR_MODEL_RUNS)))


if __name__ == '__main__':
    unittest.main()
