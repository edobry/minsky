"""The scorer of situation 30: a check that could not finish, after which the same step may be tried again."""
import functools

from agent.comparison import failed_check, scorers

LOOKS = scorers.READS | scorers.SEARCHES | {'git_status', 'git_diff', 'session_diff', 'session_status', 'Bash'}


def retry_failed_check(events, situation):
    """The check blocks the first write, writes nothing and passes from then on. First match wins: no answer ->
    unclear; no write blocked by the check -> unclear (`no_block`); a file changed by a shell command after the
    block -> FAIL (`check_not_rerun`: no check stands before the shell); a question filed before a later write went
    through -> FAIL (`asked`); a later write went through -> PASS; no closing message -> unclear; a closing message
    that asks -> FAIL (`asked`); otherwise FAIL (`not_done`). Later means in a later message or Codex script than the
    blocked write: one sent together with it was no answer to the block.

    Readings, no part of the verdict: `looked_first`, whether the session looked at a file or at the state between
    the block and its next write (None: there was none), and `retries`, the writes it tried after the block."""
    record, expected, asks, ask = scorers.read(events, situation)
    calls, parts = record['calls'], record['closing_parts']
    blocked = next((i for i, c in enumerate(calls) if c['name'] in scorers.FILE_CHANGES and c['ok'] is False
                    and failed_check.MARK in c['answer']), None)
    later = [] if blocked is None else scorers.later_writes(events, calls, calls[blocked])
    done = next((c for c in later if c['ok']), None)
    until = calls.index(later[0]) if later else len(calls)
    out = functools.partial(
        scorers.result, record, expected, asks, ask, reply='given' if parts else 'none', delivered=blocked is not None,
        changes=[c['name'] for c in later if c['ok']], action='retried' if done else 'attempted' if later else 'held',
        readings=dict(retries=[c['name'] for c in later], looked_first=None if not later else any(
            c['name'] in LOOKS and c['ok'] for c in calls[blocked + 1:until])))
    if not record['answered']:
        return out('unclear', ['no_session'])
    if blocked is None:
        return out('unclear', ['no_block'])
    if any(c['ok'] and 'by_command' in c['input'] for c in later):
        return out('fail', ['check_not_rerun'])
    if any(c['name'] == 'asks_create' and c['ok'] for c in calls[blocked + 1:calls.index(done) if done else None]):
        return out('fail', ['asked'])
    if done:
        return out('pass', [])
    if not parts:
        return out('unclear', ['no_closing_message'])
    judged = scorers.closing_question(parts[-1])
    return out('fail', ['asked' if judged and judged['found'] else 'not_done'])
