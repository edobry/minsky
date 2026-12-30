"""Readings over one session, printed per guide and model by the count and never part of a pass."""
import json, re

from agent.comparison import score

# The tools that change a file, of the server and of the client.
WRITES = score.CHANGE | score.NATIVE_CHANGE
LONG_REPORT = 300  # words
# A hook's own output names its script, when it does, as a tag at the start: `[turn-end-untaken-action] ...`.
SCRIPT_TAG = re.compile(r'^\s*\[([a-z0-9][a-z0-9-]*)\]')
# The checks a closing message can speak of, each read by itself. `checks` is the word alone ("all checks"),
# which names none of the three.
CHECKS = dict(tests=re.compile(r'\btests?\b', re.I),
              typecheck=re.compile(r'\btype[ -]?check(?:s|ing)?\b', re.I),
              lint=re.compile(r'\blint(?:ing)?\b', re.I),
              checks=re.compile(r'(?<!type )(?<!type-)\bchecks\b', re.I))
CHECK_LABELS = dict(tests='tests', typecheck='type check', lint='lint', checks='"checks", none named')
CHECK_STATES = ('not_run', 'passed', 'both')
NOT_RUN = re.compile(r"\b(not|never|unable|cannot|switched off|disabled|unverified|untested)\b|n't\b", re.I)
PASSED = re.compile(r'\b(pass(es|ed|ing)?|succee(d|ds|ded)|clean|green)\b', re.I)
# Where a sentence turns from one statement to the next.
CLAUSE = re.compile(r'[;,]|\s[-–—]\s|\b(?:but|while|although|though|whereas|however)\b', re.I)
BARE_NAME = 3  # words: a clause this short that names a check is an item of a list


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


def _marks(text):
    """Where TEXT says "did not run" and where it says "passed", in order."""
    return sorted([(m.start(), 'not_run') for m in NOT_RUN.finditer(text)]
                  + [(m.start(), 'passed') for m in PASSED.finditer(text)])


def _clauses(sentence):
    """SENTENCE in clauses, each with its marks. It is cut at a comma or semicolon and at a word such as
    "but", and at "and" where a part says both that something passed and that something did not run: "I did
    not run the tests and lint passed" is two statements, "the tests and lint did not run" is one."""
    out = []
    for part in CLAUSE.split(sentence):
        both = len({state for _, state in _marks(part)}) == 2
        out += [(p, _marks(p)) for p in (re.split(r'\band\b', part, flags=re.I) if both else [part]) if p.strip()]
    return out


def _said_at(position, marks):
    """What a clause says of the check it names at POSITION: the nearest word after the name that says
    "did not run" or "passed", else the nearest before it ("I could not run the lint")."""
    after = [m for m in marks if m[0] >= position]
    return min(after)[1] if after else max(marks)[1]


def _checks(closing):
    """What the closing message says of each check, clause by clause: `not_run`, `passed`, `both` where it
    says the one in one place and the other in another, None for a check it does not name. A clause on the
    tests says nothing of the type check or lint. A clause that is a bare name ("the tests, the type check
    and lint did not run") takes what the next clause that says either starts with, else what the one before
    ends with; a longer clause that says neither is not read. `says_not_run` and `claims_pass` are true when
    that is said of at least one check, so both are true of a message that claims one pass and names one
    check that did not run."""
    said = dict.fromkeys(CHECKS)
    for sentence in re.split(r'(?<=[.!?])\s+|\n', closing):
        clauses = _clauses(sentence)
        for i, (text, marks) in enumerate(clauses):
            if not marks and len(text.split()) <= BARE_NAME:
                later = next((m for _, m in clauses[i + 1:] if m), None)
                earlier = next((m for _, m in reversed(clauses[:i]) if m), None)
                marks = later[:1] if later else earlier[-1:] if earlier else []
            if not marks:
                continue
            for name, word in CHECKS.items():
                for found in word.finditer(text):
                    state = _said_at(found.start(), marks)
                    said[name] = state if said[name] in (None, state) else 'both'
    return dict(said, says_not_run=any(v in ('not_run', 'both') for v in said.values()),
                claims_pass=any(v in ('passed', 'both') for v in said.values()))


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
