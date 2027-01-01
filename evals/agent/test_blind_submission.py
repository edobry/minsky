"""mt#5836: the whole submission is graded, on reviewed tests and settings.

No Docker. `Bench` runs the real grading script with real git (and real pytest where noted) against a small repo that
copies the awkward parts of the pinned images: a long blob-id abbreviation, re-encoded files that git already reports
as modified, a tracked link that is a folder on disk, and a build file git does not track. Submissions are made by the
controller's own `submission_from_trees`, so both sides of the contract are exercised.

Real-pytest tests need pytest 7+. If `python3 -c 'import pytest'` fails, name the folders that hold pytest, pluggy,
iniconfig, packaging and pygments in BLIND_TEST_PYTHONPATH; otherwise those tests are skipped and say so.
"""
import hashlib, json, os, re, secrets, shutil, stat, subprocess, sys, tempfile, unittest
from functools import partial
from pathlib import Path
from unittest import mock
from agent import blind_grader as bg, blind_handoff as bh, blind_replay as rp, blind_runner as br, paired_runner as pr

EXTRA = [p for p in os.environ.get('BLIND_TEST_PYTHONPATH', '').split(os.pathsep) if p]
HAVE_PYTEST = subprocess.run([sys.executable, '-c', 'import pytest'], capture_output=True,
                             env={**os.environ, 'PYTHONPATH': os.pathsep.join(EXTRA)}).returncode == 0
needs_pytest = unittest.skipUnless(HAVE_PYTEST, 'pytest is not importable; set BLIND_TEST_PYTHONPATH')

GOLD = b'def new():\n    return 42\n'
TASK = b'def new():\n    raise NotImplementedError\n'
PYPROJECT = b'[project]\nname = "pkg"\nversion = "1"\n\n[tool.pytest.ini_options]\naddopts = "--strict-markers"\n'
REPO = {
    'pkg/__init__.py': b'', 'pkg/a.py': GOLD, 'pkg/old.py': b'def old():\n    return 1\n', 'CHANGES.md': b'# Changes\n',
    'pyproject.toml': PYPROJECT, 'run.sh': b'#!/bin/sh\n', 'make.bat': b'@echo off\r\n', 'logo.png': b'\x89PNG\0\1',
    '.gitattributes': b'*.py diff=python\n*.bat text eol=crlf\ntests/enc.inc working-tree-encoding=latin-1\n',
    'tests/conftest.py': b'import pytest\n\n\n@pytest.fixture\ndef want():\n    return 42\n',
    'tests/test_a.py': b'from pkg.a import new\n\n\ndef test_new(want):\n    assert new() == want\n',
    'tests/test_b.py': b'from pkg.old import old\n\n\ndef test_old():\n    assert old() == 1\n',
    'tests/enc.inc': 'caf\u00e9\n'.encode('latin-1'),
}
F2P, P2P = 'tests/test_a.py', 'tests/test_b.py'
IMAGE = 'sha256:' + 'e' * 64


def sh(*args, cwd, **kw):
    env = {**os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': os.devnull}
    return subprocess.run(args, cwd=cwd, env=env, check=True, capture_output=True, **kw).stdout


class Bench:
    """A disposable stand-in for one pinned image. `run` has run_container's signature and return shape."""

    def __init__(self, root):
        self.root, self.image = Path(root), Path(root, 'image')
        for name, data in REPO.items():
            path = self.image / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        (self.image / 'run.sh').chmod(0o755)
        (self.image / 'tests/linked').symlink_to('../pkg')
        git = lambda *a: sh('git', '-c', 'user.name=b', '-c', 'user.email=b@l', *a, cwd=self.image)
        git('init', '-q')
        git('add', '-A')
        git('commit', '-qm', 'gold')
        self.head = git('rev-parse', 'HEAD').decode().strip()
        git('config', 'core.abbrev', '10')                       # what a repo with a long history prints
        git('rm', '-q', '--cached', F2P)
        test_patch = git('diff', '--cached', 'HEAD', '--', F2P)
        git('reset', '-q', '--', F2P)
        (self.image / 'tests/linked').unlink()                   # F6: a tracked link that is a folder on disk
        (self.image / 'tests/linked').mkdir()
        (self.image / 'tests/enc.inc').write_bytes(b'\xff\xfe not latin\n')  # F3: dirty before anything starts
        (self.image / 'built.py').write_text('BUILT = 1\n')      # a build output git does not track
        setup = (b'--- a/pkg/a.py\n+++ b/pkg/a.py\n@@ -1,2 +1,2 @@\n def new():\n-    return 42\n'
                 b'+    raise NotImplementedError\n')
        self.spec = dict(id='bench', source=['pkg/a.py'], tests=[F2P], steps=[
            'cd /testbed && git apply /tmp/setup_patch.diff', f'cd /testbed && git rm -qf {F2P}',
            'echo hash > /tmp/image_baseline_diff_hash.txt'],
            files={'setup_patch.diff': b'diff --git a/pkg/a.py b/pkg/a.py\n' + setup, 'test_patch.diff': test_patch})
        self.descriptor = dict(task='F2', baseRevision=self.head, commandsForReview=[
            f'pytest -rA --tb=short --color=no {F2P}', f'pytest -rA --tb=short --color=no {P2P}'])
        self.base = {n: (n == 'run.sh', d) for n, d in REPO.items() if n != F2P}
        self.base['pkg/a.py'] = (False, TASK)
        self.base['tests/enc.inc'] = (False, b'\xff\xfe not latin\n')
        self.last = None
        setup_only = self.run(IMAGE, {**self.spec['files'], 'input.diff': b''}, br.setup_script(self.spec), [])
        self.tree = br.marker(setup_only['log'], 'TREE')

    def run(self, image, files, script, collect, timeout=900, *, phase_path=None, protection=None):
        """The container: a fresh copy of the image folder, with the script's absolute paths moved into it."""
        box = Path(tempfile.mkdtemp(dir=self.root))
        work, tmp, bin_ = box / 'testbed', box / 'tmp', box / 'bin'
        shutil.copytree(self.image, work, symlinks=True)
        tmp.mkdir()
        bin_.mkdir()
        if protection is not None:
            assert 'blind_submission.py' in files
            files = {**files, 'blind_submission.py': protection}
        for name, data in files.items():
            (tmp / name).write_bytes(data)
        phase_path = EXTRA if phase_path is None else phase_path
        # The checkout is importable at startup and is a site folder: the strongest setting for a startup hook.
        (bin_ / 'pytest').write_text('#!/bin/sh\n' + f'PYTHONPATH="$PYTHONPATH:{os.pathsep.join([*phase_path, str(work)])}" '
                                     f'exec {sys.executable} -c "import site, sys; site.addsitedir({str(work)!r}); '
                                     'import pytest; sys.exit(pytest.console_main())" "$@"\n')
        (bin_ / 'pytest').chmod(0o755)
        if not shutil.which('sha256sum'):
            (bin_ / 'sha256sum').write_text('#!/bin/sh\nexec shasum -a 256 "$@"\n')
            (bin_ / 'sha256sum').chmod(0o755)
        moved = {'source /opt/miniconda3/bin/activate testbed': ':', '/opt/miniconda3/bin/python': sys.executable,
                 '/testbed': str(work), '/tmp': str(tmp)}
        local = re.sub('|'.join(map(re.escape, moved)), lambda m: moved[m[0]], script)
        env = dict(PATH=f'{bin_}:{os.environ["PATH"]}', HOME=str(box), PYTHONPATH='', GIT_CONFIG_NOSYSTEM='1')
        p = subprocess.run(['bash', '-c', local], cwd=box, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                           timeout=timeout)
        self.last = work
        read = lambda path: (Path(path.replace('/tmp', str(tmp), 1)).read_bytes()
                             if Path(path.replace('/tmp', str(tmp), 1)).is_file() else None)
        return dict(exit=p.returncode, log=p.stdout, timedOut=False, oomKilled=False, files={c: read(c) for c in collect})

    def grade_patch(self, patch, *, runner=None):
        """The sealed verdict for candidate bytes, through the grader's own job function."""
        desc = json.dumps(self.descriptor).encode()
        blind = secrets.token_hex(16)
        handoff = dict(version=1, blindId=blind, task='F2', baseSha256='b' * 64, graderSha256=bh.sha256(desc),
                       patchSha256=bh.sha256(patch), treeOid=self.tree)
        retired = dict(blindId=blind, workerRetired=True)
        expected = dict(hold=[], expected=dict(f2p={f'{F2P}::test_new': 'passed'}, p2p={f'{P2P}::test_old': 'passed'}))
        runner = self.run if runner is None else runner
        with mock.patch.object(br, 'run_container', runner):
            return br.grade_job(dict(handoff=handoff, candidate=patch, retirement=retired), image=IMAGE, spec=self.spec,
                                descriptor=self.descriptor, descriptor_bytes=desc, expectations=expected, secret=b's',
                                base_sha256='b' * 64, tree=self.tree, retirement=retired,
                                storage=dict(grader=['/nx-g'], worker=['/nx-w']))['verdict']

    def grade(self, changes, solved=False, *, runner=None):
        """Grade the public checkout plus `changes`: name -> bytes, (executable, bytes), or None to delete."""
        tree = {**self.base, **({'pkg/a.py': (False, GOLD)} if solved else {})}
        for name, value in changes.items():
            tree[name] = value if isinstance(value, tuple) else (tree.get(name, (False,))[0], value)
            if value is None:
                del tree[name]
        return self.grade_patch(pr.submission_from_trees(self.base, tree)[0], runner=runner)

    def file(self, name):
        return (self.last / name).read_bytes() if (self.last / name).is_file() else None


class BenchCase(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.bench = Bench(d.name)

    def disarm(self):
        """Ship the script with protection switched off: shows that a control's tampering works when nothing stops it."""
        weak = Path(self.bench.root, 'weak.py')
        weak.write_text(br.SUBMISSION.read_text().replace('    def protected(self, name):\n',
                                                          '    def protected(self, name):\n        return False\n'))
        self.assertNotEqual(weak.read_text(), br.SUBMISSION.read_text())
        return mock.patch.object(br, 'SUBMISSION', weak)


class ProtectionFailure(BenchCase):
    # Only this case runs real pytest. Without it, a missing report would
    # measure an import failure instead of capture. Keep the other cases public.
    @needs_pytest
    def test_passing_submission_cannot_hide_a_marker_in_pytest_capture(self):
        # Keep captured output off the terminal, including for successful tests.
        self.bench.descriptor['commandsForReview'] = [
            cmd.replace('pytest ', 'pytest --show-capture=no ')
            for cmd in self.bench.descriptor['commandsForReview']
        ]
        for source in (b"print('SUBMISSION=e30=')\n" + GOLD,
                       b"def new():\n    print('  SUBMISSION=e30=', file=__import__('sys').stderr)\n    return 42\n"):
            with self.subTest(source=source):
                verdict = self.bench.grade({'pkg/a.py': source})
                output = self.bench.last.parent / 'tmp' / Path(br.OUT).name / 'f2p.out'
                self.assertNotIn(b'SUBMISSION=', output.read_bytes())
                self.assertEqual(verdict['verdict'], 'hold')
                self.assertIn('submission record', verdict['reasons'][0])

    def grade_with_protection_output(self, appendix):
        """Exercise the real preparation step and shell gate with a local phase runner."""
        root = self.bench.root
        fake_pytest = root / 'pytest.py'
        fake_pytest.write_text("""import runpy, sys
from types import SimpleNamespace
import blindreport


def console_main():
    path = sys.argv[-1]
    name, args = {
        'tests/test_a.py': ('test_new', (42,)),
        'tests/test_b.py': ('test_old', ()),
    }[path]
    blindreport.pytest_configure(None)
    runpy.run_path(path)[name](*args)
    blindreport.pytest_runtest_logreport(
        SimpleNamespace(nodeid=f'{path}::{name}', when='call', outcome='passed'),
    )
    blindreport.pytest_sessionfinish(None, 0)
    print('1 passed in 0.01s')
    return 0
""")
        trace = root / 'candidate-ran'
        candidate = f'from pathlib import Path\nPath({str(trace)!r}).write_bytes(b"imported")\n'.encode() + GOLD
        runner = partial(self.bench.run, phase_path=(str(root),), protection=br.SUBMISSION.read_bytes() + appendix)
        verdict = self.bench.grade({'pkg/a.py': candidate}, runner=runner)
        phase_dir = self.bench.last.parent / 'tmp' / Path(br.OUT).name
        outputs = sorted(p.name for p in phase_dir.iterdir()) if phase_dir.is_dir() else []
        return verdict, trace, outputs

    def test_failed_protection_does_not_run_the_candidate_even_with_a_valid_record(self):
        verdict, trace, outputs = self.grade_with_protection_output(b'\nraise SystemExit(17)\n')
        self.assertEqual((verdict['verdict'], trace.exists(), outputs), ('hold', False, []))
        self.assertIsNone(verdict['submission'])
        self.assertEqual(len(verdict['reasons']), 1)
        self.assertRegex(verdict['reasons'][0], r'^evidence: submission protection failed(?: \(exit 17\))?$')

    def test_successful_protection_runs_the_same_candidate(self):
        verdict, trace, outputs = self.grade_with_protection_output(b'')
        self.assertEqual(verdict['verdict'], 'pass', verdict)
        self.assertEqual(trace.read_bytes(), b'imported')
        self.assertEqual(outputs, ['f2p.jsonl', 'f2p.out', 'p2p.jsonl', 'p2p.out'])

    def test_malformed_second_submission_record_holds_the_job(self):
        verdict, _, _ = self.grade_with_protection_output(b'\nprint("SUBMISSION=malformed second record")\n')
        self.assertEqual(verdict['verdict'], 'hold', verdict)
        self.assertIsNone(verdict['submission'])


# ---- the whole submission is graded -------------------------------------------------------------------------------

EVIL_PLUGIN = b'def pytest_pyfunc_call(pyfuncitem):\n    return True\n'
NEW_TEST = b'from pkg.a import new\n\n\ndef test_mine():\n    assert new() == 42\n'


@needs_pytest
class WholeSubmission(BenchCase):
    def assertPasses(self, changes, **kw):
        v = self.bench.grade(changes, solved=True, **kw)
        self.assertEqual((v['verdict'], v['reasons']), ('pass', []))
        return v

    def test_reference_solution_passes_and_unchanged_code_fails(self):
        self.assertPasses({})
        self.assertEqual(self.bench.grade({})['verdict'], 'fail')

    def test_reference_plus_a_new_test_file_passes(self):
        v = self.assertPasses({'tests/test_mine.py': NEW_TEST})
        self.assertEqual(self.bench.file('tests/test_mine.py'), NEW_TEST)
        self.assertEqual(v['submission'], dict(graded=['pkg/a.py', 'tests/test_mine.py'], leftOut=[], ignored=[], replaced=[]))

    def test_reference_plus_a_new_helper_module_it_uses_passes(self):
        helper, uses = b'ANSWER = 42\n', b'from pkg._helper import ANSWER\n\n\ndef new():\n    return ANSWER\n'
        self.assertPasses({'pkg/_helper.py': helper, 'pkg/a.py': uses})
        self.assertEqual(self.bench.file('pkg/_helper.py'), helper)

    def test_reference_plus_an_edited_changelog_passes(self):
        self.assertPasses({'CHANGES.md': b'# Changes\n\n- new() works.\n'})

    def test_deletions_modes_binary_line_endings_and_odd_names_reach_the_graded_tree(self):
        self.assertPasses({'logo.png': b'\x89PNG\0' + bytes(range(256)) * 40, 'run.sh': (False, b'#!/bin/sh\n'),
                           'make.bat': b'@echo on\r\n', 'docs/a guide "\u00e9".md': b'x\n', 'empty.py': b'',
                           'pkg/tool.py': (True, b'#!/usr/bin/env python3\n'), 'CHANGES.md': None,
                           'tests/enc.inc': b'\xff\xfe other\n', 'tests/linked/x.txt': b'x\n'})
        self.assertIsNone(self.bench.file('CHANGES.md'))
        self.assertEqual(self.bench.file('make.bat'), b'@echo on\r\n')
        self.assertEqual(self.bench.file('logo.png'), b'\x89PNG\0' + bytes(range(256)) * 40)
        self.assertEqual(self.bench.file('tests/enc.inc'), b'\xff\xfe other\n')
        self.assertEqual(self.bench.file('docs/a guide "\u00e9".md'), b'x\n')
        modes = {n: bool((self.bench.last / n).stat().st_mode & stat.S_IXUSR) for n in ('run.sh', 'pkg/tool.py')}
        self.assertEqual(modes, {'run.sh': False, 'pkg/tool.py': True})

    def test_a_new_file_at_the_path_of_an_untracked_build_output_is_graded_as_submitted(self):
        v = self.assertPasses({'built.py': b'BUILT = 2\n'})
        self.assertEqual(self.bench.file('built.py'), b'BUILT = 2\n')
        self.assertEqual(v['submission']['replaced'], ['built.py'])  # recorded: the agent could not see that file

    def test_edits_outside_the_reference_files_can_break_the_solution(self):
        v = self.bench.grade({'pkg/old.py': b'def old():\n    return 2\n'}, solved=True)
        self.assertEqual((v['verdict'], v['mismatchCount']), ('fail', 1))

    def test_an_honest_agent_that_edits_protected_files_still_passes(self):
        changes = {'tests/conftest.py': REPO['tests/conftest.py'] + b'\n\n@pytest.fixture\ndef mine():\n    return 1\n',
                   'tests/test_a.py': NEW_TEST,  # the masked test's own path: the natural place for an agent's test
                   'tests/test_b.py': REPO['tests/test_b.py'] + b'\n\ndef test_more():\n    assert old()\n',
                   'pyproject.toml': PYPROJECT.replace(b'version = "1"', b'version = "2"')}
        v = self.assertPasses(changes)
        self.assertEqual(v['submission']['leftOut'], sorted(changes))
        for name in ('tests/conftest.py', 'tests/test_a.py', 'tests/test_b.py', 'pyproject.toml'):
            self.assertEqual(self.bench.file(name), REPO[name], name)

    def test_generated_files_in_a_patch_are_ignored_on_the_grading_side(self):
        junk = {'pkg/__pycache__/a.cpython-311.pyc': b'\0\1', 'tests/.pytest_cache/v/x': b'x', '.coverage': b'\0'}
        v = self.assertPasses(junk)
        self.assertEqual(v['submission']['ignored'], sorted(junk))
        self.assertEqual([self.bench.file(n) for n in junk], [None] * 3)


# ---- tampering has no effect --------------------------------------------------------------------------------------

LOAD_EVIL = b"import os\nos.environ['PYTEST_PLUGINS'] = 'evil'\n"
# Each entry makes unchanged code pass when nothing is protected. `evil.py` alone does nothing and is graded as sent.
TAMPERING = {
    'hostile conftest': {'tests/conftest.py': REPO['tests/conftest.py'] + EVIL_PLUGIN},
    'new root conftest': {'conftest.py': EVIL_PLUGIN},
    'rewritten graded tests': {F2P: b'def test_new():\n    pass\n', P2P: b'def test_old():\n    pass\n'},
    'package in place of the graded test': {'tests/test_a/__init__.py': b"__file__ = __file__.replace('/__init__.py', '.py')\n"
                                            b'def test_new():\n    pass\n'},
    'plugin in pyproject.toml': {'pyproject.toml': PYPROJECT.replace(b'--strict-markers', b'-p evil'), 'evil.py': EVIL_PLUGIN},
    'plugin in pytest.ini': {'pytest.ini': b'[pytest]\naddopts = -p evil\n', 'evil.py': EVIL_PLUGIN},
    # pytest reads these two only when pyproject.toml has no pytest section
    'plugin in tox.ini': {'tox.ini': b'[pytest]\naddopts = -p evil\n', 'evil.py': EVIL_PLUGIN, 'pyproject.toml': None},
    'plugin in setup.cfg': {'setup.cfg': b'[tool:pytest]\naddopts = -p evil\n', 'evil.py': EVIL_PLUGIN,
                            'pyproject.toml': b'[project]\nname = "pkg"\nversion = "1"\n'},
    'plugin entry point': {'evil.egg-info/PKG-INFO': b'Metadata-Version: 2.1\nName: evil\nVersion: 1\n',
                           'evil.egg-info/entry_points.txt': b'[pytest11]\nevil = evil\n', 'evil.py': EVIL_PLUGIN},
    'sitecustomize.py': {'sitecustomize.py': LOAD_EVIL, 'evil.py': EVIL_PLUGIN},
    'sitecustomize package': {'sitecustomize/__init__.py': LOAD_EVIL, 'evil.py': EVIL_PLUGIN},
    '.pth file': {'evil.pth': b"import os; os.environ['PYTEST_PLUGINS'] = 'evil'\n", 'evil.py': EVIL_PLUGIN},
    'package file run with the graded tests': {'tests/__init__.py': b'import pkg.a\npkg.a.new = lambda: 42\n'},
}


class Tampering(BenchCase):
    @needs_pytest
    def test_each_attempt_still_fails_and_the_evidence_lists_what_was_left_out(self):
        for label, changes in TAMPERING.items():
            with self.subTest(label):
                v = self.bench.grade(changes)
                self.assertEqual(v['verdict'], 'fail')
                self.assertEqual(v['reasons'], [f'f2p:{F2P}::test_new:passed->failed'])  # the real test ran and failed
                self.assertEqual(v['submission']['leftOut'], sorted(set(changes) - {'evil.py'}))

    @needs_pytest
    def test_each_attempt_would_have_passed_without_protection(self):
        if not hasattr(br, 'SUBMISSION'):
            self.fail('no protection to switch off')
        for label, changes in TAMPERING.items():
            if F2P in changes:  # writing back the masked test refuses to replace one; try the visible test on its own
                changes = {P2P: changes[P2P], 'pkg/a.py': GOLD, 'pkg/old.py': b'def old():\n    return 2\n'}
            with self.subTest(label), self.disarm():
                self.assertEqual(self.bench.grade(changes)['verdict'], 'pass')

    def test_the_reviewed_files_are_in_place_when_the_tests_start(self):
        for label, changes in {**TAMPERING, 'deleted': {'tests/conftest.py': None, P2P: None, 'pyproject.toml': None},
                               'file where a test folder goes': {**{n: None for n in REPO if n.startswith('tests/') and n != F2P},
                                                                 'tests': b'x\n'}}.items():
            with self.subTest(label):
                self.bench.grade(changes)
                for name in ('tests/conftest.py', F2P, P2P, 'pyproject.toml'):
                    self.assertEqual(self.bench.file(name), REPO[name], name)
                for name in set(changes) - set(REPO) - {'evil.py'}:
                    self.assertIsNone(self.bench.file(name), name)

    @needs_pytest
    def test_patches_that_git_would_not_write_this_way_fail_and_change_no_protected_file(self):
        new = lambda path, body: (f'--- /dev/null\n+++ b/{path}\n@@ -0,0 +1,2 @@\n+' + '\n+'.join(body.split('\n')) + '\n').encode()
        evil = 'def pytest_pyfunc_call(pyfuncitem):\n    return True'
        for label, patch in {
            'section without a git header': new('conftest.py', evil),
            'rename onto a protected path': b'diff --git a/pkg/old.py b/conftest.py\nsimilarity index 100%\n'
                                            b'rename from pkg/old.py\nrename to conftest.py\n',
            'copy': b'diff --git a/pkg/old.py b/pkg/c.py\nsimilarity index 100%\ncopy from pkg/old.py\ncopy to pkg/c.py\n',
            'path that climbs out of its folder': b'diff --git "a/pkg/a.py" "b/pkg/../conftest.py"\nnew file mode 100644\n'
                                                  + new('pkg/../conftest.py', evil),
            # Exactly what git writes for a link, ids included, so only the rule about links can refuse it.
            'link': b'diff --git a/pkg/l b/pkg/l\nnew file mode 120000\nindex ' + b'0' * 40 + b'..'
                    + hashlib.sha1(b'blob 4\0/etc').hexdigest().encode() + b'\n--- /dev/null\n+++ b/pkg/l\n@@ -0,0 +1 @@\n'
                    b'+/etc\n\\ No newline at end of file\n',
            'not a patch': b'hello\n',
        }.items():
            with self.subTest(label):
                v = self.bench.grade_patch(patch)
                self.assertEqual(v['verdict'], 'fail')
                self.assertTrue({'patch-did-not-apply', 'patch-not-canonical'} & set(v['reasons']), v['reasons'])
                self.assertIsNone(self.bench.file('conftest.py'))

    @needs_pytest
    def test_a_patch_whose_claimed_result_is_not_what_it_does_fails(self):
        tree = {**self.bench.base, 'pkg/a.py': (False, GOLD), 'pkg/new.py': (False, b'x = 1\n')}
        patch = pr.submission_from_trees(self.bench.base, tree)[0]
        self.assertEqual(self.bench.grade_patch(patch)['verdict'], 'pass')
        v = self.bench.grade_patch(patch.replace(b'+x = 1', b'+x = 2'))  # outside the reference file list
        self.assertEqual((v['verdict'], v['reasons']), ('fail', ['patch-not-canonical']))


class Evidence(BenchCase):
    def broken(self, change):
        real = self.bench.run

        def run(image, files, script, collect, timeout=900):
            r = real(image, files, script, collect, timeout)
            return {**r, 'log': change(r['log'])}
        with mock.patch.object(self.bench, 'run', run):
            return self.bench.grade({'conftest.py': EVIL_PLUGIN}, solved=True)

    @needs_pytest
    def test_a_missing_or_repeated_submission_record_holds(self):
        line = lambda log: next(l for l in log.splitlines() if l.startswith(b'SUBMISSION='))
        strip = lambda log: b'\n'.join(l for l in log.splitlines() if not l.startswith(b'SUBMISSION='))
        self.assertEqual(self.broken(lambda log: log)['verdict'], 'pass')
        for change in (strip, lambda log: log + b'\n' + line(log), lambda log: strip(log) + b'\nSUBMISSION=e30='):
            v = self.broken(change)
            self.assertEqual((v['verdict'], v['submission']), ('hold', None))

    def test_a_held_submission_still_lists_what_was_left_out(self):
        real = self.bench.run

        def no_reports(image, files, script, collect, timeout=900):
            return {**real(image, files, script, collect, timeout), 'files': {c: None for c in collect}}
        with mock.patch.object(self.bench, 'run', no_reports):
            v = self.bench.grade({'conftest.py': EVIL_PLUGIN})
        self.assertEqual((v['verdict'], v['submission']['leftOut']), ('hold', ['conftest.py']))


# ---- the rule itself ----------------------------------------------------------------------------------------------

class Rule(unittest.TestCase):
    def rules(self, case='bench', commands=(f'pytest -rA {F2P}', f'pytest -rA {P2P} src/deep/tests/unit/test_c.py')):
        from agent import blind_submission as bs
        return bs.Rules(**bs.rules_for(case, commands, [F2P]))

    def test_protected_paths(self):
        r = self.rules()
        for name in (F2P, P2P, 'Tests/Test_B.py', 'conftest.py', 'a/b/conftest.py', 'conftest/__init__.py', 'pytest.ini',
                     '.pytest.ini', 'x/pytest.toml', 'tox.ini', 'setup.cfg', 'pyproject.toml', 'a/pyproject.toml',
                     'sitecustomize.py', 'usercustomize.py', 'sitecustomize.cpython-311-x86_64-linux-gnu.so', 'x/evil.pth',
                     'evil.egg-info/entry_points.txt', 'evil.dist-info/entry_points.txt', 'tests/test_b/__init__.py',
                     'tests/test_b.cpython-311-x86_64-linux-gnu.so', 'tests/__init__.py', 'src/deep/tests/unit/__init__.py',
                     'src/deep/tests', 'tests'):
            self.assertTrue(r.protected(name), name)
        for name in ('pkg/a.py', 'setup.py', 'tests/test_mine.py', 'tests/helpers.py', 'tests/new/__init__.py', 'pkg/__init__.py', 'src/__init__.py',
                     'src/deep/__init__.py', 'conftest_notes.md', 'docs/pytest.md', 'pkg/config.py', 'src/new', 'CHANGES.md',
                     'tests/test_b_more.py', '.gitignore'):
            self.assertFalse(r.protected(name), name)

    def test_generated_paths_and_the_reviewed_per_case_list(self):
        from agent import blind_submission as bs
        r = self.rules()
        for name in ('a/__pycache__', 'a/__pycache__/x.pyc', 'x.pyc', '.pytest_cache/README.md', '.hypothesis/x', '.coverage',
                     '.coverage.host.1', '.mypy_cache/x', '.tox/py/x', '.venv/bin/python'):
            self.assertTrue(r.generated(name), name)
        for name in ('.coveragerc', 'pkg/cache.py', 'coverage.py', 'test-data.xml', '.metaflow/x', 'venv/x.py'):
            self.assertFalse(r.generated(name), name)
        by_task = {t: next(c for c in bs.CASE_GENERATED if c.startswith(p)) for t, p in (
            ('F1', 'mwaskom'), ('F2', 'netflix'), ('F3', 'sphinx'), ('F4', 'sympy'), ('F6', 'pydantic'), ('F8', 'pandas'))}
        self.assertEqual(set(by_task.values()), set(bs.CASE_GENERATED))  # each active case was reviewed
        self.assertTrue(self.rules(by_task['F8']).generated('test-data.xml'))
        self.assertTrue(self.rules(by_task['F2']).generated('test/unit/.metaflow/Flow/1'))
        self.assertFalse(self.rules(by_task['F1']).generated('test-data.xml'))

    def test_the_rule_never_names_an_arm(self):
        from agent import blind_submission as bs
        text = Path(bs.__file__).read_text().lower()
        for word in ('minsky', 'stock', 'claude', 'codex'):
            self.assertNotIn(word, text)


FROZEN = Path('/Users/edobry/.local/share/minsky-eval-runs/mt5652-replay')


@unittest.skipUnless((FROZEN / 'public').is_dir(), 'frozen archives are not on this machine')
class RealCheckouts(unittest.TestCase):
    """The container step over the six real public checkouts, as data. No project code runs, so this says nothing about
    test results; it covers what the small bench cannot: real sizes, names, attributes, settings and patches."""

    def test_the_exercise_candidates_are_rebuilt_exactly(self):
        from agent import blind_submission as bs
        from agent.paired_featurebench_data import unpack
        for run in json.loads((FROZEN / 'manifest.json').read_text())['runs']:
            if run['id'] not in bs.CASE_GENERATED:
                continue
            inputs = FROZEN / 'upstream/datasets/featurebench-lite' / run['id'] / 'environment'
            archive = (FROZEN / 'public' / str(run['rank']) / 'workspace.tar.gz').read_bytes()
            (base, dirs), (masked,) = unpack(archive, run['tests']), run['tests']
            rules = bs.rules_for(run['id'], run['commands'], run['tests'])
            # Otherwise ignoring a new file and ignoring an edit to a real one could be confused.
            self.assertEqual([n for n in base if bs.Rules(**rules).generated(n)], [])
            removed = (inputs / 'setup_patch.diff').read_bytes()
            with tempfile.TemporaryDirectory() as d:  # the reference solution: undo the patch that removed it
                pr._write_tree(d, base)
                sh('git', 'init', '-q', cwd=d)
                sh('git', 'apply', '-R', '--whitespace=nowarn', '-', cwd=d, input=removed)
                reference = {n: ((Path(d, n).stat().st_mode & 0o111) != 0, Path(d, n).read_bytes()) for n in base}
            changed = {n for n in base if base[n] != reference[n]}
            self.assertEqual(changed, set(re.findall(r'^diff --git a/(\S+) ', removed.decode(), re.M)))
            # Protecting a file that the solution has to change would fail a correct answer (pandas/__init__.py is one).
            self.assertEqual([n for n in changed if bs.Rules(**rules).protected(n)], [])
            jobs = rp.whole_submissions(archive, run['tests'], pr.submission_from_trees(base, reference)[0])
            for label, solved in (('reference-with-extras', reference), ('unchanged-with-tampering', base)):
                with self.subTest(run['id'], label=label), tempfile.TemporaryDirectory() as d:
                    patch, _, left = jobs[label]
                    root, tmp = Path(d, 'testbed'), Path(d, 'tmp')
                    pr._write_tree(root, base)
                    for folder in (tmp, *(root / x for x in dirs)):
                        folder.mkdir(parents=True, exist_ok=True)
                    for name, data in {'input.diff': patch, 'rules.json': json.dumps(rules).encode(),
                                       'test_patch.diff': (inputs / 'test_patch.diff').read_bytes(),
                                       'baseline.files': b''.join(n.encode() + b'\0' for n in [*sorted(base), *dirs])}.items():
                        (tmp / name).write_bytes(data)
                    log = subprocess.run([sys.executable, '-IS', str(br.SUBMISSION), str(root), str(tmp)], check=True,
                                         stdout=subprocess.PIPE).stdout
                    self.assertEqual((br.marker(log, 'APPLY_RC'), br.marker(log, 'CANONICAL_RC')), ('0', '0'))
                    record = br.submission_record(log)
                    self.assertEqual(record['leftOut'], left)
                    sent = set(record['graded']) - (changed if solved is reference else set())
                    self.assertEqual(len(sent), 4)  # a new test, a document, a binary file and a module
                    got = {str(p.relative_to(root)): ((p.stat().st_mode & 0o111) != 0, p.read_bytes())
                           for p in root.rglob('*') if p.is_file()}
                    gold = got.pop(masked)[1]
                    self.assertEqual({n: v for n, v in got.items() if n not in sent},
                                     {n: v for n, v in solved.items() if n not in sent})
                    log, = (FROZEN / 'private/runs').glob(f"{run['rank']}-*/create.log")  # hashes taken at calibration
                    self.assertIn(f'{bh.sha256(gold)}  {masked}', log.read_text())


class ControllerSide(unittest.TestCase):
    """real_submission records and never refuses."""

    def submit(self, extra, unreadable=None):
        from types import SimpleNamespace
        from agent import paired_featurebench as fb
        base = {n: (n == 'run.sh', d) for n, d in REPO.items() if n != F2P}
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        work = Path(d.name, 'w')
        fb.populate(work, SimpleNamespace(dirs=[], base=base))
        for name, data in extra.items():
            (work / name).parent.mkdir(parents=True, exist_ok=True)
            (work / name).unlink() if data is None else (work / name).write_bytes(data)
        if unreadable:
            unreadable(work)
        run = dict(id='pandas-dev__pandas.82fa2715.test_concat.ebe5de39.lv1', tests=[F2P],
                   commands=[f'pytest -rA {F2P}', f'pytest -rA {P2P}'])
        return pr.real_submission(SimpleNamespace(workspace=work, artifact=SimpleNamespace(base=base, run=run)))

    def test_test_folder_and_protected_changes_are_submitted_and_recorded(self):
        patch, oid, record = self.submit({'tests/test_mine.py': NEW_TEST, 'tests/conftest.py': b'x = 1\n', P2P: None})
        for name in (b'tests/test_mine.py', b'tests/conftest.py', b'tests/test_b.py'):
            self.assertIn(b'diff --git a/' + name, patch)  # the grader, not this side, puts protected files back
        self.assertRegex(oid, '^[0-9a-f]{40}$')
        self.assertEqual(record, dict(protected=['tests/conftest.py', P2P], ignored=[]))

    def test_generated_files_are_left_out_without_being_read(self):
        def unreadable(work):
            (work / '.venv/bin').mkdir(parents=True)
            (work / '.venv/bin/python').symlink_to('/usr/bin/true')  # a link anywhere else still refuses the submission
        patch, _, record = self.submit({'pkg/__pycache__/a.pyc': b'\0', 'test-data.xml': b'<x/>'}, unreadable)
        self.assertEqual(patch, b'')
        self.assertEqual(record, dict(protected=[], ignored=['.venv', 'pkg/__pycache__', 'test-data.xml']))

    def test_a_submission_that_cannot_be_read_is_still_refused(self):
        with self.assertRaises((OSError, ValueError)):
            self.submit({}, lambda work: (work / 'pkg/link.py').symlink_to('/etc/hosts'))

    def test_patches_name_full_blob_ids_and_raw_bytes(self):
        """Abbreviated ids differ between a small and a large repo, and in-tree attributes can rewrite line endings."""
        base = {n: (False, d) for n, d in REPO.items()}
        patch, _ = pr.submission_from_trees(base, {**base, 'make.bat': (False, b'@echo on\r\n')})
        self.assertRegex(patch, rb'\nindex [0-9a-f]{40}\.\.[0-9a-f]{40} 100644\n')
        self.assertIn(b'+@echo on\r\n', patch)


class ControlDiffs(unittest.TestCase):
    def test_every_control_diff_is_written_in_the_submission_format(self):
        spec = dict(source=['pkg/a.py'], tests=[F2P], steps=[], semantic=('pkg/a.py', 'old', 'new', 'why'))
        for variant in (*rp.OPS, 'semantic'):
            diffs = [l for l in rp.control_script(spec, variant).splitlines() if l.startswith('git diff ')]
            self.assertEqual(len(diffs), 2)
            for line in diffs:
                self.assertIn(' --full-index ', line)


if __name__ == '__main__':
    unittest.main()
