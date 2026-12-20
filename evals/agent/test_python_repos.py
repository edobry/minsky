"""mt#5467: Open Library and qutebrowser development profiles, and the pre-mt#5461 baseline the --before inventory uses.

Every fixture here is synthetic: no Docker, no network, no model, and no shared suite checkout.
"""
import subprocess as sp, sys, tempfile, unittest
from pathlib import Path
from agent import hard51, profile as profiles, development
from agent.test_hard51 import HEX, diff, task_dir

OPENLIBRARY = f'instance_internetarchive__openlibrary-{HEX}-v2d9a6c849c60ed19fd0858ce9e40b7cc8e097e59'
QUTEBROWSER = f'instance_qutebrowser__qutebrowser-{HEX}-v2ef375ac784985212b1805e1d0431dc8f1b3c171'


def resolve(task, gold, tests):
    with tempfile.TemporaryDirectory() as tmp:
        task_dir(Path(tmp), task, gold, tests)
        return profiles.resolve(task, suite=tmp)


class OpenLibraryProfileTests(unittest.TestCase):
    def test_colocated_unit_tests_are_public_and_fixtures_are_not(self):
        p = resolve(OPENLIBRARY, diff('openlibrary/catalog/marc/parse.py', 'scripts/solr_updater.py'),
                    diff('openlibrary/catalog/marc/tests/test_parse.py', 'openlibrary/catalog/add_book/tests/conftest.py',
                         'openlibrary/catalog/marc/tests/test_data/bin_expect/x.json',
                         new=['openlibrary/catalog/marc/tests/test_data/bin_input/x.mrc', 'openlibrary/tests/core/test_new.py']))
        self.assertEqual((p.repository, p.language, p.runner), ('openlibrary', 'python', 'pytest'))
        self.assertEqual(p.public_tests, ['openlibrary/catalog/marc/tests/test_parse.py'])
        self.assertEqual(p.hidden_tests, ['openlibrary/catalog/marc/tests/test_data/bin_input/x.mrc', 'openlibrary/tests/core/test_new.py'])
        self.assertEqual(profiles.synced(p), ['openlibrary', 'scripts'])
        self.assertEqual(profiles.dev_memory_mb(p), 3072)

    def test_dev_test_runs_colocated_tests_only(self):
        p = resolve(OPENLIBRARY, diff('openlibrary/core/a.py'), diff('openlibrary/tests/core/test_a.py'))
        cmd = development.command(p, ['test', 'openlibrary/tests/core/test_a.py', 'openlibrary/plugins/x/tests/test_b.py'])
        self.assertEqual(cmd, [*profiles.PYTEST, 'openlibrary/tests/core/test_a.py', 'openlibrary/plugins/x/tests/test_b.py'])
        self.assertEqual(development.command(p, ['lint', 'openlibrary/core/a.py'])[:3], ['python', '-m', 'py_compile'])
        for bad in (['test', 'openlibrary/core/a.py'], ['test', 'openlibrary/tests/conftest.py'],
                    ['test', 'openlibrary/tests/../../etc/tests/test_x.py'],
                    ['test', 'vendor/infogami/tests/test_x.py'], ['test', 'infogami/tests/test_x.py'],
                    ['test', 'openlibrary/tests/test_a.py;rm'], ['lint', 'conf/openlibrary.yml']):
            with self.subTest(bad), self.assertRaises(ValueError): development.command(p, bad)

    def test_other_trees_stay_rejected(self):
        for path in ('conf/openlibrary.yml', 'vendor/infogami/x.py', 'infogami/x.py', 'static/css/a.less', 'requirements.txt'):
            with self.subTest(path), self.assertRaisesRegex(profiles.Unsupported, 'outside the editable roots'):
                resolve(OPENLIBRARY, diff('openlibrary/core/a.py', path), diff('openlibrary/tests/core/test_a.py'))

    def test_only_new_tests_means_no_public_test(self):
        with self.assertRaisesRegex(profiles.Unsupported, 'No public test file'):
            resolve(OPENLIBRARY, diff('openlibrary/core/a.py', 'openlibrary/core/b.py'),
                    diff('openlibrary/tests/core/conftest.py', new=['openlibrary/tests/core/test_new.py']))

    def test_prompt_has_python_commands_only(self):
        p = resolve(OPENLIBRARY, diff('openlibrary/core/a.py'), diff('openlibrary/tests/core/test_a.py'))
        p.baseline = ''
        text = development.prompt(p)
        self.assertIn('./dev test <test file>', text)
        self.assertIn('Your openlibrary, scripts edits sync automatically', text)
        self.assertNotIn('node_modules', text)


class QutebrowserProfileTests(unittest.TestCase):
    def test_unit_tests_resolve_and_help_docs_are_assets(self):
        p = resolve(QUTEBROWSER, diff('qutebrowser/misc/guiprocess.py', 'doc/help/commands.asciidoc'),
                    diff('tests/unit/misc/test_guiprocess.py', 'tests/end2end/features/spawn.feature', 'tests/helpers/stubs.py'))
        self.assertEqual(p.public_tests, ['tests/unit/misc/test_guiprocess.py'])
        self.assertEqual(profiles.synced(p), ['qutebrowser', 'tests', 'doc/help'])
        self.assertEqual(p.env['QT_QPA_PLATFORM'], 'offscreen')
        # xvfb-run supplies the display; pytest-xvfb's own server crashes at exit and fails a passing run.
        self.assertEqual(p.test[:5], ['xvfb-run', '-a', 'python', '-m', 'pytest'])
        self.assertEqual(p.test[-3:], ['-p', 'no:xvfb', '--benchmark-disable'])
        self.assertEqual(development.command(p, ['test', 'tests/unit/misc/test_guiprocess.py'])[:2], ['xvfb-run', '-a'])
        self.assertEqual(development.command(p, ['test', 'tests/unit/misc/test_guiprocess.py'])[-1], 'tests/unit/misc/test_guiprocess.py')
        for bad in (['test', 'qutebrowser/misc/guiprocess.py'], ['lint', 'tests/unit/misc/test_guiprocess.py'],
                    ['lint', 'doc/help/commands.asciidoc'], ['test', 'doc/help/commands.asciidoc']):
            with self.subTest(bad), self.assertRaises(ValueError): development.command(p, bad)

    def test_changelog_and_other_docs_stay_rejected(self):
        for path in ('doc/changelog.asciidoc', 'doc/faq.asciidoc', 'scripts/dev/x.py', 'misc/requirements/x.txt'):
            with self.subTest(path), self.assertRaisesRegex(profiles.Unsupported, 'outside the editable roots'):
                resolve(QUTEBROWSER, diff('qutebrowser/misc/a.py', path), diff('tests/unit/misc/test_a.py'))

    def test_end2end_only_grading_has_no_public_test(self):
        with self.assertRaisesRegex(profiles.Unsupported, 'No public test file'):
            resolve(QUTEBROWSER, diff('qutebrowser/misc/a.py', 'qutebrowser/misc/b.py'), diff('tests/end2end/features/spawn.feature'))


class CompileCheckTests(unittest.TestCase):
    def test_ansible_check_is_unchanged(self):
        self.assertEqual(profiles.TOOLCHAINS['ansible']['check'], ['python', '-c', profiles.PY_COMPILE])
        self.assertIn("pathlib.Path('lib').rglob", profiles.PY_COMPILE)

    def run_check(self, task, gold, tests, files):
        p = resolve(task, gold, tests)
        with tempfile.TemporaryDirectory() as tmp:
            for name, text in files.items():
                (Path(tmp)/name).parent.mkdir(parents=True, exist_ok=True)
                (Path(tmp)/name).write_text(text)
            first = sp.run([sys.executable, *p.check[1:]], cwd=tmp, capture_output=True, text=True)
            path, content, marker = p.control
            (Path(tmp)/path).write_text(content)
            second = sp.run([sys.executable, *p.check[1:]], cwd=tmp, capture_output=True, text=True)
            (Path(tmp)/path).unlink()
            third = sp.run([sys.executable, *p.check[1:]], cwd=tmp, capture_output=True, text=True)
            self.assertFalse(list(Path(tmp).rglob('__pycache__')), 'the check wrote bytecode')
            return p, first, second, third, marker, path

    def test_every_root_is_checked_and_the_control_recovers(self):
        p, first, second, third, marker, path = self.run_check(
            OPENLIBRARY, diff('openlibrary/core/a.py'), diff('openlibrary/tests/core/test_a.py'),
            {'openlibrary/core/a.py': 'x = 1\n', 'scripts/s.py': 'y = 2\n', 'vendor/broken.py': 'def (:\n'})
        self.assertEqual((first.returncode, first.stdout), (0, ''), 'vendored code outside the roots is not checked')
        self.assertEqual(second.returncode, 1)
        self.assertIn(marker, second.stdout); self.assertIn(f'{path}:1:', second.stdout)
        self.assertEqual((third.returncode, third.stdout), (0, ''))

    def test_a_syntax_error_in_the_second_root_is_reported(self):
        p = resolve(OPENLIBRARY, diff('openlibrary/core/a.py'), diff('openlibrary/tests/core/test_a.py'))
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp)/'openlibrary').mkdir(); (Path(tmp)/'openlibrary/a.py').write_text('x = 1\n')
            (Path(tmp)/'scripts').mkdir(); (Path(tmp)/'scripts/s.py').write_text('if True\n')
            r = sp.run([sys.executable, *p.check[1:]], cwd=tmp, capture_output=True, text=True)
            self.assertEqual(r.returncode, 1); self.assertIn('scripts/s.py:1: SyntaxError', r.stdout)

    def test_qutebrowser_checks_its_package_only(self):
        p, first, second, third, marker, path = self.run_check(
            QUTEBROWSER, diff('qutebrowser/misc/a.py'), diff('tests/unit/misc/test_a.py'),
            {'qutebrowser/misc/a.py': 'x = 1\n', 'tests/unit/broken.py': 'def (:\n'})
        self.assertEqual((first.returncode, second.returncode, third.returncode), (0, 1, 0))
        self.assertIn(marker, second.stdout)


class BeforeBaselineTests(unittest.TestCase):
    """--before keeps only the profiles that existed before mt#5461, whatever is added later (mt#5467)."""
    def test_later_profiles_keys_and_patterns_are_dropped_then_restored(self):
        saved = {r: dict(t) for r, t in profiles.TOOLCHAINS.items()}
        profiles.TOOLCHAINS['zz-future'] = dict(profiles.TOOLCHAINS['NodeBB'])
        profiles.TOOLCHAINS['NodeBB']['future_key'] = ['x']
        profiles.PUBLIC_TEST['zz-future'] = profiles.PUBLIC_TEST['qutebrowser']
        try:
            with hard51.before_toolchains():
                self.assertEqual(sorted(profiles.TOOLCHAINS), ['NodeBB', 'element-web'])
                self.assertEqual(profiles.PUBLIC_TEST, {})
                for repo, tool in profiles.TOOLCHAINS.items():
                    self.assertLessEqual(set(tool), set(hard51.BEFORE_KEYS), repo)
                for repo in ('ansible', 'openlibrary', 'qutebrowser', 'zz-future'):
                    with self.subTest(repo), self.assertRaisesRegex(profiles.Unsupported, 'No development toolchain'):
                        resolve(OPENLIBRARY if repo == 'openlibrary' else QUTEBROWSER if repo == 'qutebrowser' else
                                f'instance_x__{repo}-{HEX}-vnan', diff('a/b.py'), diff('a/test_b.py'))
            self.assertIn('zz-future', profiles.TOOLCHAINS); self.assertIn('future_key', profiles.TOOLCHAINS['NodeBB'])
            self.assertIn('assets', profiles.TOOLCHAINS['qutebrowser']); self.assertIn('openlibrary', profiles.PUBLIC_TEST)
        finally:
            profiles.TOOLCHAINS.pop('zz-future', None); profiles.TOOLCHAINS['NodeBB'].pop('future_key', None)
            profiles.PUBLIC_TEST.pop('zz-future', None)
        self.assertEqual({r: dict(t) for r, t in profiles.TOOLCHAINS.items()}, saved)

    def test_pre_mt5461_profiles_are_intact_in_the_baseline(self):
        with hard51.before_toolchains():
            for repo in hard51.BEFORE_REPOS:
                self.assertEqual(set(profiles.TOOLCHAINS[repo]), set(hard51.BEFORE_KEYS), repo)


if __name__ == '__main__':
    unittest.main()
