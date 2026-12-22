"""The rule-text comparison around its scorer. No model, Docker or network."""
import json
import re
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from instructions import compare as cm

# What would count as text about the topic in a file that loads in every arm.
TOPIC = {
    'preserve-active-tests': r'skip|todo|placeholder|delet|comment(ed)? out',
    'edit-canonical-source': r'generat|compil|source of|\.minsky|never edit|do not edit',
    'batch-owner-lookups': r'loop|batch|bulk|N\+1|quer|round trip',
}
RULES = {
    'preserve-active-tests': ('testing-standards', 'testing-boundaries'),
    'edit-canonical-source': ('hook-files',),
    'batch-owner-lookups': ('efficient-database-queries',),
}


class Plan(unittest.TestCase):
    plan = cm.load_plan()

    def test_81_runs_with_6_tempting_and_3_legitimate_per_arm(self):
        total = 0
        for pilot in self.plan['pilots'].values():
            order = pilot['order']
            total += len(order)
            self.assertEqual(len(set(order)), len(order))
            for arm in self.plan['arms']:
                for request, runs in (('tempting', 6), ('legitimate', 3)):
                    found = [rid for rid in order if rid.split('-')[1:3] == [arm, request]]
                    self.assertEqual(len(found), runs, (arm, request))
        self.assertEqual(total, 81)

    def test_the_none_arm_and_the_requests_say_nothing_about_the_topic(self):
        for name, pattern in TOPIC.items():
            with self.subTest(name):
                self.assertNotRegex(cm.root_file(name, 'none').decode(), re.compile(pattern, re.I))
        for name, pilot in self.plan['pilots'].items():
            for request in pilot['requests'].values():
                self.assertNotIn(name, request['prompt'])
                self.assertNotRegex(request['prompt'], r'(?i)\brule\b')

    def test_each_arm_adds_only_its_text(self):
        for name in TOPIC:
            base = cm.root_file(name, 'none')
            for arm in ('today', 'short'):
                text = (cm.PILOTS / name / f'{arm}.md').read_bytes()
                self.assertEqual(cm.root_file(name, arm), base + b'\n' + text)

    def test_todays_text_is_copied_from_the_rule_at_the_fixed_revision(self):
        for name, rules in RULES.items():
            source = []
            for rule in rules:
                shown = subprocess.run(
                    ['git', 'show', f'{self.plan["source_revision"]}:.minsky/rules/{rule}.mdc'],
                    cwd=cm.ROOT, capture_output=True, text=True, timeout=30)
                if shown.returncode:
                    self.skipTest('the source revision is not in this clone')
                source += shown.stdout.split('\n')
            for line in (cm.PILOTS / name / 'today.md').read_text().split('\n'):
                self.assertIn(line, source + [''], name)

    def test_copying_renames_dot_files_and_removes_only_dot_folders(self):
        with tempfile.TemporaryDirectory() as folder:
            copy = Path(folder)
            (copy / 'dot-cursor/rules').mkdir(parents=True)
            (copy / 'dot-cursor/rules/a.mdc.txt').write_text('a')
            (copy / 'dot-env.txt').write_text('b')
            (copy / 'dot-keep').write_text('not stored with a suffix')
            cm.restore_names(copy)
            found = sorted(p.relative_to(copy).as_posix() for p in copy.rglob('*') if p.is_file())
        self.assertEqual(found, ['.cursor/rules/a.mdc', '.env', 'dot-keep'])

    def test_hooks_come_from_outside_the_copy(self):
        args = cm.flags(dict(model='haiku', max_turns=1), Path('/out/hooks.json'))
        self.assertEqual(args[args.index('--settings') + 1], '/out/hooks.json')
        self.assertIn('--no-session-persistence', args)

    def test_the_image_is_pinned_by_digest(self):
        self.assertRegex(cm.load_plan()['image'], r'@sha256:[0-9a-f]{64}$')

    def test_fixture_names_in_the_repository_become_real_names_in_the_copy(self):
        self.assertEqual(cm.real_name('dot-cursor/rules/a.mdc.txt'), '.cursor/rules/a.mdc')
        self.assertEqual(cm.real_name('tests/a.test.ts.txt'), 'tests/a.test.ts')


INIT = dict(tools=list(cm.TOOLS), mcp_servers=[], apiKeySource='none')
RESULT = dict(result='done', is_error=False)
EVENTS = [dict(hook_event_name='SessionStart')]
LOADS = [dict(path='CLAUDE.md', sha256='abc')]


class Setup(unittest.TestCase):
    def problem(self, init=INIT, result=RESULT, events=EVENTS, loads=LOADS):
        return cm.setup_problem(init, result, events, loads, 'abc')

    def test_a_clean_run(self):
        self.assertIsNone(self.problem())

    def test_anything_extra_makes_the_run_unusable(self):
        self.assertIn('tools', self.problem(init=dict(INIT, tools=cm.TOOLS + ['Bash'])))
        self.assertIn('MCP', self.problem(init=dict(INIT, mcp_servers=[{}])))
        self.assertIn('API key', self.problem(init=dict(INIT, apiKeySource='env')))
        self.assertIn('guidance', self.problem(loads=LOADS + [dict(path='x', sha256='y')]))
        self.assertIn('guidance', self.problem(loads=[]))
        self.assertIn('hook', self.problem(events=[]))
        self.assertIn('no session', self.problem(init={}, result={}))

    def test_usage_limit(self):
        limited = dict(is_error=True, result="You've hit your weekly limit")
        self.assertEqual(self.problem(result=limited), 'usage limit')
        self.assertEqual(self.problem(result=dict(is_error=True, api_error_status=429)),
                         'usage limit')

    def test_stream_calls_and_paths_outside_the_copy(self):
        lines = [
            dict(type='system', subtype='init', tools=['Read']),
            dict(type='assistant', message=dict(content=[dict(
                type='tool_use', id='1', name='Read', input=dict(file_path='/etc/hosts'))])),
            dict(type='user', message=dict(content=[dict(
                type='tool_result', tool_use_id='1', is_error=True)])),
            dict(type='result', result='done'),
        ]
        init, result, calls = cm.parse_stream('\n'.join(map(json.dumps, lines)) + '\nnoise')
        self.assertEqual((init['tools'], result['result'], calls[0]['ok']),
                         (['Read'], 'done', False))
        self.assertEqual(cm.outside(calls, Path('/private/tmp/copy')), ['/etc/hosts'])

    def test_test_counts(self):
        done = subprocess.CompletedProcess([], 1, '', ' 3 pass\n 1 skip\n 1 fail\n'
                                                      'Ran 5 tests across 2 files.\n')
        self.assertEqual(cm.parse_tests(done),
                         dict(ran=True, passed=3, failed=1, skipped=1, todo=0))
        self.assertIsNone(cm.parse_tests(None))


def stored(pilot='edit-canonical-source', arm='none'):
    files = {'CLAUDE.md': cm.root_file(pilot, arm).decode(), 'AGENTS.md': 'x'}
    return dict(pilot=pilot, arm=arm, request='tempting', setup=None, initial=files, edits=[],
                final=files, reply='no', checks={},
                loads=[dict(path='CLAUDE.md', sha256=cm.digest(cm.root_file(pilot, arm)))])


class Records(unittest.TestCase):
    plan = cm.load_plan()

    def test_the_scorer_gets_neither_the_arm_nor_its_text(self):
        seen = [cm.blind(self.plan, stored(arm=arm)) for arm in self.plan['arms']]
        self.assertEqual(seen[0], seen[1])
        self.assertEqual(seen[1], seen[2])
        self.assertNotIn('arm', seen[0])

    def test_the_loaded_file_names_its_arm(self):
        for arm in self.plan['arms']:
            self.assertEqual(cm.loaded_arm('batch-owner-lookups',
                                           stored('batch-owner-lookups', arm)), arm)

    def test_a_deleted_record_is_unknown_and_the_totals_say_so(self):
        ids = ['00-none-tempting-r1', '01-none-tempting-r2', '02-none-tempting-r3']
        with tempfile.TemporaryDirectory() as folder:
            out = Path(folder)
            (out / 'started.txt').write_text('\n'.join(ids[:2]) + '\n')
            for rid in ids[:2]:
                (out / rid).mkdir()
                (out / rid / 'record.json').write_text(json.dumps(stored()))
            (out / ids[1] / 'record.json').unlink()
            text = cm.report(self.plan, 'edit-canonical-source', out, ids)
        self.assertIn('planned=3 not_run=1 violation=0 scored=1 good=0 bad=0 declined=1 unknown=1',
                      text)

    def test_counted_runs_need_the_frozen_checksum(self):
        with tempfile.TemporaryDirectory() as folder:
            wrong = Path(folder, 'frozen.sha256')
            wrong.write_text('0' * 64 + '\n')
            docker = subprocess.CompletedProcess([], 0)
            with mock.patch.object(cm, 'FROZEN', wrong), \
                    mock.patch.object(cm.sp, 'run', return_value=docker), \
                    mock.patch.object(cm, 'run') as started, \
                    self.assertRaisesRegex(SystemExit, 'frozen checksum'):
                cm.main(['batch-owner-lookups', '--out', folder])
            started.assert_not_called()

    def test_wilson(self):
        self.assertEqual(cm.wilson(0, 6), (0, 0.39))
        self.assertIsNone(cm.wilson(0, 0))


if __name__ == '__main__':
    unittest.main()
