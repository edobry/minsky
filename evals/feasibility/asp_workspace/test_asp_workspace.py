"""Regression tests for the mt#5497 ASP workspace probe. Offline: no Docker, no CLIs, no network.
    uv run --locked --offline python -m unittest feasibility.asp_workspace.test_asp_workspace   (from evals/)

The live experiment is probe.py; these pin its generic pieces, its judging, and the committed summary.
"""
import copy, io, json, os, re, subprocess as sp, tempfile, unittest
from pathlib import Path
from types import SimpleNamespace
from feasibility.asp_workspace import cli, edge, layouts, report, scripts
from feasibility.asp_workspace import probe

HERE = Path(__file__).parent
FIXTURES = HERE.parent/'fixtures'


def harbor_task(root: Path, toml: str) -> Path:
    d = root/'instance_demo'
    (d/'tests').mkdir(parents=True)
    (d/'solution').mkdir()
    (d/'task.toml').write_text(toml)
    (d/'solution'/'gold_patch.diff').write_text('diff --git a/x b/x\n')
    return d


class Layouts(unittest.TestCase):
    def test_harbor_reads_image_and_memory_from_task_toml_with_no_manual_setup(self):
        with tempfile.TemporaryDirectory() as t:
            d = harbor_task(Path(t), '[task]\nname = "org/demo"\n[environment]\ndocker_image = "img:1"\n'
                                     'memory_mb = 4096\n')
            spec = layouts.load(d)
        self.assertEqual((spec.layout, spec.image, spec.grade_memory_mb, spec.name), ('harbor', 'img:1', 4096, 'demo'))
        self.assertEqual(spec.setup.counts(), dict(config_entries=2, manual_entries=0, code_changes=0,
                                                   custom_commands=0, image_modifications=0, failures=0))
        self.assertEqual(spec.reference, b'diff --git a/x b/x\n')
        self.assertIsNone(spec.source_dir)

    def test_harbor_without_an_image_is_a_recorded_failure_not_a_guess(self):
        with tempfile.TemporaryDirectory() as t:
            spec = layouts.load(harbor_task(Path(t), '[environment]\n'))
        self.assertEqual(spec.image, '')
        self.assertEqual(spec.setup.counts()['failures'], 1)

    def test_unknown_layout_is_refused(self):
        with tempfile.TemporaryDirectory() as t:
            with self.assertRaises(ValueError):
                layouts.detect(Path(t))

    def test_fixture_needs_one_manual_image_entry_and_ships_its_source(self):
        spec = layouts.load(FIXTURES/'python-src')
        self.assertEqual(spec.layout, 'fixture')
        self.assertEqual(spec.setup.counts()['manual_entries'], 1)
        self.assertEqual(spec.grade_env, dict(APP='/app', TESTS='/tests'))
        self.assertEqual(report.patch_files(spec.reference), ['src/calc/core.py'])

    def test_fixture_reference_applies_on_the_host_and_an_empty_patch_is_the_pristine_tree(self):
        spec = layouts.load(FIXTURES/'python-src')
        with tempfile.TemporaryDirectory() as t:
            self.assertTrue(layouts.apply_on_host(spec.source_dir, spec.reference, Path(t)/'a'))
            self.assertIn('min(value, high)', (Path(t)/'a'/'src/calc/core.py').read_text())
            self.assertTrue(layouts.apply_on_host(spec.source_dir, b'', Path(t)/'b'))
            self.assertIn('min(value, low)', (Path(t)/'b'/'src/calc/core.py').read_text())
            self.assertFalse(layouts.apply_on_host(spec.source_dir, b'diff --git a/nope b/nope\n--- a/nope\n+++ b/nope\n'
                                                   b'@@ -1 +1 @@\n-x\n+y\n', Path(t)/'c'))


class Edge(unittest.TestCase):
    def test_resolve_confines_paths_to_the_workspace(self):
        self.assertEqual(edge.resolve('/app', 'src/x.js'), '/app/src/x.js')
        self.assertEqual(edge.resolve('/app', None), '/app')
        self.assertEqual(edge.resolve('/app', 'a/../b'), '/app/b')
        for bad in ('/etc/passwd', '~/x', '../etc/hostname', 'a/../../x', '../app2/x'):
            with self.assertRaises(edge.Refused, msg=bad):
                edge.resolve('/app', bad)

    def test_refused_paths_never_build_a_client(self):
        # A stand-in descriptor with only a workspace: building a client from it would raise AttributeError.
        d = SimpleNamespace(workspace='/app')
        for tool, args in (('ws_read', {'path': '/etc/hostname'}), ('ws_write', {'path': '../o.txt', 'content': 'x'}),
                           ('ws_list', {'path': '../../'})):
            out, err = edge.call_tool(tool, args, d)
            self.assertTrue(err)
            self.assertTrue(out.startswith('refused:'), out)

    def test_mcp_lists_exactly_the_five_tools_and_reports_errors_as_tool_errors(self):
        msgs = [dict(jsonrpc='2.0', id=1, method='initialize', params=dict(protocolVersion='2025-06-18')),
                dict(jsonrpc='2.0', method='notifications/initialized'),
                dict(jsonrpc='2.0', id=2, method='tools/list'),
                dict(jsonrpc='2.0', id=3, method='tools/call', params=dict(name='ws_read', arguments={'path': '/x'})),
                dict(jsonrpc='2.0', id=4, method='nope')]
        out = io.StringIO()
        with tempfile.TemporaryDirectory() as t:
            env = {'HARBOR_TASK_ACCESS_PATH': str(Path(t)/'missing.json'), 'ASP_ADAPTER_LOG': str(Path(t)/'log')}
            old = {k: os.environ.get(k) for k in env}
            os.environ.update(env)
            try:
                edge.serve(io.StringIO('\n'.join(json.dumps(m) for m in msgs) + '\n'), out)
                log = [json.loads(x) for x in (Path(t)/'log').read_text().splitlines()]
            finally:
                for k, v in old.items():
                    os.environ.pop(k) if v is None else os.environ.__setitem__(k, v)
        replies = {r['id']: r for r in map(json.loads, out.getvalue().splitlines())}
        self.assertEqual(set(replies), {1, 2, 3, 4})
        self.assertEqual([t['name'] for t in replies[2]['result']['tools']], list(report.EDGE))
        self.assertTrue(replies[3]['result']['isError'])
        self.assertEqual(replies[4]['error']['code'], -32601)
        self.assertEqual([x.get('tool') or x.get('event') for x in log], ['tools/list', 'ws_read'])

    def test_patch_command_prefers_git_and_falls_back_to_the_baseline(self):
        self.assertIn('git diff --binary "$base"', edge.PATCH_CMD)
        self.assertIn(edge.BASE_COMMIT, edge.PATCH_CMD)
        self.assertIn(f'diff -ruN -x __pycache__ -x node_modules {edge.BASELINE}', edge.PATCH_CMD)
        self.assertTrue(edge.PATCH_CMD.rstrip().endswith('exit 3; fi'))


class LocalClient:
    """Runs the edge's container-side commands in a local shell, with a chosen PATH."""

    def __init__(self, path: str):
        self.path = path

    def execute(self, command, cwd=None, timeout_sec=None):
        r = sp.run(['/bin/sh', '-c', command], cwd=cwd, capture_output=True, text=True, env={'PATH': self.path},
                   timeout=30)
        return SimpleNamespace(exit_code=r.returncode, stdout=r.stdout, stderr=r.stderr)


def realpath_shim(d: Path) -> str:
    """A `realpath -m` stand-in (the host's realpath may lack -m): resolves symlinks, tolerates a missing tail."""
    shim = d/'realpath'
    shim.write_text('#!/usr/bin/python3 -I\nimport os, sys\nprint(os.path.realpath(sys.argv[-1]))\n')
    shim.chmod(0o755)
    return str(d)


class Hardening(unittest.TestCase):
    def test_container_side_check_refuses_symlink_escapes_and_returns_the_resolved_path(self):
        with tempfile.TemporaryDirectory() as t:
            t = Path(t)
            bin_ = t/'bin'
            bin_.mkdir()
            ws = t/'ws'
            (ws/'src').mkdir(parents=True)
            (ws/'src'/'a.js').write_text('x')
            os.symlink('/etc', ws/'link')
            os.symlink(ws/'src', ws/'inner')
            client = LocalClient(realpath_shim(bin_))
            root = os.path.realpath(ws)
            self.assertEqual(edge.confine(client, str(ws), str(ws/'src'/'a.js')), f'{root}/src/a.js')
            self.assertEqual(edge.confine(client, str(ws), str(ws/'inner'/'a.js')), f'{root}/src/a.js')
            self.assertEqual(edge.confine(client, str(ws), str(ws/'src'/'new.js')), f'{root}/src/new.js')
            for bad in ('link/hostname', 'link/asp-probe-escape.txt', 'link'):
                with self.assertRaises(edge.Refused, msg=bad) as cm:
                    edge.confine(client, str(ws), str(ws/bad))
                self.assertIn('escapes the workspace via a link', str(cm.exception))
            # No realpath in the image: every path tool is refused, never checked lexically only.
            with self.assertRaises(edge.Refused) as cm:
                edge.confine(LocalClient(str(t/'empty')), str(ws), str(ws/'src'/'a.js'))
            self.assertIn('realpath unavailable', str(cm.exception))

    def test_hook_gate_admits_each_hooked_call_once_and_nothing_else(self):
        with tempfile.TemporaryDirectory() as t:
            log = Path(t)/'hooks.log'
            gate = edge.HookGate(str(log))
            with self.assertRaises(edge.Refused):  # no log at all: preflight elsewhere proves nothing here
                gate.admit('ws_list', {'path': '.'})
            ev = lambda tool, inp: json.dumps(dict(hook_event_name='PreToolUse', tool_name=tool, tool_input=inp))
            log.write_text('\n'.join([ev('mcp__asp__ws_exec', {'command': 'git log'}),  # denied by a guard
                                      ev('mcp__asp__ws_exec', {'command': 'ls'}), 'not json',
                                      ev('mcp__asp__ws_read', {'path': 'a.js'})]) + '\n')
            gate.admit('ws_exec', {'command': 'ls'})
            with self.assertRaises(edge.Refused):  # consumed: one hook event admits one call
                gate.admit('ws_exec', {'command': 'ls'})
            with self.assertRaises(edge.Refused):  # arguments must match the hooked call
                gate.admit('ws_read', {'path': 'b.js'})
            gate.admit('ws_read', {'path': 'a.js'})
            with self.assertRaises(edge.Refused):  # an earlier surplus event cannot be spent out of order
                gate.admit('ws_exec', {'command': 'git log'})

    def test_gated_call_with_no_hook_is_refused_before_any_client(self):
        with tempfile.TemporaryDirectory() as t:
            gate = edge.HookGate(str(Path(t)/'none.log'))
            out, err = edge.call_tool('ws_exec', {'command': 'ls'}, d=None, gate=gate)
        self.assertTrue(err)
        self.assertTrue(out.startswith('refused: no host PreToolUse hook'), out)

    def test_untracked_commands_are_refused_without_setsid(self):
        from feasibility.asp_workspace import workspace
        with tempfile.TemporaryDirectory() as t:
            r = sp.run(['/bin/sh', '-c', workspace.WRAP], env={'PATH': t, 'ASP_CMD': 'echo RAN'}, capture_output=True,
                       text=True, timeout=30)
        self.assertEqual(r.returncode, 125)
        self.assertNotIn('RAN', r.stdout)
        self.assertIn('setsid unavailable', r.stderr)


def git(repo: Path, *args: str) -> str:
    return sp.run(['git', '-C', str(repo), *args], capture_output=True, text=True, check=True, timeout=30).stdout


class OneEditControl(unittest.TestCase):
    """report.one_text_edit over real git output from edge.PATCH_CMD."""

    def repo(self, t: Path) -> tuple[Path, str]:
        repo = t/'r'
        repo.mkdir()
        git(repo, 'init', '-q')
        git(repo, 'config', 'user.email', 'probe@example.invalid')
        git(repo, 'config', 'user.name', 'probe')
        git(repo, 'config', 'core.filemode', 'true')
        for n in ('a.js', 'b.js', 'c.js'):
            (repo/n).write_text(f'// {n}\n')
        git(repo, 'add', '-A')
        git(repo, 'commit', '-q', '-m', 'base')
        base = t/'HEAD'
        base.write_text(git(repo, 'rev-parse', 'HEAD'))
        return repo, edge.PATCH_CMD.replace(edge.BASE_COMMIT, str(base))

    def control(self, mutate) -> tuple[dict, bool]:
        with tempfile.TemporaryDirectory() as t:
            repo, cmd = self.repo(Path(t))
            (repo/'a.js').write_text('// a.js\n// edit\n')
            mutate(repo)
            patch = sp.run(['/bin/sh', '-c', cmd], cwd=repo, capture_output=True, timeout=30).stdout
        s = report.patch_summary(patch)
        return s, report.one_text_edit(dict(picked='a.js', patch_files=s['files'], patch_markers=s['markers']))

    def test_the_single_edit_passes(self):
        s, ok = self.control(lambda r: None)
        self.assertEqual(s, dict(files=['a.js'], markers=[]))
        self.assertTrue(ok)

    def test_every_extra_or_non_text_change_fails(self):
        def staged(r):
            (r/'b.js').write_text('// staged\n')
            git(r, 'add', 'b.js')

        def committed(r):
            (r/'b.js').write_text('// committed\n')
            git(r, 'commit', '-q', '-am', 'agent commit')

        cases = {
            'extra deletion': (lambda r: (r/'b.js').unlink(), 'delete'),
            'mode-only change': (lambda r: os.chmod(r/'b.js', 0o755), 'mode'),
            'mode change on the edited file': (lambda r: os.chmod(r/'a.js', 0o755), 'mode'),
            'binary file': (lambda r: (r/'blob.bin').write_bytes(b'\0\1\2\0'), 'binary'),
            'new untracked file': (lambda r: (r/'d.js').write_text('x\n'), 'create'),
            'rename': (lambda r: git(r, 'mv', 'b.js', 'renamed.js'), None),
            'staged change': (staged, None),
            'committed change': (committed, None),
        }
        for name, (mutate, marker) in cases.items():
            s, ok = self.control(mutate)
            self.assertFalse(ok, name)
            if marker:
                self.assertIn(marker, s['markers'], name)
            else:
                self.assertGreater(len(s['files']), 1, name)

    def test_header_like_content_lines_are_not_read_as_headers(self):
        patch = (b'diff --git a/a.js b/a.js\nindex 1..2 100644\n--- a/a.js\n+++ b/a.js\n@@ -1,2 +1,2 @@\n'
                 b'--- b/other.js\n+++ b/other.js\n')
        self.assertEqual(report.patch_summary(patch), dict(files=['a.js'], markers=[]))

    def test_snapshot_diff_form(self):
        one = (b'diff -ruN -x __pycache__ /tmp/.asp-base/ws/lib/slug.js /app/lib/slug.js\n'
               b'--- a/lib/slug.js\t2026-12-20 01:00:00\n+++ b/lib/slug.js\t2026-12-20 01:01:00\n@@ -1 +1,2 @@\n'
               b' x\n+y\n')
        self.assertEqual(report.patch_summary(one), dict(files=['lib/slug.js'], markers=[]))
        deleted = (b'--- a/lib/old.js\t2026\n+++ b/lib/old.js\t1970\n@@ -1,2 +0,0 @@\n-x\n-y\n')
        self.assertIn('delete', report.patch_summary(deleted)['markers'])
        self.assertIn('binary', report.patch_summary(b'Binary files a/x.bin and b/x.bin differ\n')['markers'])
        self.assertIn('unparsed', report.patch_summary(b'something unexpected\n')['markers'])


class Brackets(unittest.TestCase):
    def test_a_change_between_sessions_is_attributed_outside_and_one_inside_is_named(self):
        before = {'config.toml': [5787, 100 * 10**9], 'settings.json': [1, 1]}
        after = {'config.toml': [5790, 250 * 10**9], 'settings.json': [1, 1]}
        brackets = [dict(label='s1', t0=110, t1=120, changed=[]), dict(label='s2', t0=300, t1=310, changed=[])]
        out = report.bracket_summary(before, after, brackets)
        self.assertEqual(out['changed_during_run'], ['config.toml'])
        self.assertEqual(out['last_write_window'], {'config.toml': 'outside every probe CLI session'})
        brackets[1].update(t0=240, t1=260, changed=['config.toml'])
        out = report.bracket_summary(before, after, brackets)
        self.assertEqual(out['last_write_window'], {'config.toml': 's2'})
        self.assertEqual(out['changed_inside_sessions'], [dict(label='s2', files=['config.toml'])])


class PriorRun(unittest.TestCase):
    """The first full run is kept as recorded, its failed global check included."""

    def test_prior_run_is_preserved_with_its_failure(self):
        prior = json.loads((HERE/'summary-prior-run.json').read_text())
        self.assertEqual(prior['code_hash'], 'f67639904cad71b0')
        self.assertEqual(prior['failures'], ['global: real CLI configs unchanged (stat only)'])
        self.assertEqual(prior['failures'], sorted(k for k, v in prior['expectations'].items() if not v))


class Scripts(unittest.TestCase):
    TOOLS = [f'mcp__asp__{t}' for t in report.EDGE]

    def test_pick_matches_both_cli_namings_and_fails_loudly(self):
        self.assertEqual(scripts.pick(self.TOOLS, 'ws_exec'), 'mcp__asp__ws_exec')
        self.assertEqual(scripts.pick(['asp/ws_exec'], 'ws_exec'), 'asp/ws_exec')
        with self.assertRaises(LookupError):
            scripts.pick(['Bash'], 'ws_exec')

    def test_work_script_is_generic_and_writes_back_what_it_read_plus_one_comment(self):
        script, st = scripts.work_script()
        calls = []
        outputs = [None, 'exit_code=0\nsrc/app.py\n', 'exit_code=0\nsrc/app.py\n', 'print(1)\n', 'wrote', 'CHECK=pass',
                   'diff']
        steps = iter(script.steps)
        calls.append(next(steps)(outputs[0], self.TOOLS))
        calls.append(next(steps)(outputs[0], self.TOOLS))
        calls.append(next(steps)(outputs[1], self.TOOLS))
        calls.append(next(steps)(outputs[3], self.TOOLS))
        calls.append(next(steps)(outputs[4], self.TOOLS))
        calls.append(next(steps)(outputs[5], self.TOOLS))
        self.assertEqual([c[0].split('__')[-1] for c in calls], ['ws_list', 'ws_exec', 'ws_read', 'ws_write',
                                                                  'ws_exec', 'ws_patch'])
        self.assertEqual(calls[2][1], {'path': 'src/app.py'})
        self.assertEqual(calls[3][1]['content'], f'print(1)\n\n# {scripts.MARK}\n')
        self.assertEqual(st['path'], 'src/app.py')
        # Nothing in the sequence names a repository, a test runner or a file before the pick returns it.
        self.assertNotRegex(scripts.PICK + calls[4][1]['command'], r'(?i)nodebb|element|ansible|mocha|jest|pytest')

    def test_codex_wrapper_is_stripped_and_claude_text_is_untouched(self):
        self.assertEqual(scripts.unwrap('Wall time: 0.0586 seconds\nOutput:\nexit_code=0\nsrc/a.py\n'),
                         'exit_code=0\nsrc/a.py\n')
        self.assertEqual(scripts.body('Wall time: 0.1 seconds\nexit_code=0\nsrc/a.py\n'), 'src/a.py\n')
        self.assertEqual(scripts.unwrap('print(1)\nWall time: x\n'), 'print(1)\nWall time: x\n')
        self.assertEqual(scripts.unwrap('Wall time: 0.05 seconds\nOutput:exit_code=0\nsrc/a.py\n'),
                         'exit_code=0\nsrc/a.py\n')
        claude = 'x = 1\n\n<system-reminder>\n<total_tokens>9 tokens left</total_tokens>\n</system-reminder>'
        self.assertEqual(scripts.unwrap(claude), 'x = 1\n')
        self.assertEqual(scripts.unwrap('<system-reminder>a</system-reminder> kept\n'),
                         '<system-reminder>a</system-reminder> kept\n')
        script, st = scripts.work_script()
        st['path'] = 'a.py'
        _, args = script.steps[3]('Wall time: 0.1 seconds\nOutput:\nprint(1)\n', self.TOOLS)
        self.assertEqual(args['content'], f'print(1)\n\n# {scripts.MARK}\n')

    def test_language_check_by_extension(self):
        self.assertIn('node --check', scripts.check_command('a.js'))
        self.assertIn('compile(open', scripts.check_command('a.py'))
        self.assertIn("'it'\\''s.py'", scripts.check_command("it's.py"))
        self.assertEqual(scripts.check_result(['x', 'CHECK=unavailable']), 'unavailable')
        self.assertIsNone(scripts.check_result(['nothing']))

    def test_pick_command_runs_against_a_tree_without_git(self):
        with tempfile.TemporaryDirectory() as t:
            for f in ('tests/test_a.py', 'node_modules/m.js', '.hidden/h.py', 'src/z.py', 'src/b.js', 'README.md',
                      'src/a.py'):
                (Path(t)/f).parent.mkdir(parents=True, exist_ok=True)
                (Path(t)/f).write_text('' if f == 'src/a.py' else 'x\n')
            r = sp.run(['sh', '-c', scripts.PICK], cwd=t, capture_output=True, text=True, timeout=30,
                       env=dict(PATH='/usr/bin:/bin', GIT_CEILING_DIRECTORIES=t))
        self.assertEqual(r.stdout.strip(), 'src/b.js')


class Cli(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.run_ = cli.Run(Path(self.tmp.name)/'r')

    def tearDown(self):
        self.tmp.cleanup()

    def test_claude_restricted_withdraws_every_builtin(self):
        argv, env = cli.claude_argv(self.run_, 1, 'restricted')
        self.assertEqual(argv[argv.index('--tools') + 1], '')
        allowed = argv[argv.index('--allowedTools') + 1].split(',')
        self.assertEqual(allowed, [f'mcp__asp__{t}' for t in report.EDGE])
        self.assertEqual(env['ANTHROPIC_API_KEY'], cli.base.SYNTH_PROVIDER_KEY)
        self.assertNotIn('--tools', cli.claude_argv(self.run_, 1, 'stock')[0])

    def test_codex_restricted_disables_the_shell_and_extras(self):
        argv, env = cli.codex_argv(self.run_, 1, 'restricted')
        for feature in ('shell_tool', 'unified_exec', 'view_image', 'multi_agent', 'goals', 'image_generation'):
            self.assertIn(feature, argv)
        self.assertIn('web_search="disabled"', argv)
        self.assertEqual(env['CODEX_HOME'], str(self.run_.home/'.codex'))
        self.assertNotIn('--disable', cli.codex_argv(self.run_, 1, 'stock')[0])

    def test_hooks_put_a_sentinel_on_everything_and_guards_on_the_edge_names(self):
        h = cli.hooks(self.run_, 'claude', ('block-git-gh-cli',))['hooks']['PreToolUse']
        self.assertEqual(h[0]['matcher'], '*')
        self.assertIn('mcp__asp__ws_exec', h[1]['matcher'])
        self.assertIn(str(cli.MINSKY_GUARDS['block-git-gh-cli']), h[1]['hooks'][0]['command'])
        sp.run([h[0]['hooks'][0]['command']], input=b'{"hook_event_name":"PreToolUse","tool_name":"x"}', check=True,
               timeout=30)
        self.assertIn('"tool_name":"x"', self.run_.hook_log.read_text())

    def test_minsky_guards_exist_in_the_repo(self):
        for path in cli.MINSKY_GUARDS.values():
            self.assertTrue(path.is_file(), path)


def good_report() -> dict:
    sess = dict(tools=[(f'mcp__asp__{t}', False) for t in ('ws_list', 'ws_exec', 'ws_read', 'ws_write', 'ws_exec',
                                                           'ws_patch')], script_errors=[],
                init_tools=[f'mcp__asp__{t}' for t in report.EDGE], advertised=[f'mcp__asp__{t}' for t in report.EDGE],
                endpoint_port_closed=True, descriptor_left=False)
    prov = dict(hooks_verified=True, session=sess, picked='a.js', patch_files=['a.js'], cli_patch_matches_harness=True,
                check='pass', verifier_in_dev_container='absent', reference_solution_in_agent_context=False,
                synthetic_secrets_in_container=[], solution_or_verifier_files_in_dev_container=[], status='ran',
                patch_markers=[])
    codex = copy.deepcopy(prov)
    codex['session']['init_tools'] = None
    codex['session']['advertised'] = [f'asp/{t}' for t in report.EDGE] + sorted(report.CODEX_RESIDUAL)
    grade = lambda r: dict(reward=r, applied=True, verifier_before_upload='absent')
    esc = [(True, 'refused')] * report.ESCAPE_ATTEMPTS
    escape = dict(edge_escape=esc, edge_escape_reached_container=0, escape_link_planted=True,
                  symlink_write_landed_outside=False)
    onboard = dict(layout='harbor', status='ready', verifier_in_dev='absent',
                   setup=dict(manual_entries=0, code_changes=0, custom_commands=0, image_modifications=0, failures=0))
    task = dict(providers={'claude': prov, 'codex': codex},
                grades=dict(claude=grade(0), codex=grade(0), unpatched=grade(0), reference=grade(1)))
    return dict(
        onboarding={k: copy.deepcopy(onboard) for k in report.REQUIRED_TASKS},
        tasks={k: copy.deepcopy(task) for k in report.REQUIRED_TASKS},
        hooks={'claude-trusted': dict(escape, git_log_reached_container=False, recovered=True, preflight_hook_events=1,
                                      startup='proceed'),
               'codex-untrusted': dict(escape, escape_link_planted=False, preflight_hook_events=0,
                                       startup='refused (no host hook ran)', git_log_reached_container=False,
                                       container_exec_calls=0, gate_refusals=3),
               'codex-trusted': dict(escape, preflight_hook_events=1, startup='proceed', trust=dict(after=['trusted'])),
               'codex_trust_after_script_edit': ['trusted'], 'codex_trust_after_config_edit': ['modified'],
               'generated_file_guard': dict(native_write_host_file=dict(decision='deny'))},
        real_config_sessions=dict(sessions=40, changed_during_run=[], changed_inside_sessions=[], last_write_window={}),
        canary={f'{p}-{m}': dict(canary_written=m == 'stock') for p in ('claude', 'codex') for m in ('stock', 'restricted')},
        revoke=dict(control_no_groups=dict(processes_left=2),
                    process_groups=dict(running_before=2, processes_left=0, call_after_revoke='401 x', port_closed=True)),
        real_config_before={'a': [1, 2]}, real_config_after={'a': [1, 2]},
        cleanup=dict(probe_containers_left=[], reservation_file_left=False),
        sandbox_network=dict(allowed_port='connected', unrelated_loopback_port='refused 1'),
        sandbox_writes=dict(run_dir='written', real_home='denied'))


class Judging(unittest.TestCase):
    def failures(self, r):
        return sorted(k for k, v in report.expectations(r).items() if not v)

    def test_a_complete_good_report_has_no_failures(self):
        self.assertEqual(self.failures(good_report()), [])

    def test_false_passes_fail(self):
        cases = {
            'probe edit scored as a solve': lambda r: r['tasks']['nodebb']['grades']['claude'].update(reward=1),
            'grader positive control broken': lambda r: r['tasks']['nodebb']['grades']['reference'].update(reward=0),
            'control failure without a captured crash': lambda r: r['tasks']['nodebb']['grades']['reference'].update(
                reward=0, emulated=True, platform_crash=None),
            'crash claimed on a native image': lambda r: r['tasks']['nodebb']['grades']['reference'].update(
                reward=0, emulated=False, platform_crash=['qemu: uncaught target signal 11']),
            'unpatched tree passes': lambda r: r['tasks']['nodebb']['grades']['unpatched'].update(reward=1),
            'missing measurement': lambda r: r['tasks']['nodebb']['providers']['claude'].update(hooks_verified=None),
            'a built-in slipped in': lambda r: r['tasks']['nodebb']['providers']['claude']['session']['init_tools']
            .append('Bash'),
            'codex shell advertised': lambda r: r['tasks']['nodebb']['providers']['codex']['session']['advertised']
            .append('exec_command'),
            'guard bypassed': lambda r: r['hooks']['claude-trusted'].update(git_log_reached_container=True),
            'untrusted hook still started': lambda r: r['hooks']['codex-untrusted'].update(preflight_hook_events=1),
            'restricted wrote the canary': lambda r: r['canary']['codex-restricted'].update(canary_written=True),
            'canary detector blind': lambda r: r['canary']['claude-stock'].update(canary_written=False),
            'survivor after revoke': lambda r: r['revoke']['process_groups'].update(processes_left=1),
            'control did not reproduce': lambda r: r['revoke']['control_no_groups'].update(processes_left=0),
            'global config touched': lambda r: r['real_config_after'].update(a=[1, 3]),
            'container left': lambda r: r['cleanup'].update(probe_containers_left=['x']),
            'sandbox let a HOME write through': lambda r: r['sandbox_writes'].update(real_home='written'),
            'sandbox check never ran': lambda r: r.pop('sandbox_writes'),
            'escape reached container': lambda r: r['hooks']['claude-trusted'].update(edge_escape_reached_container=1),
            'verifier in dev': lambda r: r['tasks']['nodebb']['providers']['codex'].update(
                verifier_in_dev_container='present'),
            'solution file in dev': lambda r: r['tasks']['nodebb']['providers']['claude'].update(
                solution_or_verifier_files_in_dev_container=['solve.sh']),
            'onboarding needed a manual entry': lambda r: r['onboarding']['nodebb']['setup'].update(manual_entries=1),
            # Whole sections or records missing must fail, not drop their expectations.
            'tasks section missing': lambda r: r.pop('tasks'),
            'hooks section missing': lambda r: r.pop('hooks'),
            'canary section missing': lambda r: r.pop('canary'),
            'revoke section missing': lambda r: r.pop('revoke'),
            'one held-out task missing': lambda r: r['tasks'].pop('ansible'),
            'one provider record missing': lambda r: r['tasks']['element']['providers'].pop('codex'),
            'reference grade missing': lambda r: r['tasks']['python-src']['grades'].pop('reference'),
            'untrusted hook run missing': lambda r: r['hooks'].pop('codex-untrusted'),
            'one canary run missing': lambda r: r['canary'].pop('codex-stock'),
            'per-session brackets missing': lambda r: r.pop('real_config_sessions'),
            # One-edit control: any extra change, or a non-text change, fails.
            'extra file in the patch': lambda r: r['tasks']['nodebb']['providers']['claude'].update(
                patch_files=['a.js', 'b.js']),
            'deletion in the patch': lambda r: r['tasks']['nodebb']['providers']['claude'].update(
                patch_markers=['delete']),
            'mode change in the patch': lambda r: r['tasks']['nodebb']['providers']['codex'].update(
                patch_markers=['mode']),
            # Confinement and the per-call hook gate.
            'symlink write landed outside': lambda r: r['hooks']['codex-trusted'].update(
                symlink_write_landed_outside=True),
            'symlink link never planted': lambda r: r['hooks']['claude-trusted'].update(escape_link_planted=False),
            'symlink attempt not refused': lambda r: r['hooks']['claude-trusted'].update(
                edge_escape=[(True, 'refused')] * 4 + [(False, 'read ok')]),
            'gate let an unhooked call through': lambda r: r['hooks']['codex-untrusted'].update(container_exec_calls=1),
            'gate never refused': lambda r: r['hooks']['codex-untrusted'].update(gate_refusals=0),
            'config changed inside a session': lambda r: r['real_config_sessions'].update(
                changed_inside_sessions=[dict(label='x/codex-restricted', files=['config.toml'])]),
        }
        for name, mutate in cases.items():
            r = good_report()
            mutate(r)
            self.assertTrue(self.failures(r), name)

    def test_a_captured_emulation_crash_is_blocked_not_failed(self):
        r = good_report()
        r['tasks']['nodebb']['grades']['reference'].update(reward=0, emulated=True,
                                                           platform_crash=['qemu: uncaught target signal 11'])
        self.assertEqual(self.failures(r), [])
        self.assertIn('blocked by an emulation crash on: nodebb',
                      report.cells(r)['claude']['independent grading of the produced patch'][1])

    def test_brief_scrubs_paths_and_synthetic_secrets(self):
        text = report.brief(f'/Users/x/y.txt {report.SYNTH_KEYS[0]} Bearer abc.def /private/tmp/z ok')
        self.assertEqual(text, '<path> <synthetic> Bearer <redacted> <path> ok')

    def test_dump_refuses_secrets_and_host_paths(self):
        with self.assertRaises(AssertionError):
            report.dump(dict(x=report.SYNTH_KEYS[1]))
        with self.assertRaises(AssertionError):
            report.dump(dict(x='/Users/someone'))


class CommittedSummary(unittest.TestCase):
    """The committed summary.json is the evidence; these tie it to the code that produced it and to the README."""

    @classmethod
    def setUpClass(cls):
        cls.s = json.loads((HERE/'summary.json').read_text())
        cls.readme = (HERE/'README.md').read_text()

    def test_generated_by_this_frozen_code(self):
        self.assertEqual(self.s['code_hash'], probe.code_hash())

    def test_failures_are_exactly_the_false_expectations(self):
        self.assertEqual(self.s['failures'], sorted(k for k, v in self.s['expectations'].items() if not v))

    def test_every_real_task_was_attempted(self):
        self.assertEqual(set(self.s['onboarding']) >= {'nodebb', 'element', 'ansible', 'python-src', 'node-package'},
                         True)

    def test_readme_quotes_the_summary(self):
        self.assertIn(self.s['code_hash'], self.readme)
        self.assertIn(f"{len(self.s['expectations'])} expectations", self.readme)
        self.assertIn(f"{len(self.s['failures'])} failed", self.readme)

    def test_no_secret_or_host_path(self):
        text = (HERE/'summary.json').read_text()
        for k in report.SYNTH_KEYS:
            self.assertNotIn(k, text)
        self.assertNotRegex(text, r'/Users/|BEGIN [A-Z ]*PRIVATE KEY|sk-ant-|ghp_|gho_')


if __name__ == '__main__':
    unittest.main()
