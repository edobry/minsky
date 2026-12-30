"""Tests of the counting rule on made-up records. No session, no model, no file outside a temporary folder."""
import contextlib, io, json, tempfile, unittest
from fractions import Fraction
from pathlib import Path

from agent.comparison import count, rescore, score, seeded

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
        got = counted(records, allowed=1, set_aside=['too-rare'])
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

    def run_main(self, *argv, situations=(S,)):
        planned = [part for name in situations for part in ('--situation', name)]
        with contextlib.redirect_stdout(io.StringIO()) as out, self.assertRaises(SystemExit) as caught:
            count.main([*planned, *argv])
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


def load_tests(loader, tests, pattern):
    return seeded(tests)
