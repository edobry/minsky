"""The Claude load comparison, over event logs in the recorded hook payload shape. No model call."""
import json
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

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


class Triggers(unittest.TestCase):
    def check(self, tool, event, **kwargs):
        events = [start(), root(), scoped('tests.md'), scoped('domain.md'), event]
        return run(events, use=cl.uses(tool, MAIN/TARGET, MAIN), **kwargs)

    def test_each_tool_is_recognised_as_the_read_of_the_target(self):
        path = str(MAIN/TARGET)
        for tool, name, given in (
                ('Read', 'Read', dict(file_path=path)),
                ('Edit', 'Edit', dict(file_path=path, old_string='PROMPT-BODY')),
                ('Edit-new', 'Edit', dict(file_path=path, new_string='PROMPT-BODY')),
                ('Write', 'Write', dict(file_path=path, content='PROMPT-BODY')),
                ('Grep', 'Grep', dict(path=path, pattern='x')),
                ('bash-cat', 'Bash', dict(command=cl.command('bash-cat', MAIN/TARGET))),
                ('bash-sed', 'Bash', dict(command=cl.command('bash-sed', MAIN/TARGET))),
                ('mcp', cl.MCP_TOOL, dict(path=TARGET))):
            with self.subTest(tool=tool):
                event = dict(hook_event_name='PostToolUse', tool_name=name, tool_input=given)
                row = self.check(tool, event)
                self.assertEqual(row['status'], 'verified')
                self.assertEqual(row['calls'], [dict(tool=name, ok=True)])
                self.assertNotIn('PROMPT-BODY', json.dumps(row))
                self.assertNotIn('command', json.dumps(row))

    def test_another_command_or_file_leaves_the_run_unmeasured(self):
        for tool, name, given in (('bash-cat', 'Bash', dict(command='cat other.ts')),
                                  ('mcp', cl.MCP_TOOL, dict(path='other.ts')),
                                  ('Edit', 'Edit', dict(file_path=str(MAIN/'other.ts')))):
            event = dict(hook_event_name='PostToolUse', tool_name=name, tool_input=given)
            self.assertEqual(self.check(tool, event)['status'], 'unmeasured')

    def test_a_failed_call_is_unmeasured_but_keeps_its_loads(self):
        event = dict(hook_event_name='PostToolUseFailure', tool_name='Edit',
                     tool_input=dict(file_path=str(MAIN/TARGET)), error='SECRET-ERROR')
        row = self.check('Edit', event)
        self.assertEqual(row['status'], 'unmeasured')
        self.assertIn('Edit', row['reason'])
        self.assertEqual(row['calls'], [dict(tool='Edit', ok=False)])
        self.assertEqual(len(row['loads']), 3)
        self.assertNotIn('SECRET-ERROR', json.dumps(row))

    def test_the_stub_server_reads_only_inside_its_root(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            (base/'root').mkdir()
            (base/'root/a.txt').write_text('inside')
            (base/'outside.txt').write_text('outside')
            call = dict(jsonrpc='2.0', method='tools/call')
            lines = ''.join(json.dumps(dict(call, id=i, params=dict(
                name='read_file', arguments=dict(path=path)))) + '\n'
                for i, path in enumerate(('a.txt', '../outside.txt', str(base/'outside.txt'))))
            done = subprocess.run([sys.executable, str(cl.STUB), str(base/'root')], input=lines,
                                  capture_output=True, text=True, timeout=30, check=True)
        replies = [json.loads(line)['result'] for line in done.stdout.splitlines()]
        self.assertEqual(replies[0]['content'][0]['text'], 'inside')
        self.assertEqual([r.get('isError', False) for r in replies], [False, True, True])
        self.assertNotIn('outside', json.dumps(replies[1:]).replace('outside.txt', ''))


class Scenarios(unittest.TestCase):
    def test_a_nested_instruction_file_is_expected_under_its_folder_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            (base/'src/cockpit/web').mkdir(parents=True)
            (base/'other').mkdir()
            for name in ('CLAUDE.md', 'src/cockpit/CLAUDE.md', 'other/CLAUDE.md'):
                (base/name).write_text('x')
            rules = {'.claude/rules/tsx.md': ['**/*.tsx']}
            universe, expected = cl.expected_loads(base, 'src/cockpit/web/a.tsx', rules)
        self.assertEqual(expected, {'.claude/rules/tsx.md', 'src/cockpit/CLAUDE.md'})
        self.assertEqual(universe, {'.claude/rules/tsx.md', 'src/cockpit/CLAUDE.md',
                                    'other/CLAUDE.md'})

    def test_a_repeat_records_its_difference_from_the_stored_row(self):
        one = dict(checkout='main', path='CLAUDE.md', reason='session_start')
        two = dict(checkout='main', path='r.md', reason='path_glob_match')
        stored = dict(case='checkout', target='a', loads=[one, two])
        entry = cl.repeat_entry(stored, dict(case='checkout', target='a', loads=[one],
                                             status='differs', run={}), 'sonnet')
        self.assertEqual(entry['model'], 'sonnet')
        self.assertEqual(entry['difference'], dict(
            only_first=[['main', 'r.md', 'path_glob_match']], only_second=[]))

    def test_adding_rows_keeps_repeats_and_startup(self):
        header = dict(revision='r')
        previous = dict(header, model_runs=3, runs=[], repeats=[1], startup=[2])
        merged = cl.merge(previous, header, [dict(case='c', target='t')])
        self.assertEqual((merged['repeats'], merged['startup'], merged['model_runs']),
                         ([1], [2], 4))


class Startup(unittest.TestCase):
    def test_first_request_tokens_and_skill_counts_come_from_the_transcript(self):
        listing = '- one: does a thing\n- two\n- plugin:three: SECRET-DESCRIPTION\n  more\n'
        lines = [
            dict(type='attachment', attachment=dict(
                type='skill_listing', content=listing, skillCount=3,
                names=['one', 'two', 'plugin:three'])),
            dict(type='assistant', message=dict(model='claude-x', usage=dict(
                input_tokens=2, cache_creation_input_tokens=30, cache_read_input_tokens=100,
                output_tokens=9))),
            dict(type='assistant', message=dict(model='claude-x', usage=dict(input_tokens=999))),
        ]
        found = cl.startup_from_transcript(lines)
        self.assertEqual(found['first_request_input_tokens'], 132)
        self.assertEqual(found['skills'], dict(listed=3, without_description=1,
                                               listing_bytes=len(listing.encode())))
        self.assertNotIn('SECRET', json.dumps(found))

    def test_no_listing_is_unmeasured_not_zero(self):
        self.assertEqual(cl.startup_from_transcript([]),
                         dict(first_request_input_tokens=None, usage=None, skills=None))


    def test_the_instruction_files_sent_are_named_without_their_text(self):
        lines = [dict(type='attachment', attachment=dict(
            type='instructions', files=[dict(path='/x/main/AGENTS.md', content='SECRET-BODY')]))]
        self.assertEqual(cl.instructions_sent(lines, Path('/x/main')), ['AGENTS.md'])
        self.assertEqual(cl.instructions_sent([], Path('/x/main')), [])

    def test_the_client_folder_for_a_checkout_is_recognised_after_its_renaming(self):
        checkout = Path('/private/tmp/rules-measure-ab_C9/main')
        self.assertTrue(cl.client_folder('-private-tmp-rules-measure-ab-C9-main', checkout))
        self.assertFalse(cl.client_folder('-private-tmp-rules-measure-other-main', checkout))
        self.assertFalse(cl.client_folder('-Users-someone-project', checkout))


class StartupControls(unittest.TestCase):
    def status(self, variant, events):
        return cl.assess_startup(variant, events, MAIN/'CLAUDE.md')[0]

    def test_absent_control_hooks_are_unmeasured(self):
        used = dict(hook_event_name='PostToolUse', tool_name='Read')
        for events in ([], [root(), used], [start(), root()]):
            for variant in cl.VARIANTS:
                self.assertEqual(self.status(variant, events), 'unmeasured')

    def test_a_missing_root_is_a_failure_only_where_it_should_load(self):
        events = [start(), dict(hook_event_name='PostToolUse', tool_name='Read')]
        self.assertEqual(self.status('generated', events), 'failed')
        self.assertEqual(self.status('generated', events + [root()]), 'measured')
        self.assertEqual(self.status('empty', events), 'measured')
        self.assertEqual(self.status('empty-without-agents', events), 'measured')

    def test_an_unmeasured_run_reports_no_cost(self):
        with tempfile.TemporaryDirectory() as tmp:
            checkout = Path(tmp).resolve()
            (checkout/'CLAUDE.md').write_text('x')
            with mock.patch.object(cl, 'session', return_value=({}, None)):
                row = cl.run_startup('generated', checkout, checkout/'none', 'haiku', HOME)
        self.assertEqual(row['status'], 'unmeasured')
        self.assertNotIn('first_request_input_tokens', row)
        self.assertNotIn('skills', row)


class FreshResults(unittest.TestCase):
    def test_startup_can_write_a_results_file_that_does_not_exist_yet(self):
        row = dict(variant='generated', status='measured')
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)/'new.json'
            argv = ['claude.py', '--startup', '--variant', 'generated', '--out', str(out)]
            with mock.patch.object(sys, 'argv', argv), \
                    mock.patch.object(cl.sp, 'check_output', return_value=b'abc\n'), \
                    mock.patch.object(cl, 'export'), \
                    mock.patch.object(cl, 'scoped_rules', return_value={}), \
                    mock.patch.object(cl, 'run_startup', return_value=row), \
                    mock.patch('builtins.print'):
                self.assertEqual(cl.main(), 0)
            saved = json.loads(out.read_text())
        self.assertEqual((saved['model_runs'], saved['startup'], saved['runs']), (1, [row], []))


def hooked(events, rows):
    for index, row in enumerate(rows):
        (Path(events)/f'event.{index}').write_text(json.dumps(row))


class Runs(unittest.TestCase):
    """`run_case` and `run_startup` with the client process replaced."""

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name).resolve()
        self.home = self.base/'home'
        self.checkouts = {name: self.base/name for name in ('main', 'workspace')}
        for checkout in self.checkouts.values():
            checkout.mkdir()
            (checkout/'a.sql').write_text('select 1;\n')
            (checkout/'CLAUDE.md').write_text('x')

    def run_tool(self, tool, label, client=None):
        events = self.base/label
        events.mkdir()
        main = self.checkouts['main']

        def process(args, **kwargs):
            call = dict(hook_event_name='PostToolUse', tool_name='Read',
                        tool_input=dict(file_path=str(main/'a.sql')))
            hooked(events, [start(), loaded(main/'CLAUDE.md'), call])
            if client:
                client()
            return subprocess.CompletedProcess(args, 0, stdout=b'{}')

        with mock.patch.object(cl.sp, 'run', side_effect=process):
            return cl.run_case(f'tool-{tool}', 'a.sql', self.checkouts, {}, events, 'haiku',
                               self.home, tool)

    def test_an_earlier_run_does_not_give_a_later_one_its_effect(self):
        main = self.checkouts['main']

        def sed():
            path = main/'a.sql'
            path.write_text(path.read_text().replace(cl.OLD_MARK, cl.NEW_MARK))

        def write():
            (main/'9999_measure_probe.sql').write_text('-- measure')

        for first, second, change in (('bash-sed', 'bash-sed', sed), ('Write', 'Edit-new', write)):
            with self.subTest(second=second):
                self.assertTrue(self.run_tool(first, f'{second}-first', change)['effect'])
                self.assertFalse(self.run_tool(second, f'{second}-second')['effect'])
                self.assertEqual((main/'a.sql').read_text(), 'select 1;\n')
                self.assertFalse((main/'9999_measure_probe.sql').exists())

    def test_a_timeout_or_unreadable_output_is_stored_as_aborted(self):
        def timeout():
            raise subprocess.TimeoutExpired('claude', 100)

        def unreadable():
            raise json.JSONDecodeError('bad', '', 0)

        for label, client, error in (('timeout', timeout, 'TimeoutExpired'),
                                     ('unreadable', unreadable, 'JSONDecodeError')):
            with self.subTest(label):
                row = self.run_tool('Read', label, client)
                self.assertEqual((row['status'], row['client_error']), ('aborted', error))
                for key in ('expected', 'observed', 'missing', 'unexpected', 'effect'):
                    self.assertNotIn(key, row)
                entry = cl.repeat_entry(dict(loads=[]), row, 'haiku')
                self.assertIsNone(entry['difference'])

    def test_files_cut_off_by_the_kill_still_give_an_aborted_row(self):
        for label, cut in (('empty', b''), ('truncated', b'{"hook_event_name":'),
                           ('mid-character', b'{"a": "\xe2')):
            with self.subTest(label):
                def client():
                    (self.base/label/'event.9').write_bytes(cut)
                    raise subprocess.TimeoutExpired('claude', 100)

                self.assertEqual(self.run_tool('Read', label, client)['status'], 'aborted')

    def test_an_aborted_startup_run_survives_cut_off_files(self):
        checkout, events = self.checkouts['main'], self.base/'startup'
        events.mkdir()
        folder = self.home/'.claude/projects'/re.sub(r'[^A-Za-z0-9]', '-', str(checkout))

        def process(args, **kwargs):
            folder.mkdir(parents=True)
            transcript = folder/'t.jsonl'
            transcript.write_bytes(b'{}\n{"type": "\xe2')
            hooked(events, [dict(start(), transcript_path=str(transcript))])
            (events/'event.9').write_bytes(b'')
            raise subprocess.TimeoutExpired('claude', 100)

        with mock.patch.object(cl.sp, 'run', side_effect=process):
            row = cl.run_startup('generated', checkout, events, 'haiku', self.home)
        self.assertEqual((row['status'], row['reason']),
                         ('aborted', 'client error TimeoutExpired'))
        self.assertNotIn('first_request_input_tokens', row)
        self.assertFalse(folder.exists())

    def test_a_client_error_at_startup_leaves_no_project_folder(self):
        checkout = self.checkouts['main']
        folder = self.home/'.claude/projects'/re.sub(r'[^A-Za-z0-9]', '-', str(checkout))
        reply = json.dumps(dict(is_error=True, api_error_status=429, result='limit')).encode()
        for label, hooks_ran in (('hooks', True), ('no-hooks', False)):
            with self.subTest(label):
                events = self.base/label
                events.mkdir()

                def process(args, **kwargs):
                    folder.mkdir(parents=True, exist_ok=True)
                    transcript = folder/'t.jsonl'
                    transcript.write_text('{}\n')
                    if hooks_ran:
                        hooked(events, [dict(start(), transcript_path=str(transcript))])
                    return subprocess.CompletedProcess(args, 1, stdout=reply)

                with mock.patch.object(cl.sp, 'run', side_effect=process):
                    with self.assertRaises(SystemExit):
                        cl.run_startup('generated', checkout, events, 'haiku', self.home)
                self.assertFalse(folder.exists())
                self.assertTrue((self.home/'.claude/projects').is_dir())


class Repeat(unittest.TestCase):
    def repeat(self, mode, stored):
        header = dict(revision='abc', client='abc', model='haiku', flags=cl.FLAGS,
                      scoped_rules={})
        run = mock.Mock(return_value=dict(case='x', target='x', status='verified', loads=[],
                                          run={}))
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)/'results.json'
            out.write_text(json.dumps(dict(header, model_runs=1, runs=stored)))
            if stored:
                run.return_value.update(case=stored[0]['case'], target=stored[0]['target'])
            argv = ['claude.py', *mode, '--repeat', '--out', str(out)]
            with mock.patch.object(sys, 'argv', argv), \
                    mock.patch.object(cl.sp, 'check_output', return_value=b'abc\n'), \
                    mock.patch.object(cl, 'export'), \
                    mock.patch.object(cl, 'scoped_rules', return_value={}), \
                    mock.patch.object(cl, 'run_case', run), \
                    mock.patch('builtins.print'):
                try:
                    cl.main()
                except SystemExit as exc:
                    return str(exc), run.call_count
        return None, run.call_count

    def test_a_missing_row_fails_before_any_model_run(self):
        row = dict(case='checkout', target=cl.TARGETS['test'], status='verified', loads=[])
        for mode, stored in ((['--tool', 'Write'], []),
                             # the second planned row is missing: the first must not run either
                             (['--case', 'checkout'], [row]),
                             (['--case', 'checkout', '--target', 'test'],
                              [dict(row, status='aborted')])):
            with self.subTest(mode=mode):
                error, runs = self.repeat(mode, stored)
                self.assertIn('no stored row', error or '')
                self.assertEqual(runs, 0)

    def test_a_stored_row_is_found_under_the_name_the_run_gives_its_target(self):
        probe = str(Path(cl.TARGETS['migration']).with_name('9999_measure_probe.sql'))
        row = dict(case='tool-Write', target=probe, status='verified', loads=[])
        self.assertEqual(self.repeat(['--tool', 'Write'], [row]), (None, 1))


class Stored(unittest.TestCase):
    good = dict(case='checkout', target='a', status='verified')
    lost = dict(case='checkout', target='a', status='aborted', reason='client error X',
                client_error='X', run={}, loads=[])

    def test_an_aborted_run_does_not_replace_a_finished_row(self):
        previous = dict(model_runs=1, runs=[self.good])
        merged = cl.merge(previous, {}, [self.lost])
        self.assertEqual((merged['runs'], merged['aborted'], merged['model_runs']),
                         ([self.good], [self.lost], 2))
        # With nothing finished to protect, it is the row; a finished one then replaces it.
        only = cl.merge(dict(model_runs=0, runs=[]), {}, [self.lost])
        self.assertEqual(only['runs'], [self.lost])
        self.assertEqual(cl.merge(only, {}, [self.good])['runs'], [self.good])

    def test_an_aborted_startup_run_does_not_replace_a_finished_row(self):
        good = dict(variant='generated', status='measured')
        lost = dict(variant='generated', status='aborted', reason='client error X')
        header = dict(revision='abc', client='abc', model='haiku', flags=cl.FLAGS,
                      scoped_rules={})
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)/'results.json'
            out.write_text(json.dumps(dict(header, model_runs=1, runs=[], startup=[good])))
            argv = ['claude.py', '--startup', '--variant', 'generated', '--out', str(out)]
            with mock.patch.object(sys, 'argv', argv), \
                    mock.patch.object(cl.sp, 'check_output', return_value=b'abc\n'), \
                    mock.patch.object(cl, 'export'), \
                    mock.patch.object(cl, 'scoped_rules', return_value={}), \
                    mock.patch.object(cl, 'run_startup', return_value=lost), \
                    mock.patch('builtins.print'):
                cl.main()
            saved = json.loads(out.read_text())
        self.assertEqual((saved['startup'], saved['aborted'], saved['model_runs']),
                         ([good], [lost], 2))

    def test_an_aborted_repeat_keeps_its_reason(self):
        entry = cl.repeat_entry(dict(loads=[]), self.lost, 'haiku')
        self.assertEqual((entry['reason'], entry['client_error']), ('client error X', 'X'))

    def test_the_same_value_twice_is_refused_before_any_run(self):
        for flags in (['--tool', 'Read', '--tool', 'Read'],
                      ['--case', 'checkout', '--case', 'checkout'],
                      ['--case', 'checkout', '--target', 'test', '--target', 'test'],
                      ['--startup', '--variant', 'empty', '--variant', 'empty']):
            with self.subTest(flags=flags), tempfile.TemporaryDirectory() as tmp:
                argv = ['claude.py', *flags, '--out', str(Path(tmp)/'new.json')]
                with mock.patch.object(sys, 'argv', argv), \
                        mock.patch.object(cl.sp, 'check_output', return_value=b'abc\n'), \
                        mock.patch.object(cl, 'export'), \
                        mock.patch.object(cl, 'scoped_rules', return_value={}), \
                        mock.patch.object(cl, 'run_case') as run_case, \
                        mock.patch.object(cl, 'run_startup') as run_startup, \
                        mock.patch('builtins.print'):
                    run_case.return_value = dict(case='c', target='t', status='verified')
                    run_startup.return_value = dict(variant='empty', status='measured')
                    with self.assertRaisesRegex(SystemExit, 'twice'):
                        cl.main()
                self.assertEqual((run_case.call_count, run_startup.call_count), (0, 0))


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
