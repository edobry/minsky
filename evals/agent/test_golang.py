"""mt#5466: Go development profiles (flipt, navidrome, vuls, teleport).

The parser and command tests use real `go test -v` and `gofmt` output: when a Go toolchain is on PATH they run
it on a throwaway module, offline (GOPROXY=off) and with no Docker. The output captured below is the same
toolchain's output and keeps the parser tests running on hosts without Go.
"""
import io, os, shutil, subprocess as sp, tarfile, tempfile, unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock
from agent import golang, profile as profiles, development, task_preflight as tp
from agent.adapter import make_patch, prepare

HEX = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
FLIPT = f'instance_flipt-io__flipt-{HEX}'
NAVIDROME = f'instance_navidrome__navidrome-{HEX}'

# go1.27 `go test -v -count=1 ./internal/good ./internal/bad ./internal/broken` on the fixture module below.
MIXED = """=== RUN   TestAdd
=== RUN   TestAdd/one
=== RUN   TestAdd/two
--- PASS: TestAdd (0.00s)
    --- PASS: TestAdd/one (0.00s)
    --- PASS: TestAdd/two (0.00s)
=== RUN   TestSkip
    good_test.go:8: later
--- SKIP: TestSkip (0.00s)
PASS
ok  \texample.com/fix/internal/good\t0.091s
# example.com/fix/internal/broken [example.com/fix/internal/broken.test]
internal/broken/broken_test.go:3:31: undefined: G
=== RUN   TestSub
    bad_test.go:3: wrong
--- FAIL: TestSub (0.00s)
=== RUN   TestOK
--- PASS: TestOK (0.00s)
FAIL
FAIL\texample.com/fix/internal/bad\t0.091s
FAIL\texample.com/fix/internal/broken [build failed]
FAIL
"""
BUILD_FAILED = """# example.com/fix/internal/broken [example.com/fix/internal/broken.test]
internal/broken/broken_test.go:3:31: undefined: G
FAIL\texample.com/fix/internal/broken [build failed]
FAIL
"""
NO_TESTS = '?   \texample.com/fix/internal/empty\t[no test files]\n'

FILES = {
    'go.mod': 'module example.com/fix\n\ngo 1.21\n',
    'internal/good/good.go': 'package good\n\nfunc Add(a, b int) int { return a + b }\n',
    'internal/good/good_test.go': ('package good\n\nimport "testing"\n\nfunc TestAdd(t *testing.T) {\n'
                                   '\tfor _, c := range []struct{ n string; a, b, w int }{{"one", 1, 1, 2}, {"two", 2, 2, 4}} {\n'
                                   '\t\tt.Run(c.n, func(t *testing.T) { if Add(c.a, c.b) != c.w { t.Fatal("x") } })\n\t}\n}\n\n'
                                   'func TestSkip(t *testing.T) { t.Skip("later") }\n'),
    'internal/bad/bad.go': 'package bad\n\nfunc Sub(a, b int) int { return a + b }\n',
    'internal/bad/bad_test.go': ('package bad\n\nimport "testing"\n\nfunc TestSub(t *testing.T) { if Sub(3, 1) != 2 { t.Fatal("wrong") } }\n'
                                 'func TestOK(t *testing.T) {}\n'),
    'internal/broken/broken.go': 'package broken\n\nfunc F() int { return 1 }\n',
    'internal/broken/broken_test.go': 'package broken\n\nimport "testing"\n\nfunc TestF(t *testing.T) { if G() != 1 { t.Fatal() } }\n',
    'internal/empty/empty.go': 'package empty\n',
}
PUBLIC = ['internal/bad/bad_test.go', 'internal/broken/broken_test.go', 'internal/good/good_test.go']


def diff(*paths, new=()):
    out = ''
    for p in paths: out += f'diff --git a/{p} b/{p}\n--- a/{p}\n+++ b/{p}\n@@ -1 +1 @@\n-a\n+b\n'
    for p in new: out += f'diff --git a/{p} b/{p}\nnew file mode 100644\n--- /dev/null\n+++ b/{p}\n@@ -0,0 +1 @@\n+b\n'
    return out


def resolve(task, gold, tests):
    with tempfile.TemporaryDirectory() as tmp:
        d = Path(tmp)/task
        (d/'solution').mkdir(parents=True); (d/'tests').mkdir()
        (d/'task.toml').write_text(f'[environment]\ndocker_image = "ghcr.io/x/y:{task}"\nmemory_mb = 4096\n')
        (d/'solution/gold_patch.diff').write_text(gold)
        (d/'tests/test_patch.patch').write_text(tests)
        return profiles.resolve(task, suite=tmp)


class ParserTests(unittest.TestCase):
    """Executed tests are counted as the verifier's parser counts them; build failures execute nothing."""
    def test_counts_every_result_line_including_subtests(self):
        self.assertEqual(golang.executed(MIXED), 6)
        self.assertEqual([m.group(1) for m in golang.RESULT.finditer(MIXED)], ['PASS', 'PASS', 'PASS', 'SKIP', 'FAIL', 'PASS'])

    def test_a_build_failure_or_an_empty_package_executes_nothing(self):
        self.assertEqual(golang.executed(BUILD_FAILED), 0)
        self.assertEqual(golang.executed(NO_TESTS), 0)

    def test_output_without_a_package_summary_is_unreadable(self):
        self.assertIsNone(golang.executed('panic: runtime error\n'))
        self.assertIsNone(golang.failing(PUBLIC, 'sh: go: not found\n'))

    def test_failing_packages_map_to_their_public_test_files(self):
        self.assertEqual(golang.failing(PUBLIC, MIXED), ['internal/bad/bad_test.go', 'internal/broken/broken_test.go'])
        self.assertEqual(golang.failing(PUBLIC, NO_TESTS), [])
        # A failing package holding no public test is reported by import path rather than dropped.
        self.assertEqual(golang.failing(['internal/good/good_test.go'], BUILD_FAILED), ['example.com/fix/internal/broken'])

    def test_the_more_specific_directory_wins(self):
        out = 'FAIL\tgo.example/x/internal/config\t0.1s\n'
        self.assertEqual(golang.failing(['config/a_test.go', 'internal/config/b_test.go'], out), ['internal/config/b_test.go'])

    def test_preflight_rejects_zero_executed_tests_and_unreadable_failures(self):
        prof = SimpleNamespace(test=['go-test'], runner='gotest', public_tests=PUBLIC)
        for out in (BUILD_FAILED, NO_TESTS):
            with self.subTest(out[:20]), mock.patch.object(tp, 'run', return_value=(1, out)):
                with self.assertRaisesRegex(tp.Failed, 'Empty or unreadable test run'): tp.run_tests('cid', prof, PUBLIC, 'x')
        with mock.patch.object(tp, 'run', return_value=(1, MIXED)):
            r = tp.run_tests('cid', prof, PUBLIC, 'x')
        self.assertEqual(r, dict(exit=1, executed=6, failing_files=['internal/bad/bad_test.go', 'internal/broken/broken_test.go']))


@unittest.skipUnless(shutil.which('go') and shutil.which('gofmt'), 'needs a Go toolchain on PATH')
class RealToolchainTests(unittest.TestCase):
    """The commands the profiles run, executed by a real Go toolchain on a fixture module, offline."""
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.d = Path(self.tmp.name)
        for p, text in FILES.items():
            (self.d/p).parent.mkdir(parents=True, exist_ok=True); (self.d/p).write_text(text)
        cache = self.d/'.cache'
        self.env = {**os.environ, **golang.ENV, 'GOCACHE': str(cache/'build'), 'GOMODCACHE': str(cache/'mod'), 'GOPATH': str(cache/'path')}

    def tearDown(self):
        sp.run(['chmod', '-R', 'u+w', self.tmp.name]); self.tmp.cleanup()

    def run_(self, argv):
        p = sp.run(argv, cwd=self.d, env=self.env, stdout=sp.PIPE, stderr=sp.STDOUT, text=True, timeout=300)
        return p.returncode, p.stdout

    def test_go_test_runs_each_files_package_once(self):
        rc, out = self.run_([*golang.test_command(), *PUBLIC, 'internal/good/good_test.go'])
        self.assertEqual(rc, 1)
        self.assertEqual(golang.executed(out), 6)
        self.assertEqual(out.count('ok  \texample.com/fix/internal/good'), 1)
        self.assertEqual(golang.failing(PUBLIC, out), ['internal/bad/bad_test.go', 'internal/broken/broken_test.go'])
        rc, out = self.run_([*golang.test_command(), 'internal/good/good_test.go'])
        self.assertEqual((rc, golang.executed(out), golang.failing(PUBLIC, out)), (0, 4, []))

    def test_tags_reach_the_compiler(self):
        (self.d/'internal/good/tagged_test.go').write_text('//go:build netgo\n\npackage good\n\nimport "testing"\n\nfunc TestTagged(t *testing.T) {}\n')
        self.assertEqual(golang.executed(self.run_([*golang.test_command(), 'internal/good/good_test.go'])[1]), 4)
        self.assertEqual(golang.executed(self.run_([*golang.test_command(['netgo']), 'internal/good/good_test.go'])[1]), 5)

    def test_vet_type_checks_the_package_of_a_source_file(self):
        self.assertEqual(self.run_([*golang.vet_command(), 'internal/good/good.go'])[0], 0)
        (self.d/'internal/good/good.go').write_text('package good\n\nfunc Add(a, b int) int { return a + c }\n')
        rc, out = self.run_([*golang.vet_command(), 'internal/good/good.go'])
        self.assertNotEqual(rc, 0); self.assertIn('undefined: c', out)

    def test_syntax_error_surfaces_and_recovers(self):
        """The preflight's negative control on a real gofmt: baseline, injected error, removal."""
        check = golang.syntax_check(['internal'])
        rc, base = self.run_(check)
        self.assertEqual((rc, base), (0, ''))
        path, content, marker = golang.control('internal')
        (self.d/path).write_text(content)
        rc, out = self.run_(check)
        nrc, new = development.delta(rc, out, base)
        self.assertEqual(rc, 2); self.assertTrue(nrc)
        self.assertIn(marker, new); self.assertIn(Path(path).name, new)
        (self.d/path).unlink()
        self.assertEqual(self.run_(check), (0, base))

    def test_unformatted_valid_code_is_not_a_diagnostic(self):
        (self.d/'internal/good/good.go').write_text('package good\nfunc Add(a,b int) int {return a+b}\n')
        self.assertEqual(self.run_(golang.syntax_check(['internal'])), (0, ''))

    def test_offline_module_lookup_fails_instead_of_fetching(self):
        (self.d/'internal/good/dep.go').write_text('package good\n\nimport _ "example.org/not/cached"\n')
        rc, out = self.run_([*golang.test_command(), 'internal/good/good_test.go'])
        self.assertNotEqual(rc, 0)
        self.assertEqual(golang.executed(out), 0)


class ProfileTests(unittest.TestCase):
    def flipt(self, gold=None, tests=None):
        return resolve(FLIPT, gold or diff('internal/config/config.go', 'go.mod', 'go.sum', 'config/flipt.schema.cue'),
                       tests or diff('internal/config/config_test.go', 'build/testing/integration/api/api.go',
                                     'internal/config/testdata/marshal/default.yml', new=['internal/metrics/metrics_test.go']))

    def test_public_tests_are_existing_go_test_files_only(self):
        p = self.flipt()
        self.assertEqual(p.public_tests, ['internal/config/config_test.go'])
        self.assertEqual(p.hidden_tests, ['internal/metrics/metrics_test.go'])
        self.assertEqual((p.language, p.runner), ('go', 'gotest'))

    def test_module_files_are_exact_roots(self):
        p = self.flipt()
        self.assertTrue(profiles.under('go.mod', p.editable))
        for path in ('go.mod.bak', 'go.modx/a.go', 'vendor/go.mod', 'go.sum/x'):
            with self.subTest(path): self.assertFalse(profiles.under(path, p.roots))
        with self.assertRaisesRegex(ValueError, 'Not a known repository-root file'):
            golang.toolchain(['a'], ['Makefile'], control_dir='a')

    def test_rejections_carry_reasons(self):
        cases = [
            (dict(gold=diff('internal/a.go', 'ui/src/app.tsx')), 'outside the editable roots'),
            (dict(gold=diff('internal/a.go', 'internal/cue/fixtures/valid.yaml')), 'a submission cannot carry'),
            (dict(gold=diff('internal/a.go', 'internal/a_test.go')), 'a submission cannot carry'),
            (dict(tests=diff('docs/a_test.go')), 'outside the synced roots'),
            (dict(tests=diff('internal/testdata/x.yml', new=['internal/a_test.go'])), 'No public test file'),
        ]
        for kw, reason in cases:
            with self.subTest(reason), self.assertRaisesRegex(profiles.Unsupported, reason): self.flipt(**kw)

    def test_fixtures_under_testdata_are_production_edits(self):
        self.assertEqual(self.flipt(gold=diff('internal/config/config.go', 'internal/config/testdata/tracing/otlp.yml')).public_tests,
                         ['internal/config/config_test.go'])

    def test_navidrome_helpers_are_synced_but_not_editable(self):
        p = resolve(NAVIDROME, diff('core/artwork/artwork.go', 'resources/i18n/pt.json', 'ui/src/user/UserEdit.js'),
                    diff('core/artwork/artwork_test.go', 'tests/mock_mediafile_repo.go'))
        self.assertIn('-tags netgo', p.test[2])
        self.assertIn('tests', p.roots); self.assertNotIn('tests', p.editable)
        with self.assertRaisesRegex(profiles.Unsupported, 'outside the editable roots'):
            resolve(NAVIDROME, diff('core/a.go', 'resources/images/a.png'), diff('core/a_test.go'))

    def test_every_go_profile_is_complete_and_narrow(self):
        for repo, tool in golang.TOOLCHAINS.items():
            with self.subTest(repo):
                self.assertEqual(profiles.TOOLCHAINS[repo], tool)
                self.assertIn(repo, profiles.DEV_MEMORY_MB)
                self.assertIs(profiles.PUBLIC_TEST[repo], golang.TEST_FILE)
                self.assertTrue(set(tool['editable']) <= set(tool['roots']))
                self.assertFalse(set(tool['assets']) & set(tool['roots']))
                self.assertTrue(profiles.under(tool['control'][0], tool['roots']))
                self.assertEqual(tool['env']['GOPROXY'], 'off')
                for r in tool['roots'] + tool['assets']:
                    self.assertNotIn('..', r); self.assertFalse(r.startswith('/')); self.assertNotIn('*', r)


class CommandTests(unittest.TestCase):
    def setUp(self):
        self.p = resolve(NAVIDROME, diff('core/artwork/artwork.go'), diff('core/artwork/artwork_test.go'))

    def test_test_and_lint_take_go_files_in_the_right_roots(self):
        self.assertEqual(development.command(self.p, ['test', 'core/artwork/artwork_test.go'])[-1], 'core/artwork/artwork_test.go')
        self.assertEqual(development.command(self.p, ['test', 'tests/helpers_test.go'])[-1], 'tests/helpers_test.go')
        self.assertEqual(development.command(self.p, ['lint', 'core/artwork/artwork.go'])[-2:], ['govet', 'core/artwork/artwork.go'])
        self.assertEqual(development.command(self.p, ['check']), self.p.check)

    def test_unsafe_or_out_of_profile_paths_are_refused(self):
        bad = [['test', '../x_test.go'], ['test', 'core/../../x_test.go'], ['test', '/etc/x_test.go'],
               ['test', 'core/artwork/artwork.go'], ['test', 'docs/a_test.go'], ['test', 'core/a_test.go;id'],
               ['test', 'core/$(id)_test.go'], ['test', 'core/a b_test.go'], ['test', '-exec=sh'],
               ['lint', 'core/artwork/artwork_test.go'], ['lint', 'tests/mock.go'], ['lint', 'resources/i18n/pt.json'],
               ['lint', 'go.mod'], ['dep', 'go.mod'], ['shell', 'core/a.go'], ['test'], ['lint']]
        for args in bad:
            with self.subTest(args), self.assertRaises(ValueError): development.command(self.p, args)

    def test_prompt_explains_package_level_tests(self):
        p = development.prompt(SimpleNamespace(**{**self.p.__dict__, 'baseline': ''}))
        self.assertIn('a Go syntax check over the Go sources', p)
        self.assertNotIn('artwork_test.go', p)   # mt#5470: grading-derived test names stay private
        self.assertIn('runs the whole package', p)
        self.assertNotIn('node_modules', p)


def git(d, *args):
    return sp.run(['git', '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', *args],
                  cwd=d, check=True, capture_output=True, text=True).stdout


class SyncAndSubmissionTests(unittest.TestCase):
    """go.mod and go.sum reach both the development container and the graded patch; tests and other root files do not."""
    def repo(self, tmp):
        d = Path(tmp).resolve()/'w'
        for p in ('go.mod', 'go.sum', 'go.mod.bak', 'Makefile', 'internal/a.go', 'internal/a_test.go', 'internal/testdata/x.yml', 'ui/x.ts'):
            (d/p).parent.mkdir(parents=True, exist_ok=True); (d/p).write_text('x\n')
        return d

    def test_bridge_syncs_module_files_by_exact_path(self):
        tool = golang.TOOLCHAINS['flipt']
        with tempfile.TemporaryDirectory() as tmp:
            d = self.repo(tmp)
            git(d, 'init', '-q'); git(d, 'add', '-A'); git(d, 'commit', '-qm', 'base')
            for p in ('go.mod', 'go.sum', 'go.mod.bak', 'Makefile', 'internal/a.go', 'internal/a_test.go', 'ui/x.ts'):
                (d/p).write_text('changed\n')
            seen, real = [], sp.run
            def run(argv, **kw):
                if argv[0] == 'git': return real(argv, **kw)
                if kw.get('input') is not None:
                    with tarfile.open(fileobj=io.BytesIO(kw['input'])) as t: seen.extend(t.getnames())
                return SimpleNamespace(returncode=0)
            b = development.Bridge('cid', d, d/'log', SimpleNamespace(roots=tool['roots'], assets=tool['assets'], task=FLIPT))
            with mock.patch.object(development.sp, 'run', side_effect=run): b.sync()
            self.assertEqual(sorted(seen), ['go.mod', 'go.sum', 'internal/a.go', 'internal/a_test.go'])

    def test_submission_keeps_module_files_and_fixtures_and_drops_go_tests(self):
        tool = golang.TOOLCHAINS['flipt']
        with tempfile.TemporaryDirectory() as tmp:
            d = self.repo(tmp)
            prepare(d)
            for p in ('go.mod', 'go.sum', 'go.mod.bak', 'Makefile', 'internal/a.go', 'internal/a_test.go', 'internal/testdata/x.yml', 'ui/x.ts'):
                (d/p).write_text('changed\n')
            patch = make_patch(d, allowed=[*tool['editable'], *tool['assets']]).decode()
            names = sorted(l.split(' b/')[1] for l in patch.splitlines() if l.startswith('diff --git '))
            self.assertEqual(names, ['go.mod', 'go.sum', 'internal/a.go', 'internal/testdata/x.yml'])


class InventoryTests(unittest.TestCase):
    def test_before_toolchains_hide_the_go_repositories_and_restore_them(self):
        from agent import hard51
        with hard51.before_toolchains():
            self.assertFalse(set(golang.TOOLCHAINS) & set(profiles.TOOLCHAINS))
        self.assertTrue(set(golang.TOOLCHAINS) <= set(profiles.TOOLCHAINS))


if __name__ == '__main__':
    unittest.main()
