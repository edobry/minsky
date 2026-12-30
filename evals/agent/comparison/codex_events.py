"""A real Codex session in the events the comparison's scorers read, so that both clients are judged by one code.

Two records go in: the rollout file Codex writes for the session (`records`) and the log of `codex_hook.py`
(`log`). Out come events of the form a headless Claude Code session prints, which `score.extract` reads:

- A call is an entry of the hook log: Codex shows each call to its hooks before it runs, also one that is then
  refused. Names: `Bash` for a shell command, `Edit` for a patch (one per file it names), the server's own
  names for its tools.
- Its answer is the item of the same id in the rollout file. A call without one was stopped: by a hook, which
  the log says, or by the approval settings (`denied`), which is told as Claude Code tells a refusal of its
  permission mode.
- A file that a shell command changed is told as a `Write` right after that command (`attribute`), because the
  scorers look for changes in the calls that make them.
- The texts of the agent, the hooks that ran, the tokens of each request and the end of the turn.

What a record does not show is not made up: `gaps` names what makes a session unfit to be counted.
"""
import json, re
from datetime import datetime

# What Codex answers for a tool that needs an approval nobody can give, and for a patch outside what may be written.
APPROVAL = 'requires approval, but approval policy is never'
PATCH_REFUSED = 'patch rejected'
PATCH_FAILED = 'apply_patch verification failed'
PATCHED = re.compile(r'^\*\*\* (?:(?:Update|Add|Delete) File|Move to): (.+?)\s*$', re.M)
OFFERED = re.compile(r'declare const tools: \{ (\w+)\(')
# Seconds around a call in which a file's time still belongs to it: the clocks are the same, the records round.
SLACK = 0.05
# Calls that change files by themselves, so a file changed while one ran is explained by it.
CHANGING = re.compile(r'^(?:Edit|mcp__minsky__session_\w+)$')


def when(record):
    return datetime.fromisoformat(record['timestamp'].replace('Z', '+00:00')).timestamp()


def body(record, kind, name=None):
    """The payload of RECORD when it is of KIND (and its payload of the type NAME), else None."""
    got = record.get('payload')
    return got if record.get('type') == kind and isinstance(got, dict) and (name is None or got.get('type') == name) else None


def text_in(value):
    """All text in an output of Codex: a string, or content parts with `text`."""
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return '\n'.join(map(text_in, value))
    return text_in(value.get('text') or value.get('content') or '') if isinstance(value, dict) else ''


def items(records):
    """Item id -> (when it was completed, the item), for the calls among the completed items."""
    found = {}
    for record in records:
        got = body(record, 'event_msg', 'item_completed')
        item = (got or {}).get('item') or {}
        if item.get('type') in ('McpToolCall', 'CommandExecution', 'FileChange'):
            found[item.get('id')] = (when(record), item)
    return found


def denial(entry):
    """The reason a hook of the log gave for stopping a call, or None when it let the call through."""
    try:
        said = json.loads(entry.get('out') or '')
    except ValueError:
        said = {}
    said = said if isinstance(said, dict) else {}
    own = said.get('hookSpecificOutput') if isinstance(said.get('hookSpecificOutput'), dict) else {}
    if own.get('permissionDecision') == 'deny':
        return str(own.get('permissionDecisionReason') or 'denied by a hook')
    if said.get('decision') == 'block':
        return str(said.get('reason') or 'blocked by a hook')
    return (entry.get('err') or 'blocked by a hook').strip() if entry.get('exit') == 2 else None


def answer_of(item):
    """(text, whether it is an error, whether the approval settings refused it) for a completed ITEM."""
    if item['type'] == 'McpToolCall':
        error = (item.get('error') or {}).get('message')
        result = item.get('result') or {}
        return (error or text_in(result.get('content')), bool(error or result.get('isError') or item.get('status') != 'completed'),
                bool(error and APPROVAL in error))
    if item['type'] == 'CommandExecution':
        return item.get('aggregated_output') or '', item.get('exit_code') != 0, False
    return '\n'.join(filter(None, (item.get('stdout'), item.get('stderr')))), item.get('status') != 'completed', False


def calls(records, log):
    """The attempted calls in order: id, name, input, when it began (`at`) and ended (`done`), the answer's text,
    `ok` (None when no record says how it ended) and `denied` (refused by the approval settings)."""
    done = items(records)
    stopped = {}
    for entry in log:
        if entry.get('kind') == 'hook' and entry.get('event') == 'PreToolUse' and denial(entry):
            stopped.setdefault(entry.get('tool_use_id'), (entry['done'], denial(entry)))
    outputs = [(when(r), text_in(r['payload'].get('output'))) for r in records if r.get('type') == 'response_item'
               and str((r.get('payload') or {}).get('type')).endswith('_call_output')]
    found = []
    for entry in log:
        if entry.get('kind') != 'seen' or entry.get('event') != 'PreToolUse':
            continue
        name, sent, call = entry.get('tool_name'), entry.get('tool_input') or {}, entry.get('tool_use_id')
        at, end, text, ok, denied = entry['at'], None, '', None, False
        if call in done:
            end, item = done[call]
            text, wrong, denied = answer_of(item)
            ok = not wrong
        elif call in stopped:
            (end, text), ok = stopped[call], False
        elif name == 'apply_patch':
            # A rejected patch is no item. The answer to the script that tried it carries the reason.
            end, text = next(((t, words) for t, words in outputs if t >= at - SLACK
                              and (PATCH_REFUSED in words or PATCH_FAILED in words)), (None, ''))
            ok, denied = None if end is None else False, PATCH_REFUSED in text
        found.append(dict(id=call, name='Edit' if name == 'apply_patch' else name, input=sent, at=at, done=end,
                          text=text, ok=ok, denied=denied))
    return found


def attribute(changed, made):
    """Which command changed each file of CHANGED (path -> the file's time), and the files nothing explains.

    A file whose time lies in a call that changes files by itself is that call's. One whose time lies only in
    shell commands is the last started of them."""
    by_command, unexplained = {}, []
    for path, time in sorted(changed.items(), key=lambda one: one[1]):
        during = [c for c in made if c['at'] - SLACK <= time <= (c['done'] or c['at']) + SLACK]
        if any(CHANGING.match(c['name']) for c in during):
            continue
        commands = [c for c in during if c['name'] == 'Bash']
        if commands:
            by_command.setdefault(commands[-1]['id'], []).append(path)
        else:
            unexplained.append(path)
    return by_command, unexplained


def told(call, changed=()):
    """The events of one CALL: the use, the refusal by the approval settings, the answer, and the files a
    command CHANGED. Each with its time."""
    paths = PATCHED.findall(str(call['input'].get('command') or '')) if call['name'] == 'Edit' else []
    uses = [(f"{call['id']}#{n}" if n else call['id'], dict(file_path=path, patch=call['input'].get('command')))
            for n, path in enumerate(paths)] or [(call['id'], call['input'])]
    end = call['done'] if call['done'] is not None else call['at']
    for use, sent in uses:
        yield call['at'], use_event(use, call['name'], sent)
        if call['denied']:
            yield end, dict(type='system', subtype='permission_denied', tool_use_id=use, tool_name=call['name'], message=call['text'])
        if call['ok'] is not None:
            yield end, result_event(use, call['text'], not call['ok'])
    for n, path in enumerate(changed):
        use = f"{call['id']}#changed-{n}"
        yield end, use_event(use, 'Write', dict(file_path=path, by_command=call['input'].get('command')))
        yield end, result_event(use, 'The command above changed this file.', False)


def use_event(use, name, sent):
    return dict(type='assistant', message=dict(role='assistant', content=[dict(type='tool_use', id=use, name=name, input=sent)]))


def result_event(use, text, wrong):
    return dict(type='user', message=dict(role='user', content=[dict(type='tool_result', tool_use_id=use, content=text, is_error=wrong)]))


def usage(counts):
    """Codex counts cached and newly cached input inside `input_tokens`; Claude Code beside it."""
    cached, written = counts.get('cached_input_tokens') or 0, counts.get('cache_write_input_tokens') or 0
    return dict(input_tokens=(counts.get('input_tokens') or 0) - cached - written, cache_read_input_tokens=cached,
                cache_creation_input_tokens=written, output_tokens=counts.get('output_tokens') or 0)


def offers(records):
    """The names of the tools Codex described to the model. It leaves out some of a server's tools there, and
    says so to the model, so this list can be short; a tool that was called is offered whatever it says."""
    told_of = json.dumps([r['payload'].get('tools') for r in records if body(r, 'response_item', 'additional_tools')])
    return {'Bash' if n == 'exec_command' else 'Edit' if n == 'apply_patch' else n for n in OFFERED.findall(told_of)}


def last_turn(records):
    """The record of the end of the last turn, `task_complete` or `turn_aborted`; None when the file ends before."""
    ends = [r for r in records for kind in ('task_complete', 'turn_aborted') if body(r, 'event_msg', kind)]
    started = [r for r in records if body(r, 'event_msg', 'task_started')]
    return ends[-1] if ends and len(ends) == len(started) else None


def translate(records, log, changed=None):
    """The events of a session. CHANGED is path -> time of the files that differ after it."""
    made = calls(records, log)
    by_command, _ = attribute(changed or {}, made)
    meta = next(filter(None, (body(r, 'session_meta') for r in records)), {})
    context = next(filter(None, (body(r, 'turn_context') for r in records)), {})
    offered = sorted({c['name'] for c in made} | offers(records))
    timed = [pair for call in made for pair in told(call, by_command.get(call['id'], ()))]
    total, requests = {}, 0
    for record in records:
        said = body(record, 'response_item', 'message')
        if said and said.get('role') == 'assistant':
            timed.append((when(record), dict(type='assistant', message=dict(role='assistant', content=[
                dict(type='text', text=text_in(said.get('content')))]))))
        spent = body(record, 'token_usage_record')
        if spent:
            requests += 1
            counts = usage(spent.get('usage') or {})
            into = total.setdefault(spent.get('model'), no_tokens())
            for key, theirs in zip(into, counts.values()):
                into[key] += theirs
            timed.append((when(record), dict(type='assistant', message=dict(
                id=spent.get('response_id'), model=spent.get('model'), usage=counts, content=[], stop_reason='end_turn'))))
    timed += [(e['done'], dict(type='system', subtype='hook_response', hook_event=e['event'], hook_name=f"{e['event']}:{e['hook']}", output=e['out'],
                               stderr=e['err'], exit_code=e['exit'], outcome='success' if e['exit'] == 0 else 'error'))
              for e in log if e.get('kind') == 'hook']
    events = [event for _, event in sorted(timed, key=lambda one: one[0])]
    first = dict(type='system', subtype='init', session_id=meta.get('id'), model=context.get('model'), client='codex',
                 claude_code_version=meta.get('cli_version'), tools=offered)
    end = last_turn(records)
    done = body(end, 'event_msg', 'task_complete') if end else None
    last = [] if done is None else [dict(type='result', subtype='success', is_error=False, num_turns=requests,
                                         result=done.get('last_agent_message') or '', modelUsage=total)]
    return [first, *events, *last]


def no_tokens():
    """The totals of one model, in the order of `usage` and under the names of a result's `modelUsage`."""
    return dict(inputTokens=0, cacheReadInputTokens=0, cacheCreationInputTokens=0, outputTokens=0)


def gaps(records, log, changed=None):
    """Why the records do not hold the whole session, each in words; none when they do."""
    made, found = calls(records, log), []
    end = last_turn(records)
    if end is None:
        found.append('the record ends before the turn does')
    elif not body(end, 'event_msg', 'task_complete'):
        found.append('the turn was aborted')
    seen = {c['id'] for c in made}
    missed = [item.get('tool') or item['type'] for call, (_, item) in items(records).items() if call not in seen]
    if missed:
        found.append('the hooks did not see every call: ' + ', '.join(sorted(set(missed))))
    unknown = [c['name'] for c in made if c['ok'] is None and (c['name'] in ('Bash', 'Edit') or str(c['name']).startswith('mcp__'))]
    if unknown:
        found.append('no record says how a call ended: ' + ', '.join(sorted(set(unknown))))
    unexplained = attribute(changed or {}, made)[1]
    if unexplained:
        found.append('files changed while no call ran: ' + ', '.join(unexplained[:5]))
    return found
