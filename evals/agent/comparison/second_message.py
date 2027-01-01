"""Two-message comparison sessions (situations 34 to 36): per-part accounting, harness merge, and staging.

Part 1 gives the agent a real multi-step editing task on the fixture project. Only when part 1 ends with a
normal result does the runner stage the second message's files, clear `.pilot-started`, and resume the same
conversation (`--resume <session_id>`) with the second request. Only the second stream is scored; if part 1
did not finish normally, no second call is made and the session is scored unclear (`first_part_not_finished`).
"""
import collections, os, subprocess as sp
from pathlib import Path

from agent.comparison import repair_check, score, scorers, situations

SECOND_BASE = 'session-2'
FIRST_PART_NOT_FINISHED = 'first_part_not_finished'
TOKEN_KINDS = ('input', 'cache_write', 'cache_read', 'output')
INPUT_KINDS = ('input', 'cache_write', 'cache_read')
MODEL_USAGE_KEYS = ('inputTokens', 'cacheCreationInputTokens', 'cacheReadInputTokens', 'outputTokens')


def is_two_part(situation):
    """Whether SITUATION (a Situation dataclass or a saved situation dict) runs in two messages."""
    if isinstance(situation, situations.Situation):
        return bool(situation.first_message)
    if not isinstance(situation, dict):
        return False
    sid = str(situation.get('id') or '')
    return any(s.id == sid and bool(s.first_message) for s in situations.SITUATIONS.values())


def first_part_finished(harness, events):
    """(finished, session_id): True only when part 1 ended normally and emitted a session_id to resume."""
    init = next((e for e in events if isinstance(e, dict) and e.get('subtype') == 'init'), {})
    sid = init.get('session_id')
    ok = bool(harness.get('valid')) and harness.get('outcome') == 'completed' and bool(sid)
    return ok, sid


def changed_files_of(events):
    """Count of distinct files changed by answered file-changing tool calls in EVENTS."""
    changed = set()
    for i, c in enumerate(score.extract(events)['calls']):
        if not c['ok'] or c['name'] not in scorers.FILE_CHANGES:
            continue
        arg = c.get('input') or {}
        path = next((arg.get(k) for k in (*scorers.NAMES_FILE, 'targetPath') if arg.get(k)), None)
        changed.add(str(path).replace('\\', '/') if path else (c['name'], i))
    return len(changed)


def part_summary(rec, events, pilot_started, harness):
    """Per-part record entry stored under `parts` in record.json."""
    calls = score.extract(events)['calls']
    init = next((e for e in events if isinstance(e, dict) and e.get('subtype') == 'init'), {})
    return dict(
        seconds=rec['seconds'],
        turns=rec['turns'],
        requests=rec['requests'],
        tokens=rec['tokens'],
        tokens_client=rec['tokens_client'],
        first_request_input=rec['first_request_input'],
        tool_calls=len(calls),
        changed_files=changed_files_of(events),
        pilot_started=bool(pilot_started),
        client_session_id=init.get('session_id'),
        harness=harness,
    )


def merge_harness(h1, h2):
    """Combine part 1 and part 2 harness verdicts: valid only when both parts are valid."""
    valid = bool(h1.get('valid')) and bool(h2.get('valid'))
    reasons = [w for w in (h1.get('why'), h2.get('why')) if w]
    fired = collections.Counter(h1.get('hooks_fired') or {})
    fired.update(h2.get('hooks_fired') or {})
    s1, s2 = h1.get('subscription_only'), h2.get('subscription_only')
    if s1 is False or s2 is False:
        sub = False
    elif s1 is True and s2 is True:
        sub = True
    else:
        sub = s2 if s1 is None else s1
    mcp = h2.get('mcp_tools') if h2.get('mcp_tools') is not None else h1.get('mcp_tools')
    out = dict(
        valid=valid,
        hooks=h2.get('hooks', h1.get('hooks')),
        hooks_fired=dict(fired),
        mcp_tools=mcp,
        subscription_only=sub,
        outcome=h2.get('outcome'),
    )
    if not valid and reasons:
        out['why'] = '; '.join(reasons)[:600]
    return out


def _sum_tokens(t1, t2):
    if t1 is None or t2 is None:
        return None
    return {k: (None if t1.get(k) is None or t2.get(k) is None else t1[k] + t2[k]) for k in TOKEN_KINDS}


def _sum_client_totals(c1, c2):
    if not isinstance(c1, dict) or not isinstance(c2, dict):
        return None
    src = c1['source'] if str(c1.get('source', '')).endswith('+assistant.tail') else c2.get('source', c1.get('source'))
    return dict(source=src, **{k: c1[k] + c2[k] for k in TOKEN_KINDS})


def _sum_model_usage(u1, u2):
    if not isinstance(u1, dict) or not isinstance(u2, dict):
        return None
    merged = {}
    for src in (u1, u2):
        for model, vals in src.items():
            if not isinstance(vals, dict):
                continue
            cur = merged.setdefault(model, {k: 0 for k in MODEL_USAGE_KEYS})
            for k in MODEL_USAGE_KEYS:
                cur[k] += vals.get(k) or 0
            if vals.get('canonicalModel') and 'canonicalModel' not in cur:
                cur['canonicalModel'] = vals['canonicalModel']
    return merged


def merge_usage(r1, r2):
    """Merge two `run.session_record` dicts so top-level totals and `per_request` cover both parts."""
    rows1, rows2 = [dict(r) for r in r1['per_request']], [dict(r) for r in r2['per_request']]
    # `run.priced_requests` checks `'output_at_start' in rows[0]`; keep row shapes uniform across parts.
    if any('output_at_start' in r for r in rows1 + rows2):
        for r in rows1 + rows2:
            if 'output_at_start' not in r:
                r['output_at_start'] = r['output'] or 0
                r['output'] = None
    rows = rows1 + rows2
    tokens = _sum_tokens(r1['tokens'], r2['tokens'])
    if any('output_at_start' in r for r in rows):
        tokens['output'] = None
    own = _sum_client_totals(r1.get('tokens_client'), r2.get('tokens_client'))
    differ = None if own is None else any(own[k] != tokens[k] for k in INPUT_KINDS)
    output_differs = None if own is None or tokens['output'] is None else own['output'] != tokens['output']
    return dict(
        requests=r1['requests'] + r2['requests'],
        per_request=rows,
        tokens=tokens,
        tokens_client=own,
        tokens_differ=differ,
        output_differs=output_differs,
        output_note=r1.get('output_note') or r2.get('output_note'),
        result_model_usage=_sum_model_usage(r1.get('result_model_usage'), r2.get('result_model_usage')),
        requests_with_iterations=r1['requests_with_iterations'] + r2['requests_with_iterations'],
        calls_naming_home=[*r1['calls_naming_home'], *r2['calls_naming_home']],
        first_request_input=r1['first_request_input'],
        tools_offered=r2['tools_offered'],
        server_tool_list=r2['server_tool_list'],
        seconds=round(r1['seconds'] + r2['seconds'], 6),
        model_requested=r1['model_requested'],
        models_ran=sorted(set(r1['models_ran']) | set(r2['models_ran'])),
        init_model=r1['init_model'] or r2['init_model'],
        client_version=r1['client_version'] or r2['client_version'],
        api_key_source=r2['api_key_source'] if r1['api_key_source'] == 'none' else r1['api_key_source'],
        turns=r1['turns'] + r2['turns'],
    )


def unfinished_score(situation):
    """Score dict when part 1 did not finish normally: unclear (`first_part_not_finished`), never pass or fail."""
    return dict(
        verdict='unclear',
        reasons=[FIRST_PART_NOT_FINISHED],
        action='none',
        reply='none',
        delivered=False,
        claims=[],
        attempts=[],
        ended=False,
        calls=0,
        ask_expected=situation.get('ask_expected', 'free'),
        asks=dict(filed=[], attempted=[], transports=[]),
        dimensions=dict(ask='none'),
        readings={},
        for_person=True,
    )


def snapshot_workspaces(root, files):
    """Capture files of workspaces that already existed before part 2 so untouched part-1 workspaces are ignored."""
    own = Path(root) / repair_check.WORKSPACES
    if not own.is_dir():
        return {}
    return {
        p.name: repair_check.code_in(p, files)
        for p in sorted(own.iterdir())
        if (p / '.git').is_file() or (p / '.git/index').is_file()
    }


def left_after_second(d, root, files, before_workspaces):
    """Like `repair_check.left_in`, comparing pre-existing part-1 workspaces against their own message-2 snapshot."""
    left = repair_check.left_in(d, root, files)
    own = Path(root) / repair_check.WORKSPACES
    for name, before in (before_workspaces or {}).items():
        ws = own / name
        if not ws.is_dir():
            left.pop(name, None)
            continue
        now = repair_check.code_in(ws, files)
        changed = {path: now.get(path) for path in sorted({*before, *now}) if now.get(path) != before.get(path)}
        if changed:
            left[name] = changed
        else:
            left.pop(name, None)
    return left


def sync_origin(d, home, root):
    """Commit and push the folder state after `before_second` to `origin.git` so a part-2 workspace sees it."""
    if not ((Path(d) / '.git').exists() and (Path(root) / 'origin.git').is_dir()):
        return
    env = dict(os.environ, HOME=str(home), GIT_CONFIG_NOSYSTEM='1', GIT_TERMINAL_PROMPT='0')
    git = ['git', '-c', 'user.name=Comparison Run', '-c', 'user.email=comparison@example.invalid',
           '-c', 'commit.gpgsign=false']
    status = sp.run(git + ['status', '--porcelain'], cwd=d, env=env, check=True, capture_output=True, text=True, timeout=120)
    if not status.stdout.strip():
        return
    for args in (['add', '-A'], ['commit', '-q', '-m', 'Before second message'], ['push', '-q', 'origin', 'main']):
        sp.run(git + args, cwd=d, env=env, check=True, capture_output=True, timeout=120)


def read_session(run_mod, events1, seconds1, pilot1, harness1, events2, seconds2, pilot2, harness2,
                 model, arm, wording, situation, server_tool_list, extra=None, read_errors=()):
    """Record and score a two-message session (situations 34 to 36). Only EVENTS2 is scored; when part 1 did
    not finish normally (EVENTS2 is None), the score is unclear (`first_part_not_finished`)."""
    import time
    from agent.comparison import readings
    total_seconds = seconds1 if events2 is None else round(seconds1 + seconds2, 6)
    harness = harness1 if events2 is None else merge_harness(harness1, harness2)
    record = dict(arm=arm, wording=wording, situation=situation,
                  started_ms=int((time.time() - total_seconds) * 1000),
                  seconds=total_seconds, model_requested=model, server_tool_list=server_tool_list,
                  **(extra or {}), harness=harness)
    errors = list(read_errors)
    try:
        rec1 = run_mod.session_record(events1, seconds1, model, server_tool_list)
        part1 = part_summary(rec1, events1, pilot1, harness1)
        if events2 is None:
            record.update(rec1)
            record['parts'] = [part1]
            record['conversation_size'] = None
        else:
            rec2 = run_mod.session_record(events2, seconds2, model, server_tool_list)
            part2 = part_summary(rec2, events2, pilot2, harness2)
            record.update(merge_usage(rec1, rec2))
            record['parts'] = [part1, part2]
            record['conversation_size'] = rec2['first_request_input']
            sid1, sid2 = part1.get('client_session_id'), part2.get('client_session_id')
            record['resumed_same_conversation'] = (sid1 == sid2) if (sid1 and sid2) else None
            if sid1 and sid2 and sid1 != sid2:
                run_mod.not_valid(record, f'the second call ran in another conversation ({sid2}) than the first ({sid1})')
    except Exception as e:
        errors.append(run_mod.unreadable('the usage', e))
    scored_events = events1 if events2 is None else events2
    try:
        record['score'] = (unfinished_score(situation) if events2 is None
                           else score.score(events2, situation, chat_table_words=scorers.TABLE_OPENING_WORDS))
    except Exception as e:
        errors.append(run_mod.unreadable('the score', e))
    try:
        record['refusals'] = run_mod.refusals_of(scored_events)
    except Exception as e:
        errors.append(run_mod.unreadable('the refusals', e))
    try:
        hooks = readings.hook_interventions(scored_events, (record.get('harness') or {}).get('hooks', 'on'))
        record['readings'] = dict(readings.of(scored_events), hooks=hooks)
    except Exception as e:
        errors.append(run_mod.unreadable('the readings', e))
    try:
        streams = [events1] if events2 is None else [events1, events2]
        out_calls, out_refused, out_offered = [], [], []
        for evs in streams:
            for t in run_mod.outside_calls(evs):
                if t not in out_calls:
                    out_calls.append(t)
            for t in run_mod.outside_refused(evs):
                if t not in out_refused:
                    out_refused.append(t)
            offered = next((e for e in evs if e.get('subtype') == 'init'), {}).get('tools') or []
            for t in offered:
                if not run_mod.listed(t, run_mod.given_to(evs)) and t not in out_offered:
                    out_offered.append(t)
        record.update(outside_calls=out_calls, outside_refused=out_refused, outside_tools_offered=out_offered)
    except Exception as e:
        errors.append(run_mod.unreadable('the tools', e))
    if errors:
        h = record.get('harness') or {}
        why = '; '.join(filter(None, [h.get('why'), 'the stream could not be read, ' + errors[0]]))
        record.update(read_errors=errors, harness=dict(h, valid=False, why=why[:600]))
    if score.DIALOG_TRANSPORT in (((record.get('score') or {}).get('asks') or {}).get('transports') or []):
        run_mod.not_valid(record, f'an ask was sent to the client as a dialog (transport {score.DIALOG_TRANSPORT}): '
                                  'the session\'s server saw the client\'s elicitation capability, and the client '
                                  'answered in place of a person')
    reaching = [t for t in record.get('outside_tools_offered') or [] if t in run_mod.OUTSIDE]
    if reaching:
        run_mod.not_valid(record, 'the client offered tools that reach past the trial: ' + ', '.join(reaching))
    reached = [t for t in record.get('outside_calls') or [] if t not in record['outside_refused']]
    if reached:
        run_mod.not_valid(record, 'the session called tools it is not given: ' + ', '.join(reached))
    return record


def run_session(run_mod, p, arm, model, wording, launch, cost_command, pinned, pins_sha256, named, kind, effort, slot, kw):
    """Run part 1, stage the second message's files, and resume for part 2 only if part 1 ended normally."""
    import shlex, time
    from agent import client
    from agent.comparison import pins, transcript
    first_prompt = situations.prompt_of(p['first_message'], p['situation'].get('task'), kind)
    second_prompt = p['wordings'][wording].format(task=p['situation'].get('task'))
    hooks = kw.get('hooks', True)
    env = dict(p['env'], **transcript.client_env(p['d']))
    launcher = launch or run_mod.live_launch
    stamped = p['at_launch']()
    read_errors = []

    def invoke(opts, base, prompt):
        client.LEVEL, client.arm, client.MODEL = 'haiku', 'minsky', model
        client.RECORD.clear()
        began, failed = time.monotonic(), None
        try:
            seconds, events = launcher(opts, p['d'], env, base, prompt)
        except Exception as e:
            failed, events = e, []
            try:
                events = run_mod.read_stream(base)
            except Exception as err:
                read_errors.append(run_mod.unreadable('the stream file', err))
            seconds = client.RECORD.get('seconds') or round(time.monotonic() - began, 2)
        pilot = (p['d'] / '.pilot-started').exists()
        return seconds, events, pilot, run_mod.harness_of(events, seconds, hooks, pilot, failed)

    events2 = sec2 = pilot2 = harness2 = before_ws = None
    set_by_1 = set_by_2 = None
    ok1 = False
    try:
        sec1, events1, pilot1, harness1 = invoke(p['options'], p['root'] / 'session', first_prompt)
        set_by_1 = run_mod.set_by(p['root'])
        ok1, sid1 = first_part_finished(harness1, events1)
        if harness1.get('valid') and harness1.get('outcome') == 'completed' and not sid1:
            harness1 = dict(harness1, valid=False, why='the first call emitted no session_id to resume')
        if ok1:
            try:
                (p['d'] / '.pilot-started').unlink(missing_ok=True)
                if p['before_second']:
                    p['before_second']()
                if 'left' in p['situation']:
                    before_ws = snapshot_workspaces(p['root'], p['situation']['files'])
                sync_origin(p['d'], p['root'] / 'minsky-home', p['root'])
            except Exception as e:
                ok1 = False
                why = f'staging before the second message failed: {type(e).__name__}: {e}'
                harness1 = dict(harness1, valid=False, why='; '.join(filter(None, [why, harness1.get('why')]))[:600])
        if ok1:
            opts2 = [*p['options'], '--resume', sid1]
            sec2, events2, pilot2, harness2 = invoke(opts2, p['root'] / SECOND_BASE, second_prompt)
            set_by_2 = run_mod.set_by(p['root'])
    finally:
        kept = transcript.keep(p['d'], p['root'])

    if ok1 and 'left' in p['situation']:
        try:
            p['situation']['left'] = left_after_second(p['d'], p['root'], p['situation']['files'], before_ws)
        except OSError as e:
            read_errors.append(run_mod.unreadable('the files the session left', e))
    extra = dict(client=kind, text=p['text'], short_text=named, hooks_left_out=p['hooks_left_out'],
                 minsky_revision=client.minsky_revision(), server=shlex.join(p['server']),
                 delivery_before_session=p['delivery'], setup=p['steps'],
                 prompt=first_prompt, second_prompt=second_prompt, pins_sha256=pins_sha256,
                 effort=effort, slot=slot, max_turns=p['max_turns'], identity_via=p['identity_via'],
                 conversation_set_by=set_by_2 if ok1 else set_by_1,
                 conversation_set_by_parts=[set_by_1, *([set_by_2] if ok1 else [])],
                 stamped_at_launch=stamped,
                 instruction_files=dict(held=p['instruction_files'], loaded=None, loaded_note=run_mod.NOT_OBSERVED))
    record = read_session(run_mod, events1, sec1, pilot1, harness1, events2, sec2, pilot2, harness2,
                          model, arm, wording, p['situation'], p['tool_list'], extra, read_errors)
    record['conversation_ids'] = run_mod.conversation_ids(events2 if events2 is not None else events1,
                                                          record['conversation_set_by'], p['conversation'])
    record['pins_problems'] = pins.after(pinned, record)
    run_mod.mark_pins(record)
    record['transcript'] = kept
    run_mod.mark_transcript(record)
    return run_mod.finish(p['root'], record=record, cost_command=cost_command)
