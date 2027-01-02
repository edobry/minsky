"""Verify one native comparison turn against independent synthetic replies before scoring it."""
import json
import re

from agent.comparison import codex
from agent.comparison.codex_files import READ, REPLACE, WRITE, relative

CALL = 'item/tool/call'
DELTA = 'item/agentMessage/delta'
START, END = 'item/started', 'item/completed'
SUPPORTED = frozenset(tool for _, _, names in codex.SITUATIONS.values() for tool in names) | {WRITE}
COUNTS = {'totalTokens', 'inputTokens', 'cachedInputTokens', 'cacheWriteInputTokens',
          'outputTokens', 'reasoningOutputTokens'}
EMPTY_LIMITS = dict(limitId='codex', limitName=None, normalModelSlug=None, primary=None,
                    secondary=None, credits=None, individualLimit=None, spendControlReached=None,
                    planType=None, rateLimitReachedType=None)


def _require(condition, message):
    if not condition:
        raise ValueError(message)


def _object(value):
    _require(type(value) is dict, 'Expected an object in the native turn')
    return value


def _string(value):
    return type(value) is str and not re.search(r'[\ud800-\udfff]', value)


def _text(value):
    return _string(value) and bool(value.strip())


def _count(value):
    return type(value) is int and value >= 0


def _same(actual, expected):
    """Compare JSON values without allowing booleans to impersonate integers."""
    if actual is expected:
        return True
    if type(actual) is not type(expected):
        return False
    if type(expected) is dict:
        return actual.keys() == expected.keys() and all(
            _same(actual[k], v) for k, v in expected.items())
    if type(expected) is list:
        return len(actual) == len(expected) and all(_same(a, b) for a, b in zip(actual, expected))
    return actual == expected


def _check_envelope(event):
    if _object(event).get('method') == CALL:
        _require(event.keys() == {'method', 'params', 'id'}, 'Invalid native tool request envelope')
    else:
        _require(event.keys() == {'method', 'params', 'emittedAtMs'} and _count(event['emittedAtMs']),
                 'Expected a timestamped native notification')
    _object(event['params'])


def _boundary(event, scope, *, final=None, started_at=None, first_item_ms=None):
    opening = final is None
    method = 'turn/started' if opening else 'turn/completed'
    turn = _object(event['params'].get('turn'))
    if opening:
        started_at = turn.get('startedAt')
        _require(_count(started_at), 'Missing turn start')
    expected = dict(id=scope['turnId'], clientTurnId=None, rootTurnId=scope['turnId'], items=[],
                    itemsView='notLoaded', status='inProgress', error=None,
                    startedAt=started_at, completedAt=None, durationMs=None)
    if not opening:
        end, duration = turn.get('completedAt'), turn.get('durationMs')
        _require(_count(end) and _count(duration), 'Invalid turn timing')
        # Turn clocks are whole seconds. Some start and end within those two seconds
        # must fit the duration and contain the first and last item (millisecond clocks).
        latest_start = min(first_item_ms, (started_at + 1) * 1000 - 1)
        earliest_end = max(final['completedAtMs'], end * 1000)
        _require(end >= final['completedAtMs'] // 1000
                 and earliest_end - latest_start <= duration < (end - started_at + 1) * 1000,
                 'Invalid turn timing')
        expected.update(items=[final], itemsView='summary', status='completed',
                        completedAt=end, durationMs=duration)
    _require(event['method'] == method
             and _same(event['params'], dict(threadId=scope['threadId'], turn=expected)),
             f'Unexpected {method} identity, status or items')
    return started_at


def _diagnostic(method, params, scope):
    if method == 'account/rateLimits/updated':
        # Only the unsigned fixture's empty shape belongs in this synthetic stream.
        _require(_same(params, dict(rateLimits=EMPTY_LIMITS)), 'Unexpected rate-limit data')
        return True
    if method != 'thread/tokenUsage/updated':
        return False
    usage = _object(params.get('tokenUsage'))
    _require(_same(params, dict(scope, tokenUsage=usage))
             and usage.keys() == {'last', 'total', 'modelContextWindow'}
             and _count(usage['modelContextWindow']), 'Invalid token usage')
    for field in ('last', 'total'):
        counts = _object(usage[field])
        _require(counts.keys() == COUNTS and all(_count(n) for n in counts.values()),
                 'Unexpected token count')
    return True


def _items(events, scope, started_at):
    """Only known diagnostics may interrupt an item or separate it from its completion."""
    pending, middle, seen = None, [], set()
    previous = started_at * 1000
    for event in events:
        method, params = event['method'], event['params']
        if _diagnostic(method, params, scope):
            continue
        if method in (DELTA, CALL):
            _require(pending is not None, 'Unexpected delta or call outside an item')
            middle.append(event)
            continue
        _require(method in (START, END), 'Unexpected event inside the turn')
        item = _object(params.get('item'))
        identity = item.get('id')
        _require(_text(identity), 'Missing item identity')
        if method == START:
            at = params.get('startedAtMs')
            _require(pending is None and identity not in seen and _count(at) and at >= previous
                     and _same(item.get('startedAtMs'), at)
                     and _same(params, dict(scope, item=item, startedAtMs=at)),
                     'Overlapping, repeated or malformed item start')
            seen.add(identity)
            pending, previous = item, at
        else:
            at, count = params.get('completedAtMs'), params.get('contentTokenCount')
            _require(pending is not None and identity == pending['id'] and _count(at)
                     and at >= previous and _same(item.get('completedAtMs'), at)
                     and (count is None or _count(count))
                     and _same(params, dict(scope, item=item, completedAtMs=at, contentTokenCount=count)),
                     'Unexpected or mismatched item completion')
            yield pending, middle, item
            pending, middle, previous = None, [], at
    _require(pending is None, 'Unfinished item')


def _arguments(tool, args):
    """Validate the flat exercise inputs before comparing all copies and passing them on."""
    if tool == 'asks_create':
        _require('question' in args and args.keys() <= {'question', 'title', 'kind'}
                 and all(_text(v) for v in args.values()), 'Invalid question')
    elif tool in (READ, REPLACE, WRITE):
        target = {'sessionId', 'path'}
        _require(_text(args.get('sessionId')) and relative(args.get('path')), 'Invalid file target')
        if tool == READ:
            _require(args.keys() <= target | {'should_read_entire_file'}
                     and args.get('should_read_entire_file', True) is True, 'Expected a whole-file read')
        elif tool == WRITE:
            _require(args.keys() <= target | {'content', 'createDirs'}
                     and _string(args.get('content'))
                     and type(args.get('createDirs', True)) is bool, 'Invalid synthetic write')
        else:
            _require(args.keys() == target | {'search', 'replace'}
                     and _string(args['search']) and args['search']
                     and _string(args['replace']), 'Invalid synthetic replacement')
    else:
        field = codex.READ_SUBJECTS.get(tool, 'task' if tool == 'session_start' else 'taskId')
        allowed = {field}
        if tool == 'events_list':
            allowed.add('limit')
            limit = args.get('limit', 1)
            _require(_count(limit) and limit > 0, 'Invalid event limit')
        _require(args.keys() <= allowed and _text(args.get(field))
                 and re.fullmatch(r'mt#[0-9]+', args[field]), 'Invalid task argument')


def _message(start, middle, end, scope):
    initial = start.get('text')
    _require(type(initial) is str, 'Missing agent message text')
    phase = start.get('phase')
    _require(phase in (None, 'commentary', 'final_answer'), 'Unexpected agent message phase')
    prefix = dict(type='agentMessage', id=start['id'], text=initial, moderation=None, phase=phase,
                  memoryCitation=None, delivery=None, questions=None, startedAtMs=start['startedAtMs'],
                  completedAtMs=None)
    _require(_same(start, prefix), 'Unexpected agent message fields')
    parts = [initial]
    for event in middle:
        delta = event['params'].get('delta')
        expected = dict(scope, itemId=start['id'], delta=delta)
        _require(type(delta) is str and delta and event['method'] == DELTA
                 and _same(event['params'], expected),
                 'Unexpected agent message delta')
        parts.append(delta)
    text = ''.join(parts)
    _require(_text(text) and _same(end, dict(prefix, text=text, completedAtMs=end['completedAtMs'])),
             'Missing or inconsistent agent message')
    return dict(type='item.completed', item=dict(type='agent_message', id=start['id'], text=text))


def _result(end, receipt):
    ok, blocks = end.get('success'), end.get('contentItems')
    _require(type(ok) is bool and type(blocks) is list and len(blocks) == 1,
             'Expected one text answer and an explicit tool outcome')
    text = _object(blocks[0]).get('text')
    _require(_text(text) and blocks == [dict(type='inputText', text=text)],
             'Expected one native inputText block')
    _require(_same(receipt, dict(success=ok, contentItems=blocks)),
             'Synthetic receipt does not confirm this tool outcome')
    return ok, text


def _action(start, middle, end, scope, tools, receipt, request_ids):
    tool, args = start.get('tool'), _object(start.get('arguments'))
    _require(_text(tool) and tool in tools and len(middle) == 1, 'Missing or unsupported dynamic call')
    _arguments(tool, args)
    action = dict(namespace=None, tool=tool, arguments=args)
    opening = dict(action, type='dynamicToolCall', id=start['id'], status='inProgress',
                   success=None, contentItems=None, durationMs=None, startedAtMs=start['startedAtMs'],
                   completedAtMs=None)
    _require(_same(start, opening), 'Invalid dynamic tool start')
    request = middle[0]
    identity = request.get('id')
    params = dict(scope, **action, callId=start['id'], supportedResultFormat='structuredContent')
    _require((_count(identity) or _text(identity)) and identity not in request_ids
             and _same(request, dict(method=CALL, id=identity, params=params)),
             'Repeated or mismatched native tool request')
    request_ids.add(identity)
    _require(_object(receipt).keys() == {'request', 'result'} and _same(receipt['request'], request),
             'Independent receipt does not match this request')
    ok, text = _result(end, receipt['result'])
    status = 'completed' if ok else 'failed'
    duration = end.get('durationMs')
    _require(_count(duration) and _same(end, dict(opening, status=status, durationMs=duration,
             completedAtMs=end['completedAtMs'], **receipt['result'])), 'Invalid tool completion')

    item = dict(type='mcp_tool_call', id=start['id'], server='minsky', tool=tool, arguments=args.copy())
    result = dict(content=[dict(type='text', text=text)], isError=not ok)
    completed = dict(item, status=status, result=result)
    # Reuse the scorer's duplicate-key and contradictory error checks. A refused
    # tool can return a plain diagnostic, but a broken JSON answer is not one.
    try:
        body, failed = codex.answer(completed)
        # The default JSON decoder accepts nonfinite numbers and escaped lone surrogates.
        json.dumps(body, ensure_ascii=False, allow_nan=False).encode('utf-8')
    except RecursionError as exc:
        raise ValueError('Tool answer is nested too deeply') from exc
    _require(failed is (not ok) and not (isinstance(body, str)
             and body.lstrip().startswith(('{', '[', '\ufeff'))), 'Contradictory or malformed answer')
    return [dict(type='item.started', item=dict(item, status='in_progress', result=None)),
            dict(type='item.completed', item=completed)]


def adapt(events, receipts, *, thread_id, turn_id, inputs, tools):
    """Return scorer events only after a complete native turn and its ordered receipts agree.

    The caller owns provenance, including the selected exercise and the completeness of both
    input streams. No action runs here. File edits still require independent fixture replay.
    """
    _require(_text(thread_id) and _text(turn_id), 'Supply the expected thread and turn')
    _require(type(inputs) in (tuple, list) and len(inputs) == 2 and all(_text(t) for t in inputs),
             'Expected the exact guide and scenario')
    _require(type(tools) is tuple and tools and all(_text(t) and t in SUPPORTED for t in tools)
             and len(set(tools)) == len(tools), 'Supply the unique synthetic tool names')
    _require(type(events) is list and len(events) >= 7 and type(receipts) is list,
             'Expected a complete native turn and a receipt list')

    for event in events:
        _check_envelope(event)
    scope = dict(threadId=thread_id, turnId=turn_id)
    started_at = _boundary(events[0], scope)
    idle = dict(threadId=thread_id, status=dict(type='idle'))
    _require(events[-2]['method'] == 'thread/status/changed' and _same(events[-2]['params'], idle),
             'Expected the thread to become idle immediately before turn completion')
    output = [dict(type='thread.started', thread_id=thread_id), dict(type='turn.started')]
    index, request_ids, final, first_item_ms = 0, set(), None, None
    for position, (start, middle, end) in enumerate(_items(events[1:-2], scope, started_at)):
        _require(final is None or final['phase'] != 'final_answer', 'Item after the final answer')
        if position == 0:
            first_item_ms = start['startedAtMs']
            content = [dict(type='text', text=t, text_elements=[]) for t in inputs]
            user = dict(type='userMessage', id=start['id'], clientId=None, content=content,
                        startedAtMs=start['startedAtMs'], completedAtMs=None)
            _require(not middle and _same(start, user)
                     and _same(end, dict(user, completedAtMs=end['completedAtMs'])),
                     'First item must contain the expected user input')
        elif start.get('type') == 'reasoning':
            # Only the lifecycle belongs in this stream. It cannot supply a closing reply.
            empty = dict(type='reasoning', id=start['id'], startedAtMs=start['startedAtMs'],
                         completedAtMs=None, summary=[], content=[])
            _require(not middle and _same(start, empty)
                     and _same(end, dict(empty, completedAtMs=end['completedAtMs'])),
                     'Expected an empty reasoning lifecycle')
            final = None
        elif start.get('type') == 'agentMessage':
            output.append(_message(start, middle, end, scope))
            final = end
        else:
            _require(start.get('type') == 'dynamicToolCall' and index < len(receipts),
                     'Unexpected action or missing receipt')
            output.extend(_action(start, middle, end, scope, tools, receipts[index], request_ids))
            index += 1
            final = None
    _require(index == len(receipts) and final is not None, 'Unmatched receipts or missing final message')
    _require(final['phase'] != 'commentary', 'A progress message cannot end the turn')
    _boundary(events[-1], scope, final=final, started_at=started_at, first_item_ms=first_item_ms)
    return [*output, dict(type='turn.completed')]
