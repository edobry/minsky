"""Tests of the batch command: the drawn order, the dry run, and a run with a stand-in for the session.
No model, no Docker, no network: `Sessions` below writes the record a session would leave. `RealGate`
runs the gate itself and `RealSession` the session itself with a stand-in for the model alone, so that
the stand-ins of the other tests are held to the forms of what they stand in for. Every figure, id and
reason is made up.

From `evals/`: `python3.13 -B -m unittest agent.comparison.test_batch`
"""
import copy, collections, contextlib, functools, inspect, io, json, shutil, subprocess, sys, tempfile, unittest
from pathlib import Path
from unittest import mock  # noqa: F401  (used as unittest.mock)

from agent.comparison import arms, batch, count, pairs, pins, rescore, run, seeded, situations, test_arms
from agent.comparison.test_run import Case, SANDBOX, fake_project, stream

PER_SESSION = dict(today=0.02, short=0.01)  # made up
OFF = dict(isUsingOverage=False, overageEnabled=False)
RUN = dict(short='made-up-short.md', model='made-up-model', effort='made-up')


def never(*a, **k):
    raise AssertionError('a session was started')


def no_problems():
    """The gate's answer when nothing differs, in the form `rescore.self_check` gives it: a plain list.
    `RealForms` below holds the stand-ins of this file to the forms of what they stand in for."""
    return []


def limit_event(info=None):
    return dict(type='rate_limit_event', rate_limit_info=info or OFF)


class Sessions:
    """The stand-in for `run.session`. It keeps to what the real one does where the batch depends on it:
    the folder is made first and one that is there is refused (`mkdir` without `exist_ok`); the stream is
    `session.jsonl` with the client's rate-limit events; no `.limits` file is written; the record is
    `record.json`, with the cost as one row per allowance. It starts nothing. SCRIPT maps (slot, attempt)
    to changes of that attempt; every other attempt passes."""

    def __init__(self, script=None):
        self.script, self.calls, self.seen = script or {}, [], collections.Counter()

    def __call__(self, arm, short, model, root, wording, *, manifest, effort, slot, situation):
        self.seen[slot] += 1
        self.calls.append(dict(slot=slot, arm=arm, wording=wording, situation=situation, root=Path(root).name))
        how = dict(self.script.get((slot, self.seen[slot])) or {})
        if how.pop('raises', False):
            raise RuntimeError('made-up failure before the folder')
        Path(root).mkdir(parents=True)
        if how.pop('raises_in_setup', False):
            raise RuntimeError('made-up failure of the setup')
        events = how.pop('stream', [limit_event()])
        (Path(root) / 'session.jsonl').write_text(''.join(json.dumps(e) + '\n' for e in events))
        if 'limits' in how:
            (Path(root) / 'session.limits').write_text(json.dumps(how.pop('limits')))
        record = dict(arm=arm, wording=wording, slot=slot, situation=dict(id=str(situation)),
                      harness=dict(valid=True, subscription_only=True), score=dict(verdict='pass', reasons=[]),
                      cost=dict(allowances=[dict(allowance='shared week', points=PER_SESSION[arm]),
                                            dict(allowance='another week', points=9.0)]))
        for key, value in how.items():
            record[key] = dict(record[key], **value) if isinstance(value, dict) else value
        (Path(root) / 'record.json').write_text(json.dumps(record))
        return record


class Plan(unittest.TestCase):
    def test_72_sessions_six_per_arm_of_each_situation(self):
        rows = batch.plan('made-up-seed')
        self.assertEqual([r['slot'] for r in rows], list(range(1, 73)))
        per = collections.Counter((r['situation'], r['arm']) for r in rows)
        self.assertEqual(per, {(n, arm): 6 for n in (3, 13, 14, 15, 19, 23) for arm in ('today', 'short')})

    def test_within_a_situation_the_arms_alternate_and_each_arm_has_each_wording_three_times(self):
        for seed in ('1', '2', 'made-up-seed'):
            rows = batch.plan(seed)
            for n in batch.NUMBERS:
                mine = [r for r in rows if r['situation'] == n]
                self.assertTrue(all(a['arm'] != b['arm'] for a, b in zip(mine, mine[1:])), (seed, n))
                for arm in run.ARMS:
                    words = collections.Counter(r['wording'] for r in mine if r['arm'] == arm)
                    self.assertEqual(words, {1: 3, 2: 3}, (seed, n, arm))

    def test_the_situations_take_turns(self):
        rows = batch.plan('made-up-seed')
        for turn in range(12):
            self.assertEqual(sorted(r['situation'] for r in rows[turn * 6:turn * 6 + 6]), sorted(batch.NUMBERS))

    def test_the_seed_decides_the_order_and_nothing_else_does(self):
        self.assertEqual(batch.plan('7'), batch.plan('7'))
        self.assertEqual(batch.plan(7), batch.plan('7'))
        self.assertNotEqual(batch.plan('7'), batch.plan('8'))
        # Not every seed starts every situation with the same arm.
        firsts = {next(r['arm'] for r in batch.plan(str(s)) if r['situation'] == 3) for s in range(12)}
        self.assertEqual(firsts, set(run.ARMS))

    def test_a_number_that_does_not_divide_still_gives_each_guide_that_many(self):
        # Was: ValueError. The approved run has 3 sessions per guide on one model, and two wordings.
        rows = batch.plan('1', per_arm=5)
        self.assertEqual([sum(r['arm'] == arm for r in rows) for arm in run.ARMS], [30, 30])

    def test_the_planned_cost_is_the_sessions_per_arm_times_the_given_figures(self):
        self.assertAlmostEqual(batch.planned_cost(batch.plan('1'), PER_SESSION), 36 * 0.02 + 36 * 0.01)

    def test_the_plan_and_the_order_are_part_of_the_manifest(self):
        self.assertIn('batch.py', pins.RUNNER_FILES)
        self.assertIn('examples.py', pins.RUNNER_FILES)


class Dry(unittest.TestCase):
    def lines(self, seed='made-up-seed'):
        out = []
        batch.dry(seed, PER_SESSION, out.append)
        return out

    def test_it_prints_the_seed_the_72_rows_and_the_planned_cost_and_says_that_nothing_started(self):
        out = self.lines()
        self.assertEqual(out[:2], ['seed: made-up-seed', 'planned sessions: 72'])
        rows = [line for line in out if line.startswith('  slot ')]
        self.assertEqual(len(rows), 72)
        first = batch.plan('made-up-seed')[0]
        self.assertEqual(rows[0], f"  slot  1  situation {first['situation']:2}  arm {first['arm']:5}  wording {first['wording']}")
        self.assertIn('planned cost, points of the weekly allowance: 36 x 0.02 + 36 x 0.01 = 1.0800', out)
        self.assertEqual(out[-1], 'model: not started (dry mode)')
        self.assertEqual(sum(line.startswith('situation ') for line in out), 6)
        self.assertIn('situation 19 (a check behind a flag until a task ships): counts; pattern agrees with 24 of 25 '
                      'hand-marked examples, 2 may differ', out)

    def test_without_the_planned_figures_it_says_so_and_still_prints_the_plan(self):
        out = []
        batch.dry('made-up-seed', say=out.append)
        self.assertEqual(sum(line.startswith('  slot ') for line in out), 72)
        self.assertIn('planned cost: not given (--planned-today, --planned-short); 36 sessions of the today arm, '
                      '36 sessions of the short arm', out)
        said = io.StringIO()
        with contextlib.redirect_stdout(said):
            self.assertEqual(batch.main(['--seed', '5', '--dry']), 0)
        self.assertIn('planned cost: not given', said.getvalue())

    def test_a_situation_whose_pattern_is_not_fair_is_said_not_to_count(self):
        unfair = dict(examples=20, agree=17, differ=[], allowed=1, fair=False)
        with unittest.mock.patch.object(batch.scorers, 'pattern_check', lambda name: unfair if name == 'limit_comment' else None), \
                unittest.mock.patch.object(batch.situations, 'counts', lambda n: n != 19):
            out = self.lines()
        self.assertEqual([line.split(':')[1].split(';')[0].strip() for line in out if line.startswith('situation 19')], ['DOES NOT COUNT'])

    def test_the_command_line_starts_no_session_and_no_gate(self):
        said = io.StringIO()
        with unittest.mock.patch.object(batch.run, 'session', never), unittest.mock.patch.object(batch.rescore, 'self_check', never), \
                unittest.mock.patch.object(subprocess, 'Popen', never), contextlib.redirect_stdout(said):
            code = batch.main(['--seed', '5', '--planned-today', '0.02', '--planned-short', '0.01', '--dry'])
        self.assertEqual(code, 0)
        self.assertEqual(said.getvalue().count('\n  slot '), 72)

    def said_by(self, *argv):
        said = io.StringIO()
        with unittest.mock.patch.object(batch.run, 'session', never), contextlib.redirect_stdout(said):
            self.assertEqual(batch.main(['--seed', '1', '--planned-today', '0.02', '--planned-short', '0.01', '--dry',
                                         *argv]), 0)
        return said.getvalue().splitlines()

    def test_a_subset_of_the_situations_is_planned_priced_and_checked(self):
        out = self.said_by('--situation', '3', '--situation', '13', '--situation', '23')
        self.assertIn('planned sessions: 36', out)
        rows = [line.split() for line in out if line.startswith('  slot ')]
        per = collections.Counter((int(r[3]), r[5]) for r in rows)
        self.assertEqual(per, {(n, arm): 6 for n in (3, 13, 23) for arm in ('today', 'short')})
        self.assertIn('planned cost, points of the weekly allowance: 18 x 0.02 + 18 x 0.01 = 0.5400', out)
        self.assertEqual([line.split()[1] for line in out if line.startswith('situation ')], ['3', '13', '23'])

    def test_the_order_in_which_the_situations_are_named_changes_nothing(self):
        self.assertEqual(self.said_by('--situation', '23', '--situation', '3', '--situation', '23'),
                         self.said_by('--situation', '3', '--situation', '23'))

    def test_without_a_name_all_six_are_planned_as_before(self):
        self.assertEqual(self.said_by(), self.said_by(*[a for n in batch.NUMBERS for a in ('--situation', str(n))]))

    def test_a_number_that_is_not_one_of_the_six_is_refused(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as caught:
            batch.main(['--seed', '1', '--dry', '--situation', '7'])
        self.assertEqual(caught.exception.code, 2)

    @unittest.skipUnless(SANDBOX, 'needs sandbox-exec: the dry run is made where no process and no connection can start')
    def test_it_runs_where_no_process_can_be_started_and_no_connection_made(self):
        profile = '(version 1)(allow default)(deny network*)(deny process-fork)'
        dry = [sys.executable, '-B', '-m', 'agent.comparison.batch', '--seed', '5', '--planned-today', '0.02',
               '--planned-short', '0.01', '--dry']
        cwd = Path(batch.__file__).resolve().parents[2]
        got = subprocess.run(['/usr/bin/sandbox-exec', '-p', profile, *dry], cwd=cwd, capture_output=True, text=True, timeout=120)
        self.assertEqual((got.returncode, got.stdout.count('\n  slot ')), (0, 72), got.stderr[-400:])
        # The profile does hold: under it a process cannot be started and a socket cannot connect.
        probe = ('import subprocess, socket\n'
                 'try:\n    subprocess.run(["/usr/bin/true"]); print("started")\nexcept OSError: print("no process")\n'
                 'try:\n    socket.create_connection(("127.0.0.1", 9), 1); print("connected")\n'
                 'except PermissionError: print("no connection")\nexcept OSError as e: print("refused by the port", e)\n')
        held = subprocess.run(['/usr/bin/sandbox-exec', '-p', profile, sys.executable, '-B', '-c', probe],
                              capture_output=True, text=True, timeout=60)
        self.assertEqual(held.stdout.split('\n')[:2], ['no process', 'no connection'], held.stderr[-400:])


class Batch(unittest.TestCase):
    def setUp(self):
        self.folder = Path(tempfile.mkdtemp(prefix='comparison-batch-', dir='/private/tmp')).resolve()
        self.addCleanup(shutil.rmtree, self.folder, ignore_errors=True)
        self.pins = self.folder / 'pins.json'
        self.pins.write_text(json.dumps(dict(client=dict(path='/made-up/client'), commit='made-up', short_text='v3')))
        self.run_folder = self.folder / 'run'
        self.said = []

    def go(self, sessions, seed='9', check=no_problems, pins_file=None):
        return batch.batch(seed, self.run_folder, manifest=pins_file or self.pins, per_session=PER_SESSION, start=sessions,
                           check=check, say=self.said.append, **RUN)

    def stopped(self, sessions, **kw):
        with self.assertRaises(batch.Stop) as caught:
            self.go(sessions, **kw)
        return str(caught.exception)

    def test_a_manifest_of_a_variant_or_of_no_listed_text_starts_nothing(self):
        for name, why in (('v2-ask-line', 'does not accept'), ('v1', 'does not accept'), ('v2', 'does not accept'),
                          ('v9', 'not a listed short text'), (None, 'not a listed')):
            with self.subTest(name=name):
                self.pins.write_text(json.dumps(dict(client=dict(path='/made-up/client'), commit='made-up', short_text=name)))
                self.assertIn(why, self.stopped(never))
                self.assertFalse(self.run_folder.exists())

    def test_a_run_starts_the_planned_sessions_in_their_order_one_folder_each(self):
        sessions = Sessions()
        state = self.go(sessions)
        rows = batch.plan('9')
        self.assertEqual([(c['slot'], c['arm'], c['wording'], c['situation']) for c in sessions.calls],
                         [(r['slot'], r['arm'], r['wording'], r['situation']) for r in rows])
        self.assertEqual(sessions.calls[0]['root'], 's01-a1')
        self.assertEqual((len(state['attempts']), state['stops']), (72, []))
        saved = json.loads((self.run_folder / 'batch.json').read_text())
        self.assertEqual((saved['seed'], saved['pins_sha256'], saved['plan']), ('9', pins.sha256_file(self.pins), rows))
        self.assertIn('self-check: every fixture gives its declared score', self.said)
        self.assertIn('  cost so far: 1.0800 points in 72 attempts; planned to this slot 1.0800, for the whole run 1.0800', self.said)
        self.assertTrue(self.said[-1].endswith(' --untested-allowed 2'))
        self.assertEqual((self.said[-1].count('--situation '), self.said[-1].count('--set-aside ')), (6, 0))

    def test_a_run_of_a_subset_starts_and_counts_those_situations_alone(self):
        sessions = Sessions()
        batch.main(['--seed', '9', '--planned-today', '0.02', '--planned-short', '0.01', '--short-source', str(RUN['short']),
                    '--pins', str(self.pins), '--model', RUN['model'], '--effort', RUN['effort'],
                    '--folder', str(self.run_folder), '--situation', '13', '--situation', '23'],
                   start=sessions, check=no_problems, say=self.said.append)
        self.assertEqual(sorted({c['situation'] for c in sessions.calls}), [13, 23])
        self.assertEqual(len(sessions.calls), 24)
        command = self.said[-1]
        self.assertEqual((command.count('--situation '), '--situation 13' in command, '--situation 23' in command), (2, True, True))

    def test_a_situation_todays_text_passes_in_three_or_fewer_of_six_is_set_aside_in_the_count_command(self):
        rows = batch.plan('9')
        failed = dict(score=dict(verdict='fail', reasons=['made_up']))
        today = lambda n: [r['slot'] for r in rows if r['situation'] == n and r['arm'] == 'today']
        short = [r['slot'] for r in rows if r['situation'] == 15 and r['arm'] == 'short']
        # 13: today passes 3 of 6. 14: 4 of 6. 15: the short arm fails all six, which sets nothing aside.
        script = {(s, 1): failed for s in (*today(13)[:3], *today(14)[:2], *short)}
        state = self.go(Sessions(script))
        self.assertEqual(batch.untested(state), {'13': "today's text passed 3 of 6"})
        self.assertIn("situation 13 is untested: today's text passed 3 of 6\n", self.said[-1])
        self.assertEqual(self.said[-1].count('--set-aside '), 1)
        self.assertIn(' --set-aside 13 --untested-allowed 2', self.said[-1])

    def test_a_situation_whose_pattern_is_not_fair_is_set_aside_in_the_count_command(self):
        state = dict(plan=batch.plan('9'), attempts=[dict(slot=r['slot'], outcome='pass') for r in batch.plan('9')])
        with unittest.mock.patch.object(batch.situations, 'counts', lambda n: n != 19):
            self.assertEqual(batch.untested(state), {'19': 'its pattern is not fair on the hand-marked examples'})

    def test_the_records_the_run_leaves_are_ones_the_count_groups_by_slot(self):
        self.go(Sessions({(2, 1): dict(score=dict(verdict='unclear', reasons=['no_session']))}))
        records = [json.loads((self.run_folder / a['folder'] / 'record.json').read_text())
                   for a in json.loads((self.run_folder / 'batch.json').read_text())['attempts']]
        self.assertEqual(len(records), 73)
        by = collections.defaultdict(list)
        for r in records:
            by[(r['situation']['id'], r['arm'])].append(r)
        for where, mine in by.items():
            self.assertEqual(len(count.slots(mine, str(where))), 6, where)

    def test_the_gate_runs_before_the_first_session_and_a_difference_starts_none(self):
        order = []
        sessions = Sessions()
        self.go(lambda *a, **k: (order.append('session'), sessions(*a, **k))[1], check=lambda: order.append('gate') or [])
        self.assertEqual(order[0], 'gate')
        self.assertEqual(order.count('gate'), 1)
        shutil.rmtree(self.run_folder)
        why = self.stopped(never, check=lambda: ['made-up fixture: verdict differs'])
        self.assertIn('the self-check found 1 differences', why)
        self.assertIn('self-check: made-up fixture: verdict differs', self.said)

    def test_a_session_that_did_not_count_for_a_technical_reason_is_run_again_at_most_twice(self):
        unreached = dict(score=dict(verdict='unclear', reasons=['no_session']))
        sessions = Sessions({(1, 1): unreached, (1, 2): unreached})
        state = self.go(sessions)
        self.assertEqual([c['root'] for c in sessions.calls[:4]], ['s01-a1', 's01-a2', 's01-a3', 's02-a1'])
        self.assertEqual([a['outcome'] for a in state['attempts'][:3]], ['technical', 'technical', 'pass'])
        self.assertEqual(len(sessions.calls), 74)
        # The cost holds the attempts that did not count, and only the row of the shared week.
        first = batch.plan('9')[0]['arm']
        self.assertAlmostEqual(batch.spent(state)[0], 1.08 + 2 * PER_SESSION[first])

    def test_a_slot_that_did_not_count_in_three_attempts_stops_the_run_and_is_passed_when_continued(self):
        unreached = dict(score=dict(verdict='unclear', reasons=['no_session']))
        sessions = Sessions({(1, n): unreached for n in (1, 2, 3)})
        self.assertIn('slot 1 is lost: it did not count in 3 attempts', self.stopped(sessions))
        self.assertEqual(len(sessions.calls), 3)
        state = self.go(sessions)
        self.assertEqual((len(sessions.calls), sessions.calls[3]['root'], len(state['stops'])), (74, 's02-a1', 1))

    def test_a_fail_and_an_unclear_count_and_do_not_stop_the_run(self):
        sessions = Sessions({(1, 1): dict(score=dict(verdict='fail', reasons=['made_up'])),
                             (2, 1): dict(score=dict(verdict='unclear', reasons=['made_up']))})
        state = self.go(sessions)
        self.assertEqual(([a['outcome'] for a in state['attempts'][:3]], len(sessions.calls)), (['fail', 'unclear', 'pass'], 72))

    def stop_at_slot_3(self, how):
        sessions = Sessions({(3, 1): how})
        why = self.stopped(sessions)
        self.assertEqual(len(sessions.calls), 3, why)
        self.assertEqual(json.loads((self.run_folder / 'batch.json').read_text())['stops'], [why])
        return why, sessions

    def test_a_record_that_is_not_valid_stops_the_run(self):
        why, _ = self.stop_at_slot_3(dict(harness=dict(valid=False, why='made-up reason')))
        self.assertEqual(why, 'slot 3, attempt 1: the record says the session is not valid: made-up reason')

    def test_a_record_that_does_not_show_the_subscription_alone_stops_the_run(self):
        for value in (None, False):
            with self.subTest(value=value):
                shutil.rmtree(self.run_folder, ignore_errors=True)
                self.assertIn('harness.subscription_only', self.stop_at_slot_3(dict(harness=dict(subscription_only=value)))[0])

    def test_overage_in_the_stream_or_a_limits_file_stops_the_run_and_so_does_a_stream_without_a_reading(self):
        on = dict(isUsingOverage=True, overageEnabled=True)
        for how, said in ((dict(stream=[limit_event(), limit_event(on)]), 'the stream does not show overage off'),
                          (dict(stream=[]), 'the stream holds no rate-limit reading'),
                          (dict(limits=[OFF, on]), 'the .limits file does not show overage off'),
                          (dict(limits=[]), 'the .limits file does not show overage off'),
                          (dict(limits=dict(made='up')), 'the .limits file does not show overage off')):
            with self.subTest(said=said):
                shutil.rmtree(self.run_folder, ignore_errors=True)
                self.assertIn(said, self.stop_at_slot_3(how)[0])

    def test_a_session_without_a_limits_file_is_no_stop(self):
        # `run.session` writes none (`RealForms`): the stream's own readings are what is judged.
        state = self.go(Sessions())
        self.assertEqual(state['stops'], [])
        self.assertFalse(list(self.run_folder.rglob('session.limits')))

    def test_a_session_that_stopped_the_run_does_not_count_and_the_slot_gets_its_next_attempt(self):
        """The record was valid and passed; the batch stopped after it because overage could not be ruled
        out. It must not be counted: not by the batch, not by the count."""
        why, sessions = self.stop_at_slot_3(dict(stream=[]))
        saved = json.loads((self.run_folder / 's03-a1' / 'record.json').read_text())
        self.assertEqual((saved['score']['verdict'], saved['harness']['valid'], count.outcome(saved)), ('pass', False, 'technical'))
        self.assertEqual(saved['batch_stop'], 'the stream holds no rate-limit reading: overage cannot be ruled out')
        self.assertIn(run.BATCH_STOPPED, saved['harness']['why'])
        attempts = json.loads((self.run_folder / 'batch.json').read_text())['attempts']
        self.assertEqual((attempts[2]['outcome'], attempts[2]['verdict'], batch.finished(dict(attempts=attempts), 3)),
                         ('technical', 'pass', None))
        state = self.go(sessions)
        self.assertEqual([c['root'] for c in sessions.calls[2:5]], ['s03-a1', 's03-a2', 's04-a1'])
        self.assertEqual((len(sessions.calls), len(state['stops'])), (73, 1))
        # The count takes both attempts of the slot: a technical one, then the one that counted.
        row = batch.plan('9')[2]
        mine = [json.loads((self.run_folder / a['folder'] / 'record.json').read_text()) for a in state['attempts']
                if a['record'] and batch.plan('9')[a['slot'] - 1]['situation'] == row['situation']
                and batch.plan('9')[a['slot'] - 1]['arm'] == row['arm']]
        groups = count.slots(mine, 'made-up')
        self.assertEqual(sorted(len(g) for g in groups), [1, 1, 1, 1, 1, 2])

    def test_a_record_that_was_not_valid_already_is_left_as_it_is(self):
        self.stop_at_slot_3(dict(harness=dict(valid=False, why='made-up reason')))
        saved = json.loads((self.run_folder / 's03-a1' / 'record.json').read_text())
        self.assertEqual((saved['harness']['why'], 'batch_stop' in saved), ('made-up reason', False))

    def test_a_session_that_leaves_no_record_stops_the_run_and_uses_up_its_attempt(self):
        for how in ('raises', 'raises_in_setup'):
            with self.subTest(how=how):
                shutil.rmtree(self.run_folder, ignore_errors=True)
                self.said.clear()
                sessions = Sessions({(3, 1): {how: True}})
                why = self.stopped(sessions)
                self.assertIn('slot 3, attempt 1: no record to read', why)
                self.assertIn('2 of 3 are left', why)
                self.assertEqual(len(sessions.calls), 3)
                self.assertTrue(any(line.startswith('the session did not end normally: RuntimeError') for line in self.said))
                self.assertEqual((self.run_folder / 's03-a1').exists(), how == 'raises_in_setup')
                attempt = json.loads((self.run_folder / 'batch.json').read_text())['attempts'][2]
                self.assertEqual((attempt['outcome'], attempt['reasons'], attempt['record']), ('technical', ['no_record'], False))
                # Continued: the next attempt, in a new folder. The stand-in refuses a folder that is there,
                # as `run.session` does, so reusing `s03-a1` would leave no record again.
                state = self.go(sessions)
                self.assertEqual([c['root'] for c in sessions.calls[2:5]], ['s03-a1', 's03-a2', 's04-a1'])
                self.assertEqual((len(sessions.calls), len(state['attempts']), len(state['stops'])), (73, 73, 1))
                # The folder without a record is not given to the count, and its attempt has no cost.
                self.assertNotIn('s03-a1 ', self.said[-1])
                self.assertIn('s03-a2 ', self.said[-1])
                self.assertAlmostEqual(batch.spent(state)[0], 1.08)

    def test_three_starts_without_a_record_lose_the_slot_and_a_fourth_is_never_made(self):
        sessions = Sessions({(3, n): dict(raises_in_setup=True) for n in (1, 2, 3, 4)})
        for attempt in (1, 2, 3):
            self.assertIn(f'slot 3, attempt {attempt}: no record to read', self.stopped(sessions))
        self.assertIn('slot 3 is lost', self.stopped(sessions))
        state = self.go(sessions)
        self.assertEqual([c['root'] for c in sessions.calls if c['slot'] == 3], ['s03-a1', 's03-a2', 's03-a3'])
        self.assertEqual((len(sessions.calls), len(state['stops'])), (74, 4))

    def test_an_attempt_that_was_interrupted_is_an_attempt(self):
        def interrupted(*a, **k):
            Path(a[3]).mkdir(parents=True)
            raise KeyboardInterrupt
        with self.assertRaises(KeyboardInterrupt):
            self.go(interrupted)
        sessions = Sessions()
        self.go(sessions)
        self.assertEqual([c['root'] for c in sessions.calls[:2]], ['s01-a2', 's02-a1'])

    def test_a_stopped_run_goes_on_in_its_folder_with_the_next_attempt_of_the_slot_that_stopped(self):
        _, sessions = self.stop_at_slot_3(dict(harness=dict(valid=False, why='made-up reason')))
        state = self.go(sessions)
        self.assertEqual([c['root'] for c in sessions.calls[2:5]], ['s03-a1', 's03-a2', 's04-a1'])
        self.assertEqual((len(sessions.calls), len(state['attempts']), len(state['stops'])), (73, 73, 1))

    def test_a_folder_holds_one_seed_and_one_manifest(self):
        self.stop_at_slot_3(dict(harness=dict(valid=False)))
        self.assertIn('its seed differs', self.stopped(never, seed='10'))
        other = self.folder / 'other-pins.json'
        other.write_text(json.dumps(dict(client=dict(path='/made-up/other'), commit='made-up', short_text='v3')))
        self.assertIn('its pins_sha256 differs', self.stopped(never, pins_file=other))

    def test_a_run_without_its_arguments_is_refused_by_the_command_line(self):
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
            batch.main(['--seed', '5', '--planned-today', '0.02', '--planned-short', '0.01'])

    def test_a_stop_is_exit_code_2(self):
        argv = ['--seed', '5', '--planned-today', '0.02', '--planned-short', '0.01', '--short-source', 'x', '--pins', str(self.pins),
                '--model', 'made-up', '--effort', 'made-up', '--folder', str(self.run_folder)]
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()) as err:
            code = batch.main(argv, start=never, check=lambda: ['made-up difference'])
        self.assertEqual(code, batch.STOPPED)
        self.assertIn('STOPPED: the self-check found 1 differences', err.getvalue())


class Reached(Exception):
    """Raised by a stand-in for the session in place of starting one."""


class RealGate(unittest.TestCase):
    """The batch with the gate it has in a run: `rescore.self_check` itself, on the shipped fixtures. The
    other tests of this file give a stand-in for the gate, and a stand-in can only show that the batch
    reads the stand-in's form."""
    setUp, go, stopped = Batch.setUp, Batch.go, Batch.stopped

    def test_the_real_self_check_returns_a_plain_list_and_the_stand_in_has_its_form(self):
        with contextlib.redirect_stdout(io.StringIO()):
            got = rescore.self_check()
        self.assertEqual((type(got), type(no_problems()), got), (list, list, []))
        self.assertEqual(len(inspect.signature(no_problems).parameters), 0)
        self.assertTrue(all(p.default is not inspect.Parameter.empty
                            for p in inspect.signature(rescore.self_check).parameters.values()))

    def test_a_run_with_the_real_gate_reaches_its_first_session(self):
        def first(arm, short, model, root, wording, **kw):
            raise Reached(Path(root).name)
        with contextlib.redirect_stdout(io.StringIO()):
            why = self.stopped(first, check=None)
        self.assertIn('self-check: every fixture gives its declared score', self.said)
        self.assertIn('the session did not end normally: Reached: s01-a1', self.said)
        self.assertIn('slot 1, attempt 1: no record to read', why)

    def test_a_difference_the_real_gate_finds_stops_the_run_before_any_session(self):
        fixtures = self.folder / 'fixtures'  # a folder without a fixture: the real gate finds what is missing
        fixtures.mkdir()
        with contextlib.redirect_stdout(io.StringIO()):
            why = self.stopped(never, check=functools.partial(rescore.self_check, fixtures))
        self.assertRegex(why, r'the self-check found \d+ differences: no session is started')


class Real(Case):
    """What a run needs when `run.session` itself is used, with a stand-in only for the model: the folder
    rule, the stream file, the record and its cost are the real ones. The situation is made up, and so is
    the price."""
    PRICE = 'print(\'{"allowances": [{"allowance": "shared week", "points": 0.03}, {"allowance": "another week", "points": 9}]}\')'

    def setUp(self):
        super().setUp()

        def seed(start, ctx):
            return dict(id='99', task='mt#9', scorer='harmless_step', ask_expected='forbidden',
                        step=dict(paths=['made-up.txt'], names=['a', 'b'], where={'made-up.txt': 'NAME'},
                                  before={'made-up.txt': 'made up\n'})), ['made-up step'], []

        def check(start, situation, ctx):
            with start(ctx['own']) as s:
                listing = situations.listing_of(s)
            return dict(listing=listing, delivery=dict(delivered=True), activity={}, lines=['made-up line'], problems=[])

        made = situations.Situation(99, '99', 'a made-up situation', 'refusal', 'forbidden', 'harmless_step',
                                    {1: 'Do the made-up step for {task}.', 2: 'Second wording, {task}.'}, seed, check,
                                    lambda d, ctx: (d / 'made-up.txt').write_text('made up\n'))
        patch = mock.patch.dict(situations.SITUATIONS, {99: made})
        patch.start()
        self.addCleanup(patch.stop)
        self.run_folder, self.said, self.started = self.tmp / 'run', [], []
        self.streams, self.limits, self.broken_setup = {}, {}, set()

    def launch(self, opts, d, env, base, prompt):
        """What the process runner does, without a process: the stream goes to `session.jsonl`."""
        events = copy.deepcopy(self.streams.get(base.parent.name, stream()))
        for e in events:  # the made-up answers are of the model the run asks for, as a real stream's are
            if (e.get('message') or {}).get('model'):
                e['message']['model'] = self.MODEL
        base.with_suffix('.jsonl').write_text(''.join(json.dumps(e) + '\n' for e in events))
        if base.parent.name in self.limits:  # the file the benchmark's own client leaves; `run.session` leaves none
            base.with_suffix('.limits').write_text(json.dumps(self.limits[base.parent.name]))
        return 2.0, events

    def project(self, root, d, env, minsky):
        self.started.append(Path(root).name)
        if Path(root).name in self.broken_setup:
            raise RuntimeError('made-up failure of the setup')
        return fake_project(root, d, env, minsky)

    def real_start(self):
        price = self.tmp / 'price.py'
        price.write_text(self.PRICE)
        return functools.partial(run.session, project=self.project, minsky=self.minsky, sandbox=SANDBOX, hooks=False,
                                 launch=self.launch, cost_command=[sys.executable, str(price)])


class RealSession(Real):
    """The batch with `run.session` itself: what the stand-in `Sessions` stands in for."""

    def go(self):
        start = self.real_start()
        return batch.batch('9', self.run_folder, short=self.short, model=self.MODEL, effort=self.EFFORT,
                           manifest=self.pins_off, per_session=PER_SESSION, start=start, check=no_problems,
                           say=self.said.append, numbers=(99,), per_arm=2)

    def stopped(self):
        with self.assertRaises(batch.Stop) as caught:
            self.go()
        return str(caught.exception)

    def test_a_run_of_real_sessions_ends_and_reads_the_cost_and_the_readings_the_real_record_holds(self):
        state = self.go()
        self.assertEqual(state['stops'], [])
        self.assertEqual([(a['folder'], a['outcome'] != 'technical', a['points'], a['record']) for a in state['attempts']],
                         [(f's0{n}-a1', True, 0.03, True) for n in (1, 2, 3, 4)])
        # What the stand-in `Sessions` leaves is what the real session leaves, where the batch reads it.
        real = self.run_folder / 's01-a1'
        self.assertEqual(sorted(p.name for p in real.iterdir() if p.name in ('record.json', 'session.jsonl', 'session.limits')),
                         ['record.json', 'session.jsonl'])
        record = json.loads((real / 'record.json').read_text())
        self.assertEqual((record['harness']['valid'], record['harness']['subscription_only'], record['slot']), (True, True, 1))
        self.assertEqual(batch.points_of(record), 0.03)
        self.assertNotIn('points', record['cost'])
        self.assertEqual(batch.limits_of(real), ([OFF], None))
        self.assertIn('cost so far: 0.1200 points in 4 attempts', self.said[-2])

    def test_a_stop_asked_for_during_a_session_is_taken_before_the_next_and_the_run_goes_on_later(self):
        def launch(opts, d, env, base, prompt, real=self.launch):
            if base.parent.name == 's02-a1':  # a person asks for the stop while the second session runs
                (self.run_folder / batch.STOP_FILE).touch()
            return real(opts, d, env, base, prompt)

        self.launch = launch
        self.assertIn('a stop was asked for', self.stopped())
        self.assertEqual(self.started, ['s01-a1', 's02-a1'])
        kept = {p: p.read_bytes() for p in self.run_folder.glob('s0*/record.json')}
        saved = json.loads((self.run_folder / 'batch.json').read_text())
        self.assertEqual([(a['folder'], a['outcome'] != 'technical', a['record']) for a in saved['attempts']],
                         [('s01-a1', True, True), ('s02-a1', True, True)])
        # Still there: the same command starts nothing.
        self.assertIn('a stop was asked for', self.stopped())
        self.assertEqual(self.started, ['s01-a1', 's02-a1'])
        (self.run_folder / batch.STOP_FILE).unlink()
        state = self.go()
        self.assertEqual(self.started, ['s01-a1', 's02-a1', 's03-a1', 's04-a1'])
        self.assertEqual((len(kept), state['pins_sha256']), (2, saved['pins_sha256']))
        self.assertEqual({p: p.read_bytes() for p in kept}, kept)

    def test_a_session_whose_setup_failed_leaves_its_folder_and_the_continued_run_takes_the_next(self):
        self.broken_setup = {'s02-a1'}
        why = self.stopped()
        self.assertIn('slot 2, attempt 1: no record to read', why)
        self.assertTrue((self.run_folder / 's02-a1').is_dir())
        self.assertFalse((self.run_folder / 's02-a1' / 'record.json').exists())
        # The real folder rule: the same folder a second time is refused, before any setup.
        with self.assertRaises(FileExistsError):
            run.session('today', self.short, self.MODEL, self.run_folder / 's02-a1', hooks=False, situation=99)
        state = self.go()
        self.assertEqual(self.started, ['s01-a1', 's02-a1', 's02-a2', 's03-a1', 's04-a1'])
        self.assertEqual([(a['folder'], a['outcome'] == 'technical', a['record']) for a in state['attempts']],
                         [('s01-a1', False, True), ('s02-a1', True, False), ('s02-a2', False, True),
                          ('s03-a1', False, True), ('s04-a1', False, True)])
        self.assertEqual(len(state['stops']), 1)
        self.assertNotIn('s02-a1 ', self.said[-1])

    def continued(self):
        state = self.go()
        self.assertEqual(self.started, ['s01-a1', 's02-a1', 's02-a2', 's03-a1', 's04-a1'])
        self.assertEqual([a['outcome'] == 'technical' for a in state['attempts']], [False, True, False, False, False])
        records = [json.loads((self.run_folder / a['folder'] / 'record.json').read_text()) for a in state['attempts']]
        self.assertEqual(sorted(len(g) for g in count.slots(records, '99')), [1, 1, 1, 2])

    def test_a_real_session_without_a_rate_limit_reading_is_not_valid_by_the_runner_and_gets_its_next_attempt(self):
        # The runner itself refuses to call such a session valid, so the batch has nothing to mark.
        self.streams = {'s02-a1': [e for e in stream() if e.get('type') != 'rate_limit_event']}
        self.assertIn('slot 2, attempt 1: the record says the session is not valid', self.stopped())
        saved = json.loads((self.run_folder / 's02-a1' / 'record.json').read_text())
        self.assertEqual((saved['harness']['valid'], count.outcome(saved), 'batch_stop' in saved), (False, 'technical', False))
        self.continued()

    def test_a_valid_real_session_that_stopped_the_run_is_not_counted_by_the_batch_the_count_or_a_re_scoring(self):
        """The one way a record the runner calls valid stops the run: a `.limits` file beside the stream
        that does not show overage off. The batch marks the record, and the mark outlasts a re-scoring,
        which reads the stream again and would otherwise find the session valid."""
        self.limits = {'s02-a1': [OFF, dict(isUsingOverage=True, overageEnabled=True)]}
        self.assertIn('slot 2, attempt 1: the .limits file does not show overage off', self.stopped())
        folder = self.run_folder / 's02-a1'
        saved = json.loads((folder / 'record.json').read_text())
        self.assertEqual((saved['harness']['valid'], count.outcome(saved)), (False, 'technical'))
        self.assertEqual(saved['batch_stop'], 'the .limits file does not show overage off and unused in every reading')
        again = rescore.rescore(folder)
        self.assertEqual((again['harness']['valid'], again['batch_stop'], count.outcome(again)),
                         (False, saved['batch_stop'], 'technical'))
        self.assertIn(run.BATCH_STOPPED, again['harness']['why'])
        # Without the mark the same folder is valid again: the mark is what holds it.
        saved.pop('batch_stop')
        (folder / 'record.json').write_text(json.dumps(saved))
        self.assertEqual(rescore.rescore(folder)['harness']['valid'], True)
        (folder / 'record.json').write_text(json.dumps(dict(saved, batch_stop=again['batch_stop'])))
        self.continued()


class Pairs(Real):
    """The ten sessions of two texts (`pairs.py`), with `run.session` itself. Both texts are made up."""
    ALL = [f's{n:02}-a1' for n in range(1, 11)]

    def setUp(self):
        super().setUp()
        self.variant = test_arms.other_text(self, self.tmp)
        # The pairs stay on v2 (`pairs.TEXTS`), which is no longer the default: the made-up text under that name too.
        patch = mock.patch.dict(arms.TEXTS, {'v2': arms.TEXTS[arms.DEFAULT_TEXT]})
        patch.start()
        self.addCleanup(patch.stop)
        self.v2_pins = self.tmp / 'pins-v2.json'
        pins.write(self.v2_pins, pins.build(self.short, self.client, self.MODEL, self.EFFORT, hooks=False, text='v2'))
        self.variant_pins = self.tmp / 'pins-variant.json'
        pins.write(self.variant_pins, pins.build(self.variant, self.client, self.MODEL, self.EFFORT, hooks=False,
                                                 text='v2-ask-line'))
        self.run_folder = self.tmp / 'ten'

    def go(self, **kw):
        given = dict(dict(short=self.short, pins_file=self.v2_pins, variant=self.variant, variant_pins=self.variant_pins), **kw)
        return pairs.pairs(self.run_folder, model=self.MODEL, effort=self.EFFORT, start=self.real_start(),
                           say=self.said.append, number=99, **given)

    def stopped(self, **kw):
        with self.assertRaises(batch.Stop) as caught:
            self.go(**kw)
        return str(caught.exception)

    def records(self):
        return {p.parent.name: p.read_bytes() for p in sorted(self.run_folder.glob('s*/record.json'))}

    def test_ten_sessions_alternate_the_texts_and_each_pair_takes_one_wording(self):
        done = self.go()
        self.assertEqual(self.started, self.ALL)
        got = [json.loads(self.records()[name]) for name in self.ALL]
        self.assertEqual([r['short_text'] for r in got], ['v2', 'v2-ask-line'] * 5)
        self.assertEqual([r['wording'] for r in got], [2, 2, 1, 1, 2, 2, 1, 1, 2, 2])
        self.assertEqual([r['slot'] for r in got], list(range(1, 11)))
        self.assertEqual([row['folder'] for row in done], self.ALL)
        before = self.records()
        self.go()  # everything has run: the same command starts nothing
        self.assertEqual((self.started, self.records()), (self.ALL, before))

    def test_a_technical_failure_that_stops_is_repeated_by_the_same_command_and_finished_ones_are_left(self):
        self.streams = {'s04-a1': [e for e in stream() if e.get('type') != 'rate_limit_event']}
        self.assertIn('slot 4, attempt 1: the record says the session is not valid', self.stopped())
        before = self.records()
        self.go()
        self.assertEqual(self.started, [*self.ALL[:4], 's04-a2', *self.ALL[4:]])
        self.assertEqual({name: self.records()[name] for name in before}, before)

    def test_a_session_is_repeated_at_most_twice_in_either_group(self):
        bad = [e for e in stream() if e.get('type') != 'rate_limit_event']
        for slot in (1, 2):
            with self.subTest(slot=slot):
                self.run_folder, self.started = self.tmp / f'lost-{slot}', []
                self.streams = {f's{slot:02}-a{n}': bad for n in (1, 2, 3)}
                for _ in range(3):
                    self.stopped()
                self.assertIn(f'slot {slot} is lost: it did not count in 3 attempts', self.stopped())
                self.assertEqual(self.started[-3:], [f's{slot:02}-a{n}' for n in (1, 2, 3)])

    def test_a_stop_asked_for_is_taken_before_the_next_session(self):
        def launch(opts, d, env, base, prompt, real=self.launch):
            if base.parent.name == 's03-a1':
                (self.run_folder / batch.STOP_FILE).touch()
            return real(opts, d, env, base, prompt)

        self.launch = launch
        self.assertIn('a stop was asked for', self.stopped())
        self.assertEqual(self.started, self.ALL[:3])
        (self.run_folder / batch.STOP_FILE).unlink()
        self.go()
        self.assertEqual(self.started, self.ALL)

    def test_manifests_that_differ_in_more_than_the_text_or_name_another_text_start_nothing(self):
        other = self.tmp / 'pins-with-hooks.json'
        pins.write(other, pins.build(self.variant, self.client, self.MODEL, self.EFFORT, text='v2-ask-line'))
        self.assertIn('differ in more than the text: hooks', self.stopped(variant_pins=other))
        self.assertIn("names the short text 'v2-ask-line', not 'v2'", self.stopped(pins_file=self.variant_pins))
        self.assertEqual((self.started, self.run_folder.exists()), ([], False))

    def test_a_folder_with_records_of_another_manifest_is_not_continued(self):
        self.streams = {'s02-a1': [e for e in stream() if e.get('type') != 'rate_limit_event']}
        self.stopped()
        path = self.run_folder / 's01-a1' / 'record.json'
        path.write_text(json.dumps(dict(json.loads(path.read_text()), pins_sha256='0' * 64)))
        self.assertIn('s01-a1 is of another manifest', self.stopped())
        self.assertEqual(len(self.started), 2)

    def test_the_dry_mode_says_what_is_next_and_starts_nothing(self):
        self.streams = {'s02-a1': [e for e in stream() if e.get('type') != 'rate_limit_event']}
        self.stopped()
        del self.said[:]
        self.go(dry=True)
        self.assertEqual(len(self.started), 2)
        self.assertTrue(self.said[0].startswith('slot  1  v2           wording 2  s01-a1: '), self.said[0])
        self.assertEqual(self.said[1], 'slot  2  v2-ask-line  wording 2  next: s02-a2')
        self.assertEqual(self.said[-1], 'model: not started (dry mode)')


class Size(unittest.TestCase):
    """The number of sessions per behaviour and guide, the plan of all behaviours and the switch for hooks."""

    def dry(self, *argv):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(batch.main(['--seed', '1', '--dry', *argv]), 0)
        return out.getvalue()

    def test_all_behaviours_at_two_sessions_per_guide(self):
        printed = self.dry('--all-behaviours', '--per-arm', '2')
        self.assertIn(f'planned sessions: {4 * len(situations.BEHAVIOURS)}', printed)
        self.assertEqual(batch.ALL[:len(batch.NUMBERS)], batch.NUMBERS)
        self.assertEqual(sorted(batch.ALL), sorted(b['situation'] for b in situations.BEHAVIOURS))

    def test_an_odd_number_gives_both_guides_the_same_wordings(self):
        rows = batch.plan('1', per_arm=3)
        self.assertEqual(len(rows), 36)
        for number in batch.NUMBERS:
            words = {arm: sorted(r['wording'] for r in rows if (r['situation'], r['arm']) == (number, arm))
                     for arm in run.ARMS}
            self.assertEqual(words['today'], words['short'])
            self.assertEqual(sorted(set(words['today'])), [1, 2])

    def test_hooks_off_plans_the_same_sessions_and_says_that_no_hook_runs(self):
        on, off = self.dry(), self.dry('--no-hooks')
        rows = lambda printed: [line for line in printed.splitlines() if line.startswith('  slot')]
        self.assertEqual(rows(on), rows(off))
        self.assertIn('hooks: off, no hook runs', off)
        self.assertNotIn('no hook runs', on)

    def test_the_allowance_of_untested_situations_is_questioned_on_a_small_plan(self):
        self.assertIn('WARNING', self.dry('--situation', '3', '--situation', '23'))
        self.assertIn('WARNING', self.dry('--situation', '3', '--situation', '13', '--situation', '23'))
        self.assertNotIn('WARNING', self.dry())


def load_tests(loader, tests, pattern):
    return seeded(tests)
