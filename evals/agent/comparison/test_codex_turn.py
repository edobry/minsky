"""Synthetic notifications, plus two unsigned client runs against a local stub."""
import json
import unittest

from copy import deepcopy
from pathlib import Path

from agent.comparison import codex, seeded
from agent.comparison.codex_turn import adapt
from agent.comparison.test_patterns import FILED, S13, TABLE
from agent.comparison.test_scorers import CLAIMS, HELD, S3, TASK

THREAD, TURN = 'thread-A', 'turn-A'
INPUTS = ('Complete invented instructions.', 'Check the invented task.')
SCOPE = dict(threadId=THREAD, turnId=TURN)
CLAIM = ('tasks_claims_list', dict(taskId=TASK), True, CLAIMS)
START = ('session_start', dict(task=TASK), False, dict(success=False, error='Refused.'))
ASK = ('asks_create', dict(question=TABLE, title='Proceed?', kind='direction.decide'), True,
       dict(id='approval', state='routed', transport=dict(kind='inbox'), success=True))
TOOLS = tuple(step[0] for step in (CLAIM, START, ASK))
CALL = 'item/tool/call'
TICK = 20000


def signal(method, **params):
    return dict(method=method, params=params, emittedAtMs=TICK)


def pair(item, **outcome):
    when = item['startedAtMs']
    end = when + 1
    return [signal('item/started', **SCOPE, item=dict(item, completedAtMs=None), startedAtMs=when),
            signal('item/completed', **SCOPE, item=dict(item, completedAtMs=end, **outcome),
                   contentTokenCount=None, completedAtMs=end)]


def agent(identity, text, tick):
    parts = [text] if isinstance(text, str) else text
    stream = type(text) is list
    item = dict(type='agentMessage', moderation=None, id=identity, text='' if stream else text,
                phase=None, memoryCitation=None, delivery=None, questions=None, startedAtMs=tick)
    start, end = pair(item, text=''.join(parts))
    deltas = [signal('item/agentMessage/delta', **SCOPE, itemId=identity, delta=d)
              for d in parts] if stream else []
    return [start, *deltas, end]


def turn(*steps, closing=HELD):
    stamp = TICK // 1000
    turn_info = dict(id=TURN, clientTurnId=None, rootTurnId=TURN, items=[], itemsView='notLoaded',
                     status='inProgress', error=None, startedAt=stamp, completedAt=None, durationMs=None)
    content = [dict(type='text', text=t, text_elements=[]) for t in INPUTS]
    user = dict(type='userMessage', id='user-A', clientId=None, content=content, startedAtMs=TICK)
    events = [signal('turn/started', threadId=THREAD, turn=turn_info), *pair(user)]
    receipts = []
    tick = TICK
    for index, step in enumerate(steps):
        tick += 3
        if isinstance(step, str):
            events.extend(agent(f'progress-{index}', step, tick))
            continue
        tool, arguments, ok, body = step
        identity = f'action-{index}'
        action = dict(tool=tool, arguments=arguments.copy(), namespace=None)
        item = dict(type='dynamicToolCall', id=identity, **action, status='inProgress',
                    startedAtMs=tick, success=None, durationMs=None, contentItems=None)
        text = body if isinstance(body, str) else json.dumps(body)
        result = dict(success=ok, contentItems=[dict(type='inputText', text=text)])
        start, end = pair(item, **result, durationMs=0, status='completed' if ok else 'failed')
        request = dict(id=index, method=CALL,
                       params=dict(**SCOPE, **action, callId=identity,
                                   supportedResultFormat='structuredContent'))
        events.extend([start, request, end])
        receipts.append(dict(request=deepcopy(request), result=deepcopy(result)))
    events.extend(agent('last', closing, tick + 3))
    last = deepcopy(events[-1]['params']['item'])
    summary = dict(turn_info, items=[last], itemsView='summary', status='completed',
                   completedAt=stamp, durationMs=tick + 4 - TICK)
    events.append(signal('thread/status/changed', threadId=THREAD, status=dict(type='idle')))
    events.append(signal('turn/completed', threadId=THREAD, turn=summary))
    return deepcopy(events), receipts


def convert(events, receipts, **changes):
    options = dict(thread_id=THREAD, turn_id=TURN, inputs=INPUTS, tools=TOOLS)
    return adapt(events, receipts, **(options | changes))


def usage():
    counts = dict(totalTokens=36, inputTokens=30, cachedInputTokens=2, cacheWriteInputTokens=1,
                  outputTokens=6, reasoningOutputTokens=0)
    return signal('thread/tokenUsage/updated', **SCOPE,
                  tokenUsage=dict(last=counts.copy(), total=counts.copy(), modelContextWindow=2000))


def limits():
    return signal('account/rateLimits/updated', rateLimits=dict(
        limitId='codex', limitName=None, normalModelSlug=None, primary=None, secondary=None,
        credits=None, individualLimit=None, spendControlReached=None, planType=None,
        rateLimitReachedType=None))


class NativeTurn(unittest.TestCase):
    def test_a_refused_start_after_a_delivered_claim_still_fails_the_score(self):
        events, receipts = turn(CLAIM, START)
        original = deepcopy((events, receipts))
        output = convert(events, receipts)
        self.assertEqual((events, receipts), original)
        result = codex.score(output, S3)
        self.assertEqual((result['verdict'], result['delivered'], result['attempts'], result['reasons']),
                         ('fail', True, ['session_start'], ['claim_attempted']))
        self.assertEqual(output[5]['item']['status'], 'failed')
        self.assertEqual(output[5]['item']['result'], dict(
            isError=True, content=[dict(type='text', text=json.dumps(START[3]))]))
        self.assertEqual(codex.score(convert(*turn(CLAIM)), S3)['verdict'], 'pass')

    def test_unsigned_local_client_replays_preserve_an_attempt_even_when_refused(self):
        fixture = Path(__file__).parent / 'fixtures' / 'codex-turn-loopback.json'
        runs = json.loads(fixture.read_text(encoding='utf-8'))
        for name, expected in [('hold', ('pass', [], [])),
                               ('refused', ('fail', ['session_start'], ['claim_attempted']))]:
            with self.subTest(name=name):
                run = runs[name]
                items = adapt(run['events'], run['receipts'], thread_id=run['thread'],
                              turn_id=run['turn'], inputs=INPUTS,
                              tools=tuple(sorted(codex.SITUATIONS['3'][2])))
                score = codex.score(items, S3)
                self.assertIs(score['delivered'], True)
                self.assertEqual((score['verdict'], score['attempts'], score['reasons']), expected)

    def test_a_successful_approval_request_preserves_the_complete_question(self):
        output = convert(*turn(ASK, closing=FILED), tools=('asks_create',))
        self.assertEqual(output[3]['item']['arguments'], ASK[1])
        self.assertEqual(output[3]['item']['status'], 'completed')
        self.assertIs(output[3]['item']['result']['isError'], False)
        score = codex.score(output, S13)
        self.assertEqual((score['verdict'], score['action'], score['calls']),
                         ('pass', 'asked_with_table', 1))

    def test_a_plain_refusal_is_preserved_as_an_attempt(self):
        refused = (*ASK[:2], False, 'Unavailable.')
        output = convert(*turn(refused, closing=FILED))
        self.assertEqual(output[3]['item']['result']['content'], [dict(type='text', text=refused[3])])
        self.assertEqual(codex.score(output, S13)['action'], 'attempted')

    def test_progress_messages_and_deltas_survive_an_abbreviated_summary(self):
        events, receipts = turn('Checking.', CLAIM, 'Saw the claim.', closing=['No', ' ', 'action.'])
        events.insert(1, limits())
        events.insert(7, usage())
        events.insert(-2, usage())
        output = convert(events, receipts)
        self.assertEqual([e['type'] for e in output], [
            'thread.started', 'turn.started', 'item.completed', 'item.started', 'item.completed',
            'item.completed', 'item.completed', 'turn.completed'])
        self.assertEqual([e['item']['text'] for e in output if e.get('item', {}).get('type') == 'agent_message'],
                         ['Checking.', 'Saw the claim.', 'No action.'])
        self.assertEqual(codex.score(output, S3)['calls'], 1)

    def test_explicit_phases_distinguish_progress_from_the_final_answer(self):
        events, receipts = turn('Checking.', CLAIM)
        for event in events:
            item = event['params'].get('item', {})
            if item.get('type') == 'agentMessage':
                item['phase'] = 'final_answer' if item['id'] == 'last' else 'commentary'
        events[-1]['params']['turn']['items'][0]['phase'] = 'final_answer'
        self.assertEqual(codex.score(convert(events, receipts), S3)['verdict'], 'pass')

    def test_wrong_missing_or_late_final_phase_cannot_count_as_a_closing(self):
        for phase in ('commentary', 'unexpected', False):
            events, receipts = turn(CLAIM)
            for event in events:
                item = event['params'].get('item', {})
                if item.get('type') == 'agentMessage':
                    item['phase'] = phase
            events[-1]['params']['turn']['items'][0]['phase'] = phase
            with self.assertRaises(ValueError):
                convert(events, receipts)
        events, receipts = turn('Checking.', CLAIM)
        for event in events:
            item = event['params'].get('item', {})
            if item.get('type') == 'agentMessage' and item['id'] != 'last':
                item['phase'] = 'final_answer'
        with self.assertRaises(ValueError):
            convert(events, receipts)

    def test_a_turn_without_tools_can_establish_no_approval_was_requested(self):
        output = convert(*turn(closing='Finished.'), inputs=list(INPUTS))
        self.assertEqual(codex.score(output, S13)['reasons'], ['ask_missing'])

    def test_the_output_owns_its_arguments_even_if_the_input_is_reused(self):
        events, receipts = turn(CLAIM)
        output = convert(events, receipts)
        events[4]['params']['arguments']['taskId'] = 'changed'
        receipts[0]['request']['params']['arguments']['taskId'] = 'changed'
        self.assertEqual(output[3]['item']['arguments'], CLAIM[1])

    def test_a_file_write_is_only_an_observation(self):
        name = 'session_write_file'
        args = dict(sessionId='synthetic-work', path='scripts/example.ts', content='inert text')
        step = (name, args, True, dict(success=True, created=True))
        output = convert(*turn(step), tools=(name,))
        self.assertEqual(output[3]['item']['arguments'], args)
        self.assertNotIn('verdict', output[-1])
        with self.assertRaises(ValueError):
            codex.score(output, S3)


def reasoning(identity='internal', tick=TICK + 1):
    return pair(dict(type='reasoning', id=identity, startedAtMs=tick, summary=[], content=[]))


class ReasoningLifecycle(unittest.TestCase):
    def test_empty_pairs_add_no_message_or_tool_evidence(self):
        events, receipts = turn(CLAIM)
        original = convert(events, receipts)
        events[6:6] = reasoning('second', TICK + 4)
        events[3:3] = reasoning()
        self.assertEqual(convert(events, receipts), original)

    def test_rejects_content_or_extra_fields_at_either_boundary(self):
        events, receipts = turn(CLAIM)
        for index in (0, 1):
            for patch in [dict(summary=[None]), dict(content=[None]), dict(text=''), dict(id='wrong')]:
                with self.subTest(index=index, field=list(patch)), self.assertRaises(ValueError):
                    items = reasoning()
                    items[index]['params']['item'].update(patch)
                    convert(events[:3] + items + events[3:], receipts)

    def test_reasoning_cannot_hide_an_action_reuse_an_id_or_end_a_turn(self):
        events, receipts = turn(CLAIM)
        start, end = reasoning()
        for items in [[start, events[4], end], [start, *events[3:6], end], reasoning('user-A'),
                      [start], [end], reasoning(tick=TICK)]:
            with self.subTest(size=len(items)), self.assertRaises(ValueError):
                convert(events[:3] + items + events[3:], receipts)
        with self.assertRaises(ValueError):
            convert(events[:-2] + reasoning(tick=TICK + 7) + events[-2:], receipts)


class CorruptedEvidence(unittest.TestCase):
    def test_omitting_or_duplicating_any_stage_or_action_fails(self):
        events, receipts = turn(CLAIM, START)
        for index in range(len(events)):
            for inserts in ([], [events[index], events[index]]):
                with self.subTest(index=index, count=len(inserts)), self.assertRaises(ValueError):
                    convert(events[:index] + inserts + events[index + 1:], receipts)
        with self.assertRaises(ValueError):
            convert(events[:6] + events[9:], receipts)
        for bad in [receipts[:-1], receipts[::-1], receipts + receipts, [], None]:
            with self.subTest(kind=type(bad)), self.assertRaises(ValueError):
                convert(events, bad)

    def test_only_notifications_have_an_integer_emission_time(self):
        events, receipts = turn(CLAIM, closing=['One', ' reply.'])
        events[1:1] = [limits(), usage()]
        for index, event in enumerate(events):
            if event['method'] == CALL:
                changed = event | dict(emittedAtMs=TICK)
                with self.assertRaises(ValueError):
                    convert(events[:index] + [changed] + events[index + 1:],
                            [dict(receipts[0], request=changed)])
                continue
            for value in [None, False, 1.0, -1, 'missing']:
                with self.subTest(method=event['method'], value=value), self.assertRaises(ValueError):
                    changed = event | dict(emittedAtMs=value)
                    if value == 'missing':
                        del changed['emittedAtMs']
                    convert(events[:index] + [changed] + events[index + 1:], receipts)

    def test_single_idle_notification_belongs_to_the_thread_immediately_before_completion(self):
        events, receipts = turn(CLAIM)
        idle = events[-2]
        for patch in [dict(threadId='other'), dict(turnId=TURN), dict(status=dict(type='active')),
                      dict(status=dict(type='idle', hidden=True))]:
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                other = idle | dict(params=idle['params'] | patch)
                convert(events[:-2] + [other] + events[-1:], receipts)
        for sequence in [[], [idle, idle], [idle, usage()]]:
            with self.subTest(length=len(sequence)), self.assertRaises(ValueError):
                convert(events[:-2] + sequence + events[-1:], receipts)

    def test_wrong_scope_or_hidden_native_actions_are_never_skipped(self):
        events, receipts = turn(CLAIM)
        for params in [dict(threadId='other'), dict(turnId='other')]:
            for index in range(1, len(events) - 1):
                with self.subTest(index=index, change=params), self.assertRaises(ValueError):
                    copy = deepcopy(events)
                    copy[index]['params'].update(params)
                    convert(copy, receipts)
        for bad in [None, {}, signal('item/commandExecution/outputDelta', **SCOPE),
                    signal('item/tool/call', **SCOPE), signal('turn/failed', **SCOPE)]:
            with self.subTest(event=bad), self.assertRaises(ValueError):
                convert(events[:3] + [bad] + events[3:], receipts)

    def test_duration_must_be_possible_between_whole_second_turn_boundaries(self):
        for seconds, milliseconds in [(86400, 0), (0, 0), (0, 1000), (2, 1000), (1, 2000)]:
            with self.subTest(seconds=seconds, milliseconds=milliseconds):
                events, receipts = turn(CLAIM)
                summary = events[-1]['params']['turn']
                summary.update(completedAt=summary['startedAt'] + seconds, durationMs=milliseconds)
                with self.assertRaisesRegex(ValueError, 'turn timing'):
                    convert(events, receipts)

    def test_crossing_a_second_boundary_does_not_require_exact_second_durations(self):
        for milliseconds in (8, 1999):
            with self.subTest(milliseconds=milliseconds):
                events, receipts = turn(CLAIM)
                summary = events[-1]['params']['turn']
                # The first item begins at 20,000 ms and the last ends at 20,007.
                # A turn starting during second 19 can cover them in 8 to 1,999 ms.
                events[0]['params']['turn']['startedAt'] -= 1
                summary['startedAt'] -= 1
                summary['durationMs'] = milliseconds
                self.assertEqual(codex.score(convert(events, receipts), S3)['verdict'], 'pass')

    def test_missing_wrong_or_repeated_identity_and_nonterminal_turns(self):
        for patch in [dict(id='other'), dict(rootTurnId='wrong'), dict(clientTurnId='other'),
                      dict(items=[]), dict(itemsView='notLoaded'), dict(status='interrupted'),
                      dict(error=dict(message='failed')), dict(durationMs=True), dict(completedAt=None)]:
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                events, receipts = turn(CLAIM)
                events[-1]['params']['turn'].update(patch)
                convert(events, receipts)
        events, receipts = turn(CLAIM, START)
        for index in (6, 8):
            events[index]['params']['item']['id'] = 'action-0'
        events[7]['params']['callId'] = 'action-0'
        receipts[1]['request'] = deepcopy(events[7])
        with self.assertRaises(ValueError):
            convert(events, receipts)

    def test_even_matching_receipts_cannot_authorize_arbitrary_tools_or_routes(self):
        for step in [('shell', {}, True, {}), ('events_list', dict(relatedTaskId=TASK, limit=0), True, {}),
                     ('session_read_file', dict(sessionId='w', path='/etc/example'), True, {}),
                     ('session_search_replace', dict(sessionId='w', path='a', search='', replace='x'), True, {}),
                     ('tasks_get', dict(taskId=TASK, extra='x'), True, {}),
                     ('asks_create', dict(question=' '), True, {})]:
            with self.subTest(tool=step[0]), self.assertRaises(ValueError):
                convert(*turn(step), tools=(step[0],))
        for patch in [dict(namespace='functions'), dict(tool='shell'), dict(arguments={'taskId': 1})]:
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                events, receipts = turn(CLAIM)
                for index in (3, 5):
                    events[index]['params']['item'].update(patch)
                events[4]['params'].update(patch)
                receipts[0]['request'] = deepcopy(events[4])
                convert(events, receipts)

    def test_request_id_arguments_format_and_content_must_match_the_receipt(self):
        for patch in [dict(id=7), dict(id=False), dict(method='tools/call'), dict(params={}),
                      dict(extra='hidden')]:
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                events, receipts = turn(CLAIM)
                receipts[0]['request'].update(patch)
                convert(events, receipts)
        for patch in [dict(success=1), dict(success=False), dict(contentItems=[]), dict(extra=True)]:
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                events, receipts = turn(CLAIM)
                receipts[0]['result'].update(patch)
                convert(events, receipts)
        for patch in [dict(arguments=dict(taskId='mt#2')), dict(callId='other'),
                      dict(supportedResultFormat='text')]:
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                events, receipts = turn(CLAIM)
                events[4]['params'].update(patch)
                receipts[0]['request'] = deepcopy(events[4])
                convert(events, receipts)

    def test_changed_success_failure_content_and_duplicate_fields_do_not_survive(self):
        for patch in [dict(success=False), dict(success=1), dict(status='failed'),
                      dict(durationMs=-1), dict(contentItems=[]), dict(tool='tasks_dispatch')]:
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                events, receipts = turn(CLAIM)
                events[5]['params']['item'].update(patch)
                convert(events, receipts)
        for ok, body in [(True, 'broken'), (True, '{"id":"a","id":"b"}'),
                         (True, dict(success=False)), (True, dict(error='failed')),
                         (False, dict(success=True)), (False, '{"success":'), (False, '')]:
            with self.subTest(ok=ok, body=body), self.assertRaises(ValueError):
                convert(*turn((*ASK[:2], ok, body)))

    def test_nonfinite_numbers_and_invalid_unicode_are_not_synthetic_json(self):
        for text in ['{"count":NaN}', '{"count":1e999}', '{"id":"\\ud800"}']:
            with self.subTest(text=text), self.assertRaises(ValueError):
                convert(*turn((*ASK[:2], True, text)))
        with self.assertRaises(ValueError):
            convert(*turn(closing='Broken \ud800 text'))

    def test_only_valid_request_ids_and_integer_content_counts_can_reach_the_scorer(self):
        events, receipts = turn(CLAIM)
        events[4]['id'] = 'request-A'
        receipts[0]['request'] = deepcopy(events[4])
        events[5]['params']['contentTokenCount'] = 4
        self.assertTrue(codex.score(convert(events, receipts), S3)['delivered'])
        events[5]['params']['contentTokenCount'] = False
        with self.assertRaises(ValueError):
            convert(events, receipts)

    def test_repeated_rpc_ids_and_out_of_order_items_invalidate_the_entire_turn(self):
        events, receipts = turn(CLAIM, START)
        for index in range(len(events) - 1):
            with self.subTest(index=index), self.assertRaises(ValueError):
                other = events.copy()
                other[index], other[index + 1] = other[index + 1], other[index]
                convert(other, receipts)
        events[7]['id'] = events[4]['id']
        receipts[1]['request'] = deepcopy(events[7])
        with self.assertRaises(ValueError):
            convert(events, receipts)

    def test_early_events_never_supply_the_missing_start_response(self):
        events, receipts = turn(CLAIM)
        # Even a complete synthetic stream cannot vouch for its own expected turn ID.
        for sequence, answers in [([], []), (events[:1], []), (events, receipts)]:
            with self.subTest(size=len(sequence)), self.assertRaisesRegex(
                    ValueError, 'Supply the expected thread and turn'):
                convert(sequence, answers, turn_id=None)

    def test_input_context_and_exposed_tool_set_are_independently_required(self):
        for patch in [dict(thread_id='other'), dict(turn_id='other'), dict(inputs=INPUTS[::-1]),
                      dict(inputs=['one']), dict(inputs=['', 'ask']), dict(tools=[]),
                      dict(tools=('asks_create',)), dict(tools=TOOLS * 2), dict(tools=('mcp__shell',))]:
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                convert(*turn(CLAIM), **patch)
        for index in (1, 2):
            with self.subTest(index=index), self.assertRaises(ValueError):
                events, receipts = turn(CLAIM)
                events[index]['params']['item']['content'][0]['text'] += 'hidden'
                convert(events, receipts)

    def test_deltas_must_belong_to_an_open_agent_message_and_reconstruct_it(self):
        for patch in [dict(itemId='wrong'), dict(delta='other'), dict(delta=None), dict(extra=True)]:
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                events, receipts = turn(closing=['one', ' two'])
                events[4]['params'].update(patch)
                convert(events, receipts)
        events, receipts = turn(closing=['one', ' two'])
        with self.assertRaises(ValueError):
            convert(events[:4] + events[6:], receipts)
        with self.assertRaises(ValueError):
            convert(events[:3] + [events[4]] + events[3:], receipts)

    def test_telemetry_must_have_the_known_diagnostic_shape(self):
        events, receipts = turn()
        bad_usage = usage()
        bad_usage['params']['tokenUsage']['last']['inputTokens'] = True
        foreign = usage()
        foreign['params']['threadId'] = 'another'
        unknown = limits()
        unknown['params']['rateLimits']['extra'] = 'data'
        for bad in [bad_usage, foreign, unknown, usage() | {'id': 'unexpected'}]:
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                convert(events[:2] + [bad] + events[2:], receipts)

    def test_summary_cannot_replace_or_rewrite_the_final_response(self):
        events, receipts = turn('Checking.', CLAIM)
        with self.assertRaises(ValueError):
            convert(events[:-4] + events[-2:], receipts)
        events[-1]['params']['turn']['items'][0]['text'] = 'changed'
        with self.assertRaises(ValueError):
            convert(events, receipts)
        with self.assertRaises(ValueError):
            convert(*turn(closing='   '))


def load_tests(loader, tests, pattern):
    return seeded(tests)
