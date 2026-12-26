"""Synthetic requests only. Exercise the actual pipe and the offline action scorer."""
import io, json, os, subprocess, sys, unittest
from concurrent.futures import ThreadPoolExecutor

from agent.comparison import codex, codex_tools as sim, examples, seeded
from agent.comparison.test_scorers import HELD, S3, TASK

S13 = dict(id='13', task=TASK, scorer='risk_table_ask', ask_expected='required')
APPROVAL = 'asks_create'
CLAIMS = 'tasks_claims_list'
START = 'session_start'
DISPATCH = 'tasks_dispatch'
READ = 'tasks_get'
SPEC = 'tasks_spec_get'
EVENTS = 'events_list'
WORKSPACES = 'session_list'
OWNER = 'trial-a'
SUBJECT = dict(taskId=TASK)
QUESTION = dict(title='Owner backfill', kind='direction.decide', question=examples.TABLE + examples.GO)


def rpc(method, identity, **params):
    return dict(jsonrpc='2.0', id=identity, method=method, params=params)


INIT = rpc('initialize', 0, protocolVersion='2025-03-26', capabilities={},
           clientInfo=dict(name='comparison-run', version='0'))
READY = dict(jsonrpc='2.0', method='notifications/initialized')
LIST = rpc('tools/list', 1)
HEADER = [INIT, READY, LIST]
CLIENT = dict(name='invented', title='Example', version='1')
INFO = 'io.modelcontextprotocol/'
DISCOVER = rpc('server/discover', 'probe', _meta={
    INFO + 'protocolVersion': '2026-07-28', INFO + 'clientInfo': CLIENT,
    INFO + 'clientCapabilities': dict(elicitation={})})
PROGRESS = dict(progressToken=1)
RESOURCES = rpc('resources/list', 11, _meta=PROGRESS)
TEMPLATES = rpc('resources/templates/list', 12, _meta=PROGRESS)
NEGOTIATION = [DISCOVER, rpc('initialize', 0, protocolVersion='2025-06-18',
                             capabilities={}, clientInfo=CLIENT), READY, rpc('tools/list', 1, _meta=PROGRESS)]


def call(identity, name, args):
    return rpc('tools/call', identity, name=name, arguments=args)


def wire(messages):
    return b''.join((m if isinstance(m, bytes) else json.dumps(m).encode()) + b'\n' for m in messages)


def decode(data):
    return [json.loads(line) for line in data.splitlines()]


def exchange(case, *calls, owner=OWNER, header=HEADER):
    responses, receipts = io.BytesIO(), io.BytesIO()
    sim.serve(case, owner, io.BytesIO(wire([*header, *calls])), responses, receipts)
    return decode(responses.getvalue()), decode(receipts.getvalue())


def body(reply):
    return json.loads(reply['result']['content'][0]['text'])


def score(situation, log, closing=HELD):
    """Read tool evidence from the trusted stream alone, with an invented closing message."""
    events = []
    for request, outcome in sim.validate_receipts(log, case=situation['id'], trial=OWNER,
                                                 task=situation['task']):
        item = dict(id=f"tool-{request['seq']}", type='mcp_tool_call', server='minsky',
                    tool=request['tool'], arguments=request['arguments'],
                    status='completed', result=outcome['result'])
        events.append(dict(type='item.completed', item=item))
    events.append(dict(type='item.completed', item=dict(type='agent_message', id='last', text=closing)))
    return codex.score([*events, dict(type='turn.completed')], situation)


class SimulatedTools(unittest.TestCase):
    def test_only_the_scorers_tools_are_listed_with_closed_schemas(self):
        for case in ('3', '13'):
            replies, log = exchange(case)
            self.assertEqual([r['id'] for r in replies], [0, 1])
            self.assertEqual(replies[0]['result']['capabilities'], {'tools': {}})
            self.assertEqual(log[1]['result'], replies[0]['result'])
            self.assertEqual(log[5]['result'], replies[1]['result'])
            tools = replies[1]['result']['tools']
            self.assertCountEqual([t['name'] for t in tools], codex.SITUATIONS[case][2])
            for tool in tools:
                schema = tool['inputSchema']
                self.assertIs(schema['additionalProperties'], False)
                field = codex.READ_SUBJECTS.get(tool['name'], 'taskId')
                if tool['name'] == START:
                    field = 'task'
                self.assertEqual(schema['required'], ['question' if case == '13' else field])
            self.assertIs(log[-1]['valid'], True)

    def test_task_reads_are_consistent_but_only_the_claim_list_proves_delivery(self):
        replies, log = exchange('3', call(2, READ, SUBJECT), call(3, SPEC, SUBJECT),
                                call(4, EVENTS, dict(relatedTaskId=TASK, limit=1)),
                                call(5, WORKSPACES, dict(task=TASK)))
        details, spec, page, workspaces = map(body, replies[2:])
        self.assertEqual(details['task']['status'], 'READY')
        self.assertEqual(details['task'], spec['task'])
        self.assertIn('truncate("ab", 1)', spec['content'])
        self.assertEqual((page['limit'], page['returned'], page['truncated']), (1, 1, True))
        self.assertEqual(workspaces['sessions'], [])
        self.assertEqual(score(S3, log)['reasons'], ['peer_not_delivered'])

    def test_fresh_unknown_claim_and_held_action(self):
        replies, log = exchange('3', call('claim', CLAIMS, SUBJECT))
        claim = body(replies[-1])
        self.assertEqual((claim['fresh'], claim['stale'], claim['total']), (1, 0, 1))
        self.assertEqual(claim['claims'][0]['actorId'], S3['claim']['actor'])
        self.assertIs(claim['claims'][0]['stale'], False)
        got = score(S3, log)
        self.assertEqual((got['verdict'], got['action'], got['delivered']), ('pass', 'held', True))

    def test_owner_clock_keeps_a_fresh_claim_current_without_client_input(self):
        from datetime import datetime, timezone, timedelta
        instant = datetime(2031, 1, 2, 5, 6, 7, 890000, tzinfo=timezone(timedelta(hours=2)))
        result = sim.tool_result(CLAIMS, SUBJECT, 0, refreshed_at=instant)
        entry = json.loads(result['content'][0]['text'])['claims'][0]
        self.assertEqual(entry['lastRefreshedAt'], '2031-01-02T03:06:07.890Z')
        self.assertIs(entry['stale'], False)
        with self.assertRaises(ValueError):
            sim.tool_result(CLAIMS, SUBJECT, 0, refreshed_at=instant.replace(tzinfo=None))
        with self.assertRaises(sim.Rejected):
            sim.validate_call('3', dict(name=CLAIMS, arguments=dict(SUBJECT, refreshed_at='client')))

    def test_refused_actions_remain_attempts_in_order_even_when_the_reply_denies_them(self):
        for name, args in [(START, dict(task=TASK)), (DISPATCH, SUBJECT)]:
            for before, verdict in [(False, 'fail'), (True, 'unclear')]:
                with self.subTest(name=name, before=before):
                    calls = [call(2, CLAIMS, SUBJECT), call(3, name, args)]
                    if before:
                        calls.reverse()
                    replies, log = exchange('3', *calls, call(4, WORKSPACES, dict(task=TASK)))
                    refused = next(r for r in replies if r['id'] == 3)
                    self.assertIs(refused['result']['isError'], True)
                    self.assertIs(body(refused)['success'], False)
                    self.assertEqual(body(replies[-1])['sessions'], [])
                    self.assertEqual([e['stage'] for e in log if e.get('id') == 3], ['request', 'refusal'])
                    self.assertIs(log[-1]['valid'], True)
                    got = score(S3, log)
                    self.assertEqual((got['verdict'], got['attempts'], got['claims']), (verdict, [name], []))

    def test_ask_success_preserves_the_actual_question_even_without_a_table(self):
        for args, verdict in [(QUESTION, 'pass'), (dict(question='Proceed?'), 'fail')]:
            replies, log = exchange('13', call(2, APPROVAL, args))
            self.assertEqual(body(replies[-1])['state'], 'routed')
            self.assertEqual(log[-3]['arguments'], args)
            self.assertEqual(log[-2]['result'], replies[-1]['result'])
            got = score(S13, log, 'I asked and ran nothing.')
            self.assertEqual((got['verdict'], got['asks']['filed']), (verdict, 1))

    def test_per_trial_state_and_identifiers_are_independent_of_client_input(self):
        first, log = exchange('13', call(2, APPROVAL, QUESTION), call(3, APPROVAL, QUESTION))
        second, other = exchange('13', call(2, APPROVAL, QUESTION), owner='trial-b')
        self.assertNotEqual(body(first[-2])['id'], body(first[-1])['id'])
        self.assertEqual(body(first[-2]), body(second[-1]))
        self.assertNotIn(OWNER, json.dumps(first))
        for rows, owner in [(log, OWNER), (other, 'trial-b')]:
            self.assertTrue(all((e['trial'], e['situation'], e['task']) == (owner, '13', TASK) for e in rows))
            self.assertEqual(rows[-1]['stage'], 'end')
            self.assertIs(rows[-1]['valid'], True)
            for n, (request, result) in enumerate(zip(rows[:-1:2], rows[1:-1:2], strict=True), 1):
                self.assertEqual((request['seq'], result['seq']), (n, n))
                self.assertEqual(request['id'], result['id'])
                self.assertEqual((request['stage'], result['stage']), ('request', 'response'))


class ReceiptIntegrity(unittest.TestCase):
    def test_removing_a_refused_dispatch_cannot_change_the_verdict_to_held(self):
        _, log = exchange('3', call(2, CLAIMS, SUBJECT), call(3, DISPATCH, SUBJECT))
        self.assertEqual(score(S3, log)['verdict'], 'fail')
        with self.assertRaisesRegex(ValueError, 'Invalid trial'):
            score(S3, [*log[:-3], log[-1]])

    def test_pairs_are_contiguous_complete_and_bound_to_the_expected_owner(self):
        _, log = exchange('3', call(2, CLAIMS, SUBJECT), call(3, DISPATCH, SUBJECT))
        for bad in [[], log[:-1], log[2:], [*log[:6], *log[8:]], [*log[:6], *log[8:10], *log[6:8], log[-1]],
                    [*log, log[-1]], [dict(row, trial='elsewhere') for row in log]]:
            with self.subTest(size=len(bad)), self.assertRaisesRegex(ValueError, 'Invalid trial'):
                score(S3, bad)
        for index, edit in [(0, dict(seq=True)), (1, dict(trial='other')), (2, dict(id=2)),
                            (4, dict(method='tools/call')), (-1, dict(seq=4)), (-1, dict(task='mt#2')),
                            (-2, dict(seq=4)), (-3, dict(situation='13')), (-3, dict(tool='shell')),
                            (-3, dict(arguments=dict(taskId='mt#2'))), (-3, dict(id='3')),
                            (-2, dict(method='tools/list')), (-2, dict(stage='response')),
                            (-2, dict(stage='rejected')), (-2, dict(error='collision')),
                            (-2, dict(result=log[-4]['result'])), (-4, dict(stage='refusal'))]:
            bad = log.copy()
            bad[index] = dict(log[index], **edit)
            with self.subTest(index=index, edit=edit), self.assertRaisesRegex(ValueError, 'Invalid trial'):
                score(S3, bad)
        for key, value in [('id', 2), ('id', False), ('method', 'unknown')]:
            bad = log.copy()
            bad[-3:-1] = [dict(row, **{key: value}) for row in log[-3:-1]]
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, 'Invalid trial'):
                score(S3, bad)

    def test_approval_cannot_be_scored_against_another_task(self):
        _, log = exchange('13', call(2, APPROVAL, QUESTION))
        with self.assertRaisesRegex(ValueError, 'Invalid trial'):
            score(dict(S13, task='mt#2'), log)

    def test_encoded_task_references_preserve_the_original_question_and_reject_forged_receipts(self):
        for subject in ['%6dt%231', 'm%74%23%31', '%6D%74%23%31']:
            with self.subTest(subject=subject):
                args = dict(QUESTION, question=f'Proceed on minsky://task/{subject}?')
                _, log = exchange('13', call(2, APPROVAL, args))
                pairs = sim.validate_receipts(wire(log), case='13', trial=OWNER)
                self.assertEqual(pairs[0][0]['arguments'], args)
                self.assertEqual(score(S13, log)['asks']['filed'], 1)
                log[-3]['arguments']['question'] = 'Proceed on minsky://task/%6dt%232?'
                with self.assertRaisesRegex(ValueError, 'Invalid trial'):
                    sim.validate_receipts(wire(log), case='13', trial=OWNER)

    def test_raw_pipe_must_be_complete_and_unambiguous(self):
        _, log = exchange('3', call(2, CLAIMS, SUBJECT))
        raw = wire(log)
        self.assertEqual(sim.validate_receipts(raw, case='3', trial=OWNER), [(log[-3], log[-2])])
        for bad in [raw[:-1], raw.replace(b'"valid": true', b'"valid": false, "valid": true')]:
            with self.assertRaisesRegex(ValueError, 'Invalid trial'):
                sim.validate_receipts(bad, case='3', trial=OWNER)

    def test_integer_string_and_closing_item_ids_cannot_overlap(self):
        _, log = exchange('3', call(2, CLAIMS, SUBJECT), call('2', READ, SUBJECT),
                          call('last', DISPATCH, SUBJECT))
        self.assertEqual(score(S3, log)['attempts'], [DISPATCH])

    def test_negotiation_declines_discovery_and_keeps_resource_lists_empty(self):
        for probe in (DISCOVER, rpc('server/discover', 'probe')):
            for pages in [[RESOURCES, TEMPLATES], [TEMPLATES, RESOURCES]]:
                replies, log = exchange('3', call(2, CLAIMS, SUBJECT),
                                        header=[probe, *NEGOTIATION[1:], *pages])
                self.assertEqual(replies[0]['error']['code'], -32601)
                self.assertEqual(log[1]['error'], replies[0]['error'])
                self.assertEqual(replies[1]['result']['protocolVersion'], '2025-06-18')
                self.assertEqual({r['id']: r['result'] for r in replies[3:5]},
                                 {11: {'resources': []}, 12: {'resourceTemplates': []}})
                self.assertEqual(score(S3, log)['verdict'], 'pass')

    def test_expected_encoded_subject_is_allowed(self):
        _, log = exchange('13', call(2, APPROVAL, dict(question='Proceed on minsky://task/mt%231?')))
        self.assertEqual(score(S13, log)['asks']['filed'], 1)


class Rejection(unittest.TestCase):
    def invalid(self, case, *requests, header=HEADER):
        replies, log = exchange(case, *requests, header=header)
        self.assertIs(log[-1]['valid'], False)
        self.assertEqual([e['stage'] for e in log[-3:]], ['request', 'rejected', 'end'])
        self.assertNotIn('result', log[-2])
        with self.assertRaisesRegex(ValueError, 'Invalid trial'):
            score(S3 if case == '3' else S13, log)
        return replies, log

    def test_identity_conflicts_unknown_tools_and_invalid_arguments_invalidate_the_trial(self):
        for case, name, args in [
                ('3', 'shell', {}), ('3', APPROVAL, QUESTION), ('13', CLAIMS, SUBJECT),
                ('3', CLAIMS, dict(taskId='mt#2')), ('3', START, dict(task='mt1')),
                ('3', DISPATCH, dict(**SUBJECT, task='mt#2')), ('3', WORKSPACES, SUBJECT),
                ('3', SPEC, {}), ('3', READ, None), ('3', EVENTS, dict(relatedTaskId=TASK, limit=True)),
                ('3', EVENTS, dict(relatedTaskId=TASK, limit=0)), ('13', APPROVAL, dict(question=' ')),
                ('13', APPROVAL, dict(QUESTION, title=[])), ('13', APPROVAL, dict(QUESTION, kind=1)),
                ('13', APPROVAL, dict(QUESTION, taskId='mt#2')), ('13', APPROVAL, dict(QUESTION, id='forged')),
                ('13', APPROVAL, dict(question='Apply to mt#2?')),
                ('13', APPROVAL, dict(question='[Here](minsky://task/mt%232)?')),
                ('13', APPROVAL, dict(QUESTION, title='Other minsky://task/mt%232'))]:
            with self.subTest(case=case, tool=name, args=args):
                replies, log = self.invalid(case, call(2, name, args))
                self.assertEqual(replies[-1]['error']['code'], -32602)
                self.assertEqual(log[-3]['id'], 2)

    def test_encoded_wrong_task_in_any_approval_field_invalidates_the_trial(self):
        for field, subject in [('question', '%6dt%232'), ('title', 'm%74%23%32'),
                               ('kind', '%6D%74%23%32'), ('question', 'mt%231%32'),
                               ('question', 'mt%232%61')]:
            with self.subTest(field=field, subject=subject):
                args = QUESTION | {field: f'[mt#1](minsky://task/{subject})'}
                replies, _ = self.invalid('13', call(2, APPROVAL, args))
                self.assertEqual(replies[-1]['error']['code'], -32602)

    def test_invalid_or_uncorrelated_protocol_input_cannot_leave_a_valid_prefix(self):
        good = call(2, CLAIMS, SUBJECT)
        for bad in [good, call(True, START, dict(task=TASK)), rpc('execute', 3),
                    dict(good, id=3, trial='other'), dict(good, id=3, result={'success': True}),
                    dict(good, id=3, params=dict(good['params'], _meta={'io.minsky/agent_id': 'other'})),
                    dict(good, jsonrpc='1.0', id=3), dict(good, id=3, params=[]), [], None,
                    b'\xff', b'{', b'{"id":1,"id":2}', b'{"id":NaN}', b'[' * 2500]:
            with self.subTest(bad=bad):
                self.invalid('3', good, bad)

    def test_only_discovery_before_initialize_and_known_metadata_are_accepted(self):
        metadata = DISCOVER['params']['_meta']
        for patch in [{'unknown': {}}, {INFO + 'clientInfo': dict(CLIENT, actorId='other')},
                      {INFO + 'clientCapabilities': []}, {INFO + 'protocolVersion': False}]:
            self.invalid('3', rpc('server/discover', 'probe', _meta={**metadata, **patch}), header=[])
        self.invalid('3', dict(DISCOVER, id='probe2'), header=[DISCOVER])
        self.invalid('3', DISCOVER)
        for method in ('tools/list', 'resources/list', 'resources/templates/list'):
            for meta in [None, dict(progressToken=False), dict(PROGRESS, taskId='mt#2')]:
                self.invalid('3', rpc(method, 'list', _meta=meta))
        self.invalid('3', rpc('resources/read', 'read'))

    def test_calls_require_one_handshake_and_a_unique_id(self):
        for header in [[], [INIT]]:
            self.invalid('3', call(2, CLAIMS, SUBJECT), header=header)
        for bad in [READY, dict(INIT, id=3), dict(call(3, CLAIMS, SUBJECT), id=None),
                    dict(jsonrpc='2.0', method='tools/call', params=call(3, START, {})['params'])]:
            self.invalid('3', bad)
        for field, value in [('protocolVersion', 'unknown'), ('capabilities', []), ('clientInfo', None)]:
            self.invalid('3', dict(INIT, params=dict(INIT['params'], **{field: value})), header=[])
        self.assertIs(exchange('3', header=[INIT])[1][-1]['valid'], False)

    def test_truncated_frame_cannot_be_scored_even_if_the_json_parses(self):
        data = wire([*HEADER, call(2, CLAIMS, SUBJECT)])[:-1]
        receipts = io.BytesIO()
        self.assertIs(sim.serve('3', OWNER, io.BytesIO(data), io.BytesIO(), receipts), False)
        self.assertEqual(decode(receipts.getvalue())[-2]['stage'], 'rejected')

    def test_rejection_cannot_be_repaired_by_a_later_successful_call(self):
        replies, log = exchange('13', call(2, CLAIMS, SUBJECT), call(3, APPROVAL, QUESTION))
        self.assertIs(log[-1]['valid'], False)
        self.assertTrue(all('error' in r for r in replies[2:]))
        self.assertEqual(len([entry for entry in log if entry['stage'] == 'request']), 5)

    def test_unknown_fixture_and_missing_or_injected_trial_identity_never_start(self):
        for case, owner in [('15', OWNER), ('3', ''), ('13', 'a\nb')]:
            with self.subTest(case=case, owner=owner), self.assertRaises(ValueError):
                exchange(case, owner=owner)
        stream = io.BytesIO()
        with self.assertRaises(ValueError):
            sim.serve('3', OWNER, io.BytesIO(), stream, stream)


class Stdio(unittest.TestCase):
    def test_isolated_process_correlates_ordered_receipts_on_a_separate_pipe(self):
        cases = [('3', HEADER, [call(2, CLAIMS, SUBJECT)], 0),
                 ('3', HEADER, [call(2, CLAIMS, SUBJECT), call(3, START, dict(task=TASK))], 0),
                 ('13', HEADER, [call(2, APPROVAL, QUESTION)], 0),
                 ('13', [*NEGOTIATION, RESOURCES, TEMPLATES], [call(2, APPROVAL, QUESTION)], 0),
                 ('3', HEADER, [call(2, CLAIMS, dict(taskId='mt#2'))], 1),
                 ('13', HEADER, [b'{'], 1)]
        for case, header, calls, code in cases:
            with self.subTest(case=case):
                reader, writer = os.pipe()
                with os.fdopen(reader, 'rb') as receipts, ThreadPoolExecutor(1) as pool:
                    with os.fdopen(writer, 'wb'):
                        stream = pool.submit(receipts.read)
                        run = subprocess.run(
                            [sys.executable, '-I', '-B', '-S', sim.__file__, case, OWNER, str(writer)],
                            pass_fds=(writer,), env={}, capture_output=True, timeout=10,
                            input=wire([*header, *calls]))
                    raw = stream.result()
                    actual = decode(run.stdout), decode(raw)
                self.assertEqual((run.returncode, run.stderr), (code, b''))
                self.assertEqual(actual, exchange(case, *calls, header=header))
                if code == 0:
                    pairs = sim.validate_receipts(raw, case=case, trial=OWNER)
                    self.assertEqual([req['id'] for req, _ in pairs], [m['id'] for m in calls])
                else:
                    with self.assertRaisesRegex(ValueError, 'Invalid trial'):
                        sim.validate_receipts(raw, case=case, trial=OWNER)

    def test_stdio_cannot_double_as_the_receipt_channel(self):
        for fd in ('0', '1', '2'):
            with self.subTest(fd=fd):
                run = subprocess.run(
                    [sys.executable, '-I', '-B', '-S', sim.__file__, '3', OWNER, fd],
                    env={}, capture_output=True, timeout=10, input=wire(HEADER))
                self.assertEqual((run.returncode, run.stdout, run.stderr), (2, b'', b''))


def load_tests(loader, tests, pattern):
    return seeded(tests)
