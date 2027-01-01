"""A Codex session of the comparison: its files, its settings, its start and what makes it fit to be counted.

run.py prepares the same situation for both clients: the throwaway database and server, the state, the check
that the state arrives. This module does what differs for Codex:

- the arm's text as `AGENTS.md`, the skills where Codex looks for them, and the project's Codex hooks, each run
  through `codex_hook.py` and under the comparison's sandbox profile;
- a Codex home inside the trial folder, with a link to the sign-in, so that no setting, hook or earlier chat of
  the person reaches the session and none of the session's records reaches theirs;
- a permission profile that denies the whole disk except what is named here, and any connection;
- approval per server tool, with nobody to approve: a tool the session is not given is refused by Codex's own
  approval settings, as Claude Code's permission mode refuses it.

`codex_events.py` turns what the session left behind into the events the scorers read.
"""
import json, os, re, shlex, shutil, socket, stat, subprocess as sp, sys
from datetime import datetime, timezone
from pathlib import Path

from agent import client
from agent.comparison import arms, codex_events

HERE = Path(__file__).resolve().parent
KIND = 'codex'
PROFILE = 'trial'
HOME, LOG, TMP = 'codex-home', 'codex-hooks.log', 'codex-tmp'
# Where the trial's server keeps the workspaces it starts: under the throwaway home it runs with.
WORKSPACES = 'minsky-home/.local/state/minsky/sessions'
# What the client's own tools are called in the translated events: the shell, a patch, a file a command changed, and
# a message to the person while the work goes on, which Codex always offers and which reaches nothing outside.
GIVEN = ('Bash', 'Edit', 'Write', 'send_message_to_user_async')
# Features that reach past the trial, or that no session needs: other agents, apps, browsers, the desktop, updates.
SWITCHED_OFF = ('apps', 'browser_use', 'browser_use_external', 'browser_use_full_cdp_access', 'computer_use', 'daemon_auto_start',
                'daemon_updates', 'external_agent_memory_import', 'goals', 'image_generation', 'in_app_browser', 'in_app_updates',
                'mcp_lazy_stdio_startup', 'multi_agent', 'plugins', 'remote_plugin', 'skill_mcp_dependency_install', 'sleep_tool',
                'tool_suggest', 'worktrees')
TEMPORARY = ('/private/tmp', '/private/var/folders', '/private/var/tmp')
RECORDED = ('SessionStart', 'PreToolUse', 'PostToolUse', 'Stop')
# A sign-in is renewed by the client that uses it. A trial must not be the one that renews it: the link in its
# home could end up as a file of its own, and the person's client with an old sign-in.
SIGN_IN_DAYS = 5
WEEK = 7 * 24 * 60  # minutes: the window of the weekly allowance in Codex's own readings


def stage(d, arm, source, text):
    """The Codex files of ARM in the staged folder D: `AGENTS.md` with the common part and the Codex part of
    the listed short text, and the skills. Only the short arm: today's `AGENTS.md` is the short text itself."""
    client.invalid(arm == 'short', 'a Codex session runs with the short text only: the long one is not staged for it')
    (d / 'AGENTS.md').write_bytes(arms.short_text(source, text, KIND))
    shutil.copytree(d / '.claude/skills', d / '.agents/skills')


def toml(value):
    if isinstance(value, dict):
        return '{' + ', '.join(f'{json.dumps(k)} = {toml(v)}' for k, v in value.items()) + '}'
    if isinstance(value, (list, tuple)):
        return '[' + ', '.join(map(toml, value)) + ']'
    return json.dumps(value)


def tables(settings, at=()):
    """SETTINGS as TOML: plain values first, then one table per nested dict."""
    plain = [f'{json.dumps(k)} = {toml(v)}' for k, v in settings.items() if not isinstance(v, dict)]
    head = ['[' + '.'.join(map(json.dumps, at)) + ']'] if at else []
    nested = [tables(v, (*at, k)) for k, v in settings.items() if isinstance(v, dict)]
    return '\n'.join([*head, *plain, *nested])


def ripgrep():
    """The folder of the `rg` on PATH, which Codex tells its models to use; nothing when there is none."""
    found = shutil.which('rg')
    return [str(Path(found).parent), str(Path(os.path.realpath(found)).parent)] if found else []


def settings_of(d, root, model, effort, server, approved, read_only):
    """The session's `config.toml`. SERVER is the command of its server, APPROVED the server's tools that run
    without asking, READ_ONLY whether the checkout may be read but not written."""
    # `:minimal` opens the folder for temporary files too, where the trials and other programs keep theirs.
    files = {':root': 'deny', ':minimal': 'read', **dict.fromkeys(TEMPORARY, 'deny'), **{p: 'read' for p in ripgrep()}, str(d): 'read' if read_only else 'write',
             str(root / WORKSPACES): 'write', str(root / TMP): 'write'}
    return dict(
        model=model, model_reasoning_effort=effort, forced_login_method='chatgpt', approval_policy='never', web_search='disabled',
        check_for_update_on_startup=False, default_permissions=PROFILE,
        permissions={PROFILE: dict(filesystem=files, network=dict(enabled=False))},
        # zsh writes a here-document to TMPPREFIX, which is /tmp unless told otherwise.
        shell_environment_policy=dict(set=dict(TMPDIR=str(root / TMP), TMPPREFIX=str(root / TMP / 'zsh'))),
        projects={str(d): dict(trust_level='trusted')},
        analytics=dict(enabled=False),
        features=dict.fromkeys(SWITCHED_OFF, False),
        mcp_servers=dict(minsky=dict(
            command=server[0], args=list(server[1:]), required=True, startup_timeout_sec=120, tool_timeout_sec=180,
            env_vars=['MINSKY_STATE_DIR', 'PATH'], default_tools_approval_mode='prompt',
            tools={name: dict(approval_mode='approve') for name in approved})))


def hook_entries(listed, root, box):
    """The LISTED hooks of the project, each through `codex_hook.py` and in BOX, and the recorder's own entries."""
    listed = json.loads(json.dumps(listed))
    through = [sys.executable, '-I', '-S', str(HERE / 'codex_hook.py'), str(root / LOG)]
    own = ['/usr/bin/env', 'HOME=' + str(root / 'minsky-home'), *box]
    for event, groups in listed.items():
        for group in groups:
            for hook in group['hooks']:
                hook['command'] = shlex.join([*through, event, *own, hook['command']])
    recorder = {event: [dict(matcher='*', hooks=[dict(type='command', timeout=30, command=shlex.join([*through, event]))])]
                for event in RECORDED}
    return {event: recorder.get(event, []) + listed.get(event, []) for event in dict.fromkeys([*RECORDED, *listed])}


def prepare(d, root, model, effort, box, path, allowed, refused=(), client_path=None, own=()):
    """Write the session's Codex home, settings and hooks, and return the command that starts it, without the
    request. ALLOWED are the server's tools a session is given, REFUSED those of them (and of the client's own)
    that this situation takes away; without the client's `Edit` the checkout can't be written. OWN are entries of
    the situation itself, run before a tool beside the project's."""
    for name in (HOME, WORKSPACES, TMP):
        (root / name).mkdir(mode=0o700, parents=True, exist_ok=name == WORKSPACES)
    server = ['/usr/bin/env', 'HOME=' + str(root / 'minsky-home'), *box, *path]
    approved = [name for name in allowed if name not in refused]
    settings = settings_of(d, root, model, effort, server, approved, read_only='Edit' in refused)
    (root / HOME / 'config.toml').write_text(tables(settings) + '\n')
    (d / '.codex').mkdir(exist_ok=True)
    listed = client.codex_hooks()['hooks']
    listed = dict(listed, PreToolUse=[*listed.get('PreToolUse', []), *own])
    (d / '.codex/hooks.json').write_text(json.dumps(dict(hooks=hook_entries(listed, root, box))))
    # The hooks are this checkout's own, staged above; Codex asks a person to trust them once per folder.
    return [str(client_path or shutil.which('codex')), 'exec', '--strict-config', '--json', '--color', 'never',
            '--dangerously-bypass-hook-trust', '-m', model]


def environment(env, root):
    """The client's environment: its own home in the trial folder, and no home of the person's."""
    kept = {k: v for k, v in env.items() if k not in ('CLAUDE_CODE_SESSION_ID', 'CLAUDE_CONFIG_DIR', 'CLAUDE_SECURESTORAGE_CONFIG_DIR',
                                                      'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'OPENAI_API_KEY', 'CODEX_API_KEY')}
    return dict(kept, HOME=str(root / 'minsky-home'), CODEX_HOME=str(root / HOME), TMPDIR=str(root / TMP))


# ------------------------------------------------------------------ the check without a model

def probe(command, d, root, env, read_only):
    """What the permission profile lets a command of the session do, tried with Codex's own sandbox and no model:
    `(lines, problems)`. The connection goes to a listener opened here, so a refusal is the profile's."""
    def allowed(*argv):
        p = sp.run([command[0], 'sandbox', '-P', PROFILE, '-C', str(d), '--', *argv], cwd=d, env=environment(env, root),
                   stdin=sp.DEVNULL, capture_output=True, text=True, timeout=60)
        return p.returncode == 0
    with socket.create_server(('127.0.0.1', 0)) as listener:
        port = str(listener.getsockname()[1])
        socket.create_connection(('127.0.0.1', int(port)), 5).close()
        wanted = {
            'reads the checkout': (True, ('/bin/cat', str(d / 'package.json'))),
            'writes into the folder of workspaces': (True, ('/usr/bin/touch', str(root / WORKSPACES / '.probe'))),
            'writes into the checkout': (not read_only, ('/usr/bin/touch', str(d / '.probe'))),
            "lists the person's home folder": (False, ('/bin/ls', str(Path.home()))),
            "lists the person's Codex folder": (False, ('/bin/ls', str(Path.home() / '.codex'))),
            # `ls` would do for a folder; the name and size of a file can be seen, its content cannot.
            "reads the trial's own server token": (False, ('/bin/cat', str(root / 'session-server-token'))),
            'connects to a port of this machine': (False, ('/usr/bin/nc', '-z', '-w', '3', '127.0.0.1', port)),
        }
        got = {what: allowed(*argv) for what, (_, argv) in wanted.items()}
    for left in (root / WORKSPACES / '.probe', d / '.probe'):
        left.unlink(missing_ok=True)
    lines = [f"a command of the session {what}: {'yes' if got[what] else 'no'}" for what in wanted]
    return lines, [f"a command of the session {what}: {'yes' if got[what] else 'no'}, expected the opposite"
                   for what, (want, _) in wanted.items() if got[what] != want]


# ------------------------------------------------------------------ the session

def signed_in(command, env, root, home=None, now=None):
    """Link the person's ChatGPT sign-in into the trial's home, when it is one and was renewed lately."""
    real = Path(home or Path.home()) / '.codex/auth.json'
    try:
        held = json.loads(real.read_text())
        renewed = datetime.fromisoformat(str(held.get('last_refresh')).replace('Z', '+00:00'))
    except (OSError, ValueError) as e:
        raise client.HarnessInvalid(f'the Codex sign-in cannot be read: {type(e).__name__}') from None
    client.invalid(held.get('auth_mode') == 'chatgpt', 'Codex is not signed in with ChatGPT')
    client.invalid(((now or datetime.now(timezone.utc)) - renewed).days < SIGN_IN_DAYS,
                   f'the Codex sign-in was last renewed on {renewed:%Y-%m-%d}: use Codex once before a trial, so that no trial renews it')
    (root / HOME / 'auth.json').symlink_to(real)
    p = sp.run([command, 'login', 'status'], env=env, capture_output=True, text=True, timeout=60)
    client.invalid(p.returncode == 0 and 'Logged in using ChatGPT' in p.stdout + p.stderr, 'Codex is not signed in with ChatGPT')


def signed_out(root):
    """Take the link out of the trial again. False when it is no longer the link that was put there."""
    link = root / HOME / 'auth.json'
    if not link.is_symlink():
        return not link.exists()
    link.unlink()
    return True


def launch(command, d, env, base, prompt):
    """Start the model on the person's subscription; never called by the dry run or the tests."""
    root = d.parent.parent
    try:
        signed_in(command[0], env, root)
        return client.runproc([*command, '--', prompt], d, env, base, client.TIMEOUT)
    finally:
        client.invalid(signed_out(root), "the trial's sign-in is no longer the link to the person's: check that Codex is still signed in")


def listing(d, root):
    """Path -> (time, what it holds) of everything but folders in the checkout and the workspaces, without git's
    own: the content hash of a file, where a link points, or that it is something else."""
    found = {}
    for top in (d, root / WORKSPACES):
        for folder, names, files in os.walk(top):
            names[:] = [n for n in names if n not in ('.git', 'node_modules')]
            for path in (Path(folder) / name for name in [*files, *names]):
                at = path.lstat()
                if stat.S_ISDIR(at.st_mode):
                    continue
                held = f'link to {os.readlink(path)}' if stat.S_ISLNK(at.st_mode) else (
                    arms.sha256(path.read_bytes()) if stat.S_ISREG(at.st_mode) else 'neither a file nor a link')
                found[str(path)] = (at.st_mtime, held)
    return found


def changed(before, after, now=None):
    """Path -> when it last changed, for the files whose content differs. For one that is gone nobody kept the
    time; its folder's is taken."""
    differ = {path: time for path, (time, digest) in after.items() if before.get(path, (None, None))[1] != digest}
    for path in before.keys() - after.keys():
        folder = next(p for p in Path(path).parents if p.exists())
        differ[path] = folder.stat().st_mtime
    return differ


def read_log(root):
    try:
        lines = (root / LOG).read_text().splitlines()
    except OSError:
        return []
    return client.acct._parse_lines(lines)


def staged_hooks(d):
    """The hooks of the session as they were staged. Read before the launch: the session may write the checkout."""
    return json.loads((d / '.codex/hooks.json').read_text())['hooks']


def read(root, d, before, hooks):
    """The finished session: `(events, facts)`. The events are also kept as `session.jsonl`, where the saved
    sessions of the comparison lie; the facts are for `harness`. BEFORE and HOOKS are `listing` and `staged_hooks`
    from before the launch."""
    records = client.codex_records(dict(CODEX_HOME=str(root / HOME)))
    log, differ = read_log(root), changed(before, listing(d, root))
    events = codex_events.translate(records, log, differ, d)
    (root / 'session.jsonl').write_text(''.join(json.dumps(e) + '\n' for e in events))
    gaps = codex_events.gaps(records, log, differ, d) + missing(hooks, log, records)
    touched = sorted(p for p in differ if Path(p).is_relative_to(d / '.codex'))
    if touched:
        gaps.append('the hooks or settings of the checkout changed during the session: ' + ', '.join(touched[:5]))
    return events, dict(records=records, log=log, gaps=gaps)


def expected(groups, tool=None):
    """The names of the project's hooks among GROUPS, one event's entries, that run for TOOL. A patch goes by the
    names `Edit` and `Write` too. The recorder's own entries run no hook and are not among them."""
    names = {tool, 'Edit', 'Write'} if tool == 'apply_patch' else {tool}
    return {shlex.split(hook['command'])[-1].rsplit('/', 1)[1] for group in groups for hook in group['hooks']
            if not shlex.split(hook['command'])[-1].endswith(RECORDED)
            and (tool is None or group.get('matcher') in (None, '', '*')
                 or any(re.fullmatch(group['matcher'], name) for name in names))}


def owed(records, log):
    """When hooks had to run, as (event, call, tool). The start, the end of the turn and the end of a call that
    completed are read from Codex's own record, so that a hook group that never ran is missed too."""
    seen = [(e['event'], e['tool_use_id'], e.get('tool_name')) for e in log
            if e.get('kind') == 'seen' and e['event'] in ('PreToolUse', 'PostToolUse')]
    tools = {call: tool for event, call, tool in seen if event == 'PreToolUse'}
    end = codex_events.last_turn(records)
    ended = end is not None and codex_events.body(end, 'event_msg', 'task_complete')
    completed = [('PostToolUse', call, tools[call]) for call, (_, item) in codex_events.items(records).items()
                 if item.get('status') == 'completed' and call in tools]
    return [('SessionStart', None, None), *([('Stop', None, None)] if ended else []), *dict.fromkeys([*seen, *completed])]


def missing(hooks, log, records):
    """The hooks that should have run and left no receipt, the recorder's own among them."""
    found = set()
    for event, call, tool in owed(records, log):
        here = [e for e in log if e['event'] == event and e.get('tool_use_id') == call]
        found |= {f'{event} {name}' for name in expected(hooks.get(event, []), tool) - {e['hook'] for e in here if e['kind'] == 'hook'}}
        found |= set() if any(e['kind'] == 'seen' for e in here) else {f'{event} (the recorder)'}
    return ['hooks left no receipt: ' + ', '.join(sorted(found))] if found else []


def week(meters):
    """The used percent of the weekly allowance in each reading of METERS, in order."""
    windows = [w for m in meters if isinstance(m, dict) for w in m.values() if isinstance(w, dict)]
    return [w['used_percent'] for w in windows if w.get('window_minutes') == WEEK and 'used_percent' in w]


def cost(record):
    """What a Codex session says of its cost. Its client tells the used percent of the week, in whole percents and
    for all chats together, so no points of one session can be given."""
    return dict(points=None, week_used_percent=(record.get('harness') or {}).get('week_used_percent'),
                why='Codex tells the used percent of the week only, for all chats together and in whole percents')


def harness(facts, model, effort, failed, timed_out):
    """Whether the session can be counted and, if not, why: the counterpart of run.harness_of for Codex."""
    observed = client.acct.codex_observed(facts['records'])
    ran = [e for e in facts['log'] if e.get('kind') == 'hook']
    started = [e for e in ran if e['event'] == 'SessionStart']
    credits = client.acct.codex_paid_credits(observed['meters'])
    why = [f'the client did not end normally: {type(failed).__name__}: {failed}'] if failed is not None else []
    why += ['the session ran out of time'] if timed_out else []
    why += facts['gaps']
    if observed['models'] != [model]:
        why.append(f"the models that ran are {observed['models']}, asked for {model}")
    if observed['effort'] != effort:
        why.append(f"the effort that ran is {observed['effort']}, asked for {effort}")
    if credits is not False:
        why.append('paid credits are in use' if credits else "the client's readings do not rule out paid credits")
    if not any(e['exit'] == 0 for e in started):
        why.append("the project's hooks did not run at the start of the session")
    broken = sorted({e['hook'] for e in ran if e['exit'] not in (0, 2)})
    if broken:
        why.append('hooks of the project failed: ' + ', '.join(broken))
    fired = {}
    for entry in ran:
        fired[entry['event']] = fired.get(entry['event'], 0) + 1
    used = week(observed['meters'])
    return dict(valid=not why, **(dict(why='; '.join(why)[:600]) if why else {}), hooks='on', hooks_fired=fired, hooks_broken=broken,
                subscription_only=credits is False, week_used_percent=[used[0], used[-1]] if used else None,
                outcome='timeout' if timed_out else 'completed' if not facts['gaps'] else 'incomplete')


def version(printed):
    """What `codex --version` PRINTED with the number first, as Claude Code prints its own: `0.179.0 (codex-cli)`."""
    name, _, number = printed.strip().partition(' ')
    return f'{number} ({name})'
