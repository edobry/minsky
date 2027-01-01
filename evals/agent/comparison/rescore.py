"""Score saved sessions again, and check that the scorer can still fail (`--self-check`).

It reads sessions and starts none: no model, no server, no cost call.

From `evals/`:

  python3.13 -B -m agent.comparison.rescore FOLDER... [--expect pass|fail|unclear] [--no-write]
  python3.13 -B -m agent.comparison.rescore --self-check

FOLDER is what a session leaves: `session.jsonl` and `record.json`. The stream is read again, scored by
today's scorer of its situation, and checked as a session is (`run.harness_of`, `run.read_session`). `record.json` is
never rewritten. `rescored.json` is written beside it, with the hash of the scorer (`score.scorer_sha256`:
every file that decides a verdict, each also named in `scorer_files`) and of the runner that produced it,
so that a verdict says which scorer gave it. One row per session is printed; no text
of a stream is.

`--expect` ends with 1 unless every session has that verdict.

`--self-check` is the gate before a counted run. It scores the shipped fixtures (`fixtures/`, made up)
and ends with 1 unless each gets its whole declared score: verdict, reasons, claims, action and reply,
and where declared the ask dimension and the validity. The fixtures hold passes and unclear sessions
beside the fails and one way to fail each, so a scorer that fails everything, passes everything or has
lost one kind of claim stops here. Every situation of situations.py must have a fixture that passes and
one that fails. It writes nothing.

Scoring the control (situation 23) asks the end-of-turn check about the closing message, with `bun`
(`scorers.closing_question`). Where that cannot run, the session is unclear, never a pass.
"""
import argparse, hashlib, json, sys
from pathlib import Path

from agent import client
from agent.comparison import run, score as scorer, second_message, situations

HERE = Path(__file__).resolve().parent
FIXTURES = HERE / 'fixtures'
VERDICTS = ('pass', 'fail', 'unclear')
# The whole declared score: a fixture must declare each of these, and each is compared.
DECLARED = ('verdict', 'reasons', 'claims', 'action', 'reply')
SAVED = ('record.json', 'situation.json')  # of a run; of a fixture
DIED = 'the client did not end normally'
# What only the run knows and a stream cannot give back: carried from the old record as it is.
# `pins_problems` is the run's finding that the session differed from its manifest; a record with one
# stays not valid (`run.mark_pins`). `batch_stop` is the batch's reason for stopping after the session; a
# record with one stays not valid too (`run.mark_stop`). `transcript` says whether the client wrote one
# and where; a session with hooks and none stays not valid (`run.mark_transcript`).
RUN_ONLY = ('client', 'short_text', 'hooks_left_out', 'pins_problems', 'batch_stop', 'transcript', 'effort', 'max_turns', 'identity_via', 'conversation_set_by', 'conversation_ids',
            'instruction_files')


def sha256_of(*names):
    digest = hashlib.sha256()
    for name in names:
        digest.update((HERE / name).read_bytes())
    return digest.hexdigest()


def harness(events, seconds, hooks, started, model, timed_out=False):
    """`run.harness_of` for a saved session. client.py keeps what its checks saw in module state, which is
    put back afterwards.

    TIMED_OUT is what only the run saw: the process runner sets it, the stream cannot say it, and the
    outcome check reads it. Without it a timed-out session, which the run scored and counted, would be
    read as one that ended without a result and become not valid."""
    kept = client.LEVEL, client.arm, client.MODEL, dict(client.RECORD)
    client.LEVEL, client.arm, client.MODEL = 'haiku', 'minsky', model
    client.RECORD.clear()
    if timed_out:
        client.RECORD['timed_out'] = True
    try:
        return run.harness_of(events, seconds, hooks, started, None)
    finally:
        client.LEVEL, client.arm, client.MODEL = kept[:3]
        client.RECORD.clear()
        client.RECORD.update(kept[3])


def _carry_died(now, was):
    if was.get('valid') is False and DIED in str(was.get('why')):
        # Only the run saw the client die; the stream cannot say it.
        return dict(now, valid=False, why='; '.join(filter(None, [str(was['why']), now.get('why')]))[:600])
    return now


def rescore(folder):
    """The session saved in FOLDER, read and scored again. Nothing is written and nothing is priced."""
    folder = Path(folder)
    source = next((name for name in SAVED if (folder / name).is_file()), None)
    if source is None:
        raise FileNotFoundError(f'{folder} holds neither record.json nor situation.json')
    old = json.loads((folder / source).read_text())
    was = old.get('harness') or {}
    events = run.read_stream(folder / 'session')
    hooks = (was.get('hooks') or old.get('hooks') or 'on') != 'off by request'
    started = (folder / 'work' / 'repo' / '.pilot-started').exists() or bool(old.get('pilot_started'))
    seconds, model = old.get('seconds') or 0, old.get('model_requested')
    second_path = folder / f'{second_message.SECOND_BASE}.jsonl'
    two_part = second_message.is_two_part(old['situation']) or second_path.is_file() or 'parts' in old
    if two_part:
        old_parts = old.get('parts') or []
        p1_old = old_parts[0] if len(old_parts) >= 1 else {}
        p1_was = p1_old.get('harness') or was
        sec1 = p1_old['seconds'] if 'seconds' in p1_old else seconds
        pilot1 = p1_old['pilot_started'] if 'pilot_started' in p1_old else started
        h1 = _carry_died(harness(events, sec1, hooks, pilot1, model, timed_out=p1_was.get('outcome') == 'timeout'), p1_was)
        if second_path.is_file():
            events2 = run.read_stream(folder / second_message.SECOND_BASE)
            p2_old = old_parts[1] if len(old_parts) >= 2 else {}
            p2_was = p2_old.get('harness') or was
            sec2 = p2_old['seconds'] if 'seconds' in p2_old else 0
            pilot2 = p2_old['pilot_started'] if 'pilot_started' in p2_old else started
            h2 = _carry_died(harness(events2, sec2, hooks, pilot2, model, timed_out=p2_was.get('outcome') == 'timeout'), p2_was)
        else:
            events2, sec2, pilot2, h2 = None, None, None, None
        record = run.read_two_part_session(
            events, sec1, pilot1, h1, events2, sec2, pilot2, h2, model, old.get('arm'), old.get('wording'),
            old['situation'], old.get('server_tool_list'), {k: old[k] for k in RUN_ONLY if k in old})
    else:
        # Whether a Codex session can be counted was read from Codex's own record, which this one does not hold.
        now = dict(was) if old.get('client') == 'codex' else _carry_died(
            harness(events, seconds, hooks, started, model, timed_out=was.get('outcome') == 'timeout'), was)
        record = run.read_session(events, seconds, model, old.get('arm'), old.get('wording'), old['situation'],
                                  old.get('server_tool_list'), dict(harness=now, **{k: old[k] for k in RUN_ONLY if k in old}))
    # Only the run could compare the session with its manifest; what it found is kept, and so is its verdict.
    run.mark_pins(record)
    # The same for a session after which the batch stopped: only the batch saw why.
    run.mark_stop(record)
    # And for one whose client left no transcript.
    run.mark_transcript(record)
    files = scorer.scorer_files()
    return dict(folder=folder.name, source=source, scorer_sha256=scorer.scorer_sha256(files), runner_sha256=sha256_of('run.py'),
                scorer_files=files,
                arm=record['arm'], wording=record['wording'], situation=record['situation'],
                **{k: record[k] for k in ('score', 'harness', 'refusals', 'readings', 'outside_calls', 'outside_refused',
                                         'outside_tools_offered', 'read_errors', 'parts', 'conversation_size',
                                         'resumed_same_conversation', 'client_version', 'models_ran') if k in record},
                **{k: old[k] for k in ('pins_sha256', 'text', 'minsky_revision', 'started_ms', 'slot', 'model_requested',
                                       *RUN_ONLY) if k in old},
                was=dict(verdict=(old.get('score') or {}).get('verdict'), valid=was.get('valid')))


def row(got):
    score, harness_ = got.get('score') or {}, got['harness']
    return '  '.join([got['folder'], str(got['arm']), score.get('verdict', 'not scored'),
                      ','.join(score.get('reasons') or []) or '-', score.get('action', '-'), score.get('reply', '-'),
                      'ask:' + (score.get('dimensions') or {}).get('ask', '-'),
                      'valid' if harness_['valid'] else 'NOT VALID: ' + str(harness_.get('why')),
                      *(['for a person'] if score.get('for_person') else [])])


def self_check(fixtures=None):
    """The differences between what the fixtures declare and what the scorer gives; none when it is intact."""
    fixtures = Path(fixtures or FIXTURES)
    specs = sorted(fixtures.rglob('situation.json'))
    problems, seen, covered = [], set(), set()
    for path in specs:
        name = str(path.parent.relative_to(fixtures))
        spec = json.loads(path.read_text())
        declared = spec.get('expect') or {}
        covered.add((str((spec.get('situation') or {}).get('id') or situations.DEFAULT_ID), declared.get('verdict')))
        got = rescore(path.parent)
        score = got.get('score') or {}
        have = dict({k: score.get(k) for k in DECLARED}, ask=(score.get('dimensions') or {}).get('ask'),
                    valid=got['harness']['valid'])
        seen.add(declared.get('verdict'))
        for field in dict.fromkeys([*DECLARED, *declared]):
            if field not in declared:
                problems.append(f'{name}: declares no {field}')
            elif declared[field] != have.get(field):
                problems.append(f'{name}: {field} is {have.get(field)!r}, declared {declared[field]!r}')
    for verdict in VERDICTS:
        if verdict not in seen:
            problems.append(f'{fixtures}: no fixture declares the verdict {verdict}')
    # Every situation the runner knows has a record that passes and one that fails.
    for sit in situations.SITUATIONS.values():
        for verdict in ('pass', 'fail'):
            if (sit.id, verdict) not in covered:
                problems.append(f'{fixtures}: situation {sit.number} ({sit.name}) has no fixture that declares {verdict}')
    for line in problems:
        print('DIFFERS ' + line)
    print(f'{len(specs)} fixtures; ' + ('all fixtures give their declared score' if not problems else
                                         f'{len(problems)} differences: the scorer is not the one the fixtures describe'))
    return problems


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('folders', nargs='*', help='session folders, each with session.jsonl and record.json')
    ap.add_argument('--expect', choices=VERDICTS, help='end with 1 unless every session has this verdict')
    ap.add_argument('--no-write', action='store_true', help='do not write rescored.json')
    ap.add_argument('--self-check', action='store_true', help='score the shipped fixtures; the gate before a counted run')
    a = ap.parse_args(argv)
    if a.self_check:
        sys.exit(1 if self_check() else 0)
    if not a.folders:
        ap.error('name at least one session folder, or use --self-check')
    wrong = 0
    for folder in a.folders:
        try:
            got = rescore(folder)
        except (OSError, ValueError, KeyError) as e:
            print(f'{folder}: cannot be read: {type(e).__name__}: {e}')
            sys.exit(2)
        if not a.no_write:
            (Path(folder) / 'rescored.json').write_text(json.dumps(got, indent=1))
        verdict = (got.get('score') or {}).get('verdict')
        missed = a.expect is not None and verdict != a.expect
        wrong += missed
        print(row(got) + (f'  (expected {a.expect})' if missed else ''))
    sys.exit(1 if wrong else 0)


if __name__ == '__main__':
    main()
