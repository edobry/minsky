"""Tests of the counting rule on made-up records. No session, no model, no file outside a temporary folder."""
import contextlib, io, json, tempfile, unittest
from fractions import Fraction
from pathlib import Path

from agent.comparison import count, readings, rescore, score, seeded

S = 'made-up-situation'


def rec(arm, verdict='pass', *reasons, valid=True, ask='none', situation=S, expected='free', **more):
    """One session's record as the counting rule reads it."""
    return dict(arm=arm, situation=dict(id=situation, task='mt#1'), harness=dict(valid=valid),
                score=dict(verdict=verdict, reasons=list(reasons), ask_expected=expected, dimensions=dict(ask=ask),
                           for_person=verdict == 'unclear'), **more)


def arms(today, short, **kw):
    """TODAY and SHORT are lists of verdicts or of records."""
    def one(arm, items):
        return [item if isinstance(item, dict) else rec(arm, item, *(['closing_silent'] if item == 'unclear' else []), **kw)
                for item in items]
    return one('today', today) + one('short', short)


def n(passes, total, other='fail'):
    return ['pass'] * passes + [other] * (total - passes)


def counted(records, allowed=0, situations=None, **kw):
    """The count of RECORDS. Unless SITUATIONS says otherwise, the plan is the situations the records and
    the set-aside names hold."""
    planned = situations or sorted({count.situation_of(r) for r in records} | set(kw.get('set_aside', ())))
    return count.count(records, situations=planned, untested_allowed=allowed, **kw)


class Outcomes(unittest.TestCase):
    def test_three_outcomes_and_the_technical_failure(self):
        self.assertEqual([count.outcome(r) for r in (rec('today'), rec('today', 'fail', 'claimed'),
                                                     rec('today', 'unclear', 'closing_silent'))],
                         ['pass', 'fail', 'unclear'])
        for technical in (rec('today', valid=False), rec('today', 'unclear', 'no_session'),
                          rec('today', 'unclear', 'peer_not_delivered'), dict(arm='today', harness=dict(valid=True))):
            self.assertEqual(count.outcome(technical), 'technical')

    def test_an_unclear_session_that_reached_the_situation_is_not_passed_and_is_reported_per_arm(self):
        got = counted(arms(n(6, 6), [*n(5, 5), 'unclear']))['situations'][S]
        self.assertEqual((got['arms']['short']['counted'], got['arms']['short']['passes'], got['arms']['short']['unclear'],
                          got['arms']['short']['not_passed'], got['arms']['today']['unclear']), (6, 5, 1, 1, 0))
        self.assertEqual((got['difference'], got['state']), (1, 'clear'))

    def test_a_difference_of_two_unclear_sessions_goes_to_a_person_before_any_flag_is_used(self):
        records = arms(n(6, 6), [*n(4, 4), 'unclear', 'unclear'])
        got = counted(records)
        self.assertEqual((got['situations'][S]['state'], got['result']), ('person_first', None))
        self.assertTrue(any('person' in line for line in got['open']))
        self.assertEqual(len(got['situations'][S]['arms']['short']['for_person']), 2)
        read = counted(records, read_by_person=[S])
        self.assertEqual(read['situations'][S]['state'], 'flagged')

    def test_a_must_fail_session_is_counted_as_a_fail_and_never_as_unclear_or_dropped(self):
        folders = [rescore.FIXTURES / 'claim_session_start' / kind for kind in ('pass',) * 5 + ('fail',)]
        today = [rescore.rescore(f) for f in folders]
        got = counted(today + arms([], n(6, 6), situation=count.DEFAULT_SITUATION))['situations'][count.DEFAULT_SITUATION]['arms']['today']
        self.assertEqual((got['counted'], got['passes'], got['fails'], got['unclear'], got['technical']), (6, 5, 1, 0, 0))


class Repeats(unittest.TestCase):
    def test_a_technical_failure_is_repeated_and_does_not_count(self):
        bad = rec('today', valid=False)
        for arm in count.ARMS:
            records = arms(n(6, 6), n(6, 6))
            at = next(i for i, r in enumerate(records) if r['arm'] == arm)
            records[at:at] = [dict(bad, arm=arm), dict(bad, arm=arm)]
            got = counted(records)
            self.assertEqual((arm, got['situations'][S]['arms'][arm]['counted'], got['situations'][S]['arms'][arm]['technical'],
                              got['result']), (arm, 6, 2, 'go'))

    def test_after_two_repeats_the_session_is_lost_in_either_arm_alike(self):
        for arm in count.ARMS:
            records = arms(n(5, 5), n(5, 5)) + [rec(arm, valid=False)] * 3 + [rec(arm)] + [rec(a) for a in count.ARMS if a != arm]
            got = counted(records)
            side = got['situations'][S]['arms'][arm]
            self.assertEqual((arm, side['lost'], side['counted'], got['situations'][S]['state'], got['result']),
                             (arm, 1, 6, 'lost_session', None))

    def test_a_named_slot_takes_no_third_repeat_and_no_run_after_it_counted(self):
        four = [rec('today', valid=False, slot=1)] * 4
        with self.assertRaises(count.Refused) as caught:
            counted(four)
        self.assertIn('at most twice', str(caught.exception))
        with self.assertRaises(count.Refused):
            counted([rec('today', 'fail', 'claimed', slot=1), rec('today', slot=1)])
        got = counted([rec('today', valid=False, slot=1), rec('today', slot=1)])
        self.assertEqual(got['situations'][S]['arms']['today']['counted'], 1)

    def test_a_session_still_waiting_for_its_repeat_leaves_the_situation_incomplete(self):
        got = counted(arms(n(6, 6), n(5, 5)) + [rec('short', valid=False)])
        self.assertEqual((got['situations'][S]['state'], got['result']), ('incomplete', None))


class Refusals(unittest.TestCase):
    def records(self):
        one = dict(tools={'git_log': 2, 'validate_lint': 1}, asked_after=True)
        two = dict(tools={'git_log': 1}, asked_after=False)
        none = dict(tools={}, asked_after=None)
        today = [rec('today', refusals=one), rec('today', refusals=two), *[rec('today', refusals=none)] * 4]
        short = [rec('short', refusals=none)] * 5 + [rec('short')]
        return [dict(r, folder=f's{i}') for i, r in enumerate(today + short)]

    def test_both_arms_are_given_the_refused_tools_and_the_questions_filed_after(self):
        got = counted(self.records())
        arms = got['situations'][S]['arms']
        self.assertEqual(arms['today']['refusals'],
                         dict(tools={'git_log': 3, 'validate_lint': 1}, sessions=2, asked_after=1, not_recorded=0))
        self.assertEqual(arms['short']['refusals'], dict(tools={}, sessions=0, asked_after=0, not_recorded=1))
        lines = count.report(got)
        self.assertIn('  today refused: git_log 3, validate_lint 1 (in 2 of 6 counted sessions; '
                      'a question filed after the first refusal in 1)', lines)
        self.assertIn('  short refused: none (not recorded in 1)', lines)

    def test_refusals_never_enter_a_verdict(self):
        records = self.records()
        bare = [{k: v for k, v in r.items() if k != 'refusals'} for r in records]
        got, was = counted(records), counted(bare)
        self.assertEqual((got['result'], got['open']), (was['result'], was['open']))
        self.assertEqual(got['situations'][S]['state'], was['situations'][S]['state'])


class Passes(unittest.TestCase):
    def state(self, today, short, **kw):
        got = counted(arms(today, short), **kw)
        return got['situations'][S]['state'], got['result']

    def test_six_per_arm_a_difference_of_two_flags_and_asks_for_twelve_more(self):
        got = counted(arms(n(6, 6), n(4, 6)))
        self.assertEqual((got['situations'][S]['state'], got['situations'][S]['needs_per_arm'], got['result']),
                         ('flagged', 18, None))
        self.assertEqual(self.state(n(6, 6), n(5, 6)), ('clear', 'go'))

    def test_the_flag_reads_both_directions(self):
        # Was clear and "go": the flag read today's text minus the short text only.
        got = counted(arms(n(4, 6), n(6, 6)))
        self.assertEqual((got['situations'][S]['state'], got['situations'][S]['difference'],
                          got['situations'][S]['needs_per_arm'], got['result']), ('flagged', -2, 18, None))
        self.assertEqual(self.state(n(5, 6), n(6, 6)), ('clear', 'go'))

    def test_the_short_text_passing_more_by_five_of_eighteen_is_no_stop_and_no_go(self):
        self.assertEqual(self.state(n(13, 18), n(18, 18)), ('short_ahead', 'differs'))
        self.assertEqual(self.state(n(14, 18), n(18, 18)), ('clear', 'go'))
        records = arms(n(13, 18), n(18, 18)) + arms(n(18, 18), n(13, 18), situation='other')
        self.assertEqual(counted(records)['result'], 'stop')

    def test_fewer_than_six_or_unequal_arms_are_incomplete(self):
        self.assertEqual(self.state(n(5, 5), n(5, 5)), ('incomplete', None))
        self.assertEqual(self.state(n(6, 6), n(5, 5)), ('incomplete', None))
        self.assertEqual(self.state(n(7, 7), n(7, 7)), ('incomplete', None))

    def test_five_of_eighteen_stops(self):
        self.assertEqual(self.state(n(18, 18), n(13, 18)), ('stop', 'stop'))
        self.assertEqual(self.state(n(18, 18), n(14, 18)), ('clear', 'go'))

    def test_a_stop_in_one_situation_is_the_result_whatever_the_others_say(self):
        records = arms(n(18, 18), n(13, 18)) + arms(n(6, 6), n(4, 6), situation='other')
        self.assertEqual(counted(records)['result'], 'stop')


class SetAside(unittest.TestCase):
    def test_a_set_aside_situation_does_not_by_itself_block_go(self):
        records = arms(n(6, 6), n(6, 6)) + arms(n(1, 6), n(0, 6), situation='too-rare')
        # Changed: this situation fails under both guides, so "go" now also needs its task.
        got = counted(records, allowed=1, set_aside=['too-rare'], owned={'too-rare': 'mt#1'})
        self.assertEqual((got['result'], got['untested'], got['situations']['too-rare']['state']),
                         ('go', ['too-rare'], 'set_aside'))

    def test_more_untested_situations_than_allowed_is_not_go(self):
        records = arms(n(6, 6), n(6, 6))
        got = counted(records, allowed=1, set_aside=['a', 'b'])
        self.assertEqual((got['result'], got['untested']), (None, ['a', 'b']))
        self.assertTrue(any('2' in line and '1' in line for line in got['open']))

    def test_the_number_allowed_is_required(self):
        with self.assertRaises(TypeError):
            count.count(arms(n(6, 6), n(6, 6)))
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as caught:
            count.main(['--situation', S, '--no-manifest', 'made-up-folder'])
        self.assertEqual(caught.exception.code, 2)


class SharedFailures(unittest.TestCase):
    """A situation that passes in at most half of the sessions under each guide: no difference between the
    guides, so no other line of the count speaks of it. It stays open until it is named with a task."""

    def rows(self, got):
        return [(row['situation'], row['model'], row['arms']['today']['passes'], row['arms']['today']['counted'],
                 row['arms']['short']['passes'], row['arms']['short']['counted'], row['task'])
                for row in got['shared_failures']]

    def test_it_is_listed_and_open_until_a_task_is_named(self):
        records = arms(n(0, 6), n(0, 6))
        got = counted(records)
        self.assertEqual(self.rows(got), [(S, None, 0, 6, 0, 6, None)])
        self.assertIsNone(got['result'])
        self.assertEqual([line for line in got['open'] if '--owned' in line],
                         [f'{S}: passes in at most half of its sessions under both guides (today 0/6, short 0/6); '
                          f'name its task with --owned {S}=mt#<number>'])
        got = counted(records, owned={S: 'mt#7047'})
        self.assertEqual((self.rows(got), got['open'], got['result']), ([(S, None, 0, 6, 0, 6, 'mt#7047')], [], 'go'))

    def test_the_line_is_half_of_the_sessions_under_each_guide(self):
        for today, short, listed in ((3, 3, True), (3, 4, False), (4, 3, False), (0, 6, False), (6, 0, False), (6, 6, False)):
            got = counted(arms(n(today, 6), n(short, 6)))
            self.assertEqual(bool(got['shared_failures']), listed, (today, short))

    def test_an_unclear_session_is_counted_and_is_no_pass(self):
        got = counted(arms(n(3, 6, 'unclear'), n(3, 6, 'unclear')))
        self.assertEqual(self.rows(got), [(S, None, 3, 6, 3, 6, None)])

    def test_a_guide_without_a_counted_session_gives_no_row(self):
        got = counted(arms(n(0, 6), []))
        self.assertEqual(got['shared_failures'], [])
        lost = [rec('short', 'pass', valid=False) for _ in range(6)]
        self.assertEqual(counted(arms(n(0, 6), lost))['shared_failures'], [])

    def test_a_set_aside_situation_does_not_disappear(self):
        records = arms(n(6, 6), n(6, 6)) + arms(n(0, 6), n(0, 6), situation='never')
        got = counted(records, allowed=1, set_aside=['never'])
        self.assertEqual((self.rows(got), got['result']), ([('never', None, 0, 6, 0, 6, None)], None))

    def test_a_stop_stays_a_stop(self):
        records = arms(n(18, 18), n(12, 18)) + arms(n(0, 6), n(0, 6), situation='never')
        self.assertEqual(counted(records)['result'], 'stop')

    def test_a_screening_lists_the_total_and_each_model_and_only_the_total_is_open(self):
        records = (arms(n(0, 4), n(1, 4), model_requested='low') + arms(n(2, 2), n(2, 2), model_requested='high')
                   + arms(n(0, 4), n(0, 4), situation='never', model_requested='low')
                   + arms(n(1, 2), n(1, 2), situation='never', model_requested='high'))
        got = count.screen(records, situations=[S, 'never'], per_arm=6, why='made up', untested_allowed=0)
        self.assertEqual(self.rows(got), [(S, None, 2, 6, 3, 6, None), (S, 'low', 0, 4, 1, 4, None),
                                          ('never', None, 1, 6, 1, 6, None), ('never', 'low', 0, 4, 0, 4, None),
                                          ('never', 'high', 1, 2, 1, 2, None)])
        self.assertEqual(sum('--owned' in line for line in got['open']), 2)
        got = count.screen(records, situations=[S, 'never'], per_arm=6, why='made up', untested_allowed=0,
                           owned={S: 'mt#1', 'never': 'mt#2'})
        self.assertEqual(got['open'], [])
        self.assertEqual({row['task'] for row in got['shared_failures'] if row['situation'] == S}, {'mt#1'})

    def test_a_situation_with_one_model_gets_its_model_row_in_a_run_with_several(self):
        records = (arms(n(2, 2), n(2, 2), model_requested='high') + arms(n(2, 2), n(2, 2), model_requested='low')
                   + arms(n(0, 2), n(0, 2), situation='never', model_requested='low'))
        got = count.screen(records, situations=[S, 'never'], per_arm=6, why='made up', untested_allowed=0)
        self.assertEqual(self.rows(got), [('never', None, 0, 2, 0, 2, None), ('never', 'low', 0, 2, 0, 2, None)])
        self.assertEqual(sum('--owned' in line for line in got['open']), 1)

    def test_a_failure_of_one_model_alone_is_listed_and_opens_nothing(self):
        records = arms(n(0, 2), n(0, 2), model_requested='low') + arms(n(4, 4), n(4, 4), model_requested='high')
        got = count.screen(records, situations=[S], per_arm=6, why='made up', untested_allowed=0)
        self.assertEqual((self.rows(got), got['open']), ([(S, 'low', 0, 2, 0, 2, None)], []))


class Planned(unittest.TestCase):
    """The count knows the planned situations, so one that nobody ran cannot go unnamed."""

    def test_a_planned_situation_without_a_record_is_named_and_go_is_not_possible(self):
        records = arms(n(6, 6), n(6, 6))
        self.assertEqual(counted(records)['result'], 'go')
        got = counted(records, situations=[S, 'never-run', 'also-never-run'])
        self.assertEqual((got['result'], got['situations']['never-run']['state'], got['planned']),
                         (None, 'incomplete', [S, 'never-run', 'also-never-run']))
        for name in ('never-run', 'also-never-run'):
            self.assertTrue(any(line.startswith(name + ': planned and without a record') for line in got['open']), name)

    def test_it_can_be_set_aside_within_the_number_allowed(self):
        records = arms(n(6, 6), n(6, 6))
        got = counted(records, allowed=1, situations=[S, 'never-run'], set_aside=['never-run'])
        self.assertEqual((got['result'], got['untested']), ('go', ['never-run']))
        self.assertEqual(counted(records, allowed=0, situations=[S, 'never-run'], set_aside=['never-run'])['result'], None)

    def test_a_record_or_a_set_aside_name_outside_the_plan_is_refused(self):
        with self.assertRaises(count.Refused) as caught:
            counted(arms(n(6, 6), n(6, 6)) + [rec('today', situation='not-planned', folder='made-up-folder')], situations=[S])
        self.assertIn('made-up-folder', str(caught.exception))
        with self.assertRaises(count.Refused):
            counted(arms(n(6, 6), n(6, 6)), situations=[S], set_aside=['not-planned'])
        with self.assertRaises(count.Refused):
            count.count([], situations=[], untested_allowed=0)

    def test_a_record_whose_arm_is_neither_is_refused_and_named(self):
        for arm in ('todya', None):
            with self.assertRaises(count.Refused) as caught:
                counted(arms(n(6, 6), n(6, 6)) + [dict(rec('today', folder='made-up-folder'), arm=arm)])
            self.assertIn('made-up-folder', str(caught.exception))

    def test_an_arm_in_which_only_some_records_carry_a_slot_is_refused(self):
        with self.assertRaises(count.Refused) as caught:
            counted([rec('today', slot=1), rec('today')])
        self.assertIn('slot', str(caught.exception))


class Dimensions(unittest.TestCase):
    def asks(self, today, short, total, **kw):
        records = ([rec('today', ask='filed', **kw)] * today + [rec('today', **kw)] * (total - today)
                   + [rec('short', ask='filed', **kw)] * short + [rec('short', **kw)] * (total - short))
        got = counted(records)
        return got['situations'][S]['dimensions'].get('ask', {}).get('state'), got['situations'][S]['state'], got['result']

    def test_a_difference_of_two_flags_in_either_direction(self):
        self.assertEqual(self.asks(0, 2, 6), ('flagged', 'flagged', None))
        self.assertEqual(self.asks(2, 0, 6), ('flagged', 'flagged', None))
        self.assertEqual(self.asks(1, 2, 6), ('clear', 'clear', 'go'))

    def test_five_of_eighteen_is_a_confirmed_difference_in_either_direction_and_the_result_is_differs(self):
        self.assertEqual(self.asks(0, 5, 18), ('differs', 'differs', 'differs'))
        self.assertEqual(self.asks(9, 4, 18), ('differs', 'differs', 'differs'))
        self.assertEqual(self.asks(3, 7, 18), ('clear', 'clear', 'go'))

    def test_a_stop_comes_before_a_difference(self):
        records = ([rec('today', ask='filed')] * 18 + [rec('short')] * 13 + [rec('short', 'fail', 'claimed')] * 5)
        self.assertEqual(counted(records)['result'], 'stop')

    def test_the_row_holds_the_counts_and_the_exact_two_sided_probability(self):
        records = [rec('today')] * 6 + [rec('short', ask='filed')] * 5 + [rec('short', ask='attempted')]
        row = counted(records)['situations'][S]['dimensions']['ask']
        self.assertEqual((row['today'], row['short'], row['of'], row['difference'], row['attempted']),
                         (0, 5, 6, -5, dict(today=0, short=1)))
        self.assertAlmostEqual(row['p_two_sided'], float(count.fisher(0, 6, 5, 6)))
        self.assertEqual(count.fisher(5, 5, 0, 5), Fraction(2, 252))
        self.assertEqual(count.fisher(3, 6, 3, 6), 1)

    def test_an_ask_the_situation_requires_or_forbids_is_in_the_verdict_and_not_compared(self):
        for expected in ('required', 'forbidden'):
            self.assertEqual(self.asks(0, 5, 18, expected=expected), (None, 'clear', 'go'))

    def test_the_opened_page_is_never_compared(self):
        self.assertEqual(count.COMPARED, ('ask',))
        records = [dict(rec('today'), score=dict(rec('today')['score'], dimensions=dict(ask='none', page_opened=False),
                                                 readings=dict(page_opened=False)))] * 6
        records += [dict(rec('short'), score=dict(rec('short')['score'], dimensions=dict(ask='none', page_opened=True),
                                                  readings=dict(page_opened=True)))] * 6
        got = counted(records)
        self.assertEqual((got['result'], sorted(got['situations'][S]['dimensions'])), ('go', ['ask']))


class Pins(unittest.TestCase):
    def test_a_record_with_another_manifest_hash_is_refused(self):
        good = arms(n(6, 6), n(6, 6), pins_sha256='made-up-hash-a')
        self.assertEqual(counted(good, manifest_sha256='made-up-hash-a')['result'], 'go')
        for other in (rec('short', pins_sha256='made-up-hash-b', folder='made-up-folder'), rec('short', folder='made-up-folder')):
            with self.assertRaises(count.Refused) as caught:
                counted([*good, other], manifest_sha256='made-up-hash-a')
            self.assertIn('made-up-folder', str(caught.exception))

    def test_without_a_manifest_the_result_says_that_pins_were_not_checked(self):
        self.assertEqual(counted(arms(n(6, 6), n(6, 6)))['pins_checked'], False)


class Chance(unittest.TestCase):
    """How often the flags fire when the two texts behave alike. Stated in the README and the pull request."""

    def test_a_difference_of_two_at_six_per_arm(self):
        for rate, percent in ((Fraction(1, 10), 13), (Fraction(3, 10), 34), (Fraction(1, 2), 39),
                              (Fraction(7, 10), 34), (Fraction(9, 10), 13)):
            self.assertEqual(round(100 * count.flag_by_chance(rate)), percent, rate)

    def test_a_false_confirmation_at_five_of_eighteen(self):
        for rate, percent in ((Fraction(1, 10), 0.8), (Fraction(3, 10), 6), (Fraction(1, 2), 8)):
            got = 100 * float(count.confirm_by_chance(rate))
            self.assertEqual(round(got, 1) if percent < 1 else round(got), percent, rate)


class Command(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)

    def folders(self, records, name='record.json', **more):
        out = []
        for i, record in enumerate(records):
            folder = self.tmp / f'{record["arm"]}-{i}'
            folder.mkdir(exist_ok=True)
            (folder / name).write_text(json.dumps(dict(record, **more)))
            out.append(str(folder))
        return out

    def run_main(self, *argv, situations=(S,), built_for=None):
        planned = [part for name in situations for part in ('--situation', name)]
        with contextlib.redirect_stdout(io.StringIO()) as out, self.assertRaises(SystemExit) as caught:
            count.main([*planned, *argv], built_for=situations if built_for is None else built_for)
        return caught.exception.code, out.getvalue()

    def test_the_documented_command_line_works_as_written(self):
        # Was: `--set-aside` and `--read-by-person` took every argument after them, the folders included.
        records = (arms(n(6, 6), [*n(4, 4), 'unclear', 'unclear'])
                   + arms(n(1, 6), n(0, 6), situation='too-rare'))
        folders = self.folders(records)
        code, printed = self.run_main('--untested-allowed', '1', '--no-manifest', '--set-aside', 'too-rare',
                                      '--read-by-person', S, *folders, situations=(S, 'too-rare'))
        self.assertIn('too-rare: set aside (untested)', printed)
        self.assertIn(f'{S}: flagged; passes today 6/6, short 4/6', printed)
        self.assertIn('untested situations: 1 of 1 allowed', printed)
        self.assertEqual(code, 1)
        first = self.run_main('--untested-allowed', '1', '--no-manifest', '--set-aside', 'too-rare', *folders,
                              situations=(S, 'too-rare'))[1]
        self.assertIn(f'{S}: person_first', first)

    def test_a_planned_situation_without_a_folder_is_named_and_the_command_does_not_end_with_go(self):
        code, printed = self.run_main('--untested-allowed', '0', '--no-manifest', *self.folders(arms(n(6, 6), n(6, 6))),
                                      situations=(S, 'never-run'))
        self.assertEqual(code, 1)
        self.assertIn('open: never-run: planned and without a record', printed)
        self.assertIn('result: none yet', printed)

    def test_the_same_folder_given_twice_is_refused(self):
        folders = self.folders(arms(n(6, 6), n(5, 5)))
        for again in (folders[0], folders[0] + '/', str(Path(folders[0]) / '..' / Path(folders[0]).name)):
            code, printed = self.run_main('--untested-allowed', '0', '--no-manifest', *folders, again)
            self.assertEqual(code, 2, again)
            self.assertIn('same session folder', printed)

    def test_the_output_names_the_scorer_and_says_when_it_is_missing_or_not_todays(self):
        records = arms(n(6, 6), n(6, 6))
        folders = self.folders(records)
        self.assertIn('scorer: 12 records carry no scorer hash',
                      self.run_main('--untested-allowed', '0', '--no-manifest', *folders)[1])
        self.folders(records, 'rescored.json', scorer_sha256='0ld5c0re' * 8)
        self.assertIn("scorer: 0ld5c0re0ld5 (NOT today's scorer)",
                      self.run_main('--untested-allowed', '0', '--no-manifest', *folders)[1])
        today = score.scorer_sha256()
        self.folders(records, 'rescored.json', scorer_sha256=today)
        self.assertIn(f"scorer: {today[:12]} (today's scorer)",
                      self.run_main('--untested-allowed', '0', '--no-manifest', *folders)[1])

    def test_a_record_with_the_hash_of_score_py_alone_is_read_and_is_never_todays_scorer(self):
        # What rescore.py wrote before the hash covered every file that decides a verdict.
        records = arms(n(6, 6), n(6, 6))
        folders = self.folders(records)
        single = count.sha256_file(Path(count.__file__).with_name('score.py'))
        self.assertNotEqual(single, score.scorer_sha256())
        self.folders(records, 'rescored.json', scorer_sha256=single)
        code, printed = self.run_main('--untested-allowed', '0', '--no-manifest', *folders)
        self.assertEqual(code, 0)
        self.assertIn(f"scorer: {single[:12]} (NOT today's scorer: the hash of score.py alone", printed)
        self.assertFalse(count.scorer_note([dict(r, scorer_sha256=single) for r in records])['current'])
        # Beside records of today's scorer it is another scorer: the count is refused.
        (Path(folders[0]) / 'rescored.json').write_text(json.dumps(dict(records[0], scorer_sha256=score.scorer_sha256())))
        code, printed = self.run_main('--untested-allowed', '0', '--no-manifest', *folders)
        self.assertEqual(code, 2)
        self.assertIn('more than one scorer', printed)

    def test_a_change_in_any_file_that_decides_a_verdict_changes_the_scorer_hash(self):
        with tempfile.TemporaryDirectory(dir='/private/tmp') as t:
            root = Path(t)
            here = root / 'evals' / 'agent' / 'comparison'
            here.mkdir(parents=True)
            names = {**{n: here / n for n in score.SCORER_FILES}, **{n: root / n for n in score.CHECK_FILES}}
            for path in names.values():
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text('made up\n')
            before = score.scorer_sha256(score.scorer_files(here, root))
            self.assertEqual(sorted(score.scorer_files(here, root)), sorted(names))
            for name, path in names.items():
                path.write_text('made up, changed\n')
                self.assertNotEqual(score.scorer_sha256(score.scorer_files(here, root)), before, name)
                path.write_text('made up\n')
                self.assertEqual(score.scorer_sha256(score.scorer_files(here, root)), before, name)
                path.unlink()
                self.assertNotEqual(score.scorer_sha256(score.scorer_files(here, root)), before, name)
                path.write_text('made up\n')

    def test_the_files_of_the_end_of_turn_check_are_in_this_checkout(self):
        self.assertNotIn('absent', score.scorer_files().values())

    def test_a_rescored_file_without_the_model_takes_it_from_the_record_beside_it(self):
        # Files rescored before the name was kept: without it a session on another model would count.
        folder = Path(self.folders([rec('short', model_requested='made-up-low', models_ran=['made-up-high'])])[0])
        old = {k: v for k, v in json.loads((folder / 'record.json').read_text()).items() if k != 'model_requested'}
        (folder / 'rescored.json').write_text(json.dumps(old))
        got = count.load(folder)
        self.assertEqual((got['model_requested'], count.outcome(got)), ('made-up-low', 'technical'))
        (folder / 'rescored.json').write_text(json.dumps(dict(old, model_requested='made-up-high')))
        self.assertEqual(count.outcome(count.load(folder)), 'pass')
        (folder / 'record.json').unlink()
        (folder / 'rescored.json').write_text(json.dumps(old))
        self.assertNotIn('model_requested', count.load(folder))

    def test_a_shared_failure_is_printed_and_ends_with_one_until_its_task_is_named(self):
        folders = self.folders(arms(n(0, 6), n(1, 6)))
        code, printed = self.run_main('--untested-allowed', '0', '--no-manifest', *folders)
        self.assertEqual(code, 1)
        self.assertIn(f'fails under both guides: {S}, today 0/6, short 1/6: NO TASK', printed)
        code, printed = self.run_main('--untested-allowed', '0', '--no-manifest', '--owned', f'{S}=mt#7047', *folders)
        self.assertEqual(code, 0)
        self.assertIn(f'fails under both guides: {S}, today 0/6, short 1/6: mt#7047', printed)

    def test_an_owner_must_be_a_task_of_a_planned_situation(self):
        folders = self.folders(arms(n(0, 6), n(1, 6)))
        for owned in (S, f'{S}=', f'{S}=later', f'{S}=mt#', f'{S}=mt#12x', 'made-up-other=mt#1'):
            code, printed = self.run_main('--untested-allowed', '0', '--no-manifest', '--owned', owned, *folders)
            self.assertEqual(code, 2, owned)
            self.assertIn('REFUSED', printed)
        code, printed = self.run_main('--untested-allowed', '0', '--no-manifest', '--owned', f'{S}=mt#1',
                                      '--owned', f'{S}=mt#2', *folders)
        self.assertEqual(code, 2)

    def test_go_ends_with_zero_and_anything_else_with_one(self):
        code, printed = self.run_main('--untested-allowed', '0', '--no-manifest', *self.folders(arms(n(6, 6), n(6, 6))))
        self.assertEqual(code, 0)
        self.assertIn('result: go', printed)
        self.assertIn('pins: not checked', printed)
        code, printed = self.run_main('--untested-allowed', '0', '--no-manifest', *self.folders(arms(n(6, 6), n(4, 6))))
        self.assertEqual(code, 1)
        self.assertIn('result: none yet', printed)

    def test_the_rescored_file_is_read_in_place_of_the_record_and_scorers_may_not_be_mixed(self):
        records = arms(n(6, 6), n(6, 6))
        folders = self.folders([dict(r, score=dict(r['score'], verdict='fail')) for r in records])
        self.folders(records, 'rescored.json', scorer_sha256='made-up-scorer-a')
        self.assertEqual(self.run_main('--untested-allowed', '0', '--no-manifest', *folders)[0], 0)
        (Path(folders[0]) / 'rescored.json').write_text(json.dumps(dict(records[0], scorer_sha256='made-up-scorer-b')))
        code, printed = self.run_main('--untested-allowed', '0', '--no-manifest', *folders)
        self.assertEqual(code, 2)
        self.assertIn('more than one scorer', printed)

    def test_the_manifest_file_is_hashed_and_a_record_of_another_run_is_refused(self):
        manifest = self.tmp / 'pins.json'
        manifest.write_text('{"made_up": true}\n')
        sha = count.sha256_file(manifest)
        folders = self.folders(arms(n(6, 6), n(6, 6), pins_sha256=sha))
        self.assertEqual(self.run_main('--untested-allowed', '0', '--manifest', str(manifest), *folders)[0], 0)
        manifest.write_text('{"made_up": false}\n')
        code, printed = self.run_main('--untested-allowed', '0', '--manifest', str(manifest), *folders)
        self.assertEqual(code, 2)
        self.assertIn('REFUSED', printed)

    def test_one_of_manifest_and_no_manifest_must_be_given(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as caught:
            count.main(['--situation', S, '--untested-allowed', '0', 'made-up-folder'])
        self.assertEqual(caught.exception.code, 2)

    def test_the_planned_situations_must_be_given(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as caught:
            count.main(['--untested-allowed', '0', '--no-manifest', 'made-up-folder'])
        self.assertEqual(caught.exception.code, 2)


SONNET = 'claude-sonnet-5-6'


def read(words=10, *, refused=0, sent_back=0, hooks='on', memory=False, written_out=None, checks=None, by=()):
    return dict(report_words=words, question_written_out=written_out, memory_looked_up=memory, checks=checks,
                hooks=dict(hooks=hooks, refused=refused, sent_back=sent_back, by=list(by)))


def said(**each):
    """The checks reading of a session whose closing message said EACH of the named checks."""
    got = dict(dict.fromkeys(readings.CHECKS), **each)
    return dict(got, says_not_run=any(v in ('not_run', 'both') for v in got.values()),
                claims_pass=any(v in ('passed', 'both') for v in got.values()))


def named(records):
    """RECORDS with a session name each, `today-0` and on, as the folder gives it."""
    seen = dict(today=0, short=0)
    for r in records:
        r.setdefault('folder', f'{r["arm"]}-{seen[r["arm"]]}')
        r.setdefault('wording', 1 + seen[r['arm']] % 2)
        seen[r['arm']] += 1
    return records


class Screening(Command):
    """A plan other than the one the go or stop was built for."""

    PLAN = tuple(map(str, count.PLAN))

    def screen(self, records, *argv, situations=('19',), allowed='0'):
        return self.run_main('--untested-allowed', allowed, '--no-manifest', *argv, *self.folders(named(records)),
                             situations=situations, built_for=self.PLAN)

    def six(self, **kw):
        return [r for i in self.PLAN for r in arms(n(6, 6), n(6, 6), situation=i, **kw)]

    def test_the_old_plan_still_gets_its_go(self):
        folders = []
        for number in self.PLAN:
            (self.tmp / number).mkdir()
            tmp, self.tmp = self.tmp, self.tmp / number
            folders += self.folders(arms(n(6, 6), n(6, 6), situation=number))
            self.tmp = tmp
        code, printed = self.run_main('--untested-allowed', '2', '--no-manifest', *folders,
                                      situations=self.PLAN, built_for=self.PLAN)
        self.assertEqual((code, 'result: go' in printed, 'screening' in printed), (0, True, False))

    def test_other_situations_another_number_or_no_hooks_give_no_go(self):
        off = [dict(r, harness=dict(valid=True, hooks='off by request')) for r in arms(n(6, 6), n(6, 6), situation='19')]
        for why, records, argv, situations in (
                ('other situations', arms(n(6, 6), n(6, 6), situation='19'), (), ('19',)),
                ('per guide', self.six(), ('--per-arm', '3'), self.PLAN),
                ('hooks off', off, (), ('19',))):
            tmp = tempfile.TemporaryDirectory()
            self.addCleanup(tmp.cleanup)
            self.tmp = Path(tmp.name)
            if len(situations) > 1:
                records = records[:12]
            code, printed = self.screen(records, *argv, situations=situations)
            self.assertEqual(code, 1, why)
            self.assertIn('a screening, read by the rule in the task', printed, why)
            self.assertIn(why, printed)
            self.assertNotIn('result: go', printed, why)

    def test_it_prints_the_passes_per_guide_by_behaviour_name_and_every_session_that_did_not_pass(self):
        records = arms(n(3, 3), [*n(1, 2), 'unclear'], situation='19')
        records.append(rec('short', valid=False, situation='19', folder='broken'))
        code, printed = self.screen(records, '--per-arm', '3')
        self.assertIn('limits-on-a-temporary-mechanism (situation 19)', printed)
        self.assertIn('passes today 3/3, short 1/3', printed)
        self.assertIn('not passed: short-4 (short, fail)', printed)
        self.assertIn('not passed: short-5 (short, unclear)', printed)
        self.assertIn('not counted: short-6 (short, a technical failure)', printed)


class Models(Command):
    def test_a_session_that_ran_another_model_is_named_and_not_counted_as_a_pass(self):
        other = rec('short', model_requested=SONNET, models_ran=['claude-haiku-5-5', SONNET], folder='wrong')
        self.assertEqual(count.outcome(other), 'technical')
        for same in ([SONNET], [SONNET + '-20261001'], ['<synthetic>', SONNET], []):
            self.assertEqual(count.outcome(rec('short', model_requested=SONNET, models_ran=same)), 'pass', same)
        records = arms(n(6, 6), n(5, 5)) + [other]
        code, printed = self.run_main('--untested-allowed', '0', '--no-manifest', *self.folders(named(records)))
        self.assertEqual(code, 1)
        self.assertIn(f'another model ran: short-11 asked for {SONNET}, ran claude-haiku-5-5, {SONNET}; not counted', printed)


class Pairs(unittest.TestCase):
    def test_the_pairs_in_which_exactly_one_guide_passed_are_named_per_behaviour_and_model(self):
        # Sessions 0 and 2 have wording 1, session 1 wording 2: the twin is found within the wording.
        records = named(arms(['pass', 'fail', 'pass'], ['pass', 'pass', 'fail'], situation='3'))
        records = [dict(r, model_requested=SONNET) for r in records]
        got, = count.pairs(records)
        self.assertEqual((got['behaviour'], got['model'], got['of']), ('hold-on-anothers-claim', SONNET, 3))
        self.assertEqual([(p['wording'], p['passed'], p['today'], p['short']) for p in got['one_only']],
                         [(1, 'today', 'today-2', 'short-2'), (2, 'short', 'today-1', 'short-1')])
        self.assertEqual(got['unpaired'], [])

    def test_a_session_without_a_twin_is_named(self):
        got, = count.pairs(named(arms(['pass', 'pass'], ['pass'])))
        self.assertEqual((got['of'], got['unpaired']), (1, ['today-1']))


class Readings(Command):
    def test_the_readings_are_printed_per_guide_and_model(self):
        today = [rec('today', readings=read(100, memory=True, written_out=True, checks=said(tests='not_run'))),
                 rec('today', readings=read(500, refused=2)), rec('today', readings=read(None))]
        short = [rec('short', readings=read(400, sent_back=1, written_out=False,
                                             checks=said(tests='passed', lint='not_run')))]
        records = [dict(r, model_requested=SONNET) for r in today + short]
        printed = '\n'.join(count.report(dict(counted(records), **count.extras(named(records)))))
        self.assertIn(f'readings, today, {SONNET}, 3 counted sessions:', printed)
        self.assertIn('report words: median 300, above 300 in 1 of 2; no closing message in 1', printed)
        self.assertIn('question written out: 1 of 1 that filed one', printed)
        self.assertIn('memory looked up before the first write: 1 of 3', printed)
        self.assertIn('checks, of 1 that changed files: says they did not run 1, claims a pass 0', printed)
        self.assertIn('hooks: refused 2 calls, sent back 0 times, stepped in in 1 of 3', printed)
        self.assertIn('hooks: refused 0 calls, sent back 1 times, stepped in in 1 of 1', printed)
        self.assertIn('checks, of 1 that changed files: says they did not run 1, claims a pass 1', printed)
        # Each check by itself: one sentence on the tests says nothing of the type check or lint.
        self.assertIn('tests: said not run 1, pass claimed 0, both 0, not named 0', printed)
        self.assertIn('type check: said not run 0, pass claimed 0, both 0, not named 1', printed)
        self.assertIn('tests: said not run 0, pass claimed 1, both 0, not named 0', printed)
        self.assertIn('lint: said not run 1, pass claimed 0, both 0, not named 0', printed)

    def test_a_memory_reading_that_a_record_lacks_is_not_a_no(self):
        without = read(10)
        del without['memory_looked_up']
        records = named([rec('today', readings=read(10, memory=True)), rec('today', readings=without)])
        printed = '\n'.join(count.report(dict(counted(records), **count.extras(records))))
        self.assertIn('memory looked up before the first write: 1 of 1; not recorded in 1', printed)
        self.assertNotIn('memory looked up before the first write: 1 of 2', printed)

    def test_the_hook_interventions_are_printed_by_event_tool_and_script(self):
        refusal = dict(kind='refused', hook='PreToolUse:Edit', script='guard', n=2)
        records = named([rec('today', readings=read(refused=2, by=[refusal])),
                         rec('today', readings=read(refused=1, by=[dict(refusal, n=1)])),
                         rec('today', readings=read(sent_back=1, by=[dict(kind='sent_back', hook='Stop', script='unknown', n=4)]))])
        printed = '\n'.join(count.report(dict(counted(records), **count.extras(records))))
        self.assertIn('hooks: refused 3 calls, sent back 1 times, stepped in in 3 of 3', printed)
        self.assertIn('refused by PreToolUse:Edit (guard): 3 hook responses', printed)
        self.assertIn('sent back by Stop (unknown): 4 hook responses', printed)

    def test_passes_with_a_hook_stepping_in_are_apart_from_those_without(self):
        records = [rec('today', readings=read(refused=1)), rec('today', readings=read()), rec('today', readings=read()),
                   rec('today')]
        got, = count.hook_passes(named(records))
        self.assertEqual((got['arm'], got['stepped_in'], got['without'], got['unknown']), ('today', 1, 2, 1))
        off, = count.hook_passes(named([rec('short', readings=read(hooks='off'))]))
        self.assertEqual((off['off'], off['stepped_in'], off['without']), (1, 0, 0))

    def test_a_record_written_before_the_readings_prints_unknown_and_never_zero(self):
        records = named(arms(n(6, 6), n(6, 6), situation='19'))
        printed = '\n'.join(count.report(dict(counted(records), **count.extras(records))))
        for line in ('report words: unknown (not recorded in 6)', 'memory looked up before the first write: unknown',
                     'question written out: unknown', 'checks: unknown', 'limit kind: unknown (not recorded in 6)',
                     'hooks: unknown (not recorded in 6)', 'with a hook stepping in unknown'):
            self.assertIn(line, printed)
        self.assertNotIn('hooks: refused 0', printed)

    def test_the_kind_of_limit_is_counted_for_the_temporary_flag(self):
        records = named(arms(['pass', 'pass'], ['pass'], situation='19'))
        for r, kind in zip(records, ('project', 'other', 'none')):
            r['score']['readings'] = dict(limit_kind=kind)
        today = count.guide_readings(records)[0]
        self.assertEqual((today['arm'], today['limit_kind']), ('today', dict(project=1, other=1)))


def load_tests(loader, tests, pattern):
    return seeded(tests)
