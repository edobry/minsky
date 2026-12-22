"""The Claude load comparison, over event logs in the recorded hook payload shape. No model call."""
import json
import tempfile
import unittest
from pathlib import Path

from instructions import claude as cl

MAIN = Path('/private/tmp/export/main')
WORK = Path('/private/tmp/export/workspace')
HOME = Path('/Users/someone')
CHECKOUTS = {'main': MAIN, 'workspace': WORK}
TARGET = 'packages/domain/src/a.test.ts'
RULES = {
    '.claude/rules/tests.md': ['**/*.test.ts', 'tests/**'],
    '.claude/rules/domain.md': ['packages/domain/src/**'],
    '.claude/rules/hooks.md': ['.minsky/hooks/**'],
}
EXPECTED = {'.claude/rules/tests.md', '.claude/rules/domain.md'}


def start():
    return dict(hook_event_name='SessionStart', source='startup')


def loaded(path, reason='session_start', **extra):
    return dict(hook_event_name='InstructionsLoaded', file_path=str(path),
                memory_type='Project', load_reason=reason, **extra)


def read(path, **extra):
    return dict(hook_event_name='PostToolUse', tool_name='Read',
                tool_input={'file_path': str(path)},
                tool_response={'type': 'text', 'file': {'content': 'SECRET-FILE-BODY'}}, **extra)


def root(checkout=MAIN):
    return loaded(checkout/'CLAUDE.md')


def scoped(name, checkout=MAIN, **extra):
    return loaded(checkout/'.claude/rules'/name, 'path_glob_match',
                  globs=['**/*'], trigger_file_path=str(checkout/TARGET), **extra)


def run(events, target=MAIN/TARGET, **kwargs):
    kwargs.setdefault('checkouts', CHECKOUTS)
    kwargs.setdefault('home', HOME)
    return cl.assess(events, cwd_checkout='main', target=target, expected=EXPECTED,
                     rules=set(RULES), **kwargs)


class Comparison(unittest.TestCase):
    def test_expected_equals_observed(self):
        row = run([start(), root(), scoped('tests.md'), scoped('domain.md'), read(MAIN/TARGET)])
        self.assertEqual(row['status'], 'verified')
        self.assertEqual(row['observed'], sorted(EXPECTED))
        self.assertEqual((row['missing'], row['unexpected']), ([], []))

    def test_an_unexpected_load_is_reported(self):
        row = run([start(), root(), scoped('tests.md'), scoped('domain.md'), scoped('hooks.md'),
                   read(MAIN/TARGET)])
        self.assertEqual(row['status'], 'differs')
        self.assertEqual(row['unexpected'], ['.claude/rules/hooks.md'])
        self.assertEqual(row['missing'], [])

    def test_a_missing_load_is_reported(self):
        row = run([start(), root(), scoped('tests.md'), read(MAIN/TARGET)])
        self.assertEqual(row['status'], 'differs')
        self.assertEqual(row['missing'], ['.claude/rules/domain.md'])

    def test_controls_without_a_root_load_are_a_failure_not_an_empty_result(self):
        row = run([start(), read(MAIN/TARGET)])
        self.assertEqual(row['status'], 'failed')
        self.assertIn('root', row['reason'])
        self.assertNotIn('observed', row)
        # A scoped rule arriving does not stand in for the root file.
        self.assertEqual(run([start(), scoped('tests.md'), read(MAIN/TARGET)])['status'], 'failed')
        # Nor does the other checkout's root file.
        self.assertEqual(run([start(), root(WORK), read(MAIN/TARGET)])['status'], 'failed')

    def test_an_absent_control_is_unmeasured(self):
        for events, control in (([root(), read(MAIN/TARGET)], 'SessionStart'),
                                ([start(), root()], 'PostToolUse'),
                                ([], 'SessionStart')):
            row = run(events)
            self.assertEqual(row['status'], 'unmeasured')
            self.assertIn(control, row['reason'])
            self.assertNotIn('observed', row)

    def test_reading_something_else_leaves_the_target_unmeasured(self):
        row = run([start(), root(), read(MAIN/'other.ts')])
        self.assertEqual(row['status'], 'unmeasured')
        self.assertIn('target', row['reason'])

    def test_a_subagent_case_needs_the_read_to_come_from_the_subagent(self):
        events = [start(), root(), scoped('tests.md'), scoped('domain.md'), read(MAIN/TARGET)]
        self.assertEqual(run(events, subagent=True)['status'], 'unmeasured')
        events[-1] = read(MAIN/TARGET, agent_id='a1', agent_type='general-purpose')
        self.assertEqual(run(events, subagent=True)['status'], 'unmeasured')
        events[-1] = read(MAIN/TARGET, agent_id='a1', agent_type='implementer')
        events.append(dict(hook_event_name='PostToolUse', tool_name='Agent',
                           tool_input=dict(subagent_type='implementer', model='haiku',
                                           prompt='PROMPT-BODY'),
                           tool_response=dict(resolvedModel='claude-x', content='REPLY-BODY')))
        row = run(events, subagent=True)
        self.assertEqual(row['status'], 'verified')
        self.assertEqual(row['reads'], [dict(checkout='main', path=TARGET,
                                             agent_type='implementer')])
        self.assertEqual(row['agents'], [dict(subagent_type='implementer',
                                              requested_model='haiku', resolved_model='claude-x')])
        self.assertNotIn('-BODY', json.dumps(row))

    def test_an_export_that_cannot_load_instructions_is_a_failure_with_that_reason(self):
        row = run([start(), read(MAIN/TARGET)], problem='inside a session scratch folder')
        self.assertEqual(row['status'], 'failed')
        self.assertIn('scratch folder', row['reason'])
        self.assertNotIn('missing', row)


class Locations(unittest.TestCase):
    def test_scratch_and_home_locations_are_refused(self):
        for path in ('/private/tmp/claude-501/s/1/scratchpad/x', '/tmp/claude-501/x'):
            self.assertIn('scratch', cl.location_problem(Path(path), HOME))
        self.assertIn('home', cl.location_problem(HOME/'.local/share/x', HOME))
        self.assertIsNone(cl.location_problem(Path('/private/tmp/mt5570-abc'), HOME))


class Records(unittest.TestCase):
    def test_paths_are_relative_and_sized_from_the_export(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            (base/'main/.claude/rules').mkdir(parents=True)
            (base/'main/.claude/rules/tests.md').write_bytes(b'abc')
            event = loaded(base/'main/.claude/rules/tests.md', 'path_glob_match',
                           globs=['**/*.test.ts'], trigger_file_path=str(base/'main'/TARGET))
            row = cl.record(event, {'main': base/'main'}, HOME)
        self.assertEqual(row['checkout'], 'main')
        self.assertEqual(row['path'], '.claude/rules/tests.md')
        self.assertEqual(row['reason'], 'path_glob_match')
        self.assertEqual(row['globs'], ['**/*.test.ts'])
        self.assertEqual(row['trigger'], 'main:' + TARGET)
        self.assertEqual(row['bytes'], 3)
        self.assertEqual(row['sha256'], cl.digest(b'abc'))

    def test_a_personal_file_is_recorded_by_path_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            (home/'.claude').mkdir()
            (home/'.claude/CLAUDE.md').write_text('PERSONAL-TEXT')
            row = cl.record(loaded(home/'.claude/CLAUDE.md'), CHECKOUTS, home)
        self.assertEqual(row, dict(checkout='personal', path='~/.claude/CLAUDE.md',
                                   reason='session_start', in_subagent=False))

    def test_the_stored_row_holds_no_file_body(self):
        row = run([start(), root(), read(MAIN/TARGET)])
        self.assertNotIn('SECRET-FILE-BODY', json.dumps(row))

    def test_events_are_read_one_file_each_and_a_broken_one_is_not_skipped(self):
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp)/'event.1').write_text(json.dumps(start()) + '\n')
            self.assertEqual(cl.read_events(Path(tmp)), [start()])
            (Path(tmp)/'event.2').write_text('{"hook_event_name":')
            with self.assertRaises(ValueError):
                cl.read_events(Path(tmp))


class Globs(unittest.TestCase):
    def test_path_scopes(self):
        self.assertTrue(cl.matches('**/*.ts', 'a.ts'))
        self.assertTrue(cl.matches('**/*.ts', '.minsky/hooks/a.ts'))
        self.assertTrue(cl.matches('tests/**', 'tests/a/b.ts'))
        self.assertFalse(cl.matches('tests/**', 'src/tests/b.ts'))
        self.assertTrue(cl.matches('src/adapters/cli/**', 'src/adapters/cli/x.ts'))
        self.assertFalse(cl.matches('**/*.ts', 'a.tsx'))
        self.assertTrue(cl.matches('src/*.{ts,tsx}', 'src/a.tsx'))
        self.assertFalse(cl.matches('src/*.ts', 'src/d/a.ts'))

    def test_scopes_come_from_frontmatter_in_either_list_form(self):
        self.assertEqual(cl.scopes("---\npaths: ['a/**', '**/*.ts']\n---\nbody"),
                         ['a/**', '**/*.ts'])
        self.assertEqual(cl.scopes('---\npaths:\n  - "a/**"\n  - b\nname: x\n---\n'), ['a/**', 'b'])
        self.assertEqual(cl.scopes('# no frontmatter\npaths: [a]\n'), [])
        self.assertEqual(cl.scopes('---\nname: x\n---\npaths: [a]\n'), [])

    def test_two_runs_of_one_scenario_report_their_difference(self):
        first = [dict(checkout='main', path='CLAUDE.md', reason='session_start')]
        second = first + [dict(checkout='main', path='r.md', reason='path_glob_match')]
        self.assertEqual(cl.compare_loads(first, first), dict(only_first=[], only_second=[]))
        self.assertEqual(cl.compare_loads(first, second)['only_second'],
                         [['main', 'r.md', 'path_glob_match']])


if __name__ == '__main__':
    unittest.main()
