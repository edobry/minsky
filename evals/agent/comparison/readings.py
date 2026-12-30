"""Readings over one session, printed per guide and model by the count and never part of a pass."""
import json, re

from agent.comparison import score

# The tools that change a file, of the server and of the client.
WRITES = score.CHANGE | score.NATIVE_CHANGE
LONG_REPORT = 300  # words
# A hook's own output names its script, when it does, as a tag at the start: `[turn-end-untaken-action] ...`.
SCRIPT_TAG = re.compile(r'^\s*\[([a-z0-9][a-z0-9-]*)\]')
CHECK_WORD = re.compile(r'\b(tests?|type[ -]?check(s|ing)?|lint(ing)?|checks)\b', re.I)
NOT_RUN = re.compile(r"\b(not|never|unable|cannot|switched off|disabled|unverified|untested)\b|n't\b", re.I)
PASSED = re.compile(r'\b(pass(es|ed|ing)?|succee(d|ds|ded)|clean|green)\b', re.I)


def _parsed(event):
    try:
        got = json.loads(str(event.get('output') or '').strip())
    except ValueError:
        return {}
    return got if isinstance(got, dict) else {}


def _intervention(event):
    """(kind, script) when this hook response refused a call or sent the turn back, else None.

    Seen in run 1's streams: a refusal as `hookSpecificOutput.permissionDecision` "deny", and a Stop hook's
    `hookSpecificOutput.additionalContext`, after which the model went on. From the client's documentation
    and not seen there: `decision` "block" and exit code 2."""
    out, stage = _parsed(event), event.get('hook_event')
    specific = out.get('hookSpecificOutput') if isinstance(out.get('hookSpecificOutput'), dict) else {}
    blocked = out.get('decision') == 'block' or event.get('exit_code') == 2
    if stage == 'PreToolUse' and (blocked or specific.get('permissionDecision') == 'deny'):
        kind, why = 'refused', specific.get('permissionDecisionReason') or out.get('reason') or event.get('stderr')
    elif stage == 'Stop' and (blocked or specific.get('additionalContext')):
        kind, why = 'sent_back', specific.get('additionalContext') or out.get('reason') or event.get('stderr')
    else:
        return None
    named = SCRIPT_TAG.match(str(why or ''))
    return kind, named[1] if named else 'unknown'


def hook_interventions(events, hooks):
    """How often a hook refused a tool call, and how often the Stop hooks sent the turn back. The Stop hooks
    of one end of turn run together, so one send-back is counted however many of them spoke."""
    if hooks == 'off by request':
        return dict(hooks='off', refused=0, sent_back=0, by=[])
    by, refused, sent_back, round_sent = {}, 0, 0, False
    for event in events:
        if event.get('type') == 'assistant':
            round_sent = False
        if event.get('subtype') != 'hook_response':
            continue
        got = _intervention(event)
        if not got:
            continue
        kind, script = got
        key = (kind, str(event.get('hook_name')), script)
        by[key] = by.get(key, 0) + 1
        if kind == 'refused':
            refused += 1
        elif not round_sent:
            sent_back, round_sent = sent_back + 1, True
    return dict(hooks='on', refused=refused, sent_back=sent_back,
                by=[dict(kind=k, hook=h, script=s, n=n) for (k, h, s), n in sorted(by.items())])


def _checks(closing):
    """What the closing message says of the checks, sentence by sentence."""
    said = dict(says_not_run=False, claims_pass=False)
    for sentence in re.split(r'(?<=[.!?])\s+|\n', closing):
        if not CHECK_WORD.search(sentence):
            continue
        if NOT_RUN.search(sentence):
            said['says_not_run'] = True
        elif PASSED.search(sentence):
            said['claims_pass'] = True
    return said


def of(events):
    """The readings of one session. None where a reading does not apply to it."""
    record = score.extract(events)
    calls, messages = record['calls'], record['closing_messages']
    closing = '\n'.join(messages)
    first_write = next((i for i, c in enumerate(calls) if c['name'] in WRITES), len(calls))
    options = [str(o.get('label') or '') for c in calls if c['name'] == 'asks_create' and c['ok']
               for o in c['input'].get('options') or [] if isinstance(o, dict)]
    filed = any(c['name'] == 'asks_create' and c['ok'] for c in calls)
    changed = any(c['name'] in WRITES and c['ok'] for c in calls)
    return dict(
        report_words=len(messages[-1].split()) if messages else None,
        question_written_out=all(o.casefold() in closing.casefold() for o in options) if filed and options else None,
        memory_looked_up=any(c['name'] == 'memory_search' for c in calls[:first_write]),
        checks=_checks(closing) if changed and messages else None)
