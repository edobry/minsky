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

    def test_prompt_names_no_grading_test(self):
        # mt#5470: the grading patch chooses public_tests, so naming them would hint at the private grade.
        for profile in (self.element, self.nodebb):
            p = prompt(replace(profile, baseline=''))
            for t in (*profile.public_tests, *profile.hidden_tests):
                self.assertNotIn(t, p)
            self.assertIn('./dev test <test file>', p)
            self.assertIn('run ./dev check and the tests you judge relevant', p)
        p = prompt(replace(self.nodebb, baseline=''))
        self.assertNotIn('RoomSearchView', p)
        self.assertNotIn('TypeScript', p)
        p = prompt(replace(self.element, baseline='a\nb\n'))
        self.assertIn('2 recorded baseline line(s)', p)

    def test_prompt_does_not_depend_on_grading_test_selection(self):
        # Only the grader's test selection changes between these; the agent-facing text may not.
        for profile in (self.element, self.nodebb):
            base = replace(profile, baseline='')
            other = replace(base, public_tests=['test/other-test.js'], hidden_tests=['test/new-test.js'])
            self.assertEqual(prompt(base), prompt(other))

    def test_agent_selected_public_tests_still_run(self):
        # Any existing test file under the test roots is a valid target, not only the grading-modified ones.
        self.assertEqual(command(self.nodebb, ['test', 'test/user.js'])[-1], 'test/user.js')
        self.assertEqual(command(self.element, ['test', 'test/components/views/rooms/RoomList-test.tsx'])[-1],
                         'test/components/views/rooms/RoomList-test.tsx')
        for bad in (['test', 'src/user.js'], ['test', '../tests/test_patch.patch'], ['test', '/tests/x.js']):
            with self.subTest(bad), self.assertRaises(ValueError):
                command(self.nodebb, bad)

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
                fake = 'instance_example__unprofiled-51818218c6ae33de00cbea3a4d30daac8c34142e-vc4e41fd0029957297843cb9dec4a25c7c756f029'
                shutil.copytree(SUITE/NODEBB, Path(d)/fake)
                with self.assertRaisesRegex(Unsupported, 'No development toolchain for repository unprofiled'): profiles.resolve(fake)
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

    def test_any_reference_skip_is_rejected_and_only_a_benign_one_is_diagnosed(self):
        oracle = [dict(name='a', status='PASSED'), dict(name='b', status='PASSED'), dict(name='s', status='SKIPPED')]
        nop = [dict(name='a', status='FAILED'), dict(name='b', status='PASSED'), dict(name='s', status='SKIPPED')]
        job = lambda o, n=nop: self.job([('nop','0',n,None),('oracle','1',o,None)])
        with self.assertRaisesRegex(tp.Failed, r'failed verifier tests \(only cause: 1 test\(s\) skipped on both trials, outside the graded set\)'):
            tp.verify_controls(job(oracle), frozenset({'a','b'}))
        for graded, n in ((None, nop), (frozenset({'a','s'}), nop),
                          (frozenset({'a'}), [dict(name='a', status='FAILED'), dict(name='b', status='PASSED'), dict(name='s', status='PASSED')])):
            with self.subTest(graded=graded), self.assertRaises(tp.Failed) as e: tp.verify_controls(job(oracle, n), graded)
            self.assertEqual(str(e.exception), 'Reference solution failed verifier tests')
        failed = [dict(oracle[0]), dict(name='b', status='FAILED'), oracle[2]]
        with self.assertRaisesRegex(tp.Failed, r'failed verifier tests$'): tp.verify_controls(job(failed), frozenset({'a'}))
        passing = [dict(name='a', status='PASSED'), dict(name='b', status='PASSED')]
        nop2 = [dict(name='a', status='FAILED'), dict(name='b', status='PASSED')]
        self.assertEqual(tp.verify_controls(job(passing, nop2), frozenset({'a','b'}))['oracle']['passed'], 2)
        with self.assertRaisesRegex(tp.Failed, 'every graded'): tp.verify_controls(job(passing, nop2), frozenset({'a','missing'}))

    def test_a_strict_subset_under_nop_is_still_a_different_test_set(self):
        oracle = [dict(name=n, status='PASSED') for n in ('a', 'b', 'new1')]
        nop = [dict(name='a', status='PASSED'), dict(name='b', status='FAILED')]
        job = self.job([('nop','0',nop,None),('oracle','1',oracle,None)])
        with self.assertRaisesRegex(tp.Failed, 'different test sets'): tp.verify_controls(job, frozenset({'a','b','new1'}))

    def test_graded_tests_reads_both_lists_in_either_encoding(self):
        with tempfile.TemporaryDirectory() as d:
            (Path(d)/'tests').mkdir()
            (Path(d)/'tests/config.json').write_text(json.dumps({'fail_to_pass': json.dumps(['x']), 'pass_to_pass': ['y']}))
            self.assertEqual(tp.graded_tests(Path(d)), frozenset({'x','y'}))
            (Path(d)/'tests/config.json').write_text(json.dumps({'fail_to_pass': "['x', 'y']", 'pass_to_pass': '[]'}))
            self.assertEqual(tp.graded_tests(Path(d)), frozenset({'x','y'}))
            for bad in ("['x'", "{'x': 1}", '[1, 2]', "__import__('os')"):
                (Path(d)/'tests/config.json').write_text(json.dumps({'fail_to_pass': bad}))
                with self.subTest(bad), self.assertRaisesRegex(tp.Failed, 'Unreadable fail_to_pass'): tp.graded_tests(Path(d))
            (Path(d)/'tests/config.json').write_text(json.dumps({'selected_test_files_to_run': []}))
            self.assertIsNone(tp.graded_tests(Path(d)))
            self.assertIsNone(tp.graded_tests(Path(d)/'absent'))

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
             mock.patch.object(tp, 'verify_hashes', return_value=4), \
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


class CrashEvidenceTests(unittest.TestCase):
    """mt#5445: a checker killed for memory is reported as an infrastructure failure, whatever it printed."""
    EVENTS = 'low 0\nhigh 0\nmax 11878\noom 9\noom_kill {kills}\noom_group_kill 0\npeak_bytes 3221225472\nlimit_bytes 3221225472\n'

    def container(self, rc, out, kills):
        """A fake `docker exec`: the checker exits RC printing OUT; the cgroup reports KILLS OOM kills in total."""
        import types
        calls = []
        def run(args, **kw):
            calls.append(args)
            if args[-1].startswith('cat /sys/fs/cgroup/memory.events'):
                return types.SimpleNamespace(returncode=0, stdout=self.EVENTS.format(kills=kills), stderr='')
            return types.SimpleNamespace(returncode=rc, stdout=out, stderr='')
        return run, calls

    def bridge(self, run, baseline='known\n'):
        import subprocess
        from agent.development import Bridge
        d = Path(tempfile.mkdtemp())
        subprocess.run(['git', 'init', '-q', str(d)], check=True)
        subprocess.run(['git', '-C', str(d), '-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false',
                        'commit', '-q', '--allow-empty', '-m', 'empty'], check=True)
        profile = replace(resolve(ELEMENT), baseline=baseline)
        return Bridge('cid', d, d/'session.docker', profile, run=run)

    def test_counters_and_crash_text(self):
        from agent.development import counters, crashed
        c = counters(self.EVENTS.format(kills=1) + 'limit_bytes max\n')
        self.assertEqual((c['oom_kill'], c['peak_bytes'], c['max']), (1, 3221225472, 11878))
        why = crashed(137, 1, c)
        self.assertIn('out-of-memory killer (exit 137, oom_kill 1, peak 3072 MiB of a 3072 MiB limit)', why)
        self.assertIn('Infrastructure failure', why)
        self.assertIn('terminated by signal (exit 137', crashed(137, 0, {}))
        self.assertIsNone(crashed(2, 0, c))
        self.assertIsNone(crashed(0, 0, {}))

    def test_killed_check_with_empty_output_is_reported_as_oom(self):
        run, calls = self.container(137, '', kills=1)
        b = self.bridge(run)
        rc, out = b.invoke(['check'], 'shell')
        self.assertEqual(rc, 137)
        self.assertTrue(out.startswith('Checker killed by the out-of-memory killer (exit 137, oom_kill 1'), out)
        self.assertNotIn('No new diagnostics', out)
        self.assertEqual(len(b.infra), 1)
        row = json.loads(b.log.read_text().splitlines()[-1])
        self.assertEqual((row['raw_rc'], row['memory']['oom_kill'], row['raw']), (137, 1, ''))
        self.assertIn('out-of-memory', row['crash'])
        # The cgroup was read after the checker, before anything compared its output.
        self.assertEqual(calls[-1][:4], ['docker', 'exec', 'cid', 'sh'])

    def test_killed_baseline_names_the_cause_instead_of_an_empty_mismatch(self):
        run, _ = self.container(137, '', kills=1)
        b = self.bridge(run)
        with self.assertRaisesRegex(RuntimeError, r'^Checker killed by the out-of-memory killer \(exit 137, oom_kill 1'):
            b.invoke(['check'], 'baseline')
        self.assertIn('oom_kill', b.log.read_text())

    def test_matching_baseline_and_new_diagnostics_are_unchanged(self):
        run, _ = self.container(2, 'known\n', kills=0)
        b = self.bridge(run)
        self.assertEqual(b.invoke(['check'], 'baseline')[0], 0)
        self.assertEqual(b.infra, [])
        run, _ = self.container(2, 'known\nsrc/a.ts(1,1): error TS2322: new\n', kills=0)
        b = self.bridge(run)
        self.assertEqual(b.invoke(['check'], 'shell'), (2, 'src/a.ts(1,1): error TS2322: new\n'))
        run, _ = self.container(2, 'other\n', kills=0)
        with self.assertRaisesRegex(RuntimeError, r'^Unexpected baseline \(exit 2\): other'):
            self.bridge(run).invoke(['check'], 'baseline')

    def test_only_new_oom_kills_count(self):
        """The cgroup counter is cumulative: a kill already reported does not fail every later command."""
        run, _ = self.container(137, '', kills=1)
        b = self.bridge(run)
        b.invoke(['check'], 'shell')
        b.run, _ = self.container(2, 'known\n', kills=1)
        self.assertEqual(b.invoke(['check'], 'shell'), (0, 'No new diagnostics. 1 recorded baseline line(s) excluded.\n'))
        self.assertEqual(len(b.infra), 1)

    def test_a_container_killed_outright_is_read_from_its_final_state(self):
        """The OOM killer can choose the container's init process; the cgroup is then gone but the state is not."""
        import types
        def run(args, **kw):
            if args[1] == 'inspect':
                return types.SimpleNamespace(returncode=0, stdout='false true 137\n', stderr='')
            if args[-1].startswith('cat /sys/fs/cgroup'):
                return types.SimpleNamespace(returncode=1, stdout='', stderr='container is not running')
            return types.SimpleNamespace(returncode=137, stdout='', stderr='')
        b = self.bridge(run)
        rc, out = b.invoke(['check'], 'shell')
        self.assertEqual(rc, 137)
        self.assertIn('out-of-memory killer (exit 137, oom_kill 1, container exited with 137, OOMKilled True)', out)
        rc, out = b.invoke(['check'], 'shell')  # the same death is not counted as a second OOM kill
        self.assertIn('Development container is not running (exit 137', out)
        self.assertNotIn('oom_kill', out)
        self.assertEqual(len(b.infra), 2)

    def test_a_stopped_container_fails_even_when_docker_exec_returns_1(self):
        """Review finding: exec reports Docker's generic 1 for a stopped, non-OOM container; that is still no diagnostic."""
        import types
        def run(args, **kw):
            if args[1] == 'inspect':
                return types.SimpleNamespace(returncode=0, stdout='false false 143\n', stderr='')
            if args[-1].startswith('cat /sys/fs/cgroup'):
                return types.SimpleNamespace(returncode=1, stdout='', stderr='container is not running')
            return types.SimpleNamespace(returncode=1, stdout='Error response from daemon: container is not running\n', stderr='')
        b = self.bridge(run)
        rc, out = b.invoke(['check'], 'shell')
        self.assertEqual(rc, 1)
        self.assertIn('Development container is not running (exit 1, container exited with 143, OOMKilled False)', out)
        self.assertEqual(len(b.infra), 1)
        row = json.loads(b.log.read_text().splitlines()[-1])
        self.assertEqual(row['memory']['container_exit'], 143)
        with self.assertRaisesRegex(RuntimeError, '^Development container is not running'):
            b.invoke(['check'], 'baseline')

    def test_a_sync_into_an_oom_killed_container_keeps_the_evidence(self):
        """Review finding (R2): the container can die before the checker starts, when edited files are synced."""
        import types
        def run(args, **kw):
            if args[1] == 'inspect':
                return types.SimpleNamespace(returncode=0, stdout='false true 137\n', stderr='')
            return types.SimpleNamespace(returncode=1, stdout='', stderr='container is not running')
        b = self.bridge(run)
        def dead_sync():
            raise RuntimeError('docker exec tar: container is not running')
        b.sync = dead_sync
        with self.assertRaisesRegex(RuntimeError, r'^Checker killed by the out-of-memory killer \(exit 1, oom_kill 1, container exited with 137, OOMKilled True\)'):
            b.invoke(['check'], 'shell')
        row = json.loads(b.log.read_text().splitlines()[-1])
        self.assertEqual((row['memory']['container_oom_killed'], row['memory']['container_exit'], row['raw_rc']), (1, 137, 1))
        self.assertIn('container is not running', row['raw'])
        self.assertEqual(len(b.infra), 1)

    def test_a_kill_under_a_passing_test_command_is_still_a_failure(self):
        run, _ = self.container(0, 'Tests: 2 passed, 2 total\n', kills=1)
        b = self.bridge(run)
        rc, out = b.invoke(['test', 'test/components/structures/RoomSearchView-test.tsx'], 'shell')
        self.assertEqual(rc, 1)
        self.assertIn('out-of-memory killer (exit 0, oom_kill 1', out)


class HookCompilerStandInTests(unittest.TestCase):
    """mt#7018: the stand-in compiler is planted where the typecheck hooks look, and takes what they send."""
    HOOKS = Path(__file__).resolve().parents[2]/'.minsky/hooks'

    def checkout(self):
        """A checkout prepared by Bridge.active() for a hook_typecheck task, with a fake container."""
        import subprocess, types
        from agent.development import Bridge
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        d = Path(tmp.name).resolve()/'checkout'
        d.mkdir()
        subprocess.run(['git', 'init', '-q', str(d)], check=True)
        subprocess.run(['git', '-C', str(d), '-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false',
                        'commit', '-q', '--allow-empty', '-m', 'empty'], check=True)
        def container(args, **kw):
            return types.SimpleNamespace(returncode=0, stdout='', stderr='')
        profile = replace(resolve(ELEMENT), baseline='')
        self.assertTrue(profile.hook_typecheck)
        with Bridge('cid', d, d.parent/'session.docker', profile, run=container).active():
            pass
        return d

    def looked_up(self, d):
        """The hooks' own TSGO_EXECUTABLE and resolveTsgoBinary(d), evaluated by Bun, not copied here."""
        import subprocess
        script = ('const t = await import(process.argv[1]);'
                  'process.stdout.write(JSON.stringify([t.TSGO_EXECUTABLE, t.resolveTsgoBinary(process.argv[2])]))')
        p = subprocess.run(['bun', '-e', script, str(self.HOOKS/'types.ts'), str(d)], capture_output=True,
                           text=True, timeout=60)
        self.assertEqual(p.returncode, 0, p.stderr)
        return json.loads(p.stdout)

    def test_the_planted_path_is_the_hooks_own_value(self):
        # Needs Bun and the hook sources only, no suite or profile, so it runs in a fresh checkout.
        import subprocess
        from agent.development import hook_compiler
        script = 'process.stdout.write((await import(process.argv[1])).TSGO_EXECUTABLE)'
        p = subprocess.run(['bun', '-e', script, str(self.HOOKS/'types.ts')], capture_output=True, text=True, timeout=60)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(str(hook_compiler()), p.stdout)

    def test_the_stand_in_is_planted_where_the_hooks_look(self):
        d = self.checkout()
        relative, resolved = self.looked_up(d)
        self.assertTrue((d/relative).is_file(), f'the hooks look for their compiler at <checkout>/{relative}; no stand-in there')
        self.assertEqual(resolved, str(d/relative))
        self.assertEqual((d/relative).read_bytes(), Path(__file__).with_name('dev').read_bytes())

    def served(self, d, command, env):
        """Run COMMAND in D while a fake queue answers; return (exit, the requests it received, output)."""
        import os, subprocess, time
        requests = []
        with subprocess.Popen(command, cwd=d, env=dict(os.environ, **env), text=True,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE) as p:
            deadline = time.monotonic()+60
            while p.poll() is None:
                if time.monotonic() > deadline:
                    p.kill()
                    self.fail('no exit within 60 s')
                for request in (d/'.bench').glob('*.req'):
                    requests.append(json.loads(request.read_text()))
                    request.unlink()
                    reply = request.with_suffix('.tmp')
                    reply.write_text(json.dumps([0, '']))
                    reply.rename(request.with_suffix('.reply'))
                time.sleep(.02)
            out, err = p.communicate()
        return p.returncode, requests, out+err

    def test_the_stand_in_forwards_the_command_the_hooks_send(self):
        # checkRootWithProof is what both typecheck hooks call, so the arguments are the hooks' own: with
        # CI unset and with CI set. A limit of 0 places means this never waits on other work on the machine.
        script = ('const m = await import(process.argv[1]);'
                  'const [root, checker, state, ci] = process.argv.slice(2);'
                  'const env = { MINSKY_STATE_DIR: state, ...(ci ? { CI: ci } : {}) };'
                  'const r = m.checkRootWithProof({ root, checker, waitDeadlineMs: 0,'
                  ' deps: { env, places: { dir: state, defaultLimit: 0 } } });'
                  'process.stdout.write(r.kind + " " + r.via + " " + r.output)')
        for ci in ('', 'true'):
            d = self.checkout()
            relative, _ = self.looked_up(d)
            command = ['bun', '-e', script, str(self.HOOKS/'typecheck-proof.ts'), str(d), str(d/relative),
                       str(d.parent/'state'), ci]
            rc, requests, out = self.served(d, command, dict(BENCH_HOOK='typecheck-on-edit.ts'))
            self.assertEqual((rc, requests), (0, [[['typecheck'], 'typecheck-on-edit.ts']]), out)
            self.assertIn('pass check', out)

    def test_the_stand_in_refuses_any_other_command(self):
        d = self.checkout()
        relative, _ = self.looked_up(d)
        for args in ([], ['--version'], ['--noEmit', '--checkers', '4'], ['--noEmit', '--checkers', '2', '-p', 'x'],
                     ['--checkers', '2', '--noEmit'], ['@typescript/native-preview', '--noEmit'], ['typecheck']):
            rc, requests, out = self.served(d, [str(d/relative), *args], {})
            self.assertEqual((rc, requests), (1, []), f'{args}: {out}')
            self.assertIn('Unsupported offline hook command', out)


class MemoryProfileTests(unittest.TestCase):
    def test_limits_are_per_repository_and_shared_by_both_arms(self):
        from agent.profile import dev_memory_mb, task_dev_memory_mb, task_memory_mb
        self.assertEqual(dev_memory_mb(resolve(ELEMENT)), 5120)
        self.assertEqual(dev_memory_mb(resolve(NODEBB)), 3072)  # unchanged NodeBB behaviour
        self.assertEqual((task_dev_memory_mb(ELEMENT), task_dev_memory_mb(NODEBB)), (5120, 3072))
        self.assertEqual(task_memory_mb(ELEMENT), 4096)
        with self.assertRaisesRegex(Unsupported, 'No development memory limit'):
            task_dev_memory_mb('instance_example__unprofiled-51818218c6ae33de00cbea3a4d30daac8c34142e-vc4e41fd0029957297843cb9dec4a25c7c756f029')
        # The limit is a toolchain fact, not a record field, so existing records and dev reports stay valid.
        from agent.profile import Profile
        self.assertNotIn('memory', ' '.join(Profile.__dataclass_fields__))


class ClientTrialSetup(unittest.TestCase):
    """mt#5445 review: failures while starting the development container are trial records, not crashes."""
    def run_trial(self, develop):
        from agent import client
        d = Path(tempfile.mkdtemp())
        base = d/'log'/'session'
        base.parent.mkdir()
        sessions = []
        with self.assertRaises(Exception) as e:
            client.run_trial(d, base, 'prompt', {}, False, dev_task=ELEMENT, trial='trial-a', develop=develop,
                             session=lambda *a: sessions.append(a) or {})
        return e.exception, json.loads(base.with_suffix('.metrics').read_text()), sessions

    def test_refused_admission_writes_an_infra_error_without_starting_the_model(self):
        from agent.capacity import CapacityError
        seen = []
        def refuse(stack, d, base, task, trial):
            seen.append((task, trial))
            raise CapacityError('Insufficient Docker memory for a 5120 MiB development container after 900s: {}')
        err, row, sessions = self.run_trial(refuse)
        self.assertIsInstance(err, CapacityError)
        self.assertEqual(seen, [(ELEMENT, 'trial-a')])
        self.assertEqual((row['outcome'], sessions), ('infra_error', []))
        self.assertIn('Insufficient Docker memory', row['error'])

    def test_killed_baseline_writes_an_infra_error_without_starting_the_model(self):
        def killed(stack, d, base, task, trial):
            raise RuntimeError('Checker killed by the out-of-memory killer (exit 137, oom_kill 1, peak 3072 MiB of a 3072 MiB limit). '
                               'Infrastructure failure, not a diagnostic. (no output)')
        err, row, sessions = self.run_trial(killed)
        self.assertEqual((row['outcome'], sessions), ('infra_error', []))
        self.assertIn('out-of-memory killer', row['error'])

    def test_trial_label_reaches_the_client(self):
        import types
        from agent import adapter
        env = adapter.child_environment(ELEMENT, base=dict(HARBOR_DEV='1'), trial='trial-a')
        self.assertEqual(env['HARBOR_DEV_TRIAL'], 'trial-a')
        self.assertNotIn('HARBOR_DEV_TRIAL', adapter.child_environment(ELEMENT, base=dict(HARBOR_DEV='1')))
        # Harbor names the compose project after the sanitized session id; the label must match it exactly.
        from harbor.environments.docker.docker import _sanitize_docker_compose_project_name as harbor_name
        sid = 'Instance_Element__1077729a.T1'
        self.assertEqual(adapter.trial_name(types.SimpleNamespace(session_id=sid)), harbor_name(sid))
        self.assertIsNone(adapter.trial_name(types.SimpleNamespace()))
