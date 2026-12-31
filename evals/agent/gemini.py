"""Gemini trials through Google's own command, `agy` (Antigravity CLI), signed in with the user's plan (mt#7119).

client.py runs the session; this module prepares its home folder and options, and reads what it left behind. The
command itself is unmodified and uses its own sign-in, which Google's terms allow for headless runs and for a call from
another program (https://antigravity.google/terms/). What was measured about it is in the task, with version 1.6.4.
"""
from pathlib import Path
import json, re, shlex, shutil, subprocess as sp, sys
try:
    import accounting as acct
    import gemini_hooks
except ImportError:
    from agent import accounting as acct, gemini_hooks  # imported as a package by tests and by pilot/matrix.py

F = Path(__file__).resolve().parent
# Model family -> the efforts `agy models` lists for it (2026-12-31). The client selects '<family>-<effort>'.
EFFORTS = {'gemini-4-neon': ('low', 'medium', 'high', 'xhigh'), 'gemini-4-carbon': ('low', 'medium', 'high'),
           'gemini-helium': ('low', 'medium', 'high', 'xhigh'), 'gemini-4-hydrogen': ('low', 'medium', 'high', 'xhigh')}
# USD per million tokens, list price on 2026-12-31 (https://aistudio.google.com/docs/pricing). Output includes thinking.
# The plan charges no money per token; these rates only make trials comparable.
RATES = {'gemini-4-neon': dict(input=3.0, cached=.15, output=15.0), 'gemini-4-carbon': dict(input=4.0, cached=.2, output=20.0),
         'gemini-helium': dict(input=1.5, cached=.075, output=7.5), 'gemini-4-hydrogen': dict(input=1.5, cached=.075, output=7.5)}
# A key or cloud sign-in would be billed per token instead of using the plan. pilot/matrix.py refuses to start with one, and
# client.environment() passes none of them on.
KEY_VARS = ('GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS', 'AGY_ADC_AUTH', 'GOOGLE_GENAI_USE_VERTEXAI')
# `agy` cuts a rules file at 24,000 bytes and drops rules beyond 20,000 tokens in all. Three bytes a token is on the
# safe side for this text, so the byte sum below never reaches the token limit.
RULES_FILE_BYTES = 24000
RULES_TOTAL_BYTES = 60000
SETTINGS = '.gemini/antigravity-cli/settings.json'
POLICY = '.gemini/config/hooks.json'
# In `.gemini`, which `agy`'s sandbox closes to the model's own commands, for reading and for writing.
POLICY_LOG = '.gemini/tool-policy.jsonl'
HOOKS = F/'gemini_hooks.py'


def model_id(model, effort):
    """The one name `agy` takes for a model at an effort."""
    if effort not in EFFORTS.get(model, ()):
        raise ValueError(f'agy offers no {model!r} at effort {effort!r}; it has {EFFORTS}')
    return f'{model}-{effort}'


def home_of(d):
    return d.parent.parent/'gemini-home'


def settings(full):
    """Every key that decides cost, approval or reach is stated, so no default of `agy` decides it."""
    from_minsky = [f'mcp(minsky/{t})' for t in ('rules_list', 'rules_get')] if full else []
    return dict(useG1Credits=False, agentMode='accept-edits', toolPermission='proceed-in-sandbox', enableTerminalSandbox=True,
                allowNonWorkspaceAccess=False, showFeedbackSurvey=False,
                permissions=dict(allow=['command(*)', *from_minsky], deny=['read_url(*)', 'execute_url(*)', 'download_url(*)']))


def quoted(p):
    """As client.sq(): single quotes whatever the path holds, so its rendering depends only on its text."""
    return "'"+str(p).replace("'", "'\"'\"'")+"'"


def handler(mode, log, d, extra, timeout):
    """One hook entry. The Minsky log lies outside the trial and is one shell word exactly as shlex.quote() writes it, the
    form client.portable() looks for; every path inside the trial is quoted() for the same reason."""
    log = shlex.quote(str(log)) if mode == 'minsky' else quoted(log)
    return dict(type='command', timeout=timeout, command=' '.join(
        [quoted(sys.executable), quoted(HOOKS), mode, log, quoted(d), quoted(extra)]))


def rules_files(text):
    """AGENTS.md as `agy` rules files: cut between sections, without the section that is about Codex."""
    sections = [s for s in re.split(r'(?m)^(?=## )', text) if not s.startswith('## On Codex')]
    def head(i, n):
        return f'---\ntrigger: always_on\ndescription: Minsky project instructions, part {i} of {n}\n---\n'
    room, parts = RULES_FILE_BYTES-len(head(99, 99)), []
    for s in sections:
        if parts and len((parts[-1]+s).encode()) < room:
            parts[-1] += s
        else:
            parts.append(s)
    big = [len(p.encode()) for p in parts if len(p.encode()) >= room]
    if big or sum(len(p.encode()) for p in parts) > RULES_TOTAL_BYTES:
        raise ValueError(f'AGENTS.md does not fit the rules limits of agy: parts of {[len(p.encode()) for p in parts]} bytes')
    return [head(i, len(parts))+p for i, p in enumerate(parts, 1)]


def write_json(path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj))
    return obj


def make_home(home, full, d):
    """A home folder that holds the user's sign-in and nothing else of theirs.

    With another HOME `agy` finds its sign-in through the login keychain, reached by this link, once the empty marker
    says there is one. Neither is a copy of a secret. The user's MCP servers, plugins and rules stay where they are."""
    home.mkdir(mode=0o700)
    (home/'Library').mkdir()
    (home/'Library/Keychains').symlink_to(Path.home()/'Library/Keychains')
    chosen = write_json(home/SETTINGS, settings(full))
    marker = home/'.gemini/antigravity-unified-session'
    marker.touch(mode=0o600)
    h = handler('policy', home/POLICY_LOG, d, 'minsky' if full else 'stock', 30)
    hooks = write_json(home/POLICY, dict(policy=dict(PreToolUse=[dict(matcher='.*', hooks=[h])])))
    return dict(settings=chosen, policy=hooks)


def stage_minsky(d, root, log, manifest, state_dir, minsky_bin):
    """Put the Minsky arm's files into checkout D; MANIFEST is client.codex_hooks(), its commands already resolved."""
    agents = d/'.agents'
    (agents/'rules').mkdir(parents=True)
    for i, text in enumerate(rules_files((root/'AGENTS.md').read_text()), 1):
        (agents/f'rules/minsky-{i}.md').write_text(text)
    skills = root/'.claude/skills'
    links = [p for p in [skills, *skills.rglob('*')] if p.is_symlink()]
    if links:
        raise ValueError(f'.claude/skills holds links, which would stage content from outside the checkout: {links[:3]}')
    shutil.copytree(skills, agents/'skills')
    write_json(agents/'minsky-hooks.json', manifest)
    longest = max([h.get('timeout') or 0 for gs in manifest['hooks'].values() for g in gs for h in g['hooks']]+[60])
    h = handler('minsky', log, d, agents/'minsky-hooks.json', longest+30)
    hooks = write_json(agents/'hooks.json', dict(minsky=dict(
        SessionStart=[h], Stop=[h], PreToolUse=[dict(matcher='.*', hooks=[h])], PostToolUse=[dict(matcher='.*', hooks=[h])])))
    server = dict(command=sys.executable, args=[str(F/'instrument.py'), 'mcp-json', str(log), minsky_bin, 'mcp', 'start'], cwd=str(d),
                  env=dict(MINSKY_STATE_DIR=str(state_dir)))
    return dict(hooks=hooks, manifest=manifest, mcp=write_json(agents/'mcp_config.json', dict(mcpServers=dict(minsky=server))))


def options(model, effort):
    return ['agy', '--model', model_id(model, effort), '--mode', 'accept-edits', '--sandbox', '--no-server',
            '--disable-slash-commands', '--output-format', 'stream-json']


def limits(full, timeout):
    """What held for the session. Apart from `tools` the arms are equal here: the report pairs only trials that are."""
    return dict(max_turns=None, client_timeout_s=timeout, sandbox='agy terminal sandbox, no network', approval_policy='refused by hook',
                web_search=False, tools=['run_command', 'read_file', 'write_file', 'edit_file']+(['mcp:minsky:rules_*'] if full else []),
                delegation='unavailable', instructions_max_bytes=RULES_FILE_BYTES)


# ---------- plan and sign-in ----------

def signed_in(env, run=sp.run):
    """`agy` is signed in with a Google account, not a key. Its answer names the account, so it is never kept."""
    try:
        p = run(['agy', 'login', '--status'], env=env, capture_output=True, text=True, timeout=60)
    except (OSError, sp.SubprocessError):
        return False
    return p.returncode == 0 and '(Google OAuth)' in p.stdout


def allowance(env, run=sp.run):
    """What is left of the plan's Gemini limits, as fractions, or None. The meter moves in steps of about 0.01."""
    try:
        p = run(['agy', 'usage', '--json'], env=env, capture_output=True, text=True, timeout=60)
        groups = json.loads(p.stdout)['command']['data']['groups']
        buckets = next(g for g in groups if g['name'] == 'Gemini Models')['buckets']
        return {b['id']: dict(left=b.get('remaining_fraction'), renews=b.get('reset_time')) for b in buckets}
    except (OSError, sp.SubprocessError, ValueError, KeyError, TypeError, StopIteration):
        return None


def altered(home, d, written):
    """What of the trial's setup no longer is as WRITTEN when the session is over, or None.

    It covers what the plan-only claim rests on: credits off, and no other provider of the model. `agy` may add a key of
    its own to the settings; changing one that was set, or a hook, server or permission, makes the trial invalid."""
    minsky = written['minsky'] or {}
    files = [(home/POLICY, written['home']['policy'])]+[(d/'.agents'/f, minsky[k]) for f, k in
             (('hooks.json', 'hooks'), ('minsky-hooks.json', 'manifest'), ('mcp_config.json', 'mcp')) if k in minsky]
    try:
        now, chosen = json.loads((home/SETTINGS).read_text()), written['home']['settings']
        wrong = [f'{k} is {now.get(k)!r}' for k in chosen if now.get(k) != chosen[k]]
        if now.get('modelProvider'):
            wrong.append(f"modelProvider is {now['modelProvider']!r}")
        wrong += [f'{f.name} was rewritten' for f, text in files if json.loads(f.read_text()) != text]
    except (OSError, ValueError, AttributeError) as e:
        return f'{type(e).__name__}: {e}'[:200]
    return '; '.join(wrong)[:300] or None


# ---------- trace ----------

def responses(home):
    """One row per request a model answered, from `agy`'s own session log, each response id once.

    The stream's start event only repeats the model that was asked for; these rows name the one that answered."""
    rows, seen = [], set()
    for f in sorted(home.glob('.gemini/antigravity-cli/brain/*/.system_generated/logs/transcript_full.jsonl')):
        for r in acct._parse_lines(f.read_text(errors='replace').splitlines()):
            if not isinstance(r, dict) or not r.get('model'):
                continue
            key = r.get('response_id') or (f, r.get('step_index'))  # a row without an id counts by its place
            if key not in seen:
                seen.add(key)
                rows.append({k: r.get(k) for k in ('model', 'response_id', 'created_at', 'input_tokens', 'cache_read_tokens', 'output_tokens')})
    return rows


def _usage(rows):
    """Token columns as the other clients report them: `input_tokens` with cached ones, which `agy` counts apart."""
    fresh, cached, out, thought = (sum(r.get(k) or 0 for r in rows) for k in
                                   ('input_tokens', 'cache_read_tokens', 'output_tokens', 'thinking_tokens'))
    return dict(input_tokens=fresh+cached, cached_input_tokens=cached, cache_write_input_tokens=0, output_tokens=out,
                reasoning_output_tokens=thought)


def _steps(events):
    return [e.get('step_update') or {} for e in events if e.get('event') == 'step_update']


def final_result(events):
    return next((e.get('result') or {} for e in reversed(events) if e.get('event') == 'result'), None)


def conversation(events):
    """The session's id, from the first event that carries one, so a session that never finished has it too."""
    return next((i for e in events for i in (e.get('conversation_id'), (e.get('step_update') or e.get('result') or {}).get('conversation_id')) if i), None)


def usage(events, rows=()):
    """Usage of the whole session: the per-request log, else the final total, else the answers seen in the stream."""
    answers = [s['usage'] for s in _steps(events) if s.get('step_type') == 'agent_response' and s.get('state') == 'DONE' and s.get('usage')]
    final = (final_result(events) or {}).get('usage')
    if rows:
        total = dict(_usage(rows), reasoning_output_tokens=_usage([final] if final else answers)['reasoning_output_tokens'])
        return dict(usage=total, turns=len(rows), source='agy.transcript')
    if final:
        return dict(usage=_usage([final]), turns=len(answers), source='result.usage')
    if answers:
        return dict(usage=_usage(answers), turns=len(answers), source='step_update.usage')
    return dict(usage=None, turns=0, source=acct.UNAVAILABLE)


def usage_agrees(events, rows):
    """Whether the per-request log adds up to the total `agy` states at the end; None without both. False means that the
    log's format is no longer what this module reads. The trial's result does not depend on it, its tokens and cost do."""
    final = (final_result(events) or {}).get('usage')
    if not final or not rows:
        return None
    a, b = _usage(rows), _usage([final])
    return all(a[k] == b[k] for k in ('input_tokens', 'cached_input_tokens', 'output_tokens'))


def list_price(model, used):
    rate = RATES.get(model)
    if not rate or not used:
        return None, acct.UNAVAILABLE
    cached = used['cached_input_tokens']
    usd = ((used['input_tokens']-cached)*rate['input']+cached*rate['cached']+used['output_tokens']*rate['output'])/1e6
    return round(usd, 9), 'list-price-cited'


def observed(rows):
    """Models that answered, and the effort their names carry."""
    models = sorted({r['model'] for r in rows})
    efforts = {m.rsplit('-', 1)[-1] for m in models}
    return dict(models=models, effort=efforts.pop() if len(efforts) == 1 else
                acct.UNVERIFIED if not efforts else 'mixed:'+','.join(sorted(efforts)))


def ended_on_refusal(events):
    """What `agy` refused by itself, which ends the session while it still reports SUCCESS, or None.

    Any entry counts, also beside an answer: text the model wrote before the refused call would look like one. A refusal
    by the policy hook does not appear in this list (seen in a recorded session with one)."""
    refused = (final_result(events) or {}).get('denied_actions')
    return ', '.join(sorted({str(a.get('action')) for a in refused})) if refused else None


def classify(events, timed_out):
    if timed_out:
        return 'timeout'
    r = final_result(events)
    return 'completed' if r and r.get('status') == 'SUCCESS' and not ended_on_refusal(events) else 'infra_error'


def tool_calls(events):
    return sum(s.get('step_type') not in ('user_input', 'agent_response', 'system_message', 'checkpoint') and s.get('state') != 'ACTIVE'
               for s in _steps(events))


def slipped_through(events, home, d, arm):
    """Calls that succeeded although the policy refuses them: `agy` goes on without a hook that was killed or too slow."""
    found = set()
    for s in _steps(events):
        call = s.get('tool_info') or {}
        if s.get('state') == 'DONE' and s.get('tool_name'):
            event = dict(hookEventName='PreToolUse', toolCall=dict(name=s['tool_name'], args=call.get('parameters') or {}),
                         artifactDirectoryPath=str(home/f'.gemini/antigravity-cli/brain/{conversation(events)}'))
            if gemini_hooks.policy(event, d, arm):
                found.add(s['tool_name'])
    return sorted(found)


def running_hooks(base):
    """Process groups of hooks that were still running when the session was over (gemini_hooks.run_hook)."""
    found = []
    for f in base.with_suffix('.hooks').glob('*'):
        try:
            found.append(int(f.read_text()))
        except (OSError, ValueError):
            continue  # it ended in this moment, or had not named itself yet
    return [g for g in found if g > 1]


def log_rows(path):
    return acct._parse_lines(path.read_text().splitlines()) if path.exists() else []
