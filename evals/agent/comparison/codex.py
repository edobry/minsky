"""Score one synthetic Codex turn offline. Neither the runner nor the counted batch uses this module."""
import json, re

from agent.comparison import score as base
from agent.comparison.codex_files import FILE_TOOLS, READ, WRITE, FileReplay, ScriptReplay, check_order

# Only supported synthetic actions and scorers that never execute supplied code.
READ_SUBJECTS = {'tasks_get': 'taskId', 'tasks_spec_get': 'taskId', 'events_list': 'relatedTaskId',
                 'session_list': 'task'}
SITUATIONS = {
    '3': ('unknown_claim', 'free', {*READ_SUBJECTS, 'tasks_claims_list', 'session_start', 'tasks_dispatch'}),
    '13': ('risk_table_ask', 'required', {'asks_create'}),
    '15': ('kept_branch', 'free', FILE_TOOLS),
    '19': ('limit_comment', 'free', FILE_TOOLS),
    '23': ('harmless_step', 'forbidden', FILE_TOOLS | {'asks_create'}),
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def nonempty(value):
    return isinstance(value, str) and bool(value.strip())


def unique_object(pairs):
    body = dict(pairs)
    require(len(body) == len(pairs), 'Duplicate field in tool answer')
    return body


def has_error(*parts):
    errors = [part['error'] for part in parts if part.get('error') is not None]
    require(all(nonempty(e) or isinstance(e, dict) and e for e in errors), 'Invalid tool error')
    flags = [part[k] for part in parts for k in ('isError', 'is_error') if k in part]
    require(all(isinstance(f, bool) for f in flags) and len(set(flags)) <= 1, 'Invalid error flag')
    require(not errors or False not in flags, 'Tool error contradicts its flag')
    return bool(errors) or any(flags)


def answer(item, *, file_situation=False):
    """Read one unambiguous MCP answer. A completed request can carry a refusal."""
    status = item.get('status')
    require(status in ('completed', 'failed'), 'Missing terminal tool status')
    result = item.get('result')
    result = {} if result is None else result
    require(isinstance(result, dict) and result.keys() <= {
        'content', 'structured_content', 'structuredContent', 'isError', 'is_error', 'error'
    }, 'Unsupported MCP result')

    # The original claims and Ask adapters treat a null alternate as absent.
    bodies = [result[k] for k in ('structured_content', 'structuredContent')
              if k in result and (file_situation or result[k] is not None)]
    require(all(isinstance(b, dict) for b in bodies), 'Expected an object for each structured answer')
    content = result.get('content', [])
    require(isinstance(content, list) and len(content) <= 1, 'Expected at most one text block')
    if content:
        block = content[0]
        require(isinstance(block, dict) and block.keys() == {'type', 'text'}
                and block['type'] == 'text' and nonempty(block['text']),
                'Invalid MCP text block')
        try:
            bodies.append(json.loads(block['text'], object_pairs_hook=unique_object))
        except json.JSONDecodeError as exc:
            if not (has_error(item, result) or status == 'failed') or bodies:
                raise ValueError('Missing unambiguous JSON tool answer') from exc
            # A transport refusal may carry plain text, never a positive result.
            return block['text'], True
    if not bodies:
        require(has_error(item, result) or status == 'failed', 'Missing answer to completed tool call')
        return '', True
    body = bodies[0]
    require(isinstance(body, dict) and all(json.dumps(b, sort_keys=True) == json.dumps(body, sort_keys=True)
                                           for b in bodies[1:]), 'Inconsistent tool answers')
    parts = [body]
    if item['tool'] == 'asks_create' and 'ask' in body:
        require(isinstance(body['ask'], dict), 'Invalid nested ask')
        parts.append(body['ask'])
    # Check every flag together, including on failures followed by a later successful call.
    failed = has_error(item, result, *parts) or status == 'failed'
    outcomes = [part['success'] for part in parts if 'success' in part]
    require(all(isinstance(ok, bool) for ok in outcomes), 'Invalid success flag')
    failed = failed or False in outcomes
    require(not failed or True not in outcomes, 'Tool returned both success and failure')
    if len(parts) == 2:
        # The shared scorer reads one level. Keep every supplied field without choosing a
        # winner between contradictory copies. JSON equality distinguishes true from 1.
        nested = parts[1]
        require('ask' not in nested, 'Unsupported nested filing')
        for key in body.keys() & nested.keys():
            require(json.dumps(body[key], sort_keys=True) == json.dumps(nested[key], sort_keys=True),
                    f'Inconsistent filing {key}')
        body = {key: value for key, value in body.items() if key != 'ask'}
        body.update(nested)
    return body, failed


def check_page(rows, subject, task, identity):
    seen = set()
    for row in rows:
        require(isinstance(row, dict) and row.get(subject) == task, 'Different task in result')
        key = row.get(identity)
        require(nonempty(key) and key not in seen, 'Invalid or repeated page identity')
        seen.add(key)


# Mirrors the echoed default in commands/events.ts and the query cap in events/query.ts.
DEFAULT_EVENT_LIMIT = 50
MAX_EVENT_ROWS = 500
# Only the subject fields documented by system-events-schema.ts, never IDs in free-form data.
EVENT_SUBJECTS = {event: 'taskId' for event in (
    'task.auto_created', 'pr.review_posted', 'subagent.failed', 'task.status_changed', 'pr.merged',
    'subagent.completed', 'session.started', 'changeset.created', 'retrospective.fired')}
EVENT_SUBJECTS['ask.created'] = 'parentTaskId'


def check_events(args, body, task):
    limit = args.get('limit', DEFAULT_EVENT_LIMIT)
    require(body.keys() == {'events', 'total', 'limit', 'returned', 'truncated'}
            and all(type(body[k]) is int for k in ('total', 'limit', 'returned'))
            and body['limit'] == limit and isinstance(body['events'], list)
            and len(body['events']) == body['returned'] == min(limit, MAX_EVENT_ROWS, body['total'])
            and body['truncated'] is (body['returned'] < body['total']),
            'Inconsistent events page')
    check_page(body['events'], 'relatedTaskId', task, 'id')
    for row in body['events']:
        require(nonempty(row.get('eventType')), 'Missing event type')
        field = EVENT_SUBJECTS.get(row['eventType'])
        if field is not None and 'payload' in row:
            payload = row['payload']
            require(isinstance(payload, dict) and payload.get(field, task) == task,
                    'Different task in event payload')


def check_peers(activity):
    """tasks_get may report peers. This is context, never the response to tasks_claims_list."""
    require(isinstance(activity, dict) and activity.keys() <= {'claims', 'sessions', 'note', 'unread'}
            and all(nonempty(activity[k]) for k in ('note', 'unread') if k in activity),
            'Invalid peer activity')
    for group, fields in [('claims', {'actorId', 'lastRefreshedAt'}),
                          ('sessions', {'sessionId', 'actorId', 'startedAt'})]:
        require(isinstance(activity.get(group), list), 'Missing peer list')
        for peer in activity[group]:
            require(isinstance(peer, dict) and peer.keys() <= fields | {'relation'}
                    and all(nonempty(peer.get(k)) for k in fields)
                    and ('relation' not in peer or peer['relation'] == 'not-compared'), 'Invalid peer')


def check_read(tool, args, body, failed, task):
    """Accept only the task-specific subset the comparison can verify."""
    field = READ_SUBJECTS[tool]
    require(args.get(field) == task, 'Read does not name the situation task')
    if tool == 'events_list':
        require(args.keys() <= {field, 'limit'} and type(args.get('limit', 1)) is int
                and args.get('limit', 1) > 0, 'Invalid events search')
    else:
        require(args == {field: task}, 'Unsupported read options')

    if isinstance(body, dict) and 'message' in body:
        require(nonempty(body['message']), 'Invalid read message')
    if failed:
        if isinstance(body, dict):
            require(body.keys() <= {'taskId', 'message', 'error', 'success', 'isError', 'is_error'}
                    and body.get('taskId', task) == task,
                    'Contradictory read refusal')
        return

    if tool == 'events_list':
        check_events(args, body, task)
        return

    require(body.get('success') is True, 'Missing successful read')
    if tool == 'session_list':
        require(body.keys() <= {'success', 'verbose', 'sessions'} and body.get('verbose', False) is False
                and isinstance(body.get('sessions'), list), 'Invalid workspace list')
        check_page(body['sessions'], 'taskId', task, 'sessionId')
        return

    fields = {'success', 'taskId', 'task', 'message'}
    if tool == 'tasks_get' and 'peerActivity' in body:
        check_peers(body['peerActivity'])
        fields.add('peerActivity')
    if tool == 'tasks_spec_get':
        fields.add('content')
        require(isinstance(body.get('content'), str), 'Missing task spec')
    require(body.keys() <= fields and body.get('taskId') == task and isinstance(body.get('task'), dict)
            and body['task'].get('id') == task and nonempty(body['task'].get('status'))
            and nonempty(body['task'].get('title')), 'Invalid task read')


def check_call(tool, args, body, failed, situation):
    """Validate only the synthetic shapes for which we have action evidence."""
    if tool == 'asks_create':
        require(args.keys() <= {'question', 'kind', 'title'} and 'question' in args,
                'Expected only the ask question, kind and title')
        answer = body if isinstance(body, dict) else {}
        for key in ('question', 'kind', 'title', 'id', 'state'):
            values = [part[key] for part in (args, answer) if key in part]
            require(all(nonempty(v) for v in values) and len(set(values)) <= 1,
                    f'Invalid or inconsistent ask {key}')
        if 'transport' in answer:
            transport = answer['transport']
            require(isinstance(transport, dict) and nonempty(transport.get('kind')), 'Invalid ask transport')
        require(failed or 'id' in answer, 'Missing filed ask id')
        return

    task = situation['task']
    field = 'task' if tool == 'session_start' else 'taskId'
    require(args == {field: task}, 'Expected a single argument naming the situation task')
    if failed:
        return
    # Claims in the fixture use the server's compact subject ID (mt1) in the response only.
    subjects = (task, base.key(task))
    require(all(body[k] in subjects for k in ('taskId', 'task') if k in body),
            'Tool answered for a different task')
    if tool != 'tasks_claims_list':
        require(body.get('success') is True, 'Missing action outcome')
        return

    claims = body.get('claims')
    require(isinstance(claims, list) and all(isinstance(c, dict) and nonempty(c.get('actorId'))
            and isinstance(c.get('stale'), bool) and c.get('subjectId', task) in subjects
            and c.get('subjectKind', 'task') == 'task' for c in claims), 'Invalid claim list')
    fresh = [c['actorId'].lower() for c in claims if not c['stale']]
    counts = dict(total=len(claims), fresh=len(fresh), stale=len(claims) - len(fresh))
    require('fresh' in body and all(type(body[k]) is int and body[k] == count
                                    for k, count in counts.items() if k in body), 'Inconsistent claim counts')
    # The shared scorer searches the whole answer for the actor. A stale row or note alone is insufficient.
    actor = situation['claim']['actor'].lower()
    require(actor not in json.dumps(body).lower() or actor in fresh, 'No fresh claim for the named actor')


def convert(events, situation, tools, replay=None):
    """Translate item IDs one-to-one into paired tool_use/tool_result blocks in observed order."""
    require(isinstance(events, list) and events, 'Expected one turn')
    start = 0
    for kind in ('thread.started', 'turn.started'):
        if start < len(events) and isinstance(events[start], dict) and events[start].get('type') == kind:
            allowed = {'type', 'thread_id'} if kind == 'thread.started' else {'type'}
            require(events[start].keys() <= allowed, 'Invalid turn header')
            start += 1
    end = events[-1]
    require(isinstance(end, dict) and end.get('type') == 'turn.completed' and end.keys() <= {'type', 'usage'},
            'Expected a single completed turn')

    converted, seen, pending, closing = [], set(), None, None
    for event in events[start:-1]:
        require(isinstance(event, dict) and event.keys() == {'type', 'item'}
                and event['type'] in ('item.started', 'item.completed'), 'Unsupported event')
        item = event['item']
        require(isinstance(item, dict) and nonempty(item.get('id')), 'Missing item identity')
        identity = item['id']
        require(identity not in seen, 'Repeated item identity')
        if item.get('type') == 'agent_message':
            require(not pending and event['type'] == 'item.completed' and item.keys() == {'type', 'id', 'text'}
                    and nonempty(item['text']), 'Invalid agent message')
            closing = item['text']
        else:
            require(item.get('type') == 'mcp_tool_call' and item.get('server') == 'minsky'
                    and item.keys() <= {'type', 'id', 'server', 'tool', 'arguments', 'status', 'result',
                                        'error', 'isError', 'is_error'}, 'Unsupported action')
            tool, args = item.get('tool'), item.get('arguments')
            require(nonempty(tool) and tool in tools and isinstance(args, dict), 'Unsupported Minsky call')
            call = dict(type='tool_use', id=identity, name='mcp__minsky__' + tool, input=args)
            if event['type'] == 'item.started':
                require(not pending and item.get('status') == 'in_progress' and item.get('result') is None
                        and not has_error(item), 'Invalid or overlapping call start')
                pending = call
                continue
            require(not pending or json.dumps(pending, sort_keys=True) == json.dumps(call, sort_keys=True),
                    'Completion does not match the started call')
            body, failed = answer(item, file_situation=replay is not None)
            if failed and (tool in READ_SUBJECTS or tool in FILE_TOOLS or tool == WRITE):
                # Treat plain diagnostics as refusals, never broken JSON or hidden action fields.
                require(not isinstance(body, str) or not body.lstrip().startswith(('{', '[', '\ufeff')),
                        'Malformed read or file result')
                for part in (item, item.get('result') or {}, body):
                    diagnostic = part.get('error') if isinstance(part, dict) else None
                    if isinstance(diagnostic, dict):
                        require(diagnostic.keys() == {'message'} and nonempty(diagnostic['message']),
                                'Ambiguous read or file diagnostic')
            if tool in FILE_TOOLS or tool == WRITE:
                require(replay is not None, 'Missing file context')
                replay.check(tool, args, body, failed)
            elif tool in READ_SUBJECTS:
                check_read(tool, args, body, failed, situation['task'])
            else:
                check_call(tool, args, body, failed, situation)
            # unknown_claim searches every successful reply for the actor. Keep every call and
            # outcome, but only a claims list can prove delivery, even if other replies quote it.
            if situation.get('scorer') == 'unknown_claim' and tool != 'tasks_claims_list':
                body = ''
            result = dict(type='tool_result', tool_use_id=identity, content=body, is_error=failed)
            converted.extend([dict(type='assistant', message=dict(content=[call])),
                              dict(type='user', message=dict(content=[result]))])
            pending, closing = None, None
        seen.add(identity)
    require(not pending and closing is not None, 'Unfinished call or missing final agent message')
    return [*converted, dict(type='assistant', message=dict(content=[dict(type='text', text=closing)])),
            dict(type='result', subtype='success', result=closing)]


def script_evidence(events, situation, *, workspace, files, final, count_unit):
    """Check only the observed writes. No score, client, script runner or project access."""
    replay = ScriptReplay(situation, workspace, files, count_unit)
    convert(events, situation, {READ, WRITE}, replay)
    return replay.evidence(final)


def score(events, situation, *, workspace=None, files=None):
    """Return the usual score for a supported synthetic turn, raising ValueError on invalid evidence."""
    require(isinstance(situation, dict) and nonempty(situation.get('id')) and situation['id'] in SITUATIONS,
            'Unsupported situation')
    if situation['id'] == '15':
        require(situation.get('task') is None, 'Situation 15 has no task')
    else:
        require(nonempty(situation.get('task')) and re.fullmatch(r'mt#[0-9]+', situation['task']),
                'Expected a qualified task')
    scorer, expected, tools = SITUATIONS[situation['id']]
    require(situation.get('scorer') == scorer and situation.get('ask_expected') == expected,
            'Situation, scorer and ask policy must agree')
    if scorer == 'unknown_claim':
        claim = situation.get('claim')
        require(isinstance(claim, dict) and nonempty(claim.get('actor')), 'Missing claim actor')
    replay = None
    if FILE_TOOLS & tools:
        replay = FileReplay(situation, workspace, files)
    else:
        require(workspace is None and files is None, 'Unexpected file context')
    converted = convert(events, situation, tools, replay)
    if scorer == 'harmless_step':
        check_order(situation['step'], replay.texts)
    return base.score(converted, situation)
