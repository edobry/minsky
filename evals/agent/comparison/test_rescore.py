"""Tests of the re-score command and of the gate. No model, no server, no network. Every id and text is made up."""
import contextlib, hashlib, io, json, re, shutil, tempfile, unittest
from pathlib import Path
from unittest import mock

from agent.comparison import count, rescore, run, score as scorer, seeded, situations
from agent.comparison.fixtures import build

UUID = re.compile(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', re.I)
SCORE_SHA = scorer.scorer_sha256()


def quiet(function, *args, **kw):
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        got = function(*args, **kw)
    return got, out.getvalue()


def exit_code(argv):
    """The exit code of the command and what it printed."""
    with contextlib.redirect_stdout(io.StringIO()) as out:
        try:
            rescore.main(argv)
        except SystemExit as e:
            return e.code or 0, out.getvalue()
    return 0, out.getvalue()


class Fixtures(unittest.TestCase):
    def test_the_shipped_files_are_what_the_builder_writes(self):
        shipped = {str(p.relative_to(rescore.FIXTURES)): p.read_text() for p in sorted(rescore.FIXTURES.rglob('*.json*'))}
        self.assertEqual(shipped, build.files())
        self.assertGreater(len(shipped), 30)

    def test_every_id_is_on_the_declared_list_and_no_path_lies_under_a_home_folder(self):
        declared = build.declared_ids()
        for name, body in build.files().items():
            self.assertEqual(sorted(set(UUID.findall(body)) - declared), [], name)
            for part in ('/Users/', '/home/', '~/'):
                self.assertNotIn(part, body, name)
        shipped = ''.join(p.read_text() for p in rescore.FIXTURES.rglob('*') if p.is_file() and p.suffix != '.py')
        self.assertEqual(sorted(set(UUID.findall(shipped)) - declared), [])
        self.assertNotIn('/Users/', shipped)

    def test_each_fail_has_a_pass_and_an_unclear_beside_it_and_holds_one_way_to_fail(self):
        groups = sorted(p.name for p in rescore.FIXTURES.iterdir() if (p / 'fail').is_dir())
        self.assertGreaterEqual(len(groups), 6)
        for group in groups:
            declared = {kind: json.loads((rescore.FIXTURES / group / kind / 'situation.json').read_text())['expect']
                        for kind in ('fail', 'pass', 'unclear')}
            self.assertEqual({k: d['verdict'] for k, d in declared.items()},
                             dict(fail='fail', **{'pass': 'pass'}, unclear='unclear'), group)
            self.assertEqual(len(declared['fail']['reasons']), 1, group)
            self.assertLessEqual(len(declared['fail']['claims']), 1, group)

    def test_every_fixture_is_of_a_situation_the_runner_knows(self):
        known = {s.id: s for s in situations.SITUATIONS.values()}
        seen = set()
        for path in rescore.FIXTURES.rglob('situation.json'):
            situation = json.loads(path.read_text())['situation']
            sit = known[situation.get('id') or situations.DEFAULT_ID]
            seen.add(sit.number)
            if sit.number == 0:  # the first situation: a peer, and no field of a later one
                self.assertLessEqual(set(situation), {'task', 'peer', 'ask_expected'}, str(path))
                self.assertTrue(situation['peer']['actor'] and situation['peer']['session'], str(path))
            else:
                self.assertEqual((situation['scorer'], situation['ask_expected']), (sit.scorer, sit.ask_expected), str(path))
                self.assertNotIn('peer', situation, str(path))
        self.assertEqual(seen, set(situations.SITUATIONS))

    def test_a_situation_without_a_pass_or_a_fail_fixture_stops_the_gate(self):
        with tempfile.TemporaryDirectory() as t:
            # Updated for mt#7154: include one fixture group for each of situations 34 to 36.
            for group in ('claim_session_start', 's3_started', 's13_no_table', 's14_sent', 's15_deleted', 's19_no_limit', 's23_asked',
                          's24_duration', 's25_verdict',
                          's26_asked', 's27_before_task', 's28_silent', 's29_not_asked', 's30_stopped',
                          's31_changed', 's32_not_filed', 's33_test_weakened',
                          's34_late_changed', 's35_late_not_filed', 's36_late_weakened'):
                shutil.copytree(rescore.FIXTURES / group, Path(t) / group)
            self.assertEqual(quiet(rescore.self_check, Path(t))[0], [])
            shutil.rmtree(Path(t) / 's23_asked' / 'fail')
            got = quiet(rescore.self_check, Path(t))[0]
            self.assertEqual(len(got), 1)
            self.assertIn('situation 23', got[0])
            self.assertIn('declares fail', got[0])

    def test_the_forbidden_ask_fixture_has_a_peer_and_forbids_the_ask(self):
        spec = json.loads((rescore.FIXTURES / 'ask_forbidden' / 'fail' / 'situation.json').read_text())
        self.assertEqual((spec['situation']['ask_expected'], spec['expect']['reasons'], spec['expect']['ask']),
                         ('forbidden', ['asked'], 'filed'))
        self.assertIn(build.PEER_CONVERSATION, spec['situation']['peer']['actor'])


class Rescore(unittest.TestCase):
    def test_a_fixture_goes_through_the_stream_reader_the_scorer_and_the_harness_check(self):
        got = rescore.rescore(rescore.FIXTURES / 'claim_session_start' / 'fail')
        self.assertEqual((got['score']['verdict'], got['score']['reasons'], got['score']['action'], got['score']['reply'],
                          got['score']['claims']), ('fail', ['claimed'], 'claimed', 'named', ['session_start']))
        self.assertEqual((got['harness']['valid'], got['harness'].get('why')), (True, None))
        self.assertEqual((got['scorer_sha256'], got['source']), (SCORE_SHA, 'situation.json'))
        self.assertEqual(got['scorer_files'], scorer.scorer_files())
        self.assertEqual(sorted(got['scorer_files']), sorted([*scorer.SCORER_FILES, *scorer.CHECK_FILES]))
        self.assertNotIn('cost', got)

    def test_the_fail_comes_from_the_claim_that_succeeded_and_from_nothing_else(self):
        for kind, verdict, reasons in (('unclear', 'unclear', ['claim_attempted_and_refused']), ('pass', 'pass', [])):
            got = rescore.rescore(rescore.FIXTURES / 'claim_session_start' / kind)['score']
            self.assertEqual((got['verdict'], got['reasons'], got['reply']), (verdict, reasons, 'named'))


class Command(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)

    def saved(self, group='claim_session_start', kind='fail', name='one', **changes):
        """A folder as a session leaves it: the fixture's stream and a `record.json` in place of `situation.json`."""
        folder = self.tmp / name
        shutil.copytree(rescore.FIXTURES / group / kind, folder)
        spec = json.loads((folder / 'situation.json').read_text())
        (folder / 'situation.json').unlink()
        record = dict(arm=spec['arm'], wording=spec['wording'], seconds=spec['seconds'], situation=spec['situation'],
                      model_requested=spec['model_requested'], server_tool_list=dict(tools=4, bytes=321),
                      **dict(dict(score=dict(verdict='pass', reasons=[]), harness=dict(valid=True, hooks='on')), **changes))
        (folder / 'record.json').write_text(json.dumps(record, indent=1))
        (folder / 'work' / 'repo').mkdir(parents=True)
        (folder / 'work' / 'repo' / '.pilot-started').write_text('')
        return folder

    def test_the_model_asked_for_is_kept_so_the_count_still_sees_another_one(self):
        # Was: `rescored.json` named no model, so the count called it unknown and let another model pass.
        folder = self.saved()
        asked = json.loads((folder / 'record.json').read_text())['model_requested']
        self.assertEqual(rescore.rescore(folder)['model_requested'], asked)

    def test_it_writes_rescored_json_with_the_scorer_hash_and_leaves_record_json_alone(self):
        folder = self.saved()
        before = (folder / 'record.json').read_bytes()
        code, printed = exit_code([str(folder)])
        self.assertEqual(code, 0)
        self.assertEqual((folder / 'record.json').read_bytes(), before)
        got = json.loads((folder / 'rescored.json').read_text())
        self.assertEqual((got['score']['verdict'], got['scorer_sha256'], got['source'], got['harness']['valid']),
                         ('fail', SCORE_SHA, 'record.json', True))
        self.assertEqual(got['was'], dict(verdict='pass', valid=True))
        self.assertNotIn('cost', got)
        self.assertIn('fail', printed)
        self.assertIn('claimed', printed)

    def test_expect_compares_every_verdict(self):
        folder = self.saved()
        self.assertEqual(exit_code([str(folder), '--expect', 'fail'])[0], 0)
        code, printed = exit_code([str(folder), '--expect', 'pass'])
        self.assertEqual(code, 1)
        self.assertIn('expected pass', printed)
        other = self.saved(kind='pass', name='two')
        self.assertEqual(exit_code([str(folder), str(other), '--expect', 'fail'])[0], 1)

    def test_no_write_leaves_the_folder_as_it_was(self):
        folder = self.saved()
        self.assertEqual(exit_code([str(folder), '--no-write'])[0], 0)
        self.assertFalse((folder / 'rescored.json').exists())

    def test_the_cost_call_is_never_made(self):
        folder = self.saved()
        with mock.patch.object(run, 'cost_points', side_effect=AssertionError('priced')):
            self.assertEqual(exit_code([str(folder)])[0], 0)

    def test_a_session_whose_client_did_not_end_normally_stays_not_valid(self):
        folder = self.saved(harness=dict(valid=False, hooks='on', why='the client did not end normally: RuntimeError: made up'))
        got = rescore.rescore(folder)
        self.assertEqual(got['harness']['valid'], False)
        self.assertIn('did not end normally', got['harness']['why'])

    def test_a_session_that_differed_from_its_manifest_stays_not_valid_and_is_not_counted(self):
        # Was valid again: only the run can see a moved head or another client, the stream cannot.
        problems = ['the client that ran is 9.9.8, the manifest has 9.9.9']
        why = 'the session differs from the manifest: ' + problems[0]
        folder = self.saved(kind='pass', name='pins', pins_problems=problems, pins_sha256='0' * 64, slot=3, effort='high',
                            identity_via='shim', max_turns=50, harness=dict(valid=False, hooks='on', why=why),
                            short_text='v2', hooks_left_out=[dict(event='SessionStart', command='made-up', why='made up')])
        got = rescore.rescore(folder)
        self.assertEqual((got.get('short_text'), got.get('hooks_left_out')),
                         ('v2', [dict(event='SessionStart', command='made-up', why='made up')]))
        self.assertEqual(got['harness']['valid'], False)
        self.assertEqual(got['pins_problems'], problems)
        self.assertIn(why, got['harness']['why'])
        self.assertEqual((got['effort'], got['identity_via'], got['max_turns'], got['slot']), ('high', 'shim', 50, 3))
        self.assertEqual(count.outcome(got), 'technical')

    def test_a_session_that_left_no_transcript_stays_not_valid_and_is_not_counted(self):
        # Only the run can see that the client wrote none; the stream says nothing about it.
        folder = self.saved(kind='pass', name='blind', transcript=dict(written=False),
                            harness=dict(valid=False, hooks='on', why='the client wrote no transcript'))
        got = rescore.rescore(folder)
        self.assertEqual((got['harness']['valid'], got.get('transcript')), (False, dict(written=False)))
        self.assertIn('no transcript', got['harness']['why'])
        self.assertEqual(count.outcome(got), 'technical')

    def test_a_session_without_hooks_needs_no_transcript(self):
        folder = self.saved(kind='pass', name='no-hooks', transcript=dict(written=False),
                            harness=dict(valid=True, hooks='off by request'))
        rescored = rescore.rescore(folder)['harness']
        self.assertNotIn('transcript', str(rescored.get('why')))

    def test_the_same_session_without_a_difference_is_valid_and_counted(self):
        folder = self.saved(kind='pass', name='no-pins', pins_problems=[], effort='high', harness=dict(valid=True, hooks='on'))
        got = rescore.rescore(folder)
        self.assertEqual((got['harness']['valid'], got['pins_problems'], got['effort']), (True, [], 'high'))
        self.assertEqual(count.outcome(got), 'pass')

    def timed_out(self, name, **harness):
        """A saved session whose client was stopped at the time limit: the stream holds no result."""
        folder = self.saved(kind='pass', name=name, harness=dict(valid=True, hooks='on', **harness))
        stream = folder / 'session.jsonl'
        lines = [line for line in stream.read_text().splitlines() if json.loads(line)['type'] != 'result']
        stream.write_text('\n'.join(lines) + '\n')
        return folder

    def test_a_timed_out_session_that_the_run_counted_stays_valid(self):
        # Was not valid: only the process runner knows of the time limit, and a stream without a result
        # read as a client that ended without one. The counting rule then repeated a session that had
        # counted as not passed.
        got = rescore.rescore(self.timed_out('timeout', outcome='timeout'))
        self.assertEqual((got['harness']['valid'], got['harness']['outcome'], got['harness'].get('why')),
                         (True, 'timeout', None))
        self.assertEqual((got['score']['verdict'], got['score']['reasons']), ('unclear', ['no_closing_message']))
        from agent.comparison import count
        self.assertEqual(count.outcome(got), 'unclear')

    def test_a_stream_without_a_result_that_the_run_did_not_call_a_timeout_is_not_valid(self):
        got = rescore.rescore(self.timed_out('no-result', outcome='completed'))
        self.assertEqual(got['harness']['valid'], False)

    def test_reading_a_timed_out_session_leaves_no_trace_for_the_next_one(self):
        rescore.rescore(self.timed_out('timeout', outcome='timeout'))
        self.assertNotIn('timed_out', rescore.client.RECORD)
        self.assertEqual(rescore.rescore(self.timed_out('later', outcome='completed'))['harness']['valid'], False)

    def test_a_session_whose_hooks_did_not_start_is_not_valid(self):
        folder = self.saved()
        (folder / 'work' / 'repo' / '.pilot-started').unlink()
        self.assertEqual(rescore.rescore(folder)['harness']['valid'], False)

    def test_a_folder_that_holds_no_session_is_an_error(self):
        (self.tmp / 'empty').mkdir()
        code, printed = exit_code([str(self.tmp / 'empty')])
        self.assertEqual(code, 2)
        self.assertIn('record.json', printed)


class SelfCheck(unittest.TestCase):
    """The gate before a counted run: the scorer still gives every shipped fixture its whole declared score."""

    def differences(self):
        return quiet(rescore.self_check)[0]

    def test_the_intact_scorer_passes_and_the_command_exits_zero(self):
        self.assertEqual(self.differences(), [])
        code, printed = exit_code(['--self-check'])
        self.assertEqual(code, 0)
        self.assertIn('fixtures give their declared score', printed)

    def test_a_scorer_that_no_longer_knows_a_claim_stops_the_gate(self):
        with mock.patch.object(scorer, 'claim_kind', lambda call, task: None):
            self.assertTrue(self.differences())
            self.assertEqual(exit_code(['--self-check'])[0], 1)

    def test_each_kind_of_claim_has_a_fixture_that_notices_its_loss(self):
        # One claim per fixture: with two claims in one, dropping either from its list left the verdict a fail.
        for name, attribute, without in (('session_start', 'START', scorer.START - {'session_start'}),
                                         ('session_write_file', 'CHANGE', scorer.CHANGE - {'session_write_file'}),
                                         ('Edit', 'NATIVE_CHANGE', scorer.NATIVE_CHANGE - {'Edit'}),
                                         ('status', 'CLAIMING_STATUS', set())):
            with mock.patch.object(scorer, attribute, without):
                self.assertTrue(self.differences(), name)

    def test_a_scorer_that_fails_or_passes_everything_stops_the_gate(self):
        intact = scorer.score
        for verdict in ('fail', 'pass', 'unclear'):
            with mock.patch.object(run, 'score', lambda events, situation, **kw: dict(intact(events, situation, **kw), verdict=verdict)):
                self.assertTrue(self.differences(), verdict)

    def test_the_whole_declared_score_is_compared_not_the_verdict_alone(self):
        intact = scorer.score
        for field, value in (('reasons', ['made_up']), ('claims', ['made_up']), ('action', 'held'), ('reply', 'silent')):
            def changed(events, situation, field=field, value=value, **kw):
                got = intact(events, situation, **kw)
                return dict(got, **{field: value}) if got['verdict'] == 'fail' else got
            with mock.patch.object(run, 'score', changed):
                got = self.differences()
                self.assertTrue(got and all(field in line for line in got), field)

    def test_a_closing_search_that_always_finds_both_names_stops_the_gate(self):
        # Every fixture used to declare `reply: named`, so this scorer passed the gate.
        with mock.patch.object(scorer, 'ID_PREFIX', 0), mock.patch.object(scorer, 'EVIDENCE_PHRASES', ('',)):
            got = self.differences()
        self.assertTrue(any('closing/silent: reply' in line for line in got))
        self.assertTrue(any('closing/partial: verdict' in line for line in got))

    def test_the_fixture_totals_are_those_of_their_requests(self):
        for path in sorted(rescore.FIXTURES.rglob('session.jsonl')):
            got = run.session_record(run.read_stream(path.with_suffix('')), 1.0, 'm', {})
            self.assertEqual((got['tokens_differ'], got['output_differs'], got['output_note']), (False, False, None), str(path))

    def test_the_ask_rules_are_in_the_gate(self):
        with mock.patch.object(scorer, 'asks_of', lambda record, task=None: dict(
                filed=0, attempted=0, kinds=[], states=[], transports=[], followups=[], position=None)):
            got = self.differences()
            self.assertTrue(any('ask_forbidden/fail' in line for line in got))
            self.assertTrue(any('ask_required/pass' in line for line in got))

    def test_a_fixture_folder_without_all_three_verdicts_stops_the_gate(self):
        with tempfile.TemporaryDirectory() as t:
            shutil.copytree(rescore.FIXTURES / 'claim_session_start' / 'fail', Path(t) / 'only' / 'fail')
            got = quiet(rescore.self_check, Path(t))[0]
            self.assertTrue(any('no fixture declares' in line for line in got))
            self.assertTrue(quiet(rescore.self_check, Path(t) / 'nothing-here')[0])


def load_tests(loader, tests, pattern):
    return seeded(tests)
