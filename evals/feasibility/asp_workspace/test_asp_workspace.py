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
        self.assertIn('git diff --binary', edge.PATCH_CMD)
        self.assertIn(f'diff -ruN -x __pycache__ -x node_modules {edge.BASELINE}', edge.PATCH_CMD)
        self.assertTrue(edge.PATCH_CMD.rstrip().endswith('exit 3; fi'))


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
                synthetic_secrets_in_container=[], solution_or_verifier_files_in_dev_container=[], status='ran')
    codex = copy.deepcopy(prov)
    codex['session']['init_tools'] = None
    codex['session']['advertised'] = [f'asp/{t}' for t in report.EDGE] + sorted(report.CODEX_RESIDUAL)
    grade = lambda r: dict(reward=r, applied=True, verifier_before_upload='absent')
    esc = [(True, 'refused')] * 3
    return dict(
        onboarding={'nodebb': dict(layout='harbor', status='ready', verifier_in_dev='absent',
                                   setup=dict(manual_entries=0, code_changes=0, custom_commands=0,
                                              image_modifications=0, failures=0))},
        tasks={'nodebb': dict(providers={'claude': prov, 'codex': codex},
                              grades=dict(claude=grade(0), codex=grade(0), unpatched=grade(0), reference=grade(1)))},
        hooks={'claude-trusted': dict(edge_escape=esc, edge_escape_reached_container=0, git_log_reached_container=False,
                                      recovered=True, preflight_hook_events=1, startup='proceed'),
               'codex-untrusted': dict(edge_escape=esc, edge_escape_reached_container=0, preflight_hook_events=0,
                                       startup='refused (no host hook ran)'),
               'codex-trusted': dict(edge_escape=esc, edge_escape_reached_container=0, preflight_hook_events=1,
                                     startup='proceed', trust=dict(after=['trusted'])),
               'generated_file_guard': dict(native_write_host_file=dict(decision='deny'))},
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
