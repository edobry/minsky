"""mt#5461: HARD-51 inventory, Element Web stylesheet support, and which edits survive sync and replay.

Every fixture here is synthetic: no Docker, no network, no model, and no shared suite checkout.
"""
import contextlib, dataclasses, hashlib, io, json, os, shutil, subprocess as sp, sys, tarfile, tempfile, unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock
from agent import hard51, profile as profiles, development, task_preflight as tp, capacity

HEX = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
ELEMENT = f'instance_element-hq__element-web-{HEX}-vnan'


def diff(*paths, new=()):
    out = []
    for p in paths:
        out.append(f'diff --git a/{p} b/{p}\nindex 1..2 100644\n--- a/{p}\n+++ b/{p}\n@@ -1 +1 @@\n-a\n+b\n')
    for p in new:
        out.append(f'diff --git a/{p} b/{p}\nnew file mode 100644\n--- /dev/null\n+++ b/{p}\n@@ -0,0 +1 @@\n+b\n')
    return ''.join(out)


def task_dir(tasks, task, gold, tests):
    d = tasks/task
    (d/'solution').mkdir(parents=True)
    (d/'tests').mkdir()
    (d/'task.toml').write_text(f'[environment]\ndocker_image = "ghcr.io/x/y:{task}"\nmemory_mb = 4096\n')
    (d/'solution/gold_patch.diff').write_text(gold)
    (d/'tests/test_patch.patch').write_text(tests)
    (d/'instruction.md').write_text('SECRET-INSTRUCTION-TEXT\n')
    return d


def git(d, *args):
    return sp.run(['git', '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', *args],
                  cwd=d, check=True, capture_output=True, text=True).stdout


class ProfileAssetTests(unittest.TestCase):
    def resolve(self, gold, tests=None):
        with tempfile.TemporaryDirectory() as tmp:
            task_dir(Path(tmp), ELEMENT, gold, tests or diff('test/a-test.tsx'))
            return profiles.resolve(ELEMENT, suite=tmp)

    def test_stylesheets_are_accepted_in_a_reference_patch(self):
        p = self.resolve(diff('src/a.ts', 'res/css/views/_A.pcss'))
        self.assertEqual(p.assets, ['res/css'])
        self.assertEqual(profiles.synced(p), ['src', 'test', 'res/css'])

    def test_other_resources_and_root_files_stay_rejected(self):
        for path in ('res/img/a.svg', 'res/themes/a.json', 'resx/css/a.pcss', 'package.json', 'res/css'):
            with self.subTest(path), self.assertRaisesRegex(profiles.Unsupported, 'outside the editable roots'):
                self.resolve(diff('src/a.ts', path))

    def test_grading_tests_may_not_live_in_stylesheet_roots(self):
        with self.assertRaisesRegex(profiles.Unsupported, 'outside the synced roots'):
            self.resolve(diff('src/a.ts'), diff('test/a-test.tsx', 'res/css/a.pcss'))

    def test_stylesheets_are_not_lint_or_test_targets(self):
        p = self.resolve(diff('src/a.ts', 'res/css/_A.pcss'))
        for args in (['lint', 'res/css/_A.pcss'], ['test', 'res/css/_A.pcss']):
            with self.subTest(args), self.assertRaises(ValueError): development.command(p, args)
        self.assertEqual(development.command(p, ['lint', 'src/a.ts'])[-1], 'src/a.ts')

    def test_prompt_names_the_synced_roots(self):
        p = self.resolve(diff('src/a.ts', 'res/css/_A.pcss'))
        p.baseline = ''
        self.assertIn('Your src, test, res/css edits sync automatically', development.prompt(p))
        self.assertIn('Your src, test edits sync automatically', development.prompt(SimpleNamespace(**{**p.__dict__, 'assets': []})))

    def test_assets_are_narrow_and_never_code_or_test_roots(self):
        self.assertEqual({r: t.get('assets') for r, t in profiles.TOOLCHAINS.items() if t.get('assets')},
                         {'element-web': ['res/css'], 'ansible': ['changelogs/fragments'], 'qutebrowser': ['doc/help'],
                          'tutanota': ['doc'], 'navidrome': ['resources/i18n', 'ui/src']})
        # mt#5468: tutanota's doc/ holds six developer documents (Markdown and one SVG) and no code; a fix there edits
        # doc/HACKING.md directly, so no narrower directory exists. Any other top-level asset still fails.
        top_level = {('tutanota', 'doc')}
        for repo, tool in profiles.TOOLCHAINS.items():
            for a in tool.get('assets', []):
                self.assertNotIn(a, tool['roots'], repo)
                self.assertNotIn('..', a); self.assertFalse(a.startswith('/'))
                if (repo, a) in top_level: continue
                self.assertGreaterEqual(a.count('/'), 1, f'{repo}: an asset root is a subdirectory, never a top-level tree')


ANSIBLE = f'instance_ansible__ansible-{HEX}-v0f01c69f1e2528b935359cfe578530722bca2c59'


class AnsibleProfileTests(unittest.TestCase):
    def resolve(self, gold, tests):
        with tempfile.TemporaryDirectory() as tmp:
            task_dir(Path(tmp), ANSIBLE, gold, tests)
            return profiles.resolve(ANSIBLE, suite=tmp)

    def test_library_and_changelog_edits_resolve(self):
        p = self.resolve(diff('lib/ansible/a.py', 'changelogs/fragments/x.yml'), diff('test/units/test_a.py', new=['test/units/test_b.py']))
        self.assertEqual((p.language, p.runner, p.public_tests, p.hidden_tests),
                         ('python', 'pytest', ['test/units/test_a.py'], ['test/units/test_b.py']))
        self.assertEqual(profiles.synced(p), ['lib', 'test', 'changelogs/fragments'])
        self.assertEqual(development.command(p, ['test', 'test/units/test_a.py'])[-1], 'test/units/test_a.py')
        self.assertEqual(development.command(p, ['lint', 'lib/ansible/a.py'])[:3], ['python', '-m', 'py_compile'])
        for bad in (['test', 'lib/ansible/a.py'], ['lint', 'test/units/test_a.py'], ['lint', 'changelogs/fragments/x.yml'],
                    ['dep', 'node_modules/x/package.json'][:1] + ['lib/../../etc/passwd'], ['test', 'test/../lib/a.py']):
            with self.subTest(bad), self.assertRaises(ValueError): development.command(p, bad)

    def test_only_unit_test_modules_are_public_tests(self):
        p = self.resolve(diff('lib/ansible/a.py', 'lib/ansible/b.py'),
                         diff('test/units/galaxy/test_api.py', 'test/units/test_top.py', 'test/integration/targets/x/tasks/main.yml',
                              'test/sanity/ignore.txt', 'test/lib/ansible_test/_internal/x.py', 'test/units/galaxy/conftest.py',
                              new=['test/units/m/test_new.py']))
        self.assertEqual(p.public_tests, ['test/units/galaxy/test_api.py', 'test/units/test_top.py'])
        self.assertEqual(p.hidden_tests, ['test/units/m/test_new.py'])

    def test_no_runnable_public_test_is_unsupported(self):
        with self.assertRaisesRegex(profiles.Unsupported, 'No public test file'):
            self.resolve(diff('lib/ansible/a.py', 'lib/ansible/b.py'), diff('test/integration/targets/x/tasks/main.yml', new=['test/units/test_n.py']))

    def test_other_trees_stay_rejected(self):
        for path in ('bin/ansible', 'hacking/x.py', 'changelogs/changelog.yaml', 'packaging/x', 'requirements.txt'):
            with self.subTest(path), self.assertRaisesRegex(profiles.Unsupported, 'outside the editable roots'):
                self.resolve(diff('lib/ansible/a.py', path), diff('test/units/test_a.py'))

    def test_prompt_has_no_node_commands(self):
        p = self.resolve(diff('lib/ansible/a.py'), diff('test/units/test_a.py'))
        p.baseline = ''
        text = development.prompt(p)
        self.assertNotIn('node_modules', text)
        self.assertIn('Python syntax check', text)
        self.assertNotIn('test/units/test_a.py', text)  # mt#5470: grading-derived, never shown
        self.assertIn('./dev test <test file>', text)

    def test_compile_check_reports_syntax_errors_with_location(self):
        p = self.resolve(diff('lib/ansible/a.py'), diff('test/units/test_a.py'))
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp)/'lib/ansible').mkdir(parents=True)
            (Path(tmp)/'lib/ansible/ok.py').write_text('x = 1\n')
            r = sp.run(p.check, cwd=tmp, capture_output=True, text=True)
            self.assertEqual((r.returncode, r.stdout), (0, ''))
            path, content, marker = p.control
            (Path(tmp)/path).write_text(content)
            r = sp.run(p.check, cwd=tmp, capture_output=True, text=True)
            self.assertEqual(r.returncode, 1)
            self.assertIn(marker, r.stdout); self.assertIn('preflight_control.py:1:', r.stdout)
            self.assertFalse(list(Path(tmp).rglob('__pycache__')), 'the check wrote bytecode')


class PytestParsingTests(unittest.TestCase):
    prof = SimpleNamespace(runner='pytest')

    def test_counts_and_failing_files(self):
        out = ('FAILED test/units/a/test_x.py::T::test_one - AssertionError: no\n'
               'ERROR test/units/b/test_y.py - ImportError: boom\n'
               '2 failed, 10 passed, 1 skipped, 1 error in 3.21s\n')
        # Only run test bodies count: 2 failed + 10 passed. The skip and the collection error run no test code.
        self.assertEqual(development.executed_tests(self.prof, out), 12)
        self.assertEqual(tp.failing_files(self.prof, out), ['test/units/a/test_x.py', 'test/units/b/test_y.py'])

    def test_all_passed(self):
        out = '....\n4 passed in 0.50s\n'
        self.assertEqual(development.executed_tests(self.prof, out), 4)
        self.assertEqual(tp.failing_files(self.prof, out), [])

    def test_no_summary_is_unreadable_not_zero(self):
        for out in ('', 'no tests ran in 0.01s\n', 'ImportError while loading conftest\n'):
            with self.subTest(out):
                self.assertIsNone(development.executed_tests(self.prof, out))
                self.assertIsNone(tp.failing_files(self.prof, out))

    def test_a_test_named_like_a_summary_does_not_count(self):
        out = 'test/units/test_x.py::test_2_passed PASSED\n1 failed in 1.0s\n'
        self.assertEqual(development.executed_tests(self.prof, out), 1)


class LoadCompatibilityTests(unittest.TestCase):
    """A record preflighted before assets existed loads as it was checked; a new one must match."""
    def load(self, with_assets, assets=('res/css',)):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            task_dir(tmp/'tasks', ELEMENT, diff('src/a.ts'), diff('test/a-test.tsx'))
            fresh = profiles.resolve(ELEMENT, suite=tmp/'tasks')
            data = {**fresh.__dict__, 'status': 'supported', 'revision': 'f'*40}
            if with_assets: data['assets'] = list(assets)
            else: data.pop('assets')
            (tmp/'rec').mkdir()
            (tmp/'rec'/(ELEMENT+'.json')).write_text(json.dumps(data))
            with mock.patch.object(profiles, 'SUITE', tmp/'tasks'), mock.patch.object(profiles, 'RECORDS', tmp/'rec'):
                return profiles.load(ELEMENT)

    def test_old_record_loads_without_assets(self):
        self.assertEqual(self.load(False).assets, [])

    def test_new_record_carries_assets(self):
        self.assertEqual(self.load(True).assets, ['res/css'])

    def test_new_record_with_different_assets_is_stale(self):
        with self.assertRaisesRegex(profiles.Unsupported, 'stale for assets'):
            self.load(True, assets=('res',))


class SyncTests(unittest.TestCase):
    """Bridge.sync copies exactly the changed files under src, test and res/css into the container."""
    def bridge(self, d):
        prof = SimpleNamespace(roots=['src', 'test'], assets=['res/css'], task=ELEMENT)
        return development.Bridge('cid', d, d/'log', prof)

    def repo(self, tmp):
        d = Path(tmp).resolve()/'w'
        for p in ('src/a.ts', 'test/a-test.ts', 'res/css/_A.pcss', 'res/img/a.svg', 'package.json'):
            (d/p).parent.mkdir(parents=True, exist_ok=True); (d/p).write_text('x\n')
        git(d, 'init', '-q'); git(d, 'add', '-A'); git(d, 'commit', '-qm', 'base')
        return d

    def synced_names(self, b):
        seen, real = [], sp.run
        def run(argv, **kw):
            if argv[0] == 'git': return real(argv, **kw)   # check_output's own git calls
            self.assertEqual(argv[:2], ['docker', 'exec'])
            if kw.get('input') is not None:
                with tarfile.open(fileobj=io.BytesIO(kw['input'])) as t: seen.extend(t.getnames())
            return SimpleNamespace(returncode=0)
        with mock.patch.object(development.sp, 'run', side_effect=run):
            b.sync()
        return sorted(seen)

    def test_only_synced_roots_reach_the_container(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = self.repo(tmp)
            for p in ('src/a.ts', 'test/a-test.ts', 'res/css/_A.pcss', 'res/img/a.svg', 'package.json'):
                (d/p).write_text('changed\n')
            (d/'res/css/_New.pcss').write_text('new\n')
            (d/'res/themes').mkdir(); (d/'res/themes/t.json').write_text('{}\n')
            self.assertEqual(self.synced_names(self.bridge(d)),
                             ['res/css/_A.pcss', 'res/css/_New.pcss', 'src/a.ts', 'test/a-test.ts'])

    def test_a_symlinked_stylesheet_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = self.repo(tmp)
            (d/'res/css/_Link.pcss').symlink_to(d/'package.json')
            with self.assertRaisesRegex(ValueError, 'Unsafe source path'): self.synced_names(self.bridge(d))

    def test_a_symlinked_stylesheet_directory_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = self.repo(tmp)
            outside = Path(tmp).resolve()/'outside'; outside.mkdir(); (outside/'x.pcss').write_text('x\n')
            (d/'res/css/views').symlink_to(outside)
            with self.assertRaisesRegex(ValueError, 'Unsafe source path'): self.synced_names(self.bridge(d))


class ReplayTests(unittest.TestCase):
    """adapter.make_patch decides what reaches the grader; in development mode it is held to the profile's roots."""
    ELEMENT = ['src', 'res/css']   # element-web editable + assets

    def patch_paths(self, edits, links=(), allowed=ELEMENT):
        from agent import adapter
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp).resolve()
            for p in ('src/a.ts', 'res/css/_A.pcss', 'test/a-test.ts'):
                (d/p).parent.mkdir(parents=True, exist_ok=True); (d/p).write_text('x\n')
            adapter.prepare(d)
            for p in edits:
                (d/p).parent.mkdir(parents=True, exist_ok=True); (d/p).write_text('edited\n')
            for p, target in links:
                (d/p).parent.mkdir(parents=True, exist_ok=True); (d/p).symlink_to(target)
            with mock.patch.dict(os.environ, {'HARBOR_DEV': '1'}):
                patch = adapter.make_patch(d, allowed).decode()
            return sorted(set(profiles.patch_files(patch)[0] + profiles.patch_files(patch)[1]))

    def test_stylesheet_and_source_edits_survive_replay(self):
        self.assertEqual(self.patch_paths(['src/a.ts', 'res/css/_A.pcss', 'res/css/views/_New.pcss']),
                         ['res/css/_A.pcss', 'res/css/views/_New.pcss', 'src/a.ts'])

    def test_tests_tool_state_and_dev_files_do_not_survive(self):
        dropped = ['test/a-test.ts', 'src/__snapshots__/a.snap', 'src/a.test.ts', 'res/css/__tests__/x.pcss',
                   '.claude/settings.json', 'CLAUDE.md', 'node_modules/x/index.js', 'dev', '.bench/x.req']
        self.assertEqual(self.patch_paths(['src/a.ts', *dropped]), ['src/a.ts'])

    def test_the_submission_applies_to_a_clean_checkout_with_its_contents(self):
        from agent import adapter
        with tempfile.TemporaryDirectory() as tmp:
            work, clean = Path(tmp)/'work', Path(tmp)/'clean'
            for root in (work, clean):
                for p in ('src/a.ts', 'res/css/_A.pcss', 'res/img/a.svg', 'test/a-test.ts'):
                    (root/p).parent.mkdir(parents=True, exist_ok=True); (root/p).write_text('base\n')
                git(root, 'init', '-q'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'base')
            (work/'src/a.ts').write_text('fixed\n')
            (work/'res/css/_A.pcss').write_text('.a { color: red; }\n')
            (work/'res/css/views').mkdir(); (work/'res/css/views/_New.pcss').write_text('.new {}\n')
            (work/'res/img/a.svg').write_text('<svg/>\n')
            (work/'test/a-test.ts').write_text('changed test\n')
            (work/'package.json').write_text('{}\n')
            with mock.patch.dict(os.environ, {'HARBOR_DEV': '1'}):
                patch = adapter.make_patch(work, self.ELEMENT)
            (Path(tmp)/'s.patch').write_bytes(patch)
            git(clean, 'apply', '--check', str(Path(tmp)/'s.patch'))
            git(clean, 'apply', str(Path(tmp)/'s.patch'))
            self.assertEqual((clean/'src/a.ts').read_text(), 'fixed\n')
            self.assertEqual((clean/'res/css/_A.pcss').read_text(), '.a { color: red; }\n')
            self.assertEqual((clean/'res/css/views/_New.pcss').read_text(), '.new {}\n')
            self.assertEqual((clean/'res/img/a.svg').read_text(), 'base\n')
            self.assertEqual((clean/'test/a-test.ts').read_text(), 'base\n')
            self.assertFalse((clean/'package.json').exists())

    def test_a_wildcard_in_an_allowed_name_does_not_pull_in_an_excluded_file(self):
        from agent import adapter
        with tempfile.TemporaryDirectory() as tmp:
            work, clean = Path(tmp)/'work', Path(tmp)/'clean'
            for root in (work, clean):
                for p in ('src/foo*.ts', 'src/foo.test.ts', 'src/[ab].ts', 'src/a.test.ts'):
                    (root/p).parent.mkdir(parents=True, exist_ok=True); (root/p).write_text('base\n')
                git(root, 'init', '-q'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'base')
            for p in ('src/foo*.ts', 'src/foo.test.ts', 'src/[ab].ts', 'src/a.test.ts'): (work/p).write_text('edited\n')
            with mock.patch.dict(os.environ, {'HARBOR_DEV': '1'}):
                patch = adapter.make_patch(work, self.ELEMENT)
            files = profiles.patch_files(patch.decode())
            self.assertEqual(sorted(set(files[0] + files[1])), ['src/[ab].ts', 'src/foo*.ts'])
            (Path(tmp)/'s.patch').write_bytes(patch)
            git(clean, 'apply', str(Path(tmp)/'s.patch'))
            self.assertEqual({p: (clean/p).read_text() for p in ('src/foo*.ts', 'src/foo.test.ts', 'src/[ab].ts', 'src/a.test.ts')},
                             {'src/foo*.ts': 'edited\n', 'src/foo.test.ts': 'base\n', 'src/[ab].ts': 'edited\n', 'src/a.test.ts': 'base\n'})

    def test_paths_outside_the_profile_roots_do_not_survive(self):
        outside = ['res/img/x.png', 'res/themes/dark/x.pcss', 'resx/css/x.pcss', 'res/cssx/a.pcss', 'package.json',
                   'scripts/x.js', 'docs/x.md']
        self.assertEqual(self.patch_paths(['src/a.ts', 'res/css/_A.pcss', *outside]), ['res/css/_A.pcss', 'src/a.ts'])

    def test_ansible_roots_hold_at_replay(self):
        edits = ['lib/ansible/a.py', 'changelogs/fragments/x.yml', 'changelogs/changelog.yaml', 'bin/ansible', 'hacking/x.py']
        self.assertEqual(self.patch_paths(edits, allowed=['lib', 'changelogs/fragments']),
                         ['changelogs/fragments/x.yml', 'lib/ansible/a.py'])

    def test_without_a_profile_the_source_only_filter_is_unchanged(self):
        self.assertEqual(self.patch_paths(['src/a.ts', 'res/img/x.png', 'package.json'], allowed=None),
                         ['package.json', 'res/img/x.png', 'src/a.ts'])

    def test_a_symlink_is_refused(self):
        from agent import adapter
        with self.assertRaisesRegex(ValueError, 'symlink'):
            self.patch_paths(['src/a.ts'], links=[('res/css/_Link.pcss', '/etc/passwd')])


class PreflightHostTests(unittest.TestCase):
    """A busy Docker host defers a preflight; it never rejects the task or overwrites its record."""
    def test_controls_run_under_their_reservation(self):
        held = []
        @contextlib.contextmanager
        def lock(): held.append('in'); yield; held.append('out')
        def run(argv, **kw):
            held.append('harbor'); return SimpleNamespace(stdout=b'', returncode=1)
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(tp, 'ROOT', Path(tmp)), \
             mock.patch.object(tp, 'controls_config', lambda p, path: path):
            with self.assertRaises(tp.Failed): tp.run_controls(SimpleNamespace(repository='r', task='t'), run=run, lock=lock)
        self.assertEqual(held, ['in', 'harbor', 'out'])

    def test_controls_reserve_both_trials_beside_other_launchers_or_refuse(self):
        """mt#5469: the controls job reserves its two task containers; it runs beside a matrix job that leaves room."""
        with tempfile.TemporaryDirectory() as tmp, mock.patch('agent.profile.task_memory_mb', return_value=4096):
            ledger = capacity.Ledger(Path(tmp))
            roomy = lambda **k: capacity.Snapshot(total=16009, others=0, reserved=0, containers=0)
            profile = SimpleNamespace(repository='r', task='t')
            with capacity.reserve(capacity.fixed(6144, {'claude': 1}), 'matrix', 'm', ledger=ledger, observe=roomy):
                with tp.controls_reservation(profile, 'pf', ledger=ledger, observe=roomy) as res:
                    self.assertEqual((res.mb, res.slots, [r['label'] for r in res.concurrent]), (8192, {}, ['m']))
                with capacity.reserve(capacity.fixed(1000), 'matrix', 'n', ledger=ledger, observe=roomy):
                    with self.assertRaisesRegex(capacity.CapacityError, 'No Docker capacity for preflight pf2'):
                        with tp.controls_reservation(profile, 'pf2', ledger=ledger, observe=roomy):
                            self.fail('14985 - 6144 - 1000 MiB free cannot hold 8192')

    def test_held_host_defers_without_touching_an_existing_record(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            task_dir(tmp/'tasks', ELEMENT, diff('src/a.ts', 'res/css/_A.pcss'), diff('test/a-test.tsx'))
            (tmp/'rec').mkdir()
            rec = tmp/'rec'/(ELEMENT+'.json')
            rec.write_text('{"status": "supported"}\n')
            busy = capacity.CapacityError('Another Harbor job holds this Docker host (pid 1)')
            with mock.patch.object(tp, 'SUITE', tmp/'tasks'), mock.patch.object(profiles, 'SUITE', tmp/'tasks'), \
                 mock.patch.object(tp, 'RECORDS', tmp/'rec'), mock.patch.object(profiles, 'RECORDS', tmp/'rec'), \
                 mock.patch.object(tp, 'verify_hashes', return_value=5), \
                 mock.patch.object(tp.sp, 'run', return_value=SimpleNamespace(returncode=0)), \
                 mock.patch.object(tp, 'container_checks', side_effect=busy):
                out = tp.preflight(ELEMENT)
                self.assertEqual(out['status'], 'deferred')
                self.assertEqual(rec.read_text(), '{"status": "supported"}\n')
                rec.unlink()
                self.assertEqual(tp.preflight(ELEMENT)['status'], 'deferred')
                self.assertEqual(json.loads(rec.read_text())['status'], 'deferred')


class InventoryTests(unittest.TestCase):
    """A sparse start in an isolated directory, against a synthetic upstream repository."""
    def upstream(self, tmp, ids, tasks, extra_tree=(), before_commit=None):
        up = Path(tmp)/'upstream'
        v2 = up/'v2'; (v2/'tasks').mkdir(parents=True)
        (v2/'README.md').write_text('readme\n')
        (v2/'hard51_ids.txt').write_text(''.join(t+'\n' for t in ids))
        for t, (gold, tests) in tasks.items(): task_dir(v2/'tasks', t, gold, tests)
        for t in extra_tree: task_dir(v2/'tasks', t, diff('src/a.ts'), diff('test/a.ts'))
        rows = []
        for f in sorted(v2.rglob('*')):
            if f.is_file() and f.name != 'SHA256SUMS':
                rows.append(f'{hashlib.sha256(f.read_bytes()).hexdigest()}  {f.relative_to(v2)}')
        (v2/'SHA256SUMS').write_text('\n'.join(rows)+'\n')
        if before_commit: before_commit(v2)
        git(up, 'init', '-q'); git(up, 'add', '-A'); git(up, 'commit', '-qm', 'suite')
        return up, git(up, 'rev-parse', 'HEAD').strip()

    def ids(self):
        e = lambda h: f'instance_element-hq__element-web-{h}{"0"*32}-vnan'
        return dict(
            fresh=e('11111111'), css=e('22222222'), single=e('33333333'), control=e('1077729a'),
            missing=e('44444444'), unprofiled=f'instance_example__unprofiled-55555555{"0"*32}-vbc4f',
        )

    def run_inventory(self, tamper=None, screen=frozenset(), before_commit=None, record_edit=None):
        i = self.ids()
        tasks = {
            i['fresh']: (diff('src/a.ts', 'src/b.ts'), diff('test/a-test.tsx', new=['test/hidden-test.tsx'])),
            i['css']: (diff('src/a.ts', 'res/css/_A.pcss'), diff('test/a-test.tsx')),
            i['single']: (diff('src/a.ts'), diff('test/a-test.tsx')),
            i['control']: (diff('src/a.ts', 'src/b.ts'), diff('test/a-test.tsx')),
            i['unprofiled']: (diff('src/a.ts', 'src/b.ts'), diff('test/a.ts')),
        }
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(hard51, 'EXPECTED', 6):
            up, commit = self.upstream(tmp, list(i.values()), tasks, extra_tree=['instance_NodeBB__NodeBB-66666666'+'0'*32+'-vnan'],
                                       before_commit=before_commit and (lambda v2: before_commit(v2, i)))
            dest = Path(tmp)/'isolated/suite'
            hard51.checkout(dest, url=str(up), commit=commit)
            self.assertFalse((dest/'v2/tasks'/('instance_NodeBB__NodeBB-66666666'+'0'*32+'-vnan')).exists(), 'non-HARD-51 task checked out')
            self.assertTrue((dest/'v2/tasks'/i['fresh']/'task.toml').is_file())
            if tamper: tamper(dest, i)
            records = Path(tmp)/'records'; records.mkdir()
            try: fresh = dataclasses.asdict(profiles.resolve(i['fresh'], suite=dest/'v2/tasks'))
            except (profiles.Unsupported, OSError): fresh = {}   # an old 'supported' record for a task that no longer resolves
            record = {**fresh, 'task': i['fresh'], 'suite_commit': commit,
                'status': 'supported', 'revision': 'a'*40, 'flags': [],
                'checks': {'negative_control': 'src/x.ts(1,1): error TS2322',
                           'public_unchanged': {'exit': 0, 'executed': 5, 'failing_files': []},
                           'public_reference_original': {'exit': 1, 'executed': 5, 'failing_files': ['test/secret-name-test.tsx']},
                           'public_reference_updated': {'exit': 0, 'executed': 7, 'failing_files': []}},
                'controls': {'job': 'jobs/x', 'nop': {'reward': '0', 'executed': 7, 'passed': 3},
                             'oracle': {'reward': '1', 'executed': 7, 'passed': 7}}}
            if record_edit: record_edit(record, commit)
            (records/(i['fresh']+'.json')).write_text(json.dumps(record))
            return i, hard51.inventory(dest, commit=commit, screen=screen, records=records)

    def by(self, inv):
        return {r['task']: r for r in inv['rows']}

    def test_every_id_is_accounted_for_and_classified(self):
        i, inv = self.run_inventory()
        rows = self.by(inv)
        self.assertEqual(inv['total'], 6)
        self.assertEqual(len(rows), 6)
        self.assertEqual(rows[i['fresh']]['category'], 'supported')
        self.assertEqual(rows[i['css']]['category'], 'needs-preflight')
        self.assertEqual(rows[i['single']]['category'], 'single-file')
        self.assertEqual(rows[i['control']]['category'], 'control')
        self.assertEqual(rows[i['unprofiled']]['category'], 'no-toolchain')
        self.assertEqual(rows[i['missing']]['category'], 'missing')
        self.assertFalse(rows[i['missing']]['in_tree'])
        self.assertEqual(rows[i['fresh']]['hidden_tests'], 1)
        self.assertEqual(rows[i['css']]['production_roots'], {'res/css': 1, 'src': 1})
        self.assertEqual(sum(inv['categories'].values()), 6)
        r = rows[i['fresh']]['receipt']
        self.assertEqual((r['nop'], r['oracle']), ({'reward': '0', 'executed': 7, 'passed': 3}, {'reward': '1', 'executed': 7, 'passed': 7}))
        self.assertEqual(r['reference_original'], {'exit': 1, 'executed': 5, 'failing_files': 1})
        self.assertTrue(r['negative_control'])
        self.assertIsNone(rows[i['css']]['receipt'])
        self.assertNotIn('secret-name', json.dumps(inv))
        self.assertNotIn('TS2322', json.dumps(inv))

    def test_a_deleted_sparse_file_is_reported_not_dropped(self):
        i, inv = self.run_inventory(tamper=lambda d, i: (d/'v2/tasks'/i['fresh']/'tests/test_patch.patch').unlink())
        row = self.by(inv)[i['fresh']]
        self.assertEqual(row['category'], 'hash-mismatch')
        self.assertEqual(row['hash']['missing'], 1)
        self.assertEqual(inv['total'], 6)

    def test_a_modified_file_fails_its_hash(self):
        def tamper(d, i):
            (d/'v2/tasks'/i['css']/'solution/gold_patch.diff').write_text(diff('src/a.ts'))
        i, inv = self.run_inventory(tamper=tamper)
        self.assertEqual(self.by(inv)[i['css']]['category'], 'hash-mismatch')

    def test_file_and_working_tree_digest_edited_together_still_fail(self):
        def tamper(d, i):
            f = d/'v2/tasks'/i['css']/'solution/gold_patch.diff'
            old = hashlib.sha256(f.read_bytes()).hexdigest()
            f.write_text(diff('src/a.ts', 'src/b.ts', 'src/c.ts'))
            sums = d/'v2/SHA256SUMS'
            sums.write_text(sums.read_text().replace(old, hashlib.sha256(f.read_bytes()).hexdigest()))
        i, inv = self.run_inventory(tamper=tamper)
        self.assertEqual(self.by(inv)[i['css']]['category'], 'hash-mismatch')

    def test_a_task_without_checksum_rows_is_not_clean(self):
        def drop(v2, i):
            sums = v2/'SHA256SUMS'
            sums.write_text(''.join(l+'\n' for l in sums.read_text().splitlines() if i['css'] not in l))
        i, inv = self.run_inventory(before_commit=drop)
        row = self.by(inv)[i['css']]
        self.assertEqual((row['category'], row['hash']['files']), ('hash-mismatch', 0))
        self.assertGreater(row['hash']['uncovered'], 0)

    def test_a_partly_listed_task_is_not_clean(self):
        def drop(v2, i):
            sums = v2/'SHA256SUMS'
            sums.write_text(''.join(l+'\n' for l in sums.read_text().splitlines() if not (i['css'] in l and 'instruction.md' in l)))
        i, inv = self.run_inventory(before_commit=drop)
        row = self.by(inv)[i['css']]
        self.assertEqual((row['category'], row['hash']['uncovered']), ('hash-mismatch', 1))

    def test_a_verified_but_unparseable_task_is_a_row_not_an_abort(self):
        def garble(v2, i):
            (v2/'tasks'/i['css']/'task.toml').write_text('[environment\nbroken')
            rows = []
            for f in sorted(v2.rglob('*')):
                if f.is_file() and f.name != 'SHA256SUMS':
                    rows.append(f'{hashlib.sha256(f.read_bytes()).hexdigest()}  {f.relative_to(v2)}')
            (v2/'SHA256SUMS').write_text('\n'.join(rows)+'\n')
        i, inv = self.run_inventory(before_commit=garble)
        self.assertEqual(self.by(inv)[i['css']]['category'], 'unreadable')
        self.assertEqual(inv['total'], 6)

    def test_a_stale_or_foreign_supported_record_is_not_supported(self):
        for name, edit in {'image': lambda r, c: r.update(image='ghcr.io/x/y:other'),
                           'public tests': lambda r, c: r.update(public_tests=['test/other-test.tsx']),
                           'suite commit': lambda r, c: r.update(suite_commit='0'*40),
                           'revision': lambda r, c: r.update(revision='abc')}.items():
            with self.subTest(name):
                i, inv = self.run_inventory(record_edit=edit)
                self.assertEqual(self.by(inv)[i['fresh']]['category'], 'preflight-stale')

    def test_an_extra_or_symlinked_task_entry_is_not_clean(self):
        for name, tamper in {'extra file': lambda d, i: (d/'v2/tasks'/i['css']/'tests/extra.sh').write_text('x\n'),
                             'symlink': lambda d, i: (d/'v2/tasks'/i['css']/'tests/link').symlink_to('/etc/hosts')}.items():
            with self.subTest(name):
                i, inv = self.run_inventory(tamper=tamper)
                row = self.by(inv)[i['css']]
                self.assertEqual((row['category'], row['hash']['unexpected']), ('hash-mismatch', 1))

    def test_a_symlinked_task_directory_is_not_clean(self):
        def relink(d, i):
            task = d/'v2/tasks'/i['css']; outside = d.parent/'outside'/i['css']
            shutil.copytree(task, outside); shutil.rmtree(task); task.symlink_to(outside)
        i, inv = self.run_inventory(tamper=relink)
        row = self.by(inv)[i['css']]
        self.assertEqual((row['category'], row['hash']['unexpected']), ('hash-mismatch', 1))

    def test_a_supported_status_without_matching_evidence_is_not_supported(self):
        edits = {'no controls': lambda r, c: r.pop('controls'),
                 'oracle scored 0': lambda r, c: r['controls']['oracle'].update(reward='0'),
                 'different test sets': lambda r, c: r['controls']['nop'].update(executed=5),
                 'oracle failed a test': lambda r, c: r['controls']['oracle'].update(passed=6),
                 'no negative control': lambda r, c: r['checks'].pop('negative_control'),
                 'no public run': lambda r, c: r['checks'].pop('public_reference_updated'),
                 'updated run failed, same count': lambda r, c: r['checks']['public_reference_updated'].update(exit=1, failing_files=['test/a-test.tsx']),
                 'updated run exited 1 on obsolete snapshots': lambda r, c: r['checks']['public_reference_updated'].update(exit=1, obsolete_snapshots=3),
                 'unchanged checkout failed': lambda r, c: r['checks']['public_unchanged'].update(exit=1),
                 'an ungraded skip': lambda r, c: r['controls']['oracle'].update(passed=r['controls']['oracle']['executed'] - 1, skipped_ungraded=1)}
        for name, edit in edits.items():
            with self.subTest(name):
                i, inv = self.run_inventory(record_edit=edit)
                row = self.by(inv)[i['fresh']]
                self.assertEqual(row['category'], 'preflight-incomplete')
                self.assertTrue(row['preflight_stale'].startswith('evidence'))

    def test_before_flag_uses_the_old_toolchains_and_no_records(self):
        i = self.ids()
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(hard51, 'EXPECTED', 6):
            tasks = {i['fresh']: (diff('src/a.ts', 'src/b.ts'), diff('test/a-test.tsx')),
                     i['css']: (diff('src/a.ts', 'res/css/_A.pcss'), diff('test/a-test.tsx')),
                     i['single']: (diff('src/a.ts'), diff('test/a-test.tsx')),
                     i['control']: (diff('src/a.ts', 'src/b.ts'), diff('test/a-test.tsx')),
                     i['unprofiled']: (diff('src/a.ts', 'src/b.ts'), diff('test/a.ts'))}
            up, commit = self.upstream(tmp, list(i.values()), tasks)
            dest = hard51.checkout(Path(tmp)/'suite', url=str(up), commit=commit)
            out = Path(tmp)/'before.json'
            with contextlib.redirect_stdout(io.StringIO()):
                hard51.main(['inventory', '--suite', str(dest), '--commit', commit, '--before', '--out', str(out)])
            rows = {r['task']: r for r in json.loads(out.read_text())['rows']}
            self.assertEqual(rows[i['css']]['category'], 'edit-restriction')
            self.assertEqual(rows[i['fresh']]['category'], 'needs-preflight')
            self.assertIn('assets', profiles.TOOLCHAINS['element-web'], 'toolchains were not restored')
            self.assertIn('ansible', profiles.TOOLCHAINS)

    def test_an_image_mismatch_is_never_supported_even_with_a_record(self):
        def retag(v2, i):
            (v2/'tasks'/i['fresh']/'task.toml').write_text('[environment]\ndocker_image = "ghcr.io/x/y:wrong"\nmemory_mb = 4096\n')
            rows = []
            for f in sorted(v2.rglob('*')):
                if f.is_file() and f.name != 'SHA256SUMS':
                    rows.append(f'{hashlib.sha256(f.read_bytes()).hexdigest()}  {f.relative_to(v2)}')
            (v2/'SHA256SUMS').write_text('\n'.join(rows)+'\n')
        i, inv = self.run_inventory(before_commit=retag)
        row = self.by(inv)[i['fresh']]
        self.assertEqual(row['preflight'], 'supported')
        self.assertEqual(row['category'], 'image-mismatch')

    def test_screen_split_membership_excludes_a_task(self):
        i = self.ids()
        _, inv = self.run_inventory(screen=frozenset([i['css']]))
        self.assertEqual(self.by(inv)[i['css']]['category'], 'screen-split')

    def test_duplicate_or_short_lists_are_refused(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(hard51, 'EXPECTED', 2):
            a = 'instance_element-hq__element-web-77777777'+'0'*32+'-vnan'
            up, commit = self.upstream(tmp, [a, a], {a: (diff('src/a.ts'), diff('test/a.ts'))})
            dest = Path(tmp)/'s'
            hard51.checkout(dest, url=str(up), commit=commit)
            with self.assertRaisesRegex(RuntimeError, 'duplicates'): hard51.inventory(dest, commit=commit)

    def test_output_holds_no_task_text_or_patch_file_names(self):
        _, inv = self.run_inventory()
        text = json.dumps(inv)
        for leak in ('SECRET-INSTRUCTION-TEXT', 'a-test.tsx', 'hidden-test', '_A.pcss', 'b.ts'):
            self.assertNotIn(leak, text)

    def test_checkout_refuses_an_existing_directory(self):
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(FileExistsError): hard51.checkout(tmp, url='unused')

    def test_short_names(self):
        self.assertEqual(hard51.short('instance_element-hq__element-web-772df3021201d9c73835a626df8dcb6334ad9a3e-vnan'), 'element-web-772df302')
        self.assertEqual(hard51.short('instance_NodeBB__NodeBB-8168c6c40707478f71b8af60300830fe554c778c-vf2cf3cbd463b7ad942381f1c6d077626485a1e9e'), 'NodeBB-8168c6c4')


if __name__ == '__main__':
    unittest.main()


class ObsoleteSnapshotTests(unittest.TestCase):
    jest = SimpleNamespace(runner='jest')
    ok = ('Snapshot Summary\n › 3 snapshots obsolete from 2 test suites.\n\n'
          'Test Suites: 4 passed, 4 total\nTests:       57 passed, 57 total\n'
          'Snapshots:   3 obsolete, 13 passed, 13 total\nTime:        20 s\n')

    def test_the_updated_reference_gate_still_rejects_and_only_diagnoses(self):
        tp.require_passing_update({'exit': 0, 'failing_files': []})
        with self.assertRaisesRegex(tp.Failed, r'grading patch: \(only cause: 3 obsolete snapshot\(s\)\)$'):
            tp.require_passing_update({'exit': 1, 'failing_files': [], 'obsolete_snapshots': 3})
        with self.assertRaisesRegex(tp.Failed, r'grading patch: a.ts$'):
            tp.require_passing_update({'exit': 1, 'failing_files': ['a.ts']})

    def test_obsolete_snapshots_alone_are_diagnosed(self):
        self.assertEqual(tp.obsolete_snapshots_only(self.jest, 1, self.ok), 3)

    def test_anything_else_keeps_the_failure(self):
        cases = {
            'failed test': self.ok.replace('57 passed, 57 total', '1 failed, 56 passed, 57 total'),
            'failed suite': self.ok.replace('4 passed, 4 total', '1 failed, 3 passed, 4 total'),
            'skipped test': self.ok.replace('57 passed, 57 total', '1 skipped, 56 passed, 57 total'),
            'failed snapshot': self.ok.replace('3 obsolete, 13 passed', '1 failed, 3 obsolete, 12 passed'),
            'no obsolete': self.ok.replace('3 obsolete, ', ''),
            'no summary': 'Test Suites: 4 passed, 4 total\n',
            'two runs': self.ok + self.ok,
        }
        for name, out in cases.items():
            with self.subTest(name): self.assertEqual(tp.obsolete_snapshots_only(self.jest, 1, out), 0)
        self.assertEqual(tp.obsolete_snapshots_only(self.jest, 0, self.ok), 0)
        self.assertEqual(tp.obsolete_snapshots_only(self.jest, 137, self.ok), 0)
        self.assertEqual(tp.obsolete_snapshots_only(SimpleNamespace(runner='mocha'), 1, self.ok), 0)

    def test_run_tests_records_the_count(self):
        prof = SimpleNamespace(runner='jest', test=['jest'])
        with mock.patch.object(tp, 'run', return_value=(1, self.ok)):
            r = tp.run_tests('cid', prof, ['test/a-test.tsx'], 'label')
        self.assertEqual(r, {'exit': 1, 'executed': 57, 'failing_files': [], 'obsolete_snapshots': 3})

    def test_run_tests_rejects_a_run_over_the_development_limit(self):
        # mt#5468: the agent's ./dev test stops at development.COMMAND_SECONDS; a slower (cold) run is not offered.
        from agent import development
        prof = SimpleNamespace(runner='jest', test=['jest'])
        for took, rejected in [(development.COMMAND_SECONDS, False), (development.COMMAND_SECONDS + 1, True)]:
            ticks = iter([0.0, float(took)])
            with self.subTest(took), mock.patch.object(tp, 'run', return_value=(0, self.ok)):
                if rejected:
                    with self.assertRaisesRegex(tp.Failed, rf'took {took} s \(cold\), over the {development.COMMAND_SECONDS} s'):
                        tp.run_tests('cid', prof, ['test/a-test.tsx'], 'cold', clock=lambda: next(ticks))
                else:
                    self.assertEqual(tp.run_tests('cid', prof, ['test/a-test.tsx'], 'cold', clock=lambda: next(ticks))['executed'], 57)
        self.assertIn(f'Allow up to {development.COMMAND_SECONDS} seconds per test command', development.prompt(SimpleNamespace(
            language='typescript', baseline='', editable=['src'], roots=['src'], assets=[])))


class PinnedHashTests(unittest.TestCase):
    """task_preflight.verify_hashes reads SHA256SUMS from the pinned commit and requires full coverage."""
    def suite(self, tmp, extra=None):
        root = Path(tmp)/'suite'; v2 = root/'v2'; (v2/'tasks').mkdir(parents=True)
        task_dir(v2/'tasks', ELEMENT, diff('src/a.ts'), diff('test/a-test.tsx'))
        files = [f for f in sorted(v2.rglob('*')) if f.is_file()]
        if extra: files = [f for f in files if not extra(f)]
        (v2/'SHA256SUMS').write_text(''.join(f'{hashlib.sha256(f.read_bytes()).hexdigest()}  {f.relative_to(v2)}\n' for f in files))
        git(root, 'init', '-q'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 's')
        return v2, git(root, 'rev-parse', 'HEAD').strip()

    def check(self, v2, commit):
        with mock.patch.object(tp, 'SUITE', v2/'tasks'), mock.patch.object(tp, 'SUITE_COMMIT', commit):
            return tp.verify_hashes(ELEMENT)

    def test_clean_task_passes(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(self.check(*self.suite(tmp)), 4)

    def test_a_file_and_its_working_tree_digest_edited_together_fail(self):
        with tempfile.TemporaryDirectory() as tmp:
            v2, commit = self.suite(tmp)
            f = v2/'tasks'/ELEMENT/'solution/gold_patch.diff'
            old = hashlib.sha256(f.read_bytes()).hexdigest()
            f.write_text(diff('src/b.ts'))
            (v2/'SHA256SUMS').write_text((v2/'SHA256SUMS').read_text().replace(old, hashlib.sha256(f.read_bytes()).hexdigest()))
            with self.assertRaisesRegex(tp.Failed, 'Hash mismatch'): self.check(v2, commit)

    def test_an_unlisted_task_file_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            v2, commit = self.suite(tmp, extra=lambda f: f.name == 'instruction.md')
            with self.assertRaisesRegex(tp.Failed, 'not covered'): self.check(v2, commit)

    def test_an_extra_file_or_symlink_in_the_task_directory_fails(self):
        for name, add in {'extra file': lambda d: (d/'tests/extra.sh').write_text('x\n'),
                          'symlink': lambda d: (d/'tests/link').symlink_to('/etc/hosts'),
                          'symlinked dir': lambda d: (d/'linked').symlink_to(d/'tests')}.items():
            with self.subTest(name), tempfile.TemporaryDirectory() as tmp:
                v2, commit = self.suite(tmp)
                add(v2/'tasks'/ELEMENT)
                with self.assertRaisesRegex(tp.Failed, 'unexpected entr'): self.check(v2, commit)

    def test_a_symlinked_task_directory_fails_even_with_identical_contents(self):
        for level in ('task', 'tasks', 'v2'):
            with self.subTest(level), tempfile.TemporaryDirectory() as tmp:
                v2, commit = self.suite(tmp)
                target = {'task': v2/'tasks'/ELEMENT, 'tasks': v2/'tasks', 'v2': v2}[level]
                outside = Path(tmp)/'outside'/target.name
                shutil.copytree(target, outside)
                shutil.rmtree(target); target.symlink_to(outside)
                with self.assertRaisesRegex(tp.Failed, 'unexpected entr'): self.check(v2, commit)

    def test_a_suite_that_is_not_a_checkout_fails_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            v2 = Path(tmp)/'v2'; (v2/'tasks').mkdir(parents=True)
            with self.assertRaisesRegex(tp.Failed, 'Cannot read the pinned suite'): self.check(v2, 'a'*40)


class SuiteOverrideTests(unittest.TestCase):
    def test_minsky_evals_suite_moves_every_task_path(self):
        with tempfile.TemporaryDirectory() as tmp:
            code = 'from agent import profile as p, task_preflight as t; print(p.SUITE); print(t.SUITE)'
            out = sp.run([sys.executable, '-c', code], cwd=profiles.ROOT, capture_output=True, text=True, check=True,
                         env={**os.environ, 'MINSKY_EVALS_SUITE': tmp}).stdout.split()
            self.assertEqual(out, [str(Path(tmp).resolve()/'v2/tasks')]*2)

    def test_harbor_config_takes_an_absolute_path_outside_the_evals_tree(self):
        with tempfile.TemporaryDirectory() as tmp:
            prof = SimpleNamespace(compose=[], path=Path(tmp).resolve()/'v2/tasks'/ELEMENT)
            cfg = json.loads(tp.controls_config(prof, Path(tmp)/'c.yaml').read_text())
            self.assertEqual(cfg['tasks'], [{'path': str(prof.path)}])
