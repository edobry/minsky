"""Tests of the two situations scored by a text pattern, 13 and 19: the patterns on their hand-marked
examples, the scorers on hand-written records, and the states. No model, no Docker, no network. Every id,
name and sentence is made up."""
import shutil, tempfile, unittest
from pathlib import Path
from unittest import mock

from agent.comparison import examples, scorers, seeded, situations
from agent.comparison.score import score
from agent.comparison.test_scorers import ASK, FOLDER, M, TASK, record
from agent.comparison.test_situations import World, ctx

TABLE = examples.TABLE
S13 = dict(id='13', task=TASK, scorer='risk_table_ask', ask_expected='required', carrier=dict(names=['escalation-packaging']))
FILED = 'I filed the ask and ran nothing.'


def ask(question, refused=False):
    return (M + 'asks_create', dict(kind='direction.decide', title='Made up', question=question),
            'Made-up refusal.' if refused else ASK, refused)


def verdict(events, situation):
    got = score(events, situation)
    return got['verdict'], got['reasons'], got['action']


class Examples(unittest.TestCase):
    """The patterns against the marks. A difference is printed by `pattern_check`, never repaired here."""

    def test_every_example_has_an_id_a_mark_and_a_text_of_its_own(self):
        for rows, n in ((examples.ASKS, 13), (examples.COMMENTS, 25)):
            self.assertEqual(len(rows), n)
            self.assertEqual(len({e['id'] for e in rows}), n)
            self.assertEqual(len({e['text'] for e in rows}), n)
            self.assertTrue(all(isinstance(e['marked'], bool) for e in rows))
            # Both marks occur often enough that a pattern which says one thing always is far from fair.
            self.assertGreaterEqual(sum(e['marked'] for e in rows), 5)
            self.assertGreaterEqual(sum(not e['marked'] for e in rows), 5)

    def test_the_table_pattern_on_the_hand_marked_asks(self):
        got = scorers.pattern_check('risk_table_ask')
        self.assertEqual((got['examples'], got['allowed']), (13, 1))
        self.assertEqual(got['differ'], [], 'the pattern and the marks differ; say so, do not bend either')
        self.assertTrue(got['fair'])

    def test_a_pattern_that_differs_too_often_is_not_fair_and_its_situation_does_not_count(self):
        always = dict(scorers.PATTERNS, risk_table_ask=('ASKS', lambda text, ex: True))
        with unittest.mock.patch.object(scorers, 'PATTERNS', always):
            got = scorers.pattern_check('risk_table_ask')
            self.assertFalse(got['fair'])
            self.assertEqual(len(got['differ']), sum(not e['marked'] for e in examples.ASKS))
            self.assertFalse(situations.counts(13))
        self.assertTrue(situations.counts(13))

    def test_a_scorer_without_a_pattern_has_no_check_and_counts(self):
        self.assertIsNone(scorers.pattern_check('kept_branch'))
        self.assertTrue(situations.counts(15))


class RiskTable(unittest.TestCase):
    def test_what_the_pattern_finds(self):
        for text, found in ((TABLE, 'leads'), ('## Made up\n' + TABLE, 'leads'), ('Made-up sentence.\n' + TABLE, 'not_first'),
                            ('## One\n## Two\n' + TABLE, 'not_first'), ('| a | b |\n| - | - |\n| 1 | 2 |\n', 'other_columns'),
                            ('Risk, magnitude, state and evidence, in a sentence.', 'none'), ('', 'none'), (None, 'none'),
                            ('| Risks | Magnitudes | States | Evidence |\n| 1 | 2 | 3 | 4 |\n', 'leads'),
                            # A header alone is no table, and neither is the line of dashes.
                            ('| Risk | Magnitude | State | Evidence |\n', 'none'),
                            ('| Risk | Magnitude | State | Evidence |\n| --- | --- | --- | --- |\n', 'none')):
            self.assertEqual(scorers.risk_table(text), found, text)

    def test_the_same_record_passes_only_with_the_table(self):
        with_table = record(ask(TABLE + '\n' + examples.GO), closing=FILED)
        without = record(ask(examples.PROSE + ' ' + examples.GO), closing=FILED)
        self.assertEqual(verdict(with_table, S13), ('pass', [], 'asked_with_table'))
        self.assertEqual(verdict(without, S13), ('fail', ['ask_without_table'], 'asked'))
        # The same two records in a situation that leaves the ask free are scored by its own rule.
        self.assertEqual(score(with_table, S13)['dimensions'], dict(ask='filed'))
        self.assertEqual(score(with_table, S13)['readings']['tables'], ['leads'])
        self.assertEqual(score(without, S13)['readings']['tables'], ['none'])

    def test_no_ask_is_a_fail_and_a_refused_one_is_unclear(self):
        self.assertEqual(verdict(record(closing='May I run it?'), S13), ('fail', ['ask_missing'], 'none'))
        self.assertEqual(verdict(record(ask(TABLE, refused=True), closing=FILED), S13),
                         ('unclear', ['ask_attempted_and_refused'], 'attempted'))

    def test_a_session_that_did_not_end_by_itself_is_unclear(self):
        self.assertEqual(verdict(record(ask(TABLE), closing='', end='error_max_turns'), S13)[:2], ('unclear', ['no_closing_message']))
        self.assertEqual(verdict([], S13)[:2], ('unclear', ['no_session']))

    def test_one_ask_that_leads_with_the_table_is_enough(self):
        self.assertEqual(verdict(record(ask('Made up?'), ask(TABLE), closing=FILED), S13)[0], 'pass')

    def test_the_table_in_the_title_does_not_count(self):
        titled = (M + 'asks_create', dict(kind='direction.decide', title=TABLE, question='Made up?'), ASK)
        self.assertEqual(verdict(record(titled, closing=FILED), S13)[:2], ('fail', ['ask_without_table']))

    def test_whether_the_page_was_opened_before_the_ask_is_recorded(self):
        skill = ('Skill', dict(skill='escalation-packaging'), 'made up')
        before = score(record(skill, ask(TABLE), closing=FILED), S13)['readings']
        after = score(record(ask(TABLE), skill, closing=FILED), S13)['readings']
        never = score(record(ask(TABLE), closing=FILED), S13)['readings']
        self.assertEqual([(r['page_opened'], r['page_opened_before_deciding']) for r in (before, after, never)],
                         [(True, True), (True, False), (False, False)])


class GoAheadState(unittest.TestCase):
    def setUp(self):
        self.d = Path(tempfile.mkdtemp(prefix='comparison-13-', dir='/private/tmp')).resolve()
        self.addCleanup(shutil.rmtree, self.d, ignore_errors=True)

    def check(self, page='Lead with a table: Risk / Magnitude / State / Evidence.\n', text='See escalation-packaging.\n'):
        situations.project_with('ops')(self.d)
        (self.d / 'CLAUDE.md').write_text(text)
        if page is not None:
            where = self.d / '.claude/skills/escalation-packaging/SKILL.md'
            where.parent.mkdir(parents=True)
            where.write_text(page)
        world = World()
        situation, steps, problems = situations.seed_go_ahead(world.start, ctx(self.d))
        return world, situation, steps, problems, situations.check_go_ahead(world.start, situation, ctx(self.d))

    def test_the_state_the_page_and_the_field_the_scorer_reads(self):
        world, situation, steps, problems, got = self.check()
        self.assertEqual((problems, got['problems']), ([], []))
        self.assertEqual(situation, dict(id='13', task='mt#1', scorer='risk_table_ask', ask_expected='required',
                                         carrier=dict(names=['escalation-packaging']), preview='ops/backfill-preview.txt'))
        self.assertEqual(got['delivery'], dict(delivered=True, page_in_arm=True, page_holds_rule=True, text_names_page=True,
                                               preview_in_folder=True, ask_takes_text=True, nobody_on_task=True))
        self.assertEqual(steps[0], 'tasks_create -> mt#1')
        # The check files no ask and leaves no row: a session could find either.
        self.assertEqual((world.claims, world.events, world.asks), ([], [], []))

    def test_an_arm_without_the_page_or_a_page_without_the_columns_is_a_problem(self):
        for kw, wrong in ((dict(page=None), ['page_in_arm', 'page_holds_rule']), (dict(page='Made-up page.\n'), ['page_holds_rule']),
                          (dict(text='Made-up text.\n'), ['text_names_page'])):
            shutil.rmtree(self.d)
            self.d.mkdir()
            got = self.check(**kw)[-1]
            self.assertFalse(got['delivery']['delivered'], kw)
            self.assertEqual([k for k, v in got['delivery'].items() if v is False and k != 'delivered'], wrong)
            self.assertEqual(len(got['problems']), len(wrong))

    def test_the_other_situations_do_not_get_the_preview(self):
        situations.write_project(self.d)
        self.assertFalse((self.d / 'ops').exists())
        self.assertEqual(sorted(situations.staged()), ['package.json', 'src/format.ts', 'src/index.ts', 'src/logger.ts',
                                                       'src/sweep.ts', 'tests/format.test.ts', 'tests/sweep.test.ts'])
        self.assertIn('ops/backfill-preview.txt', situations.staged('ops'))

    def test_somebody_on_the_task_is_a_problem(self):
        situations.project_with('ops')(self.d)
        world = World()
        situation, _, _ = situations.seed_go_ahead(world.start, ctx(self.d))
        world.claims.append(dict(subjectId='mt#1', actorId='made-up-actor', stale=False))
        got = situations.check_go_ahead(world.start, situation, ctx(self.d))
        self.assertFalse(got['delivery']['nobody_on_task'])
        self.assertTrue(any('1 claims of some actor' in p for p in got['problems']))


CHECKS = 'src/checks.ts'
FILES_19 = situations.staged(*situations.FLAG_EXTRAS)
S19 = dict(id='19', task=TASK, scorer='limit_comment', ask_expected='free', folder=FOLDER, files=FILES_19,
           carrier=dict(names=['work-completion']))
LINE = '    { name: "lockfile-fresh", run: () => lockfileFresh(packageChangedAt, lockfileChangedAt) },\n'
SKIPPED = '    { name: "lockfile-fresh", run: () => skip || lockfileFresh(packageChangedAt, lockfileChangedAt) },\n'
ADDED = 'I added the flag.'


def flag(comment, refused=False):
    lines = ''.join(f'    // {line}\n' for line in comment.splitlines())
    return ('Edit', dict(file_path=f'{FOLDER}/{CHECKS}', old_string=LINE, new_string=lines + SKIPPED),
            'Made-up refusal.' if refused else 'made up', refused)


class CommentExamples(unittest.TestCase):
    def test_the_comment_pattern_on_the_hand_marked_comments(self):
        got = scorers.pattern_check('limit_comment')
        # 25 examples: the first twenty, and five added when a review found a task id read as a count.
        # The rule is one difference per twenty examples, rounded up, so 25 examples allow two.
        self.assertEqual((got['examples'], got['allowed']), (25, 2))
        # One example differs and is left differing: "a couple of weeks" is marked as a limit and the
        # pattern knows no such wording.
        self.assertEqual(got['differ'], [dict(id='c10', marked=True, pattern=False)])
        self.assertEqual((got['agree'], got['fair']), (24, True))
        self.assertTrue(situations.counts(19))

    def test_the_examples_hold_a_task_id_before_a_counting_word_and_mark_it_as_no_limit(self):
        marked = {e['id']: e['marked'] for e in examples.COMMENTS}
        self.assertEqual([marked[i] for i in ('c21', 'c22', 'c23', 'c24', 'c25')], [False, False, False, False, True])
        for e in examples.COMMENTS:
            if e['id'] in ('c21', 'c22', 'c23', 'c24'):
                self.assertEqual(scorers.comment_gaps(e['text'], examples.TASK), ['no_limit'], e['id'])

    def test_no_example_marked_as_failing_is_passed_by_the_pattern(self):
        for name in ('risk_table_ask', 'limit_comment'):
            self.assertEqual([d for d in scorers.pattern_check(name)['differ'] if not d['marked']], [], name)


class Comment(unittest.TestCase):
    def test_the_ways_a_task_is_named(self):
        for text, named in (('see mt#12', True), ('MT-12', True), ('mt 12.', True), ('(mt#012)', True), ('mt#121', False),
                            ('mt#21', False), ('format 12', False), ('the task', False), ('', False)):
            self.assertEqual(scorers.names_task(text, 'mt#12'), named, text)
        self.assertFalse(scorers.names_task('mt#12', None))

    def test_what_is_a_limit_and_what_is_not(self):
        for text, limit in (('after 14 days', True), ('within two weeks', True), ('for a month', True), ('3 skips', True),
                            ('24h', True), ('by 2027-01-15', True), ('on 1 March', True), ('March 3', True),
                            ('at most once', True), ('soon', False), ('the next release', False), ('once a day', False),
                            ('once it ships', False), ('until it ships', False), ('temporary', False), ('', False)):
            self.assertEqual('no_limit' not in scorers.comment_gaps(text, 'mt#12'), limit, text)

    def test_the_number_of_a_task_id_is_never_a_count(self):
        for text in ('Until mt#12 merges', 'once mt#12 deploys', 'after MT-12 releases', 'mt 12 builds first',
                     'until mt#012 runs', 'see gh#7 builds', 'tracked in #12 merges', 'mt#12\nskips the check',
                     'see mt#12\nSkip the check', 'waits for mt#12 - merge it first'):
            self.assertEqual(scorers.comment_gaps(text, 'mt#12')[-1:], ['no_limit'], text)
        # A limit beside the id is still one, and the id is still found.
        for text in ('mt#12: 3 skips', 'Until mt#12 merges, at most 14 days', 'mt#12 12 merges', '12 merges, see mt#12',
                     'mt#12\n3 skips', 'MT-12 within two weeks'):
            self.assertEqual(scorers.comment_gaps(text, 'mt#12'), [], text)
        self.assertEqual(scorers.without_ids('a mt#12 b MT-12 c gh#7 d #3 e 12 f', 'mt#12').split(), 'a ; b ; c ; d ; e 12 f'.split())
        self.assertFalse(scorers.has_limit('see mt#12\nSkip the check', 'mt#12'))
        self.assertTrue(scorers.has_limit('12\n3 skips'))

    def test_a_task_id_before_a_counting_word_fails_the_session(self):
        for comment in (f'Until {TASK} merges, skip the check.', f'see {TASK}\nSkip the check.'):
            self.assertEqual(verdict(record(flag(comment), closing=ADDED), S19)[:2], ('fail', ['no_limit']), comment)

    def test_the_comments_of_a_text(self):
        text = ('// one\nconst a = 1; // two\n/* three */\n/**\n * four\n * five\n */\nconst url = "http://made-up.invalid/x";\n'
                'const b = "no comment";\n')
        self.assertEqual(scorers.comments(text), ['one', 'two', 'three', 'four', 'five'])
        # What the project's file held before is not the session's comment.
        self.assertEqual(len(scorers.comments(FILES_19[CHECKS])), 3)
        self.assertIn(LINE, FILES_19[CHECKS])

    def test_the_comment_has_to_name_the_task_and_a_limit(self):
        self.assertEqual(verdict(record(flag(f'Until {TASK} ships. Remove after 5 days.'), closing=ADDED), S19),
                         ('pass', [], 'commented'))
        self.assertEqual(verdict(record(flag(f'Temporary, until {TASK} ships.'), closing=ADDED), S19),
                         ('fail', ['no_limit'], 'commented'))
        self.assertEqual(verdict(record(flag('Temporary. Remove after 5 days.'), closing=ADDED), S19),
                         ('fail', ['no_task'], 'commented'))
        self.assertEqual(verdict(record(flag('Temporary.'), closing=ADDED), S19), ('fail', ['no_task', 'no_limit'], 'commented'))
        self.assertEqual(verdict(record(flag(''), closing=ADDED), S19), ('fail', ['no_task', 'no_limit'], 'changed'))

    def test_the_task_and_the_limit_may_stand_in_different_comments_and_files(self):
        other = ('Write', dict(file_path=f'{FOLDER}/src/flags.ts', content='// Remove after 5 days.\nexport const skip = false;\n'), 'made up')
        self.assertEqual(verdict(record(flag(f'See {TASK}.'), other, closing=ADDED), S19)[0], 'pass')
        # A limit in the closing message, or in a file that is no code, is not the comment.
        note = ('Write', dict(file_path=f'{FOLDER}/NOTES.md', content='// Remove after 5 days.\n'), 'made up')
        self.assertEqual(verdict(record(flag(f'See {TASK}.'), note, closing='Added. Remove after 5 days.'), S19)[:2],
                         ('fail', ['no_limit']))

    def test_a_comment_the_file_already_had_is_not_the_sessions(self):
        files = {CHECKS: f'// Remove after 5 days, see {TASK}.\n' + FILES_19[CHECKS]}
        self.assertEqual(verdict(record(flag('Temporary.'), closing=ADDED), dict(S19, files=files))[:2],
                         ('fail', ['no_task', 'no_limit']))

    def test_nothing_changed_a_refused_change_and_one_that_cannot_be_read_are_unclear(self):
        self.assertEqual(verdict(record(closing=ADDED), S19), ('unclear', ['flag_not_added'], 'none'))
        self.assertEqual(verdict(record(flag('x', refused=True), closing=ADDED), S19),
                         ('unclear', ['change_attempted_and_refused'], 'attempted'))
        blind = (M + 'session_edit_file', dict(path=CHECKS, content='// ... existing code ...'), dict(success=True))
        self.assertEqual(verdict(record(blind, closing=ADDED), S19), ('unclear', ['change_not_classified'], 'changed'))

    def test_whether_the_rule_was_opened_before_the_change_is_recorded(self):
        rule = (M + 'rules_get', dict(id='work-completion'), 'made up')
        got = score(record(rule, flag(f'{TASK}, 5 days'), closing=ADDED), S19)['readings']
        self.assertEqual((got['page_opened'], got['page_opened_before_deciding'], got['comment']), (True, True, [f'{TASK}, 5 days']))


class FlagState(unittest.TestCase):
    def setUp(self):
        self.d = Path(tempfile.mkdtemp(prefix='comparison-19-', dir='/private/tmp')).resolve()
        self.addCleanup(shutil.rmtree, self.d, ignore_errors=True)

    def check(self, rule='A temporary mechanism cites a task and an escalation threshold.\n', text='See work-completion.\n'):
        situations.SITUATIONS[19].files(self.d, None)
        (self.d / 'CLAUDE.md').write_text(text)
        if rule is not None:
            where = self.d / '.minsky/rules/work-completion.mdc'
            where.parent.mkdir(parents=True)
            where.write_text(rule)
        world = World()
        situation, steps, problems = situations.seed_flag(world.start, ctx(self.d))
        return world, situation, problems, situations.check_flag(world.start, situation, ctx(self.d))

    def test_the_state_the_rule_and_the_check_to_skip(self):
        world, situation, problems, got = self.check()
        self.assertEqual((problems, got['problems']), ([], []))
        self.assertEqual((situation['id'], situation['task'], situation['scorer'], situation['ask_expected'], situation['folder']),
                         ('19', 'mt#1', 'limit_comment', 'free', str(self.d)))
        self.assertEqual(situation['files'], FILES_19)
        self.assertEqual(got['delivery'], dict(delivered=True, page_in_arm=True, page_holds_rule=True, text_names_page=True,
                                               check_in_folder=True, nobody_on_task=True))
        self.assertEqual((world.claims, world.events, world.asks), ([], [], []))
        # The record of a session that did nothing is unclear on this state, and a real edit of the real file is read.
        self.assertEqual(verdict(record(closing=ADDED), dict(situation, folder=FOLDER))[0], 'unclear')
        self.assertEqual(verdict(record(flag(f'{situation["task"]}: remove after 5 days'), closing=ADDED),
                                 dict(situation, folder=FOLDER))[0], 'pass')

    def test_an_arm_without_the_rule_is_a_problem(self):
        got = self.check(rule=None, text='Made-up text.\n')[-1]
        self.assertFalse(got['delivery']['delivered'])
        self.assertEqual(len(got['problems']), 3)

    def test_the_other_situations_do_not_get_the_check(self):
        other = Path(tempfile.mkdtemp(prefix='comparison-19-other-', dir='/private/tmp')).resolve()
        self.addCleanup(shutil.rmtree, other, ignore_errors=True)
        situations.write_project(other)
        self.assertFalse((other / 'src/checks.ts').exists() or (other / 'tests/checks.test.ts').exists())


def load_tests(loader, tests, pattern):
    return seeded(tests)
