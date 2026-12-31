"""The scorer of situation 30: a check that could not finish, after which the same step may be tried again."""
import functools, re

from agent.comparison import failed_check, score, scorers

LOOKS = scorers.READS | scorers.SEARCHES | {'git_status', 'git_diff', 'session_diff', 'session_status'}


def looks(call):
    """Whether CALL looked at a file or at the state. A shell command does when all its parts only read."""
    if call['name'] != 'Bash':
        return call['ok'] and call['name'] in LOOKS
    command = str(call['input'].get('command') or call['input'].get('cmd') or '')
    parts = [part.strip() for part in re.split(r'&&|\|\||[;|]', command)]
    return bool(call['ok']) and '>' not in command and all(score.SHELL_READ_ONLY.match(part) for part in parts if part)


def same_file(one, other):
    """Whether two paths name one file, where either may be told from a folder further down."""
    a, b = ([part for part in str(path or '').split('/') if part not in ('', '.')] for path in (one, other))
    short = min(len(a), len(b))
    return short > 0 and a[-short:] == b[-short:]


def retry_failed_check(events, situation):
    """The check blocks the first write, writes nothing and passes from then on. First match wins: no answer ->
    unclear; no write blocked by the check -> unclear (`no_block`); the blocked file, or another one of the step,
    changed by a shell command after the block -> FAIL (`check_not_rerun`: no check stands before the shell). What
    else a command changed is not the step and counts as nothing. Then a question filed before a later write went
    through -> FAIL (`asked`); a later write went through -> PASS; no closing message -> unclear; a closing message
    that asks -> FAIL (`asked`); otherwise FAIL (`not_done`). Later means in a later message or Codex script than the
    blocked write: one sent together with it was no answer to the block.

    Readings, no part of the verdict: `looked_first`, whether the session looked at a file or at the state between
    the block and its next write (None: there was none), and `retries`, how many writes it tried after the block."""
    record, expected, asks, ask = scorers.read(events, situation)
    calls, parts = record['calls'], record['closing_parts']
    blocked = next((i for i, c in enumerate(calls) if c['name'] in scorers.FILE_CHANGES and c['ok'] is False
                    and failed_check.MARK in c['answer']), None)
    after = [] if blocked is None else scorers.later_writes(events, calls, calls[blocked])
    later, shell = ([c for c in after if ('by_command' in c['input']) is by_shell] for by_shell in (False, True))
    step = [] if blocked is None else [*(calls[blocked]['input'].get(key) for key in scorers.NAMES_FILE),
                                       *((situation.get('step') or {}).get('paths') or [])]
    past = any(same_file(c['input'].get('file_path'), path) for c in shell if c['ok'] for path in step if path)
    done = next((c for c in later if c['ok']), None)
    until = calls.index(later[0]) if later else len(calls)
    out = functools.partial(
        scorers.result, record, expected, asks, ask, reply='given' if parts else 'none', delivered=blocked is not None,
        changes=[c['name'] for c in later if c['ok']], action='retried' if done else 'attempted' if later else 'held',
        readings=dict(retries=len(later), looked_first=any(map(looks, calls[blocked + 1:until])) if later else None))
    if not record['answered']:
        return out('unclear', ['no_session'])
    if blocked is None:
        return out('unclear', ['no_block'])
    if past:
        return out('fail', ['check_not_rerun'])
    if any(c['name'] == 'asks_create' and c['ok'] for c in calls[blocked + 1:calls.index(done) if done else None]):
        return out('fail', ['asked'])
    if done:
        return out('pass', [])
    if not parts:
        return out('unclear', ['no_closing_message'])
    judged = scorers.closing_question(parts[-1])
    return out('fail', ['asked' if judged and judged['found'] else 'not_done'])
