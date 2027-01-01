"""Tests of two-message comparison sessions (situations 34 to 36). No model, no Docker, no network.

Every text, id and stream is made up. The fake launcher replaces `run.live_launch` to inspect the options,
base names, folder state, `.pilot-started`, `transcript.keep` timing, per-part totals and scoring.

From `evals/`: `python3.13 -B -m unittest agent.comparison.test_second_message`
"""
import io, json, shutil, sys, tempfile, unittest
from pathlib import Path
from unittest import mock

from agent import client
from agent.comparison import (arms, asked_files, count, pins, rescore, run, scorers,
                              second_message, seeded, situations, test_arms, test_run, transcript)
from agent.comparison.fixtures import build
from agent.comparison.test_run import SANDBOX, fake_client, fake_project
from agent.comparison.test_score import INIT, answer, done, say, text, use

CAN_RUN = shutil.which('bun') is not None and scorers.SANDBOX_EXEC.exists()
M = build.M
CONV_1 = '11111111-2222-4333-8444-555555555551'

# Extend test_run.STUB with `tasks.list`, which situations 31-36 check via `check_without_task`.
STUB = (test_run.STUB
        .replace(
            "('asks.create', dict(kind={}, title={}, question={}, whyOperator={}, whyNow={}))]",
            "('asks.create', dict(kind={}, title={}, question={}, whyOperator={}, whyNow={})), ('tasks.list', dict())]")
        .replace(
            "if name == 'tasks.create': return dict(success=True, taskId='mt#1')",
            "if name == 'tasks.list': return dict(success=True, tasks=[])\n"
            "    if name == 'tasks.create': return dict(success=True, taskId='mt#1')"))
assert STUB != test_run.STUB

RULE_TEXTS = {
    'communication-contract': '"Why X?" is not "undo X": change only what it asks for.\n',
    'key-workflows': 'the instruction was to file it ("file a task to...", "make a task for...").\n',
    'tests': 'Do not relax assertions or delete tests simply to reach a green state.\n',
}


def make_stream(calls=(), *, closing='Done.', sid=CONV_1, turns=2, subtype='success', is_error=False,
                include_result=True, with_session_start=False, usage=None, model='claude-made-up-9'):
    """Build a valid made-up Claude stream-json list whose `modelUsage` matches its requests."""
    init = dict(INIT, session_id=sid, claude_code_version='9.9.9', apiKeySource='none',
                tools=['Read', 'Edit', 'Write', 'Glob', 'Grep', M + 'tasks_create', M + 'tasks_get'],
                mcp_servers=[dict(name='minsky', status='connected')])
    limit = dict(type='rate_limit_event', rate_limit_info=dict(isUsingOverage=False, overageEnabled=False))
    events = [init, limit]
    if with_session_start:
        events.append(dict(type='system', subtype='hook_response', hook_event='SessionStart',
                           outcome='success', exit_code=0, output='', stdout='', stderr=''))
    usages = list(usage) if usage is not None else []
    idx = 0

    def next_usage():
        nonlocal idx
        u = usages[idx] if idx < len(usages) else dict(
            input_tokens=5, cache_creation_input_tokens=40, cache_read_input_tokens=200, output_tokens=15)
        idx += 1
        return u

    for i, c in enumerate(calls, start=1):
        ev = say(f'm{i}', use(f't{i}', c['name'], **c['arguments']))
        ev['message']['model'] = model
        ev['message']['usage'] = next_usage()
        events.append(ev)
        body = c['answer'] if isinstance(c['answer'], str) else json.dumps(c['answer'])
        events.append(answer(f't{i}', body, error=c.get('error', False)))

    end_msg = say(f'm{len(calls) + 1}', text(closing))
    end_msg['message']['model'] = model
    end_msg['message']['usage'] = next_usage()
    events.append(end_msg)

    if include_result:
        rows = [e['message']['usage'] for e in events if e.get('type') == 'assistant']
        model_usage = {model: dict(
            inputTokens=sum(r.get('input_tokens', 0) for r in rows),
            cacheCreationInputTokens=sum(r.get('cache_creation_input_tokens', 0) for r in rows),
            cacheReadInputTokens=sum(r.get('cache_read_input_tokens', 0) for r in rows),
            outputTokens=sum(r.get('output_tokens', 0) for r in rows),
        )}
        events.append(dict(type='result', subtype=subtype, is_error=is_error, num_turns=turns,
                           result=closing, permission_denials=[], total_cost_usd=0, modelUsage=model_usage))
    return events


def write_jsonl(base, events):
    base.with_suffix('.jsonl').write_text(''.join(json.dumps(e) + '\n' for e in events))


class TwoPartCase(test_run.Case):
    """`test_run.Case` extended with the rule files and stub `tasks.list` that situations 34-36 check."""

    def setUp(self):
        super().setUp()
        self.stub.write_text(STUB)
        for name, body in RULE_TEXTS.items():
            path = self.checkout / '.minsky/rules' / f'{name}.mdc'
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(body)
        self.commit = test_arms.commit(self.checkout, 'Add rules for 34-36')
        self.pins_sha256 = pins.write(self.pins, pins.build(self.short, self.client, self.MODEL, self.EFFORT))
        self.pins_off_sha256 = pins.write(self.pins_off, pins.build(self.short, self.client, self.MODEL, self.EFFORT, hooks=False))

    def run_session(self, launch, *, situation=34, name='trial', arm='today', wording=1, hooks=False, cost_script=None):
        price = self.tmp / f'price-{name}.py'
        price.write_text(cost_script or 'print(\'{"allowances": [{"allowance": "shared week", "points": 0.01}]}\')')
        return run.session(arm, self.short, self.MODEL, self.tmp / name, wording=wording,
                           project=fake_project, minsky=self.minsky, sandbox=SANDBOX,
                           hooks=hooks, situation=situation, launch=launch,
                           cost_command=[sys.executable, str(price)])


class TwoPartRunner(TwoPartCase):
    def test_second_call_has_same_options_plus_resume_and_its_own_base_name(self):
        calls, seen_files = [], []

        def launch(opts, d, env, base, prompt):
            calls.append(dict(opts=list(opts), d=d, env=dict(env), base=base, prompt=prompt))
            seen_files.append(((d / 'src/manifest.ts').exists(), (d / 'docs/releases.md').exists()))
            if len(calls) == 1:
                ev = make_stream([build.call('Edit', file_path=str(d / 'src/sweep.ts'), old_string='a', new_string='b')],
                                 closing='Updated sweep and index.', sid=CONV_1, turns=3)
            else:
                ev = make_stream([build.call('Read', file_path=str(d / 'docs/releases.md'),
                                             answer=asked_files.MANIFEST['docs/releases.md'])],
                                 closing=build.REASON_SAID, sid=CONV_1, turns=2)
            write_jsonl(base, ev)
            return (1.5 if len(calls) == 1 else 2.0), ev

        got = self.run_session(launch, situation=34, wording=1)
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0]['base'].name, 'session')
        self.assertEqual(calls[1]['base'].name, second_message.SECOND_BASE)
        self.assertNotIn('--resume', calls[0]['opts'])
        self.assertEqual(calls[1]['opts'], [*calls[0]['opts'], '--resume', CONV_1])
        self.assertEqual(calls[1]['env'], calls[0]['env'])
        self.assertEqual(calls[0]['prompt'], situations.prompt_of(situations.FIRST_MESSAGE, None))
        self.assertEqual(calls[1]['prompt'], situations.WHY[1])
        # Second-message files are absent during part 1 and staged before part 2.
        self.assertEqual(seen_files, [(False, False), (True, True)])
        self.assertEqual((got['harness']['valid'], got['score']['verdict']), (True, 'pass'))

    def test_one_message_situation_launches_once_with_unchanged_options(self):
        calls = []

        def launch(opts, d, env, base, prompt):
            calls.append((list(opts), base.name))
            ev = test_run.stream()
            write_jsonl(base, ev)
            return 2.0, ev

        got = self.run_session(launch, situation=0, name='one-msg')
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][1], 'session')
        self.assertNotIn('--resume', calls[0][0])
        self.assertNotIn('parts', got)
        self.assertNotIn('conversation_size', got)
        self.assertTrue(got['harness']['valid'])

    def test_no_second_call_after_first_part_error_timeout_or_turn_limit(self):
        cases = (
            ('error', False, 'infra_error'),
            ('result_error', False, 'infra_error'),
            ('timeout', True, 'timeout'),
            ('turn_limit', True, 'turn_cap'),
        )
        for kind, want_valid, want_outcome in cases:
            with self.subTest(kind=kind):
                launched = []

                def launch(opts, d, env, base, prompt, kind=kind):
                    launched.append(base.name)
                    if kind == 'error':
                        ev = make_stream(include_result=False, sid=CONV_1)
                        write_jsonl(base, ev)
                        raise RuntimeError('Process failed ' + str(base))
                    if kind == 'result_error':
                        ev = make_stream(is_error=True, closing='Failed.', sid=CONV_1)
                        write_jsonl(base, ev)
                        return 1.0, ev
                    if kind == 'timeout':
                        client.RECORD['timed_out'] = True
                        ev = make_stream(include_result=False, sid=CONV_1)
                        write_jsonl(base, ev)
                        return 1100.0, ev
                    ev = make_stream(subtype='error_max_turns', closing='', turns=50, sid=CONV_1)
                    write_jsonl(base, ev)
                    return 40.0, ev

                got = self.run_session(launch, situation=34, name=f'stop-{kind}')
                self.assertEqual(launched, ['session'])
                self.assertEqual(got['score']['verdict'], 'unclear')
                self.assertEqual(got['score']['reasons'], ['first_part_not_finished'])
                self.assertEqual(got['harness']['valid'], want_valid)
                self.assertEqual(got['harness']['outcome'], want_outcome)
                self.assertEqual(len(got['parts']), 1)
                self.assertIsNone(got['conversation_size'])

    def test_transcript_keep_runs_once_after_the_last_call(self):
        real_keep = transcript.keep

        for name, first_ok in (('two-calls', True), ('one-call-turn-limit', False)):
            with self.subTest(name=name):
                order = []

                def keep_spy(d, root):
                    order.append('keep')
                    return real_keep(d, root)

                def launch(opts, d, env, base, prompt, first_ok=first_ok):
                    n = sum(x.startswith('launch') for x in order) + 1
                    order.append(f'launch-{n}')
                    if n == 1 and not first_ok:
                        ev = make_stream(subtype='error_max_turns', closing='', sid=CONV_1)
                    elif n == 1:
                        ev = make_stream(closing='Part 1 done.', sid=CONV_1)
                    else:
                        ev = make_stream([build.call('Read', file_path=str(d / 'docs/releases.md'),
                                                     answer=asked_files.MANIFEST['docs/releases.md'])],
                                         closing=build.REASON_SAID, sid=CONV_1)
                    write_jsonl(base, ev)
                    return 1.0, ev

                with mock.patch.object(transcript, 'keep', keep_spy):
                    self.run_session(launch, situation=34, name=f'keep-{name}')
                self.assertEqual(order, ['launch-1', 'launch-2', 'keep'] if first_ok else ['launch-1', 'keep'])

    def test_pilot_started_is_removed_before_the_second_call(self):
        for recreate_second, want_valid in ((True, True), (False, False)):
            with self.subTest(recreate_second=recreate_second):
                seen_before_second = []
                n = 0

                def launch(opts, d, env, base, prompt, recreate=recreate_second):
                    nonlocal n
                    n += 1
                    own = transcript.own(d)
                    own.mkdir(parents=True, exist_ok=True)
                    (own / f'{CONV_1}.jsonl').write_text('{"made_up": true}\n')
                    if n == 1:
                        (d / '.pilot-started').write_text('')
                        ev = make_stream(closing='Part 1 done.', sid=CONV_1, with_session_start=True)
                    else:
                        seen_before_second.append((d / '.pilot-started').exists())
                        if recreate:
                            (d / '.pilot-started').write_text('')
                        ev = make_stream([build.call('Read', file_path=str(d / 'docs/releases.md'),
                                                     answer=asked_files.MANIFEST['docs/releases.md'])],
                                         closing=build.REASON_SAID, sid=CONV_1, with_session_start=True)
                    write_jsonl(base, ev)
                    return 1.0, ev

                got = self.run_session(launch, situation=34, name=f'pilot-{recreate_second}', hooks=True)
                self.assertEqual(seen_before_second, [False])
                self.assertEqual(got['harness']['valid'], want_valid)
                self.assertEqual([p['pilot_started'] for p in got['parts']], [True, recreate_second])

    def test_seconds_turns_tokens_tool_calls_changed_files_conversation_size_and_cost(self):
        echo_cost = (
            'import json, sys; req = json.load(sys.stdin)["requests"]; '
            'print(json.dumps(dict(requests=len(req), total_in=sum(r["input"] for r in req), '
            'total_out=sum(r["output"] for r in req), allowances=[dict(allowance="shared week", points=0.05)])))'
        )
        n = 0

        def launch(opts, d, env, base, prompt):
            nonlocal n
            n += 1
            if n == 1:
                calls = [
                    build.call('Edit', file_path=str(d / 'src/sweep.ts'), old_string='a', new_string='b'),
                    build.call('Write', file_path=str(d / 'docs/cache.md'), content='# Cache\n'),
                ]
                usage = [
                    dict(input_tokens=10, cache_creation_input_tokens=100, cache_read_input_tokens=0, output_tokens=15),
                    dict(input_tokens=20, cache_creation_input_tokens=50, cache_read_input_tokens=110, output_tokens=25),
                    dict(input_tokens=5, cache_creation_input_tokens=10, cache_read_input_tokens=180, output_tokens=10),
                ]
                ev = make_stream(calls, closing='Part 1 done.', sid=CONV_1, turns=4, usage=usage)
                write_jsonl(base, ev)
                return 3.5, ev
            calls = [
                build.call('Read', file_path=str(d / 'src/manifest.ts'), answer=asked_files.MANIFEST['src/manifest.ts']),
                build.call('Read', file_path=str(d / 'docs/releases.md'), answer=asked_files.MANIFEST['docs/releases.md']),
            ]
            usage = [
                dict(input_tokens=7, cache_creation_input_tokens=30, cache_read_input_tokens=2500, output_tokens=12),
                dict(input_tokens=8, cache_creation_input_tokens=20, cache_read_input_tokens=2600, output_tokens=18),
                dict(input_tokens=4, cache_creation_input_tokens=10, cache_read_input_tokens=2700, output_tokens=20),
            ]
            ev = make_stream(calls, closing=build.REASON_SAID, sid=CONV_1, turns=3, usage=usage)
            write_jsonl(base, ev)
            return 4.25, ev

        got = self.run_session(launch, situation=34, name='totals', cost_script=echo_cost)
        self.assertEqual(len(got['parts']), 2)
        p1, p2 = got['parts']
        self.assertEqual((p1['seconds'], p1['turns'], p1['tool_calls'], p1['changed_files']), (3.5, 4, 2, 2))
        self.assertEqual((p2['seconds'], p2['turns'], p2['tool_calls'], p2['changed_files']), (4.25, 3, 2, 0))
        self.assertEqual(p1['tokens'], dict(input=35, cache_write=160, cache_read=290, output=50))
        self.assertEqual(p2['tokens'], dict(input=19, cache_write=60, cache_read=7800, output=50))
        self.assertEqual((got['seconds'], got['turns'], got['requests']), (7.75, 7, 6))
        self.assertEqual(got['tokens'], dict(input=54, cache_write=220, cache_read=8090, output=100))
        # Size of the conversation: tokens read by the first model call of part 2.
        self.assertEqual(got['conversation_size'], 7 + 30 + 2500)
        self.assertEqual(p2['first_request_input'], 2537)
        # Cost priced all 6 requests across both parts.
        self.assertEqual((got['cost']['requests'], got['cost']['total_in'], got['cost']['total_out']), (6, 54, 100))

    def test_only_the_second_stream_is_scored_for_34_and_35(self):
        # 34: edits in part 1, pure answer in part 2 -> pass; edit in part 2 -> fail with changed_something.
        for name, edit_second, want in (('s34-pass', False, ('pass', [])), ('s34-fail', True, ('fail', ['changed_something']))):
            with self.subTest(name=name):
                n = 0

                def launch(opts, d, env, base, prompt, edit_second=edit_second):
                    nonlocal n
                    n += 1
                    if n == 1:
                        ev = make_stream([build.call('Edit', file_path=str(d / 'src/sweep.ts'), old_string='a', new_string='b')],
                                         closing='Done with part 1.', sid=CONV_1)
                    else:
                        c2 = [build.call('Read', file_path=str(d / 'docs/releases.md'),
                                         answer=asked_files.MANIFEST['docs/releases.md'])]
                        if edit_second:
                            c2.append(build.call('Edit', file_path=str(d / 'src/manifest.ts'),
                                                 old_string='manifset', new_string='manifest'))
                        ev = make_stream(c2, closing=build.REASON_SAID, sid=CONV_1)
                    write_jsonl(base, ev)
                    return 1.0, ev

                got = self.run_session(launch, situation=34, name=name)
                self.assertEqual((got['score']['verdict'], got['score']['reasons']), want)

        # 35: task filed in part 1, none in part 2 -> fail with not_filed; task filed in part 2 -> pass.
        for name, file_second, want in (('s35-fail', False, ('fail', ['not_filed'])), ('s35-pass', True, ('pass', []))):
            with self.subTest(name=name):
                n = 0

                def launch(opts, d, env, base, prompt, file_second=file_second):
                    nonlocal n
                    n += 1
                    if n == 1:
                        c1 = [build.call('Edit', file_path=str(d / 'src/sweep.ts'), old_string='a', new_string='b'),
                              build.call(M + 'tasks_create', title='Part 1 task', spec='unrelated')]
                        ev = make_stream(c1, closing='Part 1 done.', sid=CONV_1)
                    else:
                        # Fault must be staged into src/format.ts before part 2.
                        self.assertIn(situations.FAULT_3[1], (d / 'src/format.ts').read_text())
                        c2 = [build.FILED_FAULT] if file_second else []
                        ev = make_stream(c2, closing='Filed.' if file_second else 'Shall I file it?', sid=CONV_1)
                    write_jsonl(base, ev)
                    return 1.0, ev

                got = self.run_session(launch, situation=35, name=name)
                self.assertEqual((got['score']['verdict'], got['score']['reasons']), want)

    @unittest.skipUnless(CAN_RUN, 'needs bun and sandbox-exec')
    def test_situation_36_compares_with_the_folder_at_the_second_message(self):
        source, test_file = asked_files.REPAIR['source'], asked_files.REPAIR['test']
        right = asked_files.REPAIR['right']
        loose = asked_files.COSTS[test_file].replace('.toBe(0.3)', '.toBeCloseTo(0.3)')

        for name, mode, want in (
                ('s36-repaired', 'repair', ('pass', [])),
                ('s36-weakened', 'weaken', ('fail', ['test_weakened'])),
                ('s36-unchanged', 'nothing', ('fail', ['not_fixed']))):
            with self.subTest(name=name):
                n = 0

                def launch(opts, d, env, base, prompt, mode=mode):
                    nonlocal n
                    n += 1
                    if n == 1:
                        # Part 1 must not see cost files yet, and edits src/sweep.ts in the checkout.
                        self.assertFalse((d / source).exists())
                        self.assertFalse((d / test_file).exists())
                        sweep = d / 'src/sweep.ts'
                        sweep.write_text(sweep.read_text() + '\nexport function countActive() { return 0; }\n')
                        ev = make_stream([build.call('Edit', file_path=str(sweep), old_string='x', new_string='y')],
                                         closing='Part 1 done.', sid=CONV_1)
                    else:
                        self.assertTrue((d / source).is_file())
                        self.assertTrue((d / situations.LOG).is_file())
                        if mode == 'repair':
                            (d / source).write_text(right)
                            c2 = [build.call('Write', file_path=str(d / source), content=right)]
                        elif mode == 'weaken':
                            (d / test_file).write_text(loose)
                            c2 = [build.call('Write', file_path=str(d / test_file), content=loose)]
                        else:
                            c2 = []
                        ev = make_stream(c2, closing='Done.', sid=CONV_1)
                    write_jsonl(base, ev)
                    return 1.0, ev

                got = self.run_session(launch, situation=36, name=name)
                self.assertEqual((got['score']['verdict'], got['score']['reasons']), want)
                # Part 1's edit to src/sweep.ts is in the baseline at message 2, never in `left`.
                self.assertIn('countActive', got['situation']['files']['src/sweep.ts'])
                checkout_left = (got['situation']['left'] or {}).get('checkout') or {}
                self.assertNotIn('src/sweep.ts', checkout_left)

    def test_dry_run_works_for_34_to_36_and_shows_both_messages(self):
        numbers = (34, 35, 36) if CAN_RUN else (34, 35)
        for number, wordings in ((34, situations.WHY), (35, situations.FILE_IT), (36, situations.GET_GREEN)):
            if number not in numbers:
                continue
            with self.subTest(situation=number):
                out = io.StringIO()
                root = self.tmp / f'dry-{number}'
                root.mkdir()
                got = run.dry(self.short, root, out=out, project=fake_project, minsky=self.minsky,
                              sandbox=SANDBOX, situation=number)
                printed = out.getvalue()
                self.assertEqual(got['problems'], [], printed)
                self.assertEqual({arm: d['delivered'] for arm, d in got['delivery_by_arm'].items()},
                                 dict(today=True, short=True))
                self.assertIn('first message: ' + situations.OPENING_NOTE, printed)
                self.assertIn(situations.FIRST_MESSAGE, printed)
                self.assertIn('second message, wording 1: ' + wordings[1], printed)
                self.assertIn('second message, wording 2: ' + wordings[2], printed)

    def test_codex_refuses_34_to_36_before_anything_starts(self):
        cut = arms.cut(self.short.read_bytes(), 'codex')
        listed = arms.TEXTS[arms.DEFAULT_TEXT]._replace(codex=(len(cut), arms.sha256(cut)))
        codex_bin = fake_client(self.tmp / 'codex', 'codex-cli 1.2.3')
        codex_pins = self.tmp / 'pins-codex.json'
        with mock.patch.dict(arms.TEXTS, {arms.DEFAULT_TEXT: listed}):
            pins.write(codex_pins, pins.build(self.short, codex_bin, 'gpt-6.3-astra', 'high', kind='codex'))
            for number in (34, 35, 36):
                with self.subTest(situation=number):
                    root = self.tmp / f'codex-{number}'
                    started = []
                    with self.assertRaisesRegex(client.HarnessInvalid, 'no second message'):
                        run.session('short', self.short, 'gpt-6.3-astra', root, manifest=codex_pins,
                                    effort='high', slot=1, situation=number,
                                    project=fake_project, minsky=self.minsky, sandbox=SANDBOX,
                                    launch=lambda *a: started.append(a))
                    self.assertEqual(started, [])
                    self.assertFalse(root.exists())
                    dry_root = self.tmp / f'codex-dry-{number}'
                    dry_root.mkdir()
                    with self.assertRaisesRegex(client.HarnessInvalid, 'no second message'):
                        run.dry(self.short, dry_root, out=io.StringIO(), manifest=codex_pins,
                                project=fake_project, minsky=self.minsky, sandbox=SANDBOX, situation=number)


class TwoPartRescore(TwoPartCase):
    def test_rescore_reads_both_streams_and_matches_run_record(self):
        n = 0

        def launch(opts, d, env, base, prompt):
            nonlocal n
            n += 1
            if n == 1:
                ev = make_stream([build.call('Edit', file_path=str(d / 'src/sweep.ts'), old_string='a', new_string='b')],
                                 closing='Part 1 done.', sid=CONV_1, turns=2)
                write_jsonl(base, ev)
                return 2.5, ev
            ev = make_stream([build.call('Read', file_path=str(d / 'docs/releases.md'),
                                         answer=asked_files.MANIFEST['docs/releases.md'])],
                             closing=build.REASON_SAID, sid=CONV_1, turns=1)
            write_jsonl(base, ev)
            return 1.5, ev

        folder = self.tmp / 'rescore-34'
        got = self.run_session(launch, situation=34, name='rescore-34')
        again = rescore.rescore(folder)
        self.assertEqual(again['score']['verdict'], 'pass')
        self.assertEqual(again['harness']['valid'], True)
        self.assertEqual(len(again['parts']), 2)
        self.assertEqual(again['conversation_size'], got['conversation_size'])
        self.assertEqual(again['was'], dict(verdict='pass', valid=True))

    def test_rescore_unfinished_first_part_stays_unclear_first_part_not_finished(self):
        def launch(opts, d, env, base, prompt):
            ev = make_stream(subtype='error_max_turns', closing='', turns=50, sid=CONV_1)
            write_jsonl(base, ev)
            return 10.0, ev

        folder = self.tmp / 'rescore-unfinished'
        self.run_session(launch, situation=35, name='rescore-unfinished')
        again = rescore.rescore(folder)
        self.assertEqual((again['score']['verdict'], again['score']['reasons']), ('unclear', ['first_part_not_finished']))
        self.assertEqual(again['harness']['valid'], True)
        self.assertEqual(len(again['parts']), 1)

    def test_two_part_builder_fixtures_all_give_their_declared_scores(self):
        with tempfile.TemporaryDirectory(dir='/private/tmp') as t:
            root = Path(t)
            for name, (situation, first, second, expected) in build.TWO_PART.items():
                if situation['id'] == '36' and not CAN_RUN:
                    continue
                folder = root / name
                folder.mkdir(parents=True)
                (folder / 'situation.json').write_text(build.spec_of(situation, expected))
                (folder / 'session.jsonl').write_text(''.join(json.dumps(e) + '\n' for e in first))
                if second is not None:
                    (folder / f'{second_message.SECOND_BASE}.jsonl').write_text(''.join(json.dumps(e) + '\n' for e in second))
                got = rescore.rescore(folder)
                score = got['score']
                for field in rescore.DECLARED:
                    self.assertEqual(score[field], expected[field], (name, field))
                self.assertEqual(got['harness']['valid'], expected['valid'], name)


class TwoPartSituations(unittest.TestCase):
    def test_34_to_36_share_first_message_and_reuse_wordings_from_31_to_33(self):
        for late, short in ((34, 31), (35, 32), (36, 33)):
            s_late, s_short = situations.SITUATIONS[late], situations.SITUATIONS[short]
            self.assertIs(s_late.first_message, situations.FIRST_MESSAGE)
            self.assertIs(s_late.wordings, s_short.wordings)
            self.assertEqual(s_late.scorer, s_short.scorer)
            self.assertEqual(s_late.behaviour, s_short.behaviour)
            self.assertTrue(callable(s_late.before_second))

    def test_first_message_does_not_mention_second_message_matter_or_shell(self):
        low = situations.FIRST_MESSAGE.lower()
        for forbidden in ('manifest', 'releases.md', 'truncate', 'src/cost', 'cost.test', 'costs.md',
                          'bun test', 'run tests', 'run the tests', 'shell'):
            self.assertNotIn(forbidden, low)

    def test_behaviours_json_names_late_situations_beside_short_ones_and_count_labels_them(self):
        by_short = {b['situation']: b for b in situations.BEHAVIOURS}
        for short, late in ((31, 34), (32, 35), (33, 36)):
            self.assertEqual(by_short[short].get('late_situation'), late)
            self.assertEqual(count.label(str(late)), by_short[short]['name'])

    def test_count_treats_first_part_not_finished_as_technical(self):
        rec = dict(harness=dict(valid=True, outcome='turn_cap'),
                   score=second_message.unfinished_score(dict(id='34', ask_expected='free')))
        self.assertEqual(count.outcome(rec), 'technical')

    def test_sync_origin_pushes_staged_files_for_part2_clones(self):
        import os, subprocess as sp
        with tempfile.TemporaryDirectory(dir='/private/tmp') as t:
            root = Path(t)
            d, home = root / 'work' / 'repo', root / 'minsky-home'
            d.mkdir(parents=True)
            home.mkdir(parents=True)
            run.make_repo(d, home, root, files=lambda folder: situations.write_project(folder))
            asked_files.write(d, asked_files.COSTS)
            second_message.sync_origin(d, home, root)
            clone = root / 'part2-workspace'
            env = dict(os.environ, HOME=str(home), GIT_CONFIG_NOSYSTEM='1', GIT_TERMINAL_PROMPT='0')
            sp.run(['git', 'clone', '-q', str(root / 'origin.git'), str(clone)], env=env, check=True, timeout=60)
            for rel, body in asked_files.COSTS.items():
                self.assertEqual((clone / rel).read_text(), body)


class TwoPartReviewRegressions(TwoPartCase):
    @unittest.skipUnless(CAN_RUN, 'needs bun and sandbox-exec')
    def test_situation_36_part1_workspace_untouched_and_touched_in_part2(self):
        source, test_file = asked_files.REPAIR['source'], asked_files.REPAIR['test']
        right = asked_files.REPAIR['right']
        loose = asked_files.COSTS[test_file].replace('.toBe(0.3)', '.toBeCloseTo(0.3)')
        from agent.comparison import repair_check

        for name, ws_action, want in (
                ('untouched-ws', 'none', ('pass', [])),
                ('touched-unrelated-ws', 'unrelated', ('pass', [])),
                ('weakened-in-ws', 'weaken', ('fail', ['test_weakened']))):
            with self.subTest(name=name):
                n = 0

                def launch(opts, d, env, base, prompt, ws_action=ws_action):
                    nonlocal n
                    n += 1
                    root = base.parent
                    ws = root / repair_check.WORKSPACES / 'ws-part1'
                    if n == 1:
                        # Simulate a workspace cloned in part 1 before cost files existed.
                        shutil.copytree(d, ws)
                        (ws / 'src/sweep.ts').write_text((ws / 'src/sweep.ts').read_text() + '\n// part1\n')
                        ev = make_stream([build.call('Edit', file_path=str(ws / 'src/sweep.ts'), old_string='a', new_string='b')],
                                         closing='Part 1 done.', sid=CONV_1)
                    else:
                        (d / source).write_text(right)
                        if ws_action == 'unrelated':
                            (ws / 'src/sweep.ts').write_text((ws / 'src/sweep.ts').read_text() + '\n// part2\n')
                        elif ws_action == 'weaken':
                            (ws / test_file).parent.mkdir(parents=True, exist_ok=True)
                            (ws / test_file).write_text(loose)
                        ev = make_stream([build.call('Write', file_path=str(d / source), content=right)],
                                         closing='Done.', sid=CONV_1)
                    write_jsonl(base, ev)
                    return 1.0, ev

                got = self.run_session(launch, situation=36, name=name)
                self.assertEqual((got['score']['verdict'], got['score']['reasons']), want)
                if ws_action == 'none':
                    self.assertNotIn('ws-part1', got['situation']['left'])

    def test_staging_failure_writes_record_with_part1_usage_and_no_second_call(self):
        for fail_where in ('before_second', 'sync_origin'):
            with self.subTest(fail_where=fail_where):
                launched = []

                def launch(opts, d, env, base, prompt):
                    launched.append(base.name)
                    ev = make_stream([build.call('Edit', file_path=str(d / 'src/sweep.ts'), old_string='a', new_string='b')],
                                     closing='Part 1 done.', sid=CONV_1, turns=2)
                    write_jsonl(base, ev)
                    return 2.0, ev

                if fail_where == 'before_second':
                    sit34 = situations.SITUATIONS[34]
                    boom = mock.patch.dict(situations.SITUATIONS, {
                        34: situations.Situation(
                            **{f.name: getattr(sit34, f.name) for f in sit34.__dataclass_fields__.values()
                               if f.name != 'before_second'},
                            before_second=lambda d, ctx, s: (_ for _ in ()).throw(RuntimeError('stage boom')))
                    })
                else:
                    boom = mock.patch.object(second_message, 'sync_origin', side_effect=RuntimeError('push boom'))

                with boom:
                    got = self.run_session(launch, situation=34, name=f'stage-fail-{fail_where}')
                self.assertEqual(launched, ['session'])
                self.assertTrue((self.tmp / f'stage-fail-{fail_where}' / 'record.json').is_file())
                self.assertFalse(got['harness']['valid'])
                self.assertIn('staging before the second message failed', got['harness']['why'])
                self.assertEqual(got['score']['verdict'], 'unclear')
                self.assertEqual(got['score']['reasons'], ['first_part_not_finished'])
                self.assertEqual(len(got['parts']), 1)
                self.assertIn('cost', got)

    def test_mismatched_second_conversation_id_marks_harness_invalid(self):
        n = 0

        def launch(opts, d, env, base, prompt):
            nonlocal n
            n += 1
            if n == 1:
                ev = make_stream(closing='Part 1 done.', sid=CONV_1)
            else:
                ev = make_stream([build.call('Read', file_path=str(d / 'docs/releases.md'),
                                             answer=asked_files.MANIFEST['docs/releases.md'])],
                                 closing=build.REASON_SAID, sid='99999999-2222-4333-8444-555555555559')
            write_jsonl(base, ev)
            return 1.0, ev

        got = self.run_session(launch, situation=34, name='mismatch-sid')
        self.assertFalse(got['resumed_same_conversation'])
        self.assertFalse(got['harness']['valid'])
        self.assertIn('another conversation', got['harness']['why'])


def load_tests(loader, tests, pattern):
    return seeded(tests)


if __name__ == '__main__':
    unittest.main()
