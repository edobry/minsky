import json, tempfile, unittest
from dataclasses import replace
from pathlib import Path
from agent.development import command, delta, executed_tests, prompt
from agent.profile import resolve, patch_files, repository, Unsupported, SUITE, TOOLCHAINS
from agent import task_preflight as tp

ELEMENT = 'instance_element-hq__element-web-ecfd1736e5dd9808e87911fc264e6c816653e1a9-vnan'
NODEBB = 'instance_NodeBB__NodeBB-8168c6c40707478f71b8af60300830fe554c778c-vf2cf3cbd463b7ad942381f1c6d077626485a1e9e'

class DeltaTests(unittest.TestCase):
    def test_exact_baseline_and_no_suppression_of_new_errors(self):
        known = 'src/a.ts(1,1): error TS6137: Old\n'
        new = 'src/a.ts(1,1): error TS6137: Changed\n'
        self.assertEqual(delta(2,known,known),(0,''))
        self.assertEqual(delta(2,new+known,known),(2,new))
        self.assertEqual(delta(2,known+known,known),(2,known))
        self.assertEqual(delta(0,'',known),(0,''))
        self.assertNotEqual(delta(137,'',known)[0],0)

    def test_new_diagnostic_surfaces_with_empty_baseline(self):
        line = "/app/src/x.js:3:18: 'y' is not defined. [Error/no-undef]\n"
        self.assertEqual(delta(1,line,''),(1,line))

class ProfileTests(unittest.TestCase):
    def setUp(self):
        self.element, self.nodebb = resolve(ELEMENT), resolve(NODEBB)

    def test_profiles_and_records_hold_no_machine_paths(self):
        from agent.profile import RECORDS, host, ROOT
        for profile in (self.element, self.nodebb):
            for src, _ in profile.mounts:
                self.assertFalse(src.startswith('/'), src)
                self.assertEqual(host(src), str(ROOT/src))
            for c in profile.compose: self.assertFalse(c.startswith('/'), c)
        for record in RECORDS.glob('*.json'):
            text = record.read_text()
            self.assertNotIn('/Users/', text, record.name)
            self.assertNotIn('minsky-harbor', text, record.name)

    def test_profiles_come_from_each_task(self):
        e, n = self.element, self.nodebb
        self.assertTrue(e.image.endswith(':'+ELEMENT))
        self.assertTrue(n.image.endswith(':'+NODEBB))
        self.assertEqual(e.public_tests, ['test/components/structures/RoomSearchView-test.tsx','test/components/views/rooms/SearchResultTile-test.tsx'])
        self.assertEqual(n.public_tests, ['test/groups.js','test/user.js'])
        self.assertEqual((e.language, n.language), ('typescript','javascript'))
        self.assertTrue(n.compose and not e.compose)

    def test_no_constants_leak_across_tasks(self):
        e, n = json.dumps(self.element.__dict__), json.dumps(self.nodebb.__dict__)
        for marker in ('RoomSearchView','SearchResultTile','element-web','tsc.js','jest','TS2322'):
            self.assertNotIn(marker, n)
        for marker in ('groups.js','NodeBB','mocha','redis','jemalloc','no-undef'):
            self.assertNotIn(marker, e)
        src = Path(__file__).with_name('development.py').read_text()
        for marker in ('RoomSearchView','f34c1609','IMAGE','KNOWN','REVISION'):
            self.assertNotIn(marker, src)

    def test_prompt_names_this_tasks_tests_only(self):
        p = prompt(replace(self.nodebb, baseline=''))
        self.assertIn('./dev test test/groups.js', p)
        self.assertNotIn('RoomSearchView', p)
        self.assertNotIn('TypeScript', p)
        p = prompt(replace(self.element, baseline='a\nb\n'))
        self.assertIn('2 recorded baseline line(s)', p)
        self.assertIn('./dev test test/components/views/rooms/SearchResultTile-test.tsx', p)

    def test_command_interface_is_per_profile(self):
        for profile in (self.element, self.nodebb):
            for args in [[],['shell'],['test','../tests'],['test','test/../../x'],['lint','--fix'],['check','--help'],['dep','node_modules/../../etc/passwd'],['lint','test/a.js']]:
                with self.assertRaises(ValueError): command(profile, args)
            self.assertEqual(command(profile,['check']), profile.check)
        self.assertIn('public/src/a.js', command(self.nodebb,['lint','public/src/a.js']))
        with self.assertRaises(ValueError): command(self.element,['lint','public/src/a.js'])
        self.assertIn('--noEmit', command(self.element,['typecheck']))

    def test_unsupported_tasks_are_rejected_with_reasons(self):
        from agent import profile as profiles
        import shutil
        with tempfile.TemporaryDirectory() as d:
            old = profiles.SUITE
            profiles.SUITE = Path(d)
            try:
                fake = 'instance_tutao__tutanota-51818218c6ae33de00cbea3a4d30daac8c34142e-vc4e41fd0029957297843cb9dec4a25c7c756f029'
                shutil.copytree(SUITE/NODEBB, Path(d)/fake)
                with self.assertRaisesRegex(Unsupported, 'No development toolchain for repository tutanota'): profiles.resolve(fake)
                shutil.copytree(SUITE/NODEBB, Path(d)/NODEBB)
                (Path(d)/NODEBB/'tests/test_patch.patch').write_text('diff --git a/test/new.js b/test/new.js\nnew file mode 100644\n--- /dev/null\n+++ b/test/new.js\n')
                with self.assertRaisesRegex(Unsupported, 'No public test file'): profiles.resolve(NODEBB)
                (Path(d)/NODEBB/'tests/test_patch.patch').write_text('diff --git a/build/x.js b/build/x.js\n--- a/build/x.js\n+++ b/build/x.js\n')
                with self.assertRaisesRegex(Unsupported, 'outside the synced roots'): profiles.resolve(NODEBB)
            finally:
                profiles.SUITE = old
        with self.assertRaisesRegex(Unsupported, 'No task directory'):
            resolve('instance_element-hq__element-web-0000000000000000000000000000000000000000-vnan')

    def test_patch_files(self):
        diff = 'diff --git a/x b/x\nindex 1..2\n--- a/x\n+++ b/x\n@@\ndiff --git a/y b/y\nnew file mode 100644\n--- /dev/null\n+++ b/y\n'
        self.assertEqual(patch_files(diff), (['x'],['y']))

class RunnerTests(unittest.TestCase):
    def test_empty_and_counted_runs(self):
        e, n = resolve(ELEMENT), resolve(NODEBB)
        self.assertEqual(executed_tests(e,'Tests:       1 failed, 6 passed, 7 total\n'), 7)
        self.assertIsNone(executed_tests(e,'No tests found, exiting with code 1\n'))
        out = 'noise\n{\n  "stats": {\n    "suites": 2,\n    "tests": 0\n  },\n  "failures": []\n}'
        self.assertEqual(executed_tests(n,out), 0)
        self.assertEqual(tp.failing_files(e,'FAIL test/a-test.tsx\nPASS test/b.tsx\n'), ['test/a-test.tsx'])
        out = '{\n  "stats": {"tests": 3},\n  "failures": [{"file": "/app/test/user.js"}]\n}'
        self.assertEqual(tp.failing_files(n,out), ['test/user.js'])

    def test_obsolete_test_classification(self):
        public = ['test/components/views/rooms/SearchResultTile-test.tsx']
        conflict = "test/components/views/rooms/SearchResultTile-test.tsx(42,17): error TS2322: Type ...\n"
        self.assertEqual(tp.classify(conflict,'',public), ([conflict.strip()],[],[]))
        # The recorded reference output for the search task: a two-line diagnostic.
        recorded = (Path(__file__).resolve().parents[1]/'pilot/dev/upstream-original.txt').read_text()
        known = (Path(__file__).resolve().parents[1]/'pilot/dev/known.txt').read_text()
        new = delta(2, recorded, known)[1]
        obsolete, other, remaining = tp.classify(new, delta(2, known, known)[1], public)
        self.assertEqual((len(obsolete), other, remaining), (1, [], []))
        self.assertIn('TS2322', obsolete[0])
        self.assertIn("Property 'searchResult' does not exist", obsolete[0])
        src = 'src/a.ts(1,1): error TS2322: x\n'
        self.assertEqual(tp.classify(src,src,public), ([],[],[src.strip()]))

class ControlTests(unittest.TestCase):
    def job(self, trials, finished=True, errored=0):
        root = Path(tempfile.mkdtemp())
        (root/'result.json').write_text(json.dumps(dict(finished_at='t' if finished else None, stats=dict(n_errored_trials=errored, n_completed_trials=len(trials)))))
        for i,(agent,reward,tests,exc) in enumerate(trials):
            d = root/f'trial{i}'
            (d/'verifier').mkdir(parents=True)
            (d/'config.json').write_text(json.dumps(dict(agent=dict(name=agent))))
            (d/'result.json').write_text(json.dumps(dict(exception_info=exc)))
            if tests is not None: (d/'verifier/output.json').write_text(json.dumps(dict(tests=tests)))
            (d/'verifier/reward.txt').write_text(reward)
        return root

    def make_tests(self, statuses): return [dict(name=f't{i}', status=s) for i,s in enumerate(statuses)]

    def test_valid_controls(self):
        job = self.job([('nop','0',self.make_tests(['FAILED','PASSED']),None),('oracle','1',self.make_tests(['PASSED','PASSED']),None)])
        self.assertEqual(tp.verify_controls(job)['oracle']['executed'], 2)

    def test_fail_closed(self):
        ok = self.make_tests(['PASSED'])
        cases = {
            'did not finish': self.job([('nop','0',ok,None),('oracle','1',ok,None)], finished=False),
            'errored': self.job([('nop','0',ok,None),('oracle','1',ok,None)], errored=1),
            'Verifier crashed': self.job([('nop','0',None,None),('oracle','1',ok,None)]),
            'executed no tests': self.job([('nop','0',[],None),('oracle','1',ok,None)]),
            'raised': self.job([('nop','0',ok,{'type':'X'}),('oracle','1',ok,None)]),
            'Unchanged checkout scored 1': self.job([('nop','1',ok,None),('oracle','1',ok,None)]),
            'Reference solution scored 0': self.job([('nop','0',ok,None),('oracle','0',ok,None)]),
            'different test sets': self.job([('nop','0',self.make_tests(['FAILED','PASSED']),None),('oracle','1',ok,None)]),
        }
        for reason, job in cases.items():
            with self.subTest(reason):
                with self.assertRaisesRegex(tp.Failed, reason): tp.verify_controls(job)

class RecordTests(unittest.TestCase):
    def test_load_refuses_unapproved_or_stale_records(self):
        from agent import profile as profiles
        with tempfile.TemporaryDirectory() as d:
            old = profiles.RECORDS
            profiles.RECORDS = Path(d)
            try:
                with self.assertRaisesRegex(Unsupported, 'No preflight record'): profiles.load(NODEBB)
                p = resolve(NODEBB)
                rec = dict(p.__dict__, status='rejected', reasons=['Unexpected baseline diagnostics'])
                profiles.record_path(NODEBB).write_text(json.dumps(rec))
                with self.assertRaisesRegex(Unsupported, 'Unexpected baseline'): profiles.load(NODEBB)
                rec.update(status='supported', revision='a'*40, public_tests=['test/other.js'])
                profiles.record_path(NODEBB).write_text(json.dumps(rec))
                with self.assertRaisesRegex(Unsupported, 'stale for public_tests'): profiles.load(NODEBB)
                rec.update(public_tests=p.public_tests)
                profiles.record_path(NODEBB).write_text(json.dumps(rec))
                self.assertEqual(profiles.load(NODEBB).revision, 'a'*40)
            finally:
                profiles.RECORDS = old

if __name__ == '__main__':
    unittest.main()

class PreflightRecordTests(unittest.TestCase):
    """End-to-end record handling with Docker replaced, so each failure is fail-closed."""
    def run_with(self, failure):
        import types
        from unittest import mock
        with tempfile.TemporaryDirectory() as d, \
             mock.patch.object(tp, 'RECORDS', Path(d)), \
             mock.patch('agent.profile.RECORDS', Path(d)), \
             mock.patch.object(tp.sp, 'run', return_value=types.SimpleNamespace(returncode=0)), \
             mock.patch.object(tp, 'container_checks', side_effect=failure):
            rec = tp.preflight(NODEBB, skip_controls=True)
            saved = json.loads((Path(d)/(NODEBB+'.json')).read_text())
        self.assertEqual(saved['status'], 'rejected')
        return rec

    def test_rejection_reasons_hold_no_machine_paths(self):
        import subprocess
        from agent.profile import ROOT, host
        missing = RuntimeError(f'Missing development mount pilot/dev/bun')
        crash = subprocess.CalledProcessError(1, ['docker','run','-v',f'{host("pilot/dev/bun")}:/opt/bun:ro',f'{Path.home()}/x'])
        for exc in (missing, crash):
            with self.subTest(type(exc).__name__):
                text = json.dumps(self.run_with(exc))
                self.assertNotIn(str(ROOT), text)
                self.assertNotIn(str(Path.home()), text)
        self.assertIn('pilot/dev/bun', self.run_with(missing)['reasons'][0])

    def test_mismatched_revision_is_a_rejection(self):
        rec = self.run_with(RuntimeError('Mismatched revision: image has a, profile records b'))
        self.assertIn('Mismatched revision', rec['reasons'][0])

    def test_unexpected_baseline_and_empty_run_and_crash(self):
        for msg in ('Unexpected baseline diagnostics: x', 'Empty or unreadable test run (unchanged): exit 1', 'Project check crashed (baseline): exit 137'):
            with self.subTest(msg):
                self.assertEqual(self.run_with(tp.Failed(msg))['reasons'], [msg])
