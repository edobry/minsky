import hashlib, json, os, tempfile, unittest
from pathlib import Path
from agent import paired_controller as pc

V2 = Path('/Users/edobry/.local/share/minsky-eval-runs/featurebench-v2.M2b3YSj4')
H = dict(version=1, blindId='a' * 32, task='F1', baseSha256='b' * 64, graderSha256='c' * 64,
         patchSha256='d' * 64, treeOid='e' * 40)


def manifest(launch=False):
    tasks = [dict(key=k, family='featurebench') for k in pc.ACTIVE_KEYS]
    tasks += [dict(key='M1', family='minsky'), dict(key='F5', family='featurebench'),
              dict(key='F7', family='featurebench')]
    return dict(launch=launch, pins={'a.json': '1' * 64}, tasks=tasks)


def entry(i, arm, task='F1', pair=None, model='m', effort='low'):
    return dict(blindId=f'{i:032x}', arm=arm, task=task, pair=pair or f'p{task}', modelCandidate=model,
                effort=effort)


def approval(sched):
    return dict(launch=True, approver='eugene', scheduleSha256=pc.schedule_digest(sched))


OK = dict(approvals=dict(launch=True, approver='eugene'),
          evidence=dict(accounting=dict(complete=True), isolation=dict(complete=True)),
          pins_now={'a.json': '1' * 64})


class Selection(unittest.TestCase):
    def test_only_six_featurebench_cases_are_active(self):
        self.assertEqual([t['key'] for t in pc.select_cases(manifest())], list(pc.ACTIVE_KEYS))

    def test_historical_and_other_cases_are_archived_not_selected(self):
        self.assertEqual({t['key'] for t in pc.archived(manifest())}, {'M1', 'F5', 'F7'})

    def test_schedule_drops_inactive_cases(self):
        sched = [entry(1, 'stock'), entry(2, 'stock', task='M1'), entry(3, 'minsky', task='F5')]
        self.assertEqual([e['task'] for e in pc.select_schedule(sched)], ['F1'])


DIG = hashlib.sha256(b'x').hexdigest()


class Staging(unittest.TestCase):
    def setUp(self):
        self._d = tempfile.TemporaryDirectory()
        self.addCleanup(self._d.cleanup)
        self.root = self._d.name
        f = Path(self.root, 'mt5546/public/1/instruction.md')
        f.parent.mkdir(parents=True)
        f.write_bytes(b'x')

    rec = dict(task='F1', ready=True, launch=False, baseRevision='9' * 40, stagedTreeDigest='7' * 40, baselineTreeOid='6' * 40,
               workerImageDigest='sha256:' + 'f' * 64, trustedImageDigest='sha256:' + 'e' * 64, protectedFilesDigest='d' * 64,
               publicInputs={'mt5546/public/1/instruction.md': DIG})

    def test_public_view_has_no_launch_or_ready(self):
        self.assertNotIn('launch', pc.stage_worker(self.rec, self.root))

    def test_rejects_grader_and_private_paths_and_extra_fields(self):
        for bad in (dict(publicInputs={'mt5546/private/source/1/check.json': '8' * 64}),
                    dict(publicInputs={'repo/.git/HEAD': '8' * 64}), dict(publicInputs={'/opt/minsky/x': '8' * 64}),
                    dict(graderImage='img'), dict(arm='stock')):
            with self.assertRaises(pc.Rejected, msg=str(bad)):
                pc.stage_worker({**self.rec, **bad}, self.root)

    def test_rejects_malformed_or_traversing_inputs_and_digests(self):
        for bad in (dict(publicInputs={}), dict(publicInputs={'../x': '8' * 64}), dict(publicInputs={'a': 'h'}),
                    dict(publicInputs={'a//b': '8' * 64}), dict(stagedTreeDigest='t' * 40),
                    dict(workerImageDigest='latest'), dict(baseRevision='x')):
            with self.assertRaises(pc.Rejected, msg=str(bad)):
                pc.stage_worker({**self.rec, **bad}, self.root)

    def test_verification_is_not_optional_and_checks_bytes(self):
        pc.stage_worker(self.rec, self.root)
        with self.assertRaises(pc.Rejected):
            pc.stage_worker({**self.rec, 'publicInputs': {'mt5546/public/1/instruction.md': '8' * 64}}, self.root)
        with self.assertRaises(pc.Rejected):
            pc.stage_worker(self.rec, self._d.name + '/missing')
        with self.assertRaises(TypeError):
            pc.stage_worker(self.rec)

    def test_rejects_symlinked_inputs(self):
        outside = Path(self.root, '..', 'outside-x').resolve()
        outside.write_bytes(b'x')
        self.addCleanup(outside.unlink)
        link = Path(self.root, 'mt5546/public/1/link.md')
        link.symlink_to(outside)
        with self.assertRaises(pc.Rejected):
            pc.stage_worker({**self.rec, 'publicInputs': {'mt5546/public/1/link.md': DIG}}, self.root)

    def test_rejects_inactive_task_and_image_gap(self):
        with self.assertRaises(pc.Rejected):
            pc.stage_worker({**self.rec, 'task': 'M1'}, self.root)
        with self.assertRaises(pc.Rejected):
            pc.stage_worker({**self.rec, 'workerImageDigest': None}, self.root)

    def test_the_trusted_image_and_the_protected_files_must_be_pinned(self):
        self.assertEqual(pc.stage_worker(self.rec, self.root)['trustedImageDigest'], self.rec['trustedImageDigest'])
        for name in ('trustedImageDigest', 'protectedFilesDigest'):
            for bad in (None, '', 'latest', 'sha256:' + 'e' * 63, 'E' * 64, 'sha256:sha256:' + 'e' * 64):
                with self.assertRaisesRegex(pc.Rejected, name, msg=str(bad)):
                    pc.stage_worker({**self.rec, name: bad}, self.root)
            with self.assertRaisesRegex(pc.Rejected, name):
                pc.stage_worker({k: v for k, v in self.rec.items() if k != name}, self.root)

    def test_image_gaps_reports_unpinned_records(self):
        self.assertEqual(pc.image_gaps([self.rec, {**self.rec, 'task': 'F2', 'workerImageDigest': None},
                                        {**self.rec, 'task': 'F3', 'protectedFilesDigest': None}]),
                         {'F2': ['workerImageDigest'], 'F3': ['protectedFilesDigest']})


class Admission(unittest.TestCase):
    sched = [entry(1, 'stock'), entry(2, 'minsky')]

    def reasons(self, m=None, s=None, **kw):
        sched = self.sched if s is None else s
        a = {**OK, 'approvals': approval(sched), **kw}
        return pc.admission_reasons(m or manifest(True), sched, **a)

    def test_complete_plan_admits(self):
        self.assertEqual(self.reasons(), [])

    def test_disabled_plan_cannot_dispatch(self):
        called = []
        with self.assertRaises(pc.Rejected):
            pc.dispatch(manifest(False), self.sched, launcher=called.append, **{**OK, 'approvals': approval(self.sched)})
        self.assertEqual(called, [])

    def test_each_missing_requirement_is_rejected(self):
        cases = {
            'approval': dict(approvals={}),
            'pin': dict(pins_now={'a.json': '2' * 64}),
            'accounting': dict(evidence=dict(accounting={}, isolation=dict(complete=True))),
            'isolation': dict(evidence=dict(accounting=dict(complete=True), isolation=dict(complete=False))),
        }
        for name, kw in cases.items():
            self.assertTrue(self.reasons(**kw), name)
        self.assertTrue(self.reasons(s=[entry(1, 'stock', model=None)]))
        self.assertTrue(self.reasons(s=[entry(1, 'stock', effort='')]))
        self.assertTrue(self.reasons(s=[entry(1, 'stock', task='M1')]))

    def test_approval_binds_the_exact_schedule(self):
        swapped = [entry(1, 'stock'), entry(3, 'minsky')]
        self.assertIn('schedule does not match the approved scheduleSha256',
                      self.reasons(s=swapped, approvals=approval(self.sched)))

    def test_missing_pins_or_schedule_fail_closed(self):
        self.assertIn('frozen pins missing', self.reasons(m={**manifest(True), 'pins': {}}))
        self.assertIn('frozen schedule missing', self.reasons(s=[]))
        self.assertTrue(self.reasons(s=[entry(1, 'stock'), entry(1, 'minsky')]))
        self.assertTrue(self.reasons(m={**manifest(True), 'pins': {'a.json': 'nothex'}}, pins_now={'a.json': 'nothex'}))

    def test_dispatch_launches_only_admitted_active_entries(self):
        got = []
        pc.dispatch(manifest(True), self.sched, launcher=got.append, **{**OK, 'approvals': approval(self.sched)})
        self.assertEqual(len(got), 2)


class Pairs(unittest.TestCase):
    ents = [entry(1, 'stock'), entry(2, 'minsky'), entry(3, 'stock', task='F2'), entry(4, 'minsky', task='F2')]

    def test_interrupted_pair_is_invalid_not_scored(self):
        out = {f'{1:032x}': dict(status='completed', resolved=True), f'{2:032x}': dict(status='cancelled'),
               f'{3:032x}': dict(status='completed', resolved=False), f'{4:032x}': dict(status='completed', resolved=True)}
        scored, invalid = pc.pair_results(self.ents, out)
        self.assertEqual(invalid, {'pF1': 'arm did not complete'})
        self.assertEqual(scored, {'pF2': {'stock': False, 'minsky': True}})

    def test_duplicate_arms_and_malformed_outcomes_are_invalid(self):
        dup = self.ents + [entry(9, 'stock')]
        scored, invalid = pc.pair_results(dup, {})
        self.assertEqual(invalid['pF1'], 'duplicate or unknown arm')
        for bad in ('done', dict(status=1), dict(status='completed', resolved='yes'), dict(status='completed')):
            out = {f'{1:032x}': bad, f'{2:032x}': dict(status='completed', resolved=True)}
            self.assertEqual(pc.pair_results(self.ents[:2], out)[0], {}, str(bad))
            self.assertEqual(pc.pair_results(self.ents[:2], out)[1], {'pF1': 'malformed outcome'}, str(bad))

    def test_unrun_arm_and_missing_arm_are_visible(self):
        scored, invalid = pc.pair_results(self.ents + [entry(5, 'stock', task='F3')], {})
        self.assertEqual(scored, {})
        self.assertEqual(invalid['pF3'], 'missing arm')
        self.assertEqual(invalid['pF1'], 'arm not run')


class Handoff(unittest.TestCase):
    patch = b'diff'
    hh = {**H, 'patchSha256': __import__('hashlib').sha256(b'diff').hexdigest()}

    def test_released_only_after_verified_retirement_with_matching_patch(self):
        self.assertEqual(pc.release_handoff(self.hh, lambda b: True, self.patch), (self.hh, self.patch))

    def test_not_released_before_retirement_or_with_wrong_bytes(self):
        for retired in (False, None, 'yes'):
            with self.assertRaises(pc.Rejected):
                pc.release_handoff(self.hh, lambda b, r=retired: r, self.patch)
        with self.assertRaises(pc.Rejected):
            pc.release_handoff(self.hh, lambda b: True, b'other')

    def test_exact_fields_and_formats(self):
        bad = [{**H, 'arm': 'stock'}, {k: v for k, v in H.items() if k != 'treeOid'}, {**H, 'version': 2},
               {**H, 'version': True}, {**H, 'blindId': 'A' * 32}, {**H, 'treeOid': 'e' * 64},
               {**H, 'patchSha256': 'd' * 63}, {**H, 'task': 'M1'}, {**H, 'task': 'F5'}]
        for h in bad:
            with self.assertRaises(pc.Rejected, msg=str(h)):
                pc.validate_handoff(h)


@unittest.skipUnless(V2.is_dir(), 'frozen v2 operator directory not present')
class FrozenV2(unittest.TestCase):
    def test_frozen_files_select_only_the_six_cases(self):
        m = json.loads((V2 / 'manifest.json').read_text())
        s = json.loads((V2 / 'operator-only.json').read_text())
        self.assertEqual([t['key'] for t in pc.select_cases(m)], list(pc.ACTIVE_KEYS))
        self.assertEqual(pc.archived(m), [])
        self.assertEqual(len(pc.select_schedule(s)), len(s))
        self.assertFalse(m['launch'])
        self.assertTrue(pc.admission_reasons(m, s, {}, {}, {}))

    def test_worker_records_are_not_ready_until_images_are_pinned(self):
        recs = [json.loads((V2 / 'offline-prep/controller' / f'{k}.json').read_text()) for k in pc.ACTIVE_KEYS]
        self.assertEqual(sorted(pc.image_gaps(recs)), sorted(pc.ACTIVE_KEYS))
        for r in recs:
            with self.assertRaises(pc.Rejected):
                pc.stage_worker(r, V2)


if __name__ == '__main__':
    unittest.main()
