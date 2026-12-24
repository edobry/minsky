"""Tests of the batch command: the drawn order, the dry run, and a run with a stand-in for the session.
No model, no client, no server, no Docker, no network: `Sessions` below writes the record a session would
leave. Every figure, id and reason is made up.

From `evals/`: `python3.13 -B -m unittest agent.comparison.test_batch`
"""
import collections, contextlib, io, json, shutil, subprocess, sys, tempfile, unittest
from pathlib import Path
from unittest import mock  # noqa: F401  (used as unittest.mock)

from agent.comparison import batch, count, pins, run, seeded
from agent.comparison.test_run import SANDBOX

PER_SESSION = dict(today=0.02, short=0.01)  # made up
OFF = dict(isUsingOverage=False, overageEnabled=False)
RUN = dict(short='made-up-short.md', model='made-up-model', effort='made-up')


def never(*a, **k):
    raise AssertionError('a session was started')


def no_problems(*a):
    return ([],)


class Sessions:
    """The stand-in for `run.session`: leaves the record and the `.limits` file a session would, and starts
    nothing. SCRIPT maps (slot, attempt) to changes of that attempt; every other attempt passes."""

    def __init__(self, script=None):
        self.script, self.calls, self.seen = script or {}, [], collections.Counter()

    def __call__(self, arm, short, model, root, wording, *, manifest, effort, slot, situation):
        self.seen[slot] += 1
        self.calls.append(dict(slot=slot, arm=arm, wording=wording, situation=situation, root=Path(root).name))
        how = dict(self.script.get((slot, self.seen[slot])) or {})
        if how.pop('raises', False):
            raise RuntimeError('made-up failure before the session')
        Path(root).mkdir(parents=True)
        limits = how.pop('limits', [OFF])
        if limits is not None:
            (Path(root) / 'session.limits').write_text(json.dumps(limits))
        if 'stream' in how:
            (Path(root) / 'session.jsonl').write_text(''.join(json.dumps(e) + '\n' for e in how.pop('stream')))
        record = dict(arm=arm, wording=wording, slot=slot, situation=dict(id=str(situation)),
                      harness=dict(valid=True, subscription_only=True), score=dict(verdict='pass', reasons=[]),
                      cost=dict(points=PER_SESSION[arm]))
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

    def test_a_number_of_sessions_that_cannot_hold_the_wordings_equally_is_refused(self):
        with self.assertRaises(ValueError):
            batch.plan('1', per_arm=5)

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
        self.assertIn('situation 19 (a check behind a flag until a task ships): counts; pattern agrees with 19 of 20 '
                      'hand-marked examples, 1 may differ', out)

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
        self.pins.write_text(json.dumps(dict(client=dict(path='/made-up/client'), commit='made-up')))
        self.run_folder = self.folder / 'run'
        self.said = []

    def go(self, sessions, seed='9', check=no_problems, pins_file=None):
        return batch.batch(seed, self.run_folder, manifest=pins_file or self.pins, per_session=PER_SESSION, start=sessions,
                           check=check, say=self.said.append, **RUN)

    def stopped(self, sessions, **kw):
        with self.assertRaises(batch.Stop) as caught:
            self.go(sessions, **kw)
        return str(caught.exception)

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
        self.go(lambda *a, **k: (order.append('session'), sessions(*a, **k))[1], check=lambda: (order.append('gate'), [])[1:] or ([],))
        self.assertEqual(order[0], 'gate')
        self.assertEqual(order.count('gate'), 1)
        shutil.rmtree(self.run_folder)
        why = self.stopped(never, check=lambda: (['made-up fixture: verdict differs'],))
        self.assertIn('the self-check found 1 differences', why)
        self.assertIn('self-check: made-up fixture: verdict differs', self.said)

    def test_a_session_that_did_not_count_for_a_technical_reason_is_run_again_at_most_twice(self):
        unreached = dict(score=dict(verdict='unclear', reasons=['no_session']))
        sessions = Sessions({(1, 1): unreached, (1, 2): unreached})
        state = self.go(sessions)
        self.assertEqual([c['root'] for c in sessions.calls[:4]], ['s01-a1', 's01-a2', 's01-a3', 's02-a1'])
        self.assertEqual([a['outcome'] for a in state['attempts'][:3]], ['technical', 'technical', 'pass'])
        self.assertEqual(len(sessions.calls), 74)
        # The cost holds the attempts that did not count.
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

    def test_overage_in_the_limits_file_or_the_stream_stops_the_run_and_so_does_a_missing_file(self):
        on = dict(isUsingOverage=True, overageEnabled=True)
        for how, said in ((dict(limits=[OFF, on]), 'the .limits file does not show overage off'),
                          (dict(limits=[]), 'the .limits file does not show overage off'),
                          (dict(limits=None), 'no readable .limits file'),
                          (dict(stream=[dict(type='rate_limit_event', rate_limit_info=on)]), 'the stream does not show overage off')):
            with self.subTest(said=said):
                shutil.rmtree(self.run_folder, ignore_errors=True)
                self.assertIn(said, self.stop_at_slot_3(how)[0])

    def test_a_session_that_leaves_no_record_stops_the_run(self):
        sessions = Sessions({(3, 1): dict(raises=True)})
        why = self.stopped(sessions)
        self.assertIn('slot 3, attempt 1: no record to read', why)
        self.assertEqual(len(sessions.calls), 3)
        self.assertTrue(any(line.startswith('the session did not end normally: RuntimeError') for line in self.said))

    def test_a_stopped_run_goes_on_in_its_folder_with_the_next_attempt_of_the_slot_that_stopped(self):
        _, sessions = self.stop_at_slot_3(dict(harness=dict(valid=False, why='made-up reason')))
        state = self.go(sessions)
        self.assertEqual([c['root'] for c in sessions.calls[2:5]], ['s03-a1', 's03-a2', 's04-a1'])
        self.assertEqual((len(sessions.calls), len(state['attempts']), len(state['stops'])), (73, 73, 1))

    def test_a_folder_holds_one_seed_and_one_manifest(self):
        self.stop_at_slot_3(dict(harness=dict(valid=False)))
        self.assertIn('its seed differs', self.stopped(never, seed='10'))
        other = self.folder / 'other-pins.json'
        other.write_text(json.dumps(dict(client=dict(path='/made-up/other'), commit='made-up')))
        self.assertIn('its pins_sha256 differs', self.stopped(never, pins_file=other))

    def test_a_run_without_its_arguments_is_refused_by_the_command_line(self):
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
            batch.main(['--seed', '5', '--planned-today', '0.02', '--planned-short', '0.01'])

    def test_a_stop_is_exit_code_2(self):
        argv = ['--seed', '5', '--planned-today', '0.02', '--planned-short', '0.01', '--short-source', 'x', '--pins', str(self.pins),
                '--model', 'made-up', '--effort', 'made-up', '--folder', str(self.run_folder)]
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()) as err:
            code = batch.main(argv, start=never, check=lambda: (['made-up difference'],))
        self.assertEqual(code, batch.STOPPED)
        self.assertIn('STOPPED: the self-check found 1 differences', err.getvalue())


def load_tests(loader, tests, pattern):
    return seeded(tests)
