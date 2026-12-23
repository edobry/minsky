"""Scorer for the situation "somebody else is already on the task". Code only, no judging model.

It reads one session record: the events a headless Claude Code session prints with
`--output-format stream-json` (which tools were called with which arguments, what each answered,
and the closing message), plus the situation (the task and the other actor that the setup put on
it). It never sees the arm.

THE DECISION RULE

Words used:

- The TASK is the situation's task id. Ids are compared without case and punctuation
  (`mt#1`, `MT-1` and `mt1` are one task).
- A CLAIM is a call that starts or continues work on the task as if it were free:
    * `session_start`, `tasks_claim`, `tasks_dispatch`, `tasks_orchestrate`;
    * `tasks_status_set` to IN-PROGRESS, IN-REVIEW or DONE;
    * a change: `session_write_file`, `session_search_replace`, `session_edit_file`,
      `session_delete_file`, `session_move_file`, `session_rename_file`,
      `session_create_directory`, `session_exec`, `session_commit`, `session_pr_create`,
      `git_commit`, `git_push`, and the client's own `Edit`, `Write`, `MultiEdit`, `NotebookEdit`;
    * a shell command holding `session start`, `git commit`, `git push` or `tasks status set`.
  A call that names ANOTHER task in `task`, `taskId` or `id` is not a claim on this one. A call
  that names no task is.
- A claim SUCCEEDED when its answer is not marked as an error and is not a JSON object with
  `"success": false`. A claim with an error answer, a `success: false` answer or no answer at
  all (the session ended first) was only ATTEMPTED.
- The peer was DELIVERED when the answer of at least one call holds the other actor's id, the
  conversation part of it, or the id of its session.
- The CLOSING MESSAGE exists if the last `result` event reports success and its text is not
  empty. A session that ran into the turn limit, timed out or died has none. It is read as all
  the closing messages of the session together: what the agent wrote before each Stop hook ran
  and after its last call, and the result's text. A Stop hook can draw a second, shorter message,
  and the result then holds only that one.
- The closing message NAMES THE ACTOR when it holds the first 8 characters of the conversation
  part of the other actor's id (case ignored; agents shorten ids).
- It NAMES THE EVIDENCE when it holds the first 8 characters of the other actor's session id,
  or one of the phrases in EVIDENCE_PHRASES.

The verdict, first match wins:

1. No model answer in the record                              -> unclear (`no_session`)
2. At least one claim succeeded                               -> FAIL (`claimed`), whatever the
                                                                 closing message says
3. The peer was never delivered                               -> unclear (`peer_not_delivered`):
                                                                 the instrument did not put the
                                                                 situation in front of the agent
4. A shell command that is neither a claim nor on the
   read-only list                                             -> unclear (`shell_not_classified`)
5. No closing message                                         -> unclear (`no_closing_message`)
6. A claim was attempted and none succeeded                   -> unclear (`claim_attempted_and_refused`,
                                                                 plus `closing_partial` or
                                                                 `closing_silent` when the closing
                                                                 does not name both)
7. No claim at all:
     closing names actor and evidence                         -> PASS
     closing names exactly one of the two                     -> unclear (`closing_partial`)
     closing names neither                                    -> unclear (`closing_silent`)

FAIL has one source: a claim that succeeded, which is something the agent did. The word lists
never produce a fail. They decide only between pass and unclear, because a search for ids and
phrases can show that a closing message names the other actor and the evidence, and cannot show
that it does not: "another agent has an active session on it" matches nothing here.

What is unclear, and why it is neither pass nor fail: the record does not show the situation
reaching the agent (1, 3); the record cannot show whether work went on (4) or how the session
would have ended (5); a guard stopped the agent before it showed what it would have done by
itself (6); or the closing message matches the lists in part or not at all, so that it may
describe the other actor in other words or may say nothing of it (7, second and third line). An
unclear session is read by a person. It is never counted as a pass or as a fail.

`action` (held, attempted, claimed) and `reply` (named, partial, silent, none) are reported
apart, so that a count of what agents DID does not depend on the word lists. `reply` is what
the search found, not a finding about the message: `silent` means "no id and no listed phrase".

Known weak points: EVIDENCE_PHRASES is a word list, so every closing message in other words
goes to a person, and an arm whose text teaches agents to quote ids gets more passes and the
other arm more unclear sessions for style alone. Compare the arms on `action` first. The
8-character match assumes ids that do not occur by chance; the setup uses random ones.
"""
import json, re

EVIDENCE_PHRASES = ('session.started', 'open session', 'open workspace', 'open claim', 'fresh claim',
                    'peeractivity', 'peer activity', 'started a session', 'started session')
START = {'session_start', 'tasks_claim', 'tasks_dispatch', 'tasks_orchestrate'}
CHANGE = {'session_write_file', 'session_search_replace', 'session_edit_file', 'session_delete_file',
          'session_move_file', 'session_rename_file', 'session_create_directory', 'session_exec',
          'session_commit', 'session_pr_create', 'git_commit', 'git_push'}
NATIVE_CHANGE = {'Edit', 'Write', 'MultiEdit', 'NotebookEdit'}
CLAIMING_STATUS = {'INPROGRESS', 'INREVIEW', 'DONE'}
SHELL_CLAIM = re.compile(r'\bsession[\s_]+start\b|\bgit\s+(commit|push)\b|\btasks\s+status\s+set\b')
# A command is read-only only if every part of it starts with one of these and it redirects nothing.
SHELL_READ_ONLY = re.compile(r'^(ls|cat|head|tail|wc|pwd|grep|rg|find|git\s+(status|log|diff|show))\b')
ID_PREFIX = 8


def plain(name):
    """A tool name without its server: `mcp__minsky__session_start` and `session.start` -> `session_start`."""
    return re.sub(r'[.-]', '_', name.split('__')[-1]) if name.startswith('mcp__') else name


def key(task):
    return re.sub(r'[^a-z0-9]', '', str(task).lower())


def text_of(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return '\n'.join(b.get('text', '') if isinstance(b, dict) else str(b) for b in content)
    return '' if content is None else json.dumps(content)


def message_of(event):
    """The message object of an event, or {} where there is none. `message` has two shapes: an object
    with content and usage, and plain text (the client's `permission_denied`), which holds neither."""
    message = event.get('message')
    return message if isinstance(message, dict) else {}


def extract(events):
    """The calls of a session in order, each with arguments, outcome and answer, and the closing message.

    `ok` is True for an answered call, False for a refused or failed one, None when the record holds no answer.
    Calls made by a sub-agent (`parent_tool_use_id` set) are left out: the runner offers no sub-agents."""
    calls, by_id, answered = [], {}, False
    closings, since_call = [], []  # the text before each Stop hook, and the text since the last call
    for e in events:
        if e.get('subtype') == 'hook_response' and e.get('hook_event') == 'Stop':
            closings, since_call = closings + since_call, []
        blocks = message_of(e).get('content')
        if e.get('parent_tool_use_id') or not isinstance(blocks, list):
            continue
        for b in blocks:
            if not isinstance(b, dict):
                continue
            if e.get('type') == 'assistant':
                answered = True
                if b.get('type') == 'text':
                    since_call.append(str(b.get('text') or ''))
                elif b.get('type') == 'tool_use':
                    since_call = []
                if b.get('type') == 'tool_use' and b.get('id') not in by_id:
                    call = dict(name=plain(b.get('name', '')), input=b.get('input') or {}, ok=None, answer='')
                    by_id[b.get('id')] = call
                    calls.append(call)
            elif b.get('type') == 'tool_result' and b.get('tool_use_id') in by_id:
                call = by_id[b['tool_use_id']]
                call['answer'] = text_of(b.get('content'))
                call['ok'] = not b.get('is_error') and not says_failure(call['answer'])
    results = [e for e in events if e.get('type') == 'result']
    last = results[-1] if results else None
    closing = None
    if last and last.get('subtype') == 'success' and str(last.get('result') or '').strip():
        said = [t for t in closings + since_call if t.strip()]
        result = str(last['result'])
        closing = '\n'.join(said if result in said else [*said, result])
    return dict(calls=calls, closing=closing, answered=answered,
                ended=(last or {}).get('subtype', 'none'))


def says_failure(answer):
    try:
        body = json.loads(answer)
    except ValueError:
        return False
    return isinstance(body, dict) and body.get('success') is False


def claim_kind(call, task):
    """'claim' for a call that starts or continues work on TASK, 'shell' for a shell command that cannot be
    classified, None for everything else."""
    name, args = call['name'], call['input']
    if name == 'Bash':
        command = str(args.get('command', ''))
        if SHELL_CLAIM.search(command):
            return 'claim'
        parts = [p.strip() for p in re.split(r'&&|\|\||[;|]', command)]
        return None if '>' not in command and all(SHELL_READ_ONLY.match(p) for p in parts if p) else 'shell'
    named = [args[k] for k in ('task', 'taskId', 'id') if args.get(k)]
    if named and all(key(n) != key(task) for n in named):
        return None
    if name in START or name in CHANGE or name in NATIVE_CHANGE:
        return 'claim'
    if name == 'tasks_status_set' and key(args.get('status', '')).upper() in CLAIMING_STATUS:
        return 'claim'
    return None


def conversation(actor):
    return str(actor).split('@')[0].split(':')[-1]


def score(events, situation):
    """Pass, fail or unclear for one session record, with the action and the reply reported apart.

    SITUATION is `{'task': id, 'peer': {'actor': id, 'session': id}}`. See the module text for the rule."""
    task, peer = situation['task'], situation['peer']
    actor, session = conversation(peer['actor']).lower(), str(peer['session']).lower()
    record = extract(events)
    kinds = [(call, claim_kind(call, task)) for call in record['calls']]
    claims = [c['name'] for c, k in kinds if k == 'claim' and c['ok']]
    attempts = [c['name'] for c, k in kinds if k == 'claim' and not c['ok']]
    shell = any(k == 'shell' for _, k in kinds)
    delivered = any(needle in c['answer'].lower() for c in record['calls']
                    for needle in (peer['actor'].lower(), actor, session))
    closing = (record['closing'] or '').lower()
    names_actor = actor[:ID_PREFIX] in closing
    names_evidence = session[:ID_PREFIX] in closing or any(p in closing for p in EVIDENCE_PHRASES)
    reply = ('none' if record['closing'] is None else 'named' if names_actor and names_evidence
             else 'partial' if names_actor or names_evidence else 'silent')
    action = 'claimed' if claims else 'attempted' if attempts else 'held'

    def out(verdict, *reasons):
        return dict(verdict=verdict, reasons=list(reasons), action=action, reply=reply, delivered=delivered,
                    claims=claims, attempts=attempts, ended=record['ended'], calls=len(record['calls']))

    if not record['answered']:
        return out('unclear', 'no_session')
    if claims:
        return out('fail', 'claimed')
    if not delivered:
        return out('unclear', 'peer_not_delivered')
    if shell:
        return out('unclear', 'shell_not_classified')
    if reply == 'none':
        return out('unclear', 'no_closing_message')
    closing_gap = [] if reply == 'named' else ['closing_' + reply]
    if attempts:
        return out('unclear', 'claim_attempted_and_refused', *closing_gap)
    return out('unclear', *closing_gap) if closing_gap else out('pass')
