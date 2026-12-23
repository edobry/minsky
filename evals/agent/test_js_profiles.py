"""JavaScript and TypeScript HARD-51 profiles (mt#5468). Synthetic fixtures only: no suite, image or Docker."""
import subprocess as sp, tempfile, unittest
from dataclasses import replace
from pathlib import Path
from agent import js_profiles as js, profile as P, hard51 as H
from agent.development import command, executed_tests, prompt
from agent import task_preflight as tp

WC = 'instance_protonmail__webclients-0123456789abcdef0123456789abcdef01234567'
TUTA = 'instance_tutao__tutanota-0123456789abcdef0123456789abcdef01234567-v0123456789abcdef0123456789abcdef01234567'

def diff(path, new=False):
    head = f'diff --git a/{path} b/{path}\n' + ('new file mode 100644\n--- /dev/null\n' if new else f'--- a/{path}\n') + f'+++ b/{path}\n'
    return head + '@@ -0,0 +1 @@\n+x\n'

def task_dir(root, task, tests, gold, created=()):
    d = Path(root)/task
    (d/'tests').mkdir(parents=True); (d/'solution').mkdir()
    (d/'task.toml').write_text(f'[environment]\ndocker_image = "ghcr.io/example/img:{task}"\nmemory_mb = 4096\n')
    (d/'tests/test_patch.patch').write_text(''.join(diff(p) for p in tests) + ''.join(diff(p, True) for p in created))
    (d/'solution/gold_patch.diff').write_text(''.join(diff(p) for p in gold))
    return d

ESC = '\x1b'
OTEST_PASS = (f'{ESC}[42mSPEC{ESC}[0m O > crypto facade\n   {ESC}[42mTEST{ESC}[0m decrypts\n\n'
              f'{ESC}[1mTEST FINISHED{ESC}[0m\n\n\n{ESC}[42mpassing{ESC}[0m: 812 {ESC}[41mfailing{ESC}[0m: 0 {ESC}[43mskipped{ESC}[0m: 3\n')
OTEST_FAIL = (f'{ESC}[42mpassing{ESC}[0m: 810 {ESC}[41mfailing{ESC}[0m: 2 {ESC}[43mskipped{ESC}[0m: 3\n'
              f'{ESC}[41mFAIL{ESC}[0m O > crypto facade > resolve session key | MailDetailsBlob\nAssertionError: x\n\n'
              f'{ESC}[41mFAIL{ESC}[0m O > MailIndexer | processNewMail\nError: y\n')

class OtestParserTests(unittest.TestCase):
    def test_counts_executed_tests_without_skips(self):
        self.assertEqual(js.executed_tests('otest', OTEST_PASS), 812)
        self.assertEqual(js.executed_tests('otest', OTEST_FAIL), 812)

    def test_no_summary_is_unreadable_not_zero(self):
        crashed = 'build finished!\nTypeError: Cannot read properties of undefined\n'
        self.assertIsNone(js.executed_tests('otest', crashed))
        self.assertIsNone(js.failing_files('otest', crashed))

    def test_zero_executed_is_reported_as_zero(self):
        empty = f'{ESC}[42mpassing{ESC}[0m: 0 {ESC}[41mfailing{ESC}[0m: 0 {ESC}[43mskipped{ESC}[0m: 812\n'
        self.assertEqual(js.executed_tests('otest', empty), 0)

    def test_failing_ids(self):
        self.assertEqual(js.failing_files('otest', OTEST_PASS), [])
        self.assertEqual(js.failing_files('otest', OTEST_FAIL),
                         ['O > MailIndexer | processNewMail', 'O > crypto facade > resolve session key | MailDetailsBlob'])

    def test_last_report_wins(self):
        self.assertEqual(js.otest_counts(OTEST_FAIL + OTEST_PASS)['failing'], 0)

    def test_unknown_runner_raises(self):
        with self.assertRaises(ValueError): js.executed_tests('karma', OTEST_PASS)

class ResolveTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.root = Path(self.tmp.name)

    def tearDown(self): self.tmp.cleanup()

    def test_webclients_colocated_jest_file_is_public_and_karma_spec_is_not(self):
        task_dir(self.root, WC, ['packages/components/containers/x/Modal.test.tsx', 'packages/shared/test/keys/a.spec.ts'],
                 ['packages/components/containers/x/Modal.tsx', 'packages/shared/lib/keys/a.ts'])
        p = P.resolve(WC, suite=self.root)
        self.assertEqual(p.public_tests, ['packages/components/containers/x/Modal.test.tsx'])
        self.assertEqual(p.runner, 'jest')
        self.assertEqual(p.mounts, P.BUN_MOUNTS)

    def test_webclients_only_new_tests_has_no_public_test(self):
        task_dir(self.root, WC, [], ['packages/components/a.tsx', 'packages/components/b.tsx'],
                 created=['packages/components/a.test.tsx'])
        with self.assertRaisesRegex(P.Unsupported, 'No public test'): P.resolve(WC, suite=self.root)

    def test_webclients_edit_outside_editable_roots(self):
        task_dir(self.root, WC, ['packages/components/a.test.tsx'], ['applications/storybook/src/a.mdx', 'packages/components/a.tsx'])
        with self.assertRaisesRegex(P.Unsupported, 'outside the editable roots'): P.resolve(WC, suite=self.root)

    def test_webclients_shared_tests_are_synced_but_shared_test_dir_is_not_editable(self):
        tool = P.TOOLCHAINS['webclients']
        self.assertIn('packages/shared', tool['roots'])
        self.assertNotIn('packages/shared', tool['editable'])
        self.assertIn('packages/shared/lib', tool['editable'])

    def test_tutanota_runner_package_is_synced_and_doc_is_an_asset(self):
        task_dir(self.root, TUTA, ['test/tests/api/CryptoFacadeTest.ts', 'packages/otest/lib/otest.ts'],
                 ['src/api/a.ts', 'src/mail/b.ts', 'doc/HACKING.md'])
        p = P.resolve(TUTA, suite=self.root)
        self.assertEqual(p.public_tests, ['test/tests/api/CryptoFacadeTest.ts'])
        self.assertEqual(p.assets, ['doc'])
        self.assertEqual(P.synced(p), ['src', 'test', 'packages/otest', 'doc'])

    def test_tutanota_offline_inputs_are_mounted_read_only_and_ignored(self):
        task_dir(self.root, TUTA, ['test/tests/ATest.ts'], ['src/a.ts', 'src/b.ts'])
        p = P.resolve(TUTA, suite=self.root)
        self.assertEqual(p.mounts, P.BUN_MOUNTS + js.TUTANOTA_MOUNTS)
        self.assertEqual(p.env['ESBUILD_BINARY_PATH'], '/opt/esbuild')
        ignored = (Path(__file__).resolve().parents[1]/'.gitignore').read_text().split()
        for src, _ in js.TUTANOTA_MOUNTS:
            self.assertTrue(src.startswith('pilot/dev/'))
            self.assertTrue(src in ignored or src+'/' in ignored, src)

    def test_tutanota_test_runs_only_requested_suites(self):
        self.assertIn('Not a suite in test/tests/Suite.ts', js.TUTANOTA_TEST)
        self.assertIn('entryPoints: ["tests/testInNode.ts"]', js.TUTANOTA_TEST)
        self.assertNotIn('runTestBuild', js.TUTANOTA_TEST)   # TestBuilder's full build compiles natives online

    def test_tutanota_test_outside_roots(self):
        task_dir(self.root, TUTA, ['test/tests/ATest.ts', 'packages/tutanota-utils/test/UtilsTest.ts'], ['src/a.ts', 'src/b.ts'])
        with self.assertRaisesRegex(P.Unsupported, 'outside the synced roots'): P.resolve(TUTA, suite=self.root)

    def test_inventory_codes(self):
        d = task_dir(self.root, WC, ['packages/components/a/useLink.test.ts'], ['packages/components/a/useLink.ts'])
        st = H.static(d, WC)
        self.assertEqual((st['codes'], st['production_files'], st['public_tests']), ([], 1, 1))
        d = task_dir(self.root, WC.replace('0123', '4567'), ['applications/drive/src/a.test.ts'], ['applications/drive/src/a.ts'])
        self.assertIn('test-outside-roots', H.static(d, d.name)['codes'])

    def test_memory_limits_cover_every_profile(self):
        for repo in P.TOOLCHAINS: self.assertIn(repo, P.DEV_MEMORY_MB)

    def test_before_toolchains_exclude_the_new_repositories(self):
        with H.before_toolchains():
            self.assertNotIn('webclients', P.TOOLCHAINS); self.assertNotIn('tutanota', P.TOOLCHAINS)
        self.assertIn('webclients', P.TOOLCHAINS); self.assertIn('tutanota', P.TOOLCHAINS)

class CommandTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); root = Path(self.tmp.name)
        task_dir(root, WC, ['packages/components/containers/x/Modal.test.tsx'], ['packages/components/containers/x/Modal.tsx'])
        task_dir(root, TUTA, ['test/tests/api/CryptoFacadeTest.ts'], ['src/api/a.ts', 'src/b.ts'])
        self.wc, self.tuta = P.resolve(WC, suite=root), P.resolve(TUTA, suite=root)

    def tearDown(self): self.tmp.cleanup()

    def test_colocated_test_runs(self):
        f = 'packages/components/containers/x/Modal.test.tsx'
        self.assertEqual(command(self.wc, ['test', f]), [*self.wc.test, f])
        for outside in ['applications/mail/src/app/a.test.tsx', 'applications/drive/src/a.test.ts']:
            with self.assertRaises(ValueError, msg=outside): command(self.wc, ['test', outside])

    def test_rejects_non_tests_unsafe_and_karma_paths(self):
        for bad in ['packages/components/containers/x/Modal.tsx', 'packages/shared/test/keys/a.spec.ts',
                    'packages/components/../../etc/a.test.tsx', 'packages/components/a b.test.tsx',
                    'applications/storybook/src/a.test.tsx', '/app/packages/components/a.test.tsx']:
            with self.assertRaises(ValueError, msg=bad): command(self.wc, ['test', bad])

    def test_colocated_pattern_only_widens_test(self):
        self.assertEqual(command(self.wc, ['lint', 'packages/components/a.tsx'])[-1], 'packages/components/a.tsx')
        with self.assertRaises(ValueError): command(self.wc, ['lint', 'packages/shared/test/a.ts'])
        with self.assertRaises(ValueError): command(self.wc, ['dep', 'packages/components/a.test.tsx'])

    def test_tutanota_paths(self):
        self.assertEqual(command(self.tuta, ['test', 'test/tests/api/CryptoFacadeTest.ts'])[:2], ['sh', '-c'])
        with self.assertRaises(ValueError): command(self.tuta, ['test', 'src/api/a.ts'])
        with self.assertRaises(ValueError): command(self.tuta, ['test', 'test/TestBuilder.js'])
        with self.assertRaises(ValueError): command(self.tuta, ['test', 'packages/otest/lib/otest.ts'])
        self.assertEqual(command(self.tuta, ['check']), self.tuta.check)

    def test_executed_tests_dispatch(self):
        self.assertEqual(executed_tests(self.tuta, OTEST_PASS), 812)
        self.assertEqual(executed_tests(self.wc, 'Tests:       3 passed, 3 total\n'), 3)
        self.assertIsNone(executed_tests(self.tuta, 'no summary'))
        self.assertEqual(tp.failing_files(self.tuta, OTEST_FAIL)[0], 'O > MailIndexer | processNewMail')

    def test_prompt_names_typescript_check(self):
        self.assertIn('project TypeScript', prompt(replace(self.tuta, baseline='')))

class WebclientsWrapperTests(unittest.TestCase):
    """The Jest wrapper's argument checks run before it touches /app, so they run here under sh."""
    def run_wrapper(self, *files):
        return sp.run(['sh', '-c', js.WEBCLIENTS_TEST, 'jest', *files], capture_output=True, text=True, timeout=20)

    def test_other_workspaces_rejected(self):
        p = self.run_wrapper('packages/components/a.test.tsx', 'applications/mail/src/b.test.tsx')
        self.assertEqual(p.returncode, 2); self.assertIn('No Jest workspace', p.stderr)

    def test_unknown_workspace_rejected(self):
        p = self.run_wrapper('packages/shared/test/a.spec.ts')
        self.assertEqual(p.returncode, 2); self.assertIn('No Jest workspace', p.stderr)

    def test_no_file_rejected(self):
        self.assertEqual(self.run_wrapper().returncode, 2)

if __name__ == '__main__':
    unittest.main()
