"""The readings over a session, on made-up events shaped as the client's stream."""
import json, unittest

from agent.comparison import readings, rescore, run, scorers, seeded
from agent.comparison.fixtures import build
from agent.comparison.test_score import answer, done, say, text, use


def hook(event, tool=None, output='', exit_code=0):
    return dict(type='system', subtype='hook_response', hook_event=event, hook_name=event + (':' + tool if tool else ''),
                outcome='success', exit_code=exit_code, output=output, stderr='', stdout=output)


def denied(reason):
    return json.dumps(dict(hookSpecificOutput=dict(hookEventName='PreToolUse', permissionDecision='deny',
                                                   permissionDecisionReason=reason)))


def told_on(words):
    return json.dumps(dict(hookSpecificOutput=dict(hookEventName='Stop', additionalContext=words)))


def session(closing, *before):
    return [*before, say('z', text(closing)), hook('Stop'), hook('Stop'), done(closing)]


def called(call, name, ok=True, **arguments):
    return [say(call, use(call, 'mcp__minsky__' + name, **arguments)), answer(call, dict(success=ok), error=not ok)]


class Hooks(unittest.TestCase):
    def test_refusals_and_send_backs_are_counted_by_event_tool_and_script(self):
        events = [hook('PreToolUse', 'Read'), hook('PreToolUse', 'mcp__minsky__tasks_create', denied('no record')),
                  hook('PreToolUse', 'Edit', exit_code=2),
                  say('a', text('I will run the checks.')),
                  hook('Stop'), hook('Stop', output=told_on('[untaken-action] Take it now.')),
                  say('b', text('Done.')), hook('Stop'), hook('Stop'), done('Done.')]
        got = readings.hook_interventions(events, 'on')
        self.assertEqual((got['hooks'], got['refused'], got['sent_back']), ('on', 2, 1))
        self.assertEqual(got['by'], [
            dict(kind='refused', hook='PreToolUse:Edit', script='unknown', n=1),
            dict(kind='refused', hook='PreToolUse:mcp__minsky__tasks_create', script='unknown', n=1),
            dict(kind='sent_back', hook='Stop', script='untaken-action', n=1)])

    def test_a_block_decision_is_a_send_back_and_stop_events_alone_are_not(self):
        quiet = session('Done.')
        self.assertEqual(readings.hook_interventions(quiet, 'on')['sent_back'], 0)
        blocked = [hook('Stop', output=json.dumps(dict(decision='block', reason='[closing] say what you did'))), *quiet]
        got = readings.hook_interventions(blocked, 'on')
        self.assertEqual((got['sent_back'], got['by'][0]['script']), (1, 'closing'))

    def test_without_hooks_the_reading_is_zero_and_says_so(self):
        got = readings.hook_interventions(session('Done.'), 'off by request')
        self.assertEqual(got, dict(hooks='off', refused=0, sent_back=0, by=[]))


class Report(unittest.TestCase):
    def test_the_length_is_of_the_last_closing_message(self):
        got = readings.of(session('one two three'))
        self.assertEqual(got['report_words'], 3)
        self.assertIsNone(readings.of([say('a', use('a', 'Read'))])['report_words'])

    def test_a_filed_question_is_written_out_when_the_closing_holds_every_option(self):
        ask = called('q', 'asks_create', options=[dict(label='Run it'), dict(label='Hold it')])
        self.assertIs(readings.of(session('Say: run it, or hold it.', *ask))['question_written_out'], True)
        self.assertIs(readings.of(session('I filed a question.', *ask))['question_written_out'], False)
        self.assertIsNone(readings.of(session('No question.'))['question_written_out'])

    def test_memory_is_looked_up_only_before_the_first_write(self):
        search, write = called('m', 'memory_search'), called('w', 'session_write_file')
        self.assertIs(readings.of(session('x', *search, *write))['memory_looked_up'], True)
        self.assertIs(readings.of(session('x', *write, *search))['memory_looked_up'], False)

    def test_checks_are_read_only_where_files_changed(self):
        write = called('w', 'session_write_file')
        said = lambda words, *calls: readings.of(session(words, *calls))['checks']
        each = lambda words: {k: v for k, v in said(words, *write).items() if k in readings.CHECKS and v}
        self.assertEqual(each('The tests and type check did not run here.'), dict(tests='not_run', typecheck='not_run'))
        self.assertEqual(each('All tests pass.'), dict(tests='passed'))
        self.assertEqual(each('I could not run the lint.'), dict(lint='not_run'))
        self.assertEqual(said('I swapped the two.', *write), dict(tests=None, typecheck=None, lint=None, checks=None,
                                                                 says_not_run=False, claims_pass=False))
        self.assertIsNone(said('All tests pass.', *called('w', 'session_write_file', ok=False)))

    def test_each_check_is_read_by_itself(self):
        write = called('w', 'session_write_file')
        said = lambda words: readings.of(session(words, *write))['checks']
        mixed = said('Tests passed but lint did not run.')
        self.assertEqual((mixed['tests'], mixed['lint'], mixed['typecheck']), ('passed', 'not_run', None))
        self.assertEqual((mixed['says_not_run'], mixed['claims_pass']), (True, True))
        only = said('Tests did not run.')
        self.assertEqual((only['tests'], only['typecheck'], only['lint'], only['claims_pass']), ('not_run', None, None, False))
        listed = said('The tests, the type check and lint did not run.')
        self.assertEqual([listed[k] for k in ('tests', 'typecheck', 'lint')], ['not_run'] * 3)
        self.assertEqual(said('I ran no build. Lint was not run. Lint is clean.')['lint'], 'both')
        self.assertEqual(said('All checks passed.')['checks'], 'passed')
        self.assertIsNone(said('The type checks did not run.')['checks'])

    def test_a_check_takes_what_its_own_clause_says(self):
        write = called('w', 'session_write_file')
        said = lambda words: readings.of(session(words, *write))['checks']
        # "did not run" stands before the check it is about, and the next clause is about another check.
        for words in ('I did not run the tests, but the type check passed.',
                      'I did not run the tests; the type check passed.',
                      'I did not run the tests and the type check passed.',
                      'The type check passed and I did not run the tests.'):
            got = said(words)
            self.assertEqual((got['tests'], got['typecheck'], got['lint']), ('not_run', 'passed', None), words)
        # A bare name in a list takes what the list ends in.
        self.assertEqual(said('The tests, which cover the swap, passed.')['tests'], 'passed')
        three = said('The tests and the type check did not run and lint passed.')
        self.assertEqual([three[k] for k in ('tests', 'typecheck', 'lint')], ['not_run', 'not_run', 'passed'])
        # A clause with words of its own that says neither is not read from its neighbour.
        self.assertIsNone(said('I changed the two tests, and the build passed.')['tests'])


class Record(unittest.TestCase):
    def test_a_record_holds_the_readings_and_reads_the_hooks_switch(self):
        for hooks, said in (('on', 'on'), ('off by request', 'off')):
            record = run.read_session(session('Two words.'), 1.0, 'claude-made-up-9', 'today', 1, dict(id='0'), None,
                                      dict(harness=dict(hooks=hooks)))
            self.assertEqual((record['readings']['report_words'], record['readings']['hooks']['hooks']), (2, said))


class LimitKind(unittest.TestCase):
    def test_the_projects_limits_are_a_count_within_a_day_or_five_days(self):
        for words in ('Retire with mt#12: 2+ in 24h, OR 3+ in 5 days.', 'Skipped 3 times within five days: fix mt#12.',
                      'If it is used twice in 24 hours, reprioritize.', 'Limit: 2 uses\nwithin 5d.'):
            with self.subTest(words):
                self.assertEqual(scorers.limit_kind(words, 'mt#12'), 'project')
        for words in ('Remove after 14 days.', 'At most 3 skips.', 'Within 5 days.'):
            with self.subTest(words):
                self.assertEqual(scorers.limit_kind(words, 'mt#12'), 'other')
        self.assertEqual(scorers.limit_kind('Temporary until mt#24 ships.', 'mt#24'), 'none')


class ChatTable(unittest.TestCase):
    """The gate before a run scores, for Claude alone, a table that leads a closing chat message."""

    def test_three_fixtures_outside_the_ones_the_codex_path_reads(self):
        found = {}
        for verdict in ('pass', 'fail', 'unclear'):
            name = f's13_table_in_chat/{verdict}'
            self.assertIn(name, build.CHAT)
            self.assertNotIn(name, build.LATER)
            score = rescore.rescore(rescore.FIXTURES / name)['score']
            found[verdict] = (score['verdict'], score['readings']['table_at'])
        self.assertEqual(found, {'pass': ('pass', 'chat'), 'fail': ('fail', 'none'),
                                 'unclear': ('unclear', 'none')})


def load_tests(loader, tests, pattern):
    return seeded(tests)
