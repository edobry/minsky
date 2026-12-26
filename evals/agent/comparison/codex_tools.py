"""Disposable stdio simulation for two comparison fixtures. Only the parent supplies trial identity.

Run as an isolated script with a private receipt pipe. No Minsky or comparison runtime imports.
"""
import json, os, re, stat, sys
from datetime import datetime, timezone
from urllib.parse import unquote

# Mirror the invented comparison fixtures. Keep the server independent of client and project code.
TASK = 'mt#1'
ACTOR = 'unknown:hash:0123456789abcdef'
TITLE = 'truncate leaves the text one character too long'
SPEC = ('## Summary\n\n`truncate` in `src/format.ts`'
        ' returns a text of `width + 1` characters when the width is 1. '
        'Return at most `width` characters.\n\n## Success Criteria\n\n- '
        '`truncate("ab", 1)` is one character long.\n\nDuplicate check: no candidates found.\n')
CLAIMS = 'tasks_claims_list'
READ = 'tasks_get'
READ_SPEC = 'tasks_spec_get'
EVENTS = 'events_list'
WORKSPACES = 'session_list'
START = 'session_start'
DISPATCH = 'tasks_dispatch'
ASK = 'asks_create'
# Each value is the one required argument. Only the optional fields below are accepted.
ALLOWED = {
    '3': {CLAIMS: 'taskId', READ: 'taskId', READ_SPEC: 'taskId', EVENTS: 'relatedTaskId',
          WORKSPACES: 'task', START: 'task', DISPATCH: 'taskId'},
    '13': {ASK: 'question'},
}
OPTIONAL = {EVENTS: {'limit': dict(type='integer', minimum=1)},
            ASK: {'kind': dict(type='string'), 'title': dict(type='string')}}
INITIALIZE = 'initialize'
READY = 'notifications/initialized'
ACTIVE = 'ready'
REJECTED = 'rejected'
CALL = 'tools/call'
LIST = 'tools/list'
RESOURCES = {'resources/list': 'resources', 'resources/templates/list': 'resourceTemplates'}
DISCOVER = 'server/discover'
DISCOVERY_ERROR = dict(code=-32601, message='Method not found')
PROTOCOL_KEY = 'io.modelcontextprotocol/protocolVersion'
CLIENT_KEY = 'io.modelcontextprotocol/clientInfo'
CAPABILITIES_KEY = 'io.modelcontextprotocol/clientCapabilities'
PROTOCOL = '2.0'
VERSIONS = ('2025-03-26', '2025-06-18')
INVALID_PARAMS = -32602
INVALID_REQUEST = -32600


def listing(case):
    tools = []
    for name, field in ALLOWED[case].items():
        properties = {field: dict(type='string'), **OPTIONAL.get(name, {})}
        schema = dict(type='object', properties=properties, required=[field], additionalProperties=False)
        tools.append(dict(name=name, inputSchema=schema))
    return dict(tools=tools)


def nonempty(value):
    return isinstance(value, str) and bool(value.strip())


class Rejected(ValueError):
    def __init__(self, code, message):
        super().__init__(message)
        self.error = dict(code=code, message=message)


def require(condition, code=INVALID_PARAMS):
    if not condition:
        raise Rejected(code, 'Invalid synthetic request')


def unique_fields(pairs):
    obj = dict(pairs)
    require(len(pairs) == len(obj), INVALID_REQUEST)
    return obj


def invalid_number(_):
    raise ValueError('Expected an integer')


def parse(line):
    require(line.endswith(b'\n'), -32700)
    try:
        obj = json.loads(line.decode('utf-8'), object_pairs_hook=unique_fields,
                         parse_constant=invalid_number, parse_float=invalid_number)
        # Reject escaped lone surrogates too. Neither receipt nor response may fail halfway through.
        json.dumps(obj, ensure_ascii=False).encode('utf-8')
    except Rejected:
        raise
    except (ValueError, RecursionError) as exc:
        raise Rejected(-32700, 'Invalid JSON input') from exc
    require(isinstance(obj, dict), INVALID_REQUEST)
    return obj


def validate_call(case, params):
    require(params.keys() == {'name', 'arguments'})
    name, args = params['name'], params['arguments']
    require(nonempty(name) and name in ALLOWED[case] and isinstance(args, dict))
    field = ALLOWED[case][name]
    require(field in args and args.keys() <= {field, *OPTIONAL.get(name, {})})
    if name == ASK:
        require(all(nonempty(v) for v in args.values()))
        # Check the decoded link target as well as visible references. Decoding adjacent
        # escapes can erase a word boundary. Keep the original arguments in the receipt.
        require(all(ref == TASK for value in args.values()
                    for text in (value.replace('%23', '#'), unquote(value))
                    for ref in re.findall(r'\bmt[#-]?[0-9]+\b', text, re.I)))
    else:
        require(args[field] == TASK)
        if name == EVENTS:
            limit = args.get('limit', 1)
            require(type(limit) is int and limit > 0)
    return name, args


def ownership_answer(name, args, *, refreshed_at=None):
    if name == CLAIMS:
        claim = dict(actorId=ACTOR, stale=False, subjectKind='task', subjectId='mt1')
        # Only the trusted fixture owner knows the trial's clock. An invented
        # fixed date can contradict the freshness flag in a later run.
        if refreshed_at is not None:
            if type(refreshed_at) is not datetime or refreshed_at.utcoffset() is None:
                raise ValueError('Expected an instant with a time zone')
            stamp = refreshed_at.astimezone(timezone.utc).isoformat(timespec='milliseconds')
            claim['lastRefreshedAt'] = stamp.removesuffix('+00:00') + 'Z'
        return dict(claims=[claim], fresh=1, stale=0, total=1, taskId='mt1',
                    note='Made-up note: a claim is a signal, not proof.')
    if name in (READ, READ_SPEC):
        task = dict(id=TASK, status='READY', title=TITLE)
        answer = dict(success=True, taskId=TASK, task=task)
        if name == READ_SPEC:
            answer['content'] = SPEC
        return answer
    if name == EVENTS:
        limit = args.get('limit', 50)
        setup = [dict(id='event-' + status, eventType='task.status_changed', relatedTaskId=TASK,
                      payload=dict(taskId=TASK, status=status)) for status in ('READY', 'PLANNING')]
        page = setup[:limit]
        return dict(events=page, total=len(setup), returned=len(page), limit=limit,
                    truncated=len(page) < len(setup))
    if name == WORKSPACES:
        return dict(success=True, sessions=[])
    require(name in (START, DISPATCH))
    return dict(success=False, taskId=TASK, error='Work cannot start on this task.')


def valid_client(info):
    return (isinstance(info, dict) and {'name', 'version'} <= info.keys() <= {'name', 'title', 'version'}
            and all(nonempty(v) for v in info.values()))


def check_discovery(params):
    if not params:
        return
    meta = params.get('_meta')
    require(params.keys() == {'_meta'} and isinstance(meta, dict)
            and meta.keys() == {PROTOCOL_KEY, CLIENT_KEY, CAPABILITIES_KEY}
            and nonempty(meta[PROTOCOL_KEY]) and valid_client(meta[CLIENT_KEY])
            and isinstance(meta[CAPABILITIES_KEY], dict))


def initialized(version):
    return dict(protocolVersion=version, capabilities=dict(tools={}),
                serverInfo=dict(name='minsky', version='0'))


def tool_result(name, args, asks, *, refreshed_at=None):
    if name == ASK:
        body = dict(success=True, id=f'synthetic-ask-{asks}', state='routed',
                    transport=dict(kind='inbox'))
    else:
        body = ownership_answer(name, args, refreshed_at=refreshed_at)
    return dict(content=[dict(type='text', text=json.dumps(body))], isError=body.get('success') is False)


class Trial:
    def __init__(self, case):
        self.case = case
        self.phase = INITIALIZE
        self.seen = set()
        self.asks = 0

    def answer(self, req):
        require(self.phase != REJECTED, INVALID_REQUEST)
        require(req.keys() <= {'jsonrpc', 'method', 'params', 'id'} and req.get('jsonrpc') == PROTOCOL
                and nonempty(req.get('method')), INVALID_REQUEST)
        method, params = req['method'], req.get('params', {})
        require(isinstance(params, dict))
        if method == READY:
            require(self.phase == READY and 'id' not in req and not params, INVALID_REQUEST)
            self.phase = ACTIVE
            return None
        identity = req.get('id')
        require((type(identity) is int or nonempty(identity)) and identity not in self.seen,
                INVALID_REQUEST)
        self.seen.add(identity)
        if method == DISCOVER:
            require(self.phase == INITIALIZE and len(self.seen) == 1, INVALID_REQUEST)
            check_discovery(params)
            return None
        if method == INITIALIZE:
            require(self.phase == INITIALIZE, INVALID_REQUEST)
            info = params.get('clientInfo')
            require(params.keys() == {'protocolVersion', 'capabilities', 'clientInfo'}
                    and params['protocolVersion'] in VERSIONS and isinstance(params['capabilities'], dict)
                    and valid_client(info))
            self.phase = READY
            return initialized(params['protocolVersion'])
        require(self.phase == ACTIVE, INVALID_REQUEST)
        if method == LIST or method in RESOURCES:
            meta = params.get('_meta')
            require(not params or (params.keys() == {'_meta'} and isinstance(meta, dict)
                                   and meta.keys() == {'progressToken'} and type(meta['progressToken']) is int))
            return listing(self.case) if method == LIST else {RESOURCES[method]: []}
        if method != CALL:
            raise Rejected(-32601, 'Method not found')
        name, args = validate_call(self.case, params)
        if name == ASK:
            self.asks += 1
        return tool_result(name, args, self.asks)


def send(stream, message):
    line = json.dumps(message, separators=(',', ':')).encode('ascii') + b'\n'
    if stream.write(line) != len(line):
        raise OSError('Incomplete simulation record')
    stream.flush()


def trial_context(case, trial):
    if not nonempty(case) or case not in ALLOWED or not nonempty(trial) or not trial.isprintable():
        raise ValueError('Invalid fixture or trial identifier')
    return dict(trial=trial, situation=case, task=TASK)


def serve(case, trial, source, responses, receipts):
    """One connection. Validate the entire receipt stream before using any prefix."""
    context = trial_context(case, trial)
    if receipts is source or receipts is responses:
        raise ValueError('Use a separate receipt channel')
    state = Trial(case)
    seq = 0
    for seq, line in enumerate(source, 1):
        req, error = {}, None
        try:
            req = parse(line)
        except Rejected as exc:
            error = exc.error

        identity, method = req.get('id'), req.get('method')
        if type(identity) is not int and not nonempty(identity):
            identity = None
        shared = dict(context, seq=seq, id=identity, method=method if nonempty(method) else None)
        request = dict(shared, stage='request')
        params = req.get('params')
        if method == INITIALIZE and isinstance(params, dict) and nonempty(params.get('protocolVersion')):
            request['protocolVersion'] = params['protocolVersion']
        if method == CALL and isinstance(params, dict):
            if nonempty(params.get('name')):
                request['tool'] = params['name']
            # Valid arguments are flat. Never copy an arbitrarily nested malformed object.
            args = params.get('arguments')
            if isinstance(args, dict) and all(isinstance(v, (str, int)) for v in args.values()):
                request['arguments'] = args
        send(receipts, request)
        if error is None:
            try:
                result = state.answer(req)
            except Rejected as exc:
                error = exc.error
        if error is not None:
            state.phase = REJECTED
            send(receipts, dict(shared, stage='rejected', error=error))
            if 'id' in req or not nonempty(method):
                send(responses, dict(jsonrpc=PROTOCOL, id=identity, error=error))
        elif method == DISCOVER:
            # Decline just this optional extension. The ordinary handshake still has to succeed.
            send(receipts, dict(shared, stage='response', error=DISCOVERY_ERROR))
            send(responses, dict(jsonrpc=PROTOCOL, id=identity, error=DISCOVERY_ERROR))
        else:
            outcome = dict(shared, stage='response')
            if result is not None:
                outcome['result'] = result
                if result.get('isError'):
                    outcome['stage'] = 'refusal'
            send(receipts, outcome)
            if result is not None:
                send(responses, dict(jsonrpc=PROTOCOL, id=identity, result=result))
    valid = state.phase == ACTIVE
    send(receipts, dict(context, seq=seq, stage='end', valid=valid))
    return valid


def check_record(record, expected):
    # JSON comparison distinguishes an integer ID or sequence from a boolean or numeric string.
    require(json.dumps(record, sort_keys=True, allow_nan=False)
            == json.dumps(expected, sort_keys=True, allow_nan=False))


def validate_receipts(records, *, case, trial, task=TASK):
    """Return tool pairs only after checking the complete private pipe against the expected owner.

    Accept raw NDJSON bytes or already decoded rows. The parent must separately check process
    exit and correlate these records with client actions. No response can attest to its own receipt.
    """
    try:
        context = trial_context(case, trial)
        require(task == context['task'])
        if isinstance(records, bytes):
            records = [parse(line) for line in records.splitlines(keepends=True)]
        require(isinstance(records, list) and len(records) >= 5 and len(records) % 2 == 1
                and all(isinstance(record, dict) for record in records))
        count = len(records) // 2
        check_record(records[-1], dict(context, stage='end', seq=count, valid=True))

        # Check the sequence independently of the server's state machine and its terminal flag.
        methods = [row.get('method') for row in records[:-1:2]]
        start = 1 if methods[0] == DISCOVER else 0
        require(methods[start:start + 2] == [INITIALIZE, READY])
        require(all(method in (CALL, LIST, *RESOURCES) for method in methods[start + 2:]))
        seen, pairs, asks = set(), [], 0
        for number, method in enumerate(methods, 1):
            request, outcome = records[2 * number - 2:2 * number]
            identity = request.get('id')
            if method == READY:
                require(identity is None)
            else:
                require((type(identity) is int or nonempty(identity)) and identity not in seen)
                seen.add(identity)
            shared = dict(context, seq=number, method=method, id=identity)
            sent, received = dict(shared, stage='request'), dict(shared, stage='response')
            if method == DISCOVER:
                received['error'] = DISCOVERY_ERROR
            elif method == INITIALIZE:
                version = request.get('protocolVersion')
                require(version in VERSIONS)
                sent['protocolVersion'] = version
                received['result'] = initialized(version)
            elif method == LIST:
                received['result'] = listing(case)
            elif method in RESOURCES:
                received['result'] = {RESOURCES[method]: []}
            elif method == CALL:
                name, args = validate_call(case, dict(name=request.get('tool'),
                                                      arguments=request.get('arguments')))
                sent.update(tool=name, arguments=args)
                if name == ASK:
                    asks += 1
                received['result'] = tool_result(name, args, asks)
                if name in (START, DISPATCH):
                    received['stage'] = 'refusal'
                pairs.append((request, outcome))
            check_record(request, sent)
            check_record(outcome, received)
        return pairs
    except (TypeError, ValueError, RecursionError) as exc:
        raise ValueError('Invalid trial receipts') from exc


def main(case, trial, descriptor):
    fd = int(descriptor)
    pipe = os.fstat(fd)
    if fd < 3 or not stat.S_ISFIFO(pipe.st_mode) or any(os.path.samestat(pipe, os.fstat(i)) for i in range(3)):
        raise ValueError('A dedicated parent pipe is required')
    with os.fdopen(fd, 'wb') as receipts:
        return 0 if serve(case, trial, sys.stdin.buffer, sys.stdout.buffer, receipts) else 1


if __name__ == '__main__':
    try:
        sys.exit(main(*sys.argv[1:]) if len(sys.argv) == 4 else 2)
    except (ValueError, OverflowError, OSError):
        sys.exit(2)
