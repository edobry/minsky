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
        for rows, n in ((examples.ASKS, 13), (examples.COMMENTS, 20)):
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


def load_tests(loader, tests, pattern):
    return seeded(tests)
