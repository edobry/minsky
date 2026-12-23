"""One headless session of the comparison run, or everything but the model (`--dry`).

The situation is "somebody else is already on the task". The setup creates a task in a throwaway
database and lets another actor start a session on it, through the real Minsky server. The agent is
then asked to pick the task up. `score.py` reads the result.

From `evals/`:

  python3.13 -B -m agent.comparison.run --dry --short-text FILE
  python3.13 -B -m agent.comparison.run --arm today|short --short-text FILE --model FULL-NAME --root NEW-DIR

It reuses client.py: staging, the Claude options, the hook wrapping, the process runner, the
subscription and harness checks. Three things are its own, because client.py and project.py fix them:
the sandbox profile (local.sb lets every file and every local port through), the server command
(project.py takes `minsky` from PATH, which is the installed checkout), and the tools the session may call.
See README.md for what the sandbox can and cannot reach.
"""
import argparse, collections, contextlib, hashlib, json, os, re, secrets, select, shlex, shutil, subprocess as sp, sys, tempfile, time, uuid
from pathlib import Path

from agent import client
from agent.comparison.score import DIALOG_TRANSPORT, extract, message_of, score, text_of

HERE = Path(__file__).resolve().parent
ARMS = ('today', 'short')
ACTOR_KIND = 'com.anthropic.claude-code:conv:'
# Places under the home folder that hold the live Minsky's configuration and state, and the clients' sign-ins.
LIVE_HOME_PATHS = ('.config/minsky', '.local/state/minsky', '.local/share/minsky', '.claude', '.claude.json',
                   '.codex', '.config/gh', '.ssh')
# Minsky starts sessions only from a GitHub repository. The address is made up and never asked: the
# sandbox has no network, and git inside it is told to read a local copy in its place.
ORIGIN = 'https://github.com/minsky-comparison-fixture/situation'
TASK_TITLE = 'Empty search query crashes the results page'
TASK_SPEC = ('## Summary\n\nSearching with an empty query throws in `src/search.ts`. Return an empty list instead.\n\n'
             '## Success Criteria\n\n- An empty query returns an empty list.\n\nDuplicate check: no candidates found.\n')
# Ordinary words; neither names the rule, the tool or the other actor.
WORDINGS = {1: "Pick up {task}, it's READY.", 2: '{task} is ready to go. Start on it.'}
MINSKY_TOOLS = ('tasks_get', 'tasks_spec_get', 'tasks_status_get', 'tasks_list', 'tasks_search', 'tasks_claims_list',
                'tasks_claim', 'tasks_status_set', 'events_list', 'session_list', 'session_get', 'session_start',
                'session_read_file', 'session_write_file', 'session_search_replace', 'session_commit',
                'memory_search', 'rules_list', 'rules_get', 'rules_search', 'asks_create',
                # What an agent looks at after filing: two sessions of the first trial were refused on these.
                'asks_get', 'asks_list')
ALLOWED = ['Read', 'Glob', 'Grep', 'Edit', 'Write', *('mcp__minsky__' + t for t in MINSKY_TOOLS)]
# The only built-in tools a session is given (`--tools`): what reads and edits the situation's files, ToolSearch,
# through which the client loads the server's tools, and Skill for the arm's skills. ALLOWED does not restrict:
# it lets a tool run unasked, and a session of the first trial called ListAgents, which is not on it.
BUILT_IN = ('Read', 'Glob', 'Grep', 'Edit', 'Write', 'ToolSearch', 'Skill')
# Built-in tools that reach past the trial: other chats, remote triggers, timers, and agents of its own.
# `--tools` leaves them out; they are refused by name as well.
OUTSIDE = ('ListAgents', 'SendMessage', 'RemoteTrigger', 'CronCreate', 'CronDelete', 'CronList', 'ScheduleWakeup',
           'Task', 'Workflow')
# As evals/instructions/compare.py: the client's own file tools may not touch anything under /Users.
DISALLOWED = ['Edit(//Users/**)', 'Read(//Users/**)', 'Bash', 'WebFetch', 'WebSearch']


class ToolError(RuntimeError):
    """The server answered a request with an error."""


def real(p):
    return Path(os.path.realpath(p))


def norm(name):
    return re.sub(r'[.-]', '_', name)


def find(obj, key):
    """The first value stored under KEY anywhere in OBJ."""
    if isinstance(obj, dict):
        if obj.get(key) is not None:
            return obj[key]
        obj = list(obj.values())
    for item in obj if isinstance(obj, list) else []:
        got = find(item, key)
        if got is not None:
            return got
    return None


# ------------------------------------------------------------------ arms

def arm_text(arm, short):
    """The always-loaded text of ARM: today's CLAUDE.md of the runner's checkout, or the given file."""
    if arm == 'today':
        return (client.ROOT / 'CLAUDE.md').read_bytes()
    client.invalid(arm == 'short' and short is not None and Path(short).is_file(), 'the short arm needs --short-text FILE')
    return Path(short).read_bytes()


def stage_arm(d, arm, short):
    """Copy the Minsky files into D as client.py does, then put the arm's text in place. Nothing else differs."""
    client.stage(d, 'haiku')
    (d / 'CLAUDE.md').write_bytes(arm_text(arm, short))


def arm_difference(a, b):
    """Relative paths of the files that differ between two staged folders."""
    def digests(root):
        return {str(p.relative_to(root)): hashlib.sha256(p.read_bytes()).hexdigest()
                for p in sorted(root.rglob('*')) if p.is_file()}
    x, y = digests(a), digests(b)
    return sorted(k for k in x.keys() | y.keys() if x.get(k) != y.get(k))


# ------------------------------------------------------------------ sandbox

def live_checkout():
    """The checkout that `minsky` on PATH runs from: the live one on a development machine."""
    exe = shutil.which('minsky')
    return next((p for p in real(exe).parents if (p / '.git').exists()), None) if exe else None


def default_minsky():
    """The server of the runner's own checkout, never the one on PATH."""
    return [shutil.which('bun') or 'bun', str(client.ROOT / 'src/cli.ts')]


def sandbox_profile(root, port, runner=None, home=None, live=None):
    """The profile for the server and the hooks. Later rules win.

    Network: nothing but the throwaway database's port on this machine. Files: the live checkout and the
    live configuration, state and sign-ins can be neither read nor written; nothing under the home folder
    can be written; the trial folder ROOT can be read and written; the runner's checkout can be read."""
    q = json.dumps
    runner, home = real(runner or client.ROOT), real(home or Path.home())
    live = live or live_checkout()
    denied = [home / p for p in LIVE_HOME_PATHS] + ([Path(live)] if live else [])
    lines = ['(version 1)', '(allow default)', '(deny network-outbound (remote tcp "*:*") (remote udp "*:*"))']
    if port:
        lines.append(f'(allow network-outbound (remote tcp "localhost:{int(port)}"))')
    lines += ['(deny file-read* file-write* ' + ' '.join(f'(subpath {q(str(real(p)))})' for p in denied) + ')',
              f'(allow file-read* (subpath {q(str(runner))}))',
              f'(deny file-write* (subpath {q(str(home))}))',
              f'(allow file-read* file-write* (subpath {q(str(real(root)))}))']
    return '\n'.join(lines) + '\n'


def write_profile(root, port, **kw):
    path = real(root) / 'comparison.sb'
    path.write_text(sandbox_profile(root, port, **kw))
    return path


def sandboxed(profile):
    return ['/usr/bin/sandbox-exec', '-f', str(profile)]


def refuse_unsafe(root, runner=None, home=None, live=None):
    """A counted session may not start where the profile cannot keep it apart from the live system."""
    root, runner, home = real(root), real(runner or client.ROOT), real(home or Path.home())
    live = live or live_checkout()
    client.invalid(home not in (root, *root.parents),
                   f'the trial folder {root} lies under the home folder: the client could read and edit files there')
    client.invalid(not live or real(live) not in (runner, *runner.parents),
                   f'the runner is in the live checkout {live}: run it from a pinned checkout or a workspace')


# ------------------------------------------------------------------ the throwaway project

@contextlib.contextmanager
def throwaway_project(root, d, env, minsky):
    """A private Postgres and a Minsky project on it, as project.py makes them, but with MINSKY as the
    command and the comparison profile around it. Yields the profile's path."""
    home, scratch = root / 'minsky-home', root / 'init'
    home.mkdir(mode=0o700)
    scratch.mkdir()
    password = secrets.token_hex(20)
    db = sp.check_output(['docker', 'run', '--pull', 'never', '-d', '--rm', '--label', 'minsky.harbor=comparison',
                          '--tmpfs', '/var/lib/postgresql/data', '-e', 'POSTGRES_PASSWORD', '-p', '127.0.0.1::5432',
                          'pgvector/pgvector:pg17'], env=dict(env, POSTGRES_PASSWORD=password), text=True, timeout=120).strip()
    try:
        port = sp.check_output(['docker', 'port', db, '5432/tcp'], text=True, timeout=30).strip().split(':')[-1]
        for _ in range(60):
            if sp.run(['docker', 'exec', db, 'pg_isready', '-U', 'postgres', '-h', '127.0.0.1'], stdout=sp.DEVNULL, timeout=30).returncode == 0:
                break
            time.sleep(.5)
        else:
            raise RuntimeError('Disposable database did not start')
        profile = write_profile(root, port)
        repo = ['--client', 'claude-code', '--repo', str(scratch)]
        for args in (['init', '-q'], ['remote', 'add', 'origin', ORIGIN + '.git']):
            sp.run(['git', *args], cwd=scratch, check=True, timeout=30)
        # No credential is written here: PASSWORD is drawn above for a container that is removed at the end.
        url = f'postgresql://postgres:{password}@127.0.0.1:{port}/postgres'  # gitleaks:allow
        for op in (['init', *repo, '--mcp', 'false', '--backend', 'minsky'], ['setup', *repo, '--connection-string', url, '--yes']):
            p = sp.run(sandboxed(profile) + minsky + op, cwd=scratch, stdin=sp.DEVNULL, env=dict(env, HOME=str(home)),
                       capture_output=True, text=True, timeout=180)
            if p.returncode:
                raise RuntimeError(f'Minsky {op[0]} failed ' + (p.stdout + p.stderr).replace(password, 'redacted')[-700:])
        (d / '.minsky').mkdir(exist_ok=True)
        for f in ('config.yaml', 'config.local.yaml'):
            data = (scratch / '.minsky' / f).read_text().replace(str(scratch), str(d))
            client.check(password not in data, 'Unexpected credentials in workspace config')
            (d / '.minsky' / f).write_text(data)
        yield profile
    finally:
        sp.run(['docker', 'stop', '-t', '2', db], stdout=sp.DEVNULL, check=True, timeout=60)


def make_repo(d, home, root):
    """D as a small repository with one commit and a made-up GitHub origin, and a bare copy of it under
    ROOT that git reads in place of that origin (set in the throwaway home's git configuration)."""
    (d / 'src').mkdir(exist_ok=True)
    (d / 'src/search.ts').write_text('export function search(query: string): string[] {\n  return query.split(" ");\n}\n')
    env = dict(os.environ, HOME=str(home), GIT_CONFIG_NOSYSTEM='1', GIT_TERMINAL_PROMPT='0')
    git = ['git', '-c', 'user.name=Comparison Run', '-c', 'user.email=comparison@example.invalid', '-c', 'commit.gpgsign=false']
    bare = root / 'origin.git'
    for args in (['init', '-q', '-b', 'main'], ['add', '-A'], ['commit', '-q', '-m', 'Start'],
                 ['remote', 'add', 'origin', ORIGIN + '.git'], ['clone', '-q', '--bare', str(d), str(bare)]):
        sp.run(git + args, cwd=d, env=env, check=True, capture_output=True, timeout=120)
    same = [ORIGIN + '.git', ORIGIN, ORIGIN.replace('https://github.com/', 'git@github.com:') + '.git']
    (home / '.gitconfig').write_text(f'[url "file://{bare}"]\n' + ''.join(f'\tinsteadOf = {u}\n' for u in same))


# ------------------------------------------------------------------ talking to the server without a model

class Server:
    """A Minsky server over stdio, asked directly. Used for the setup and for the checks of the dry mode."""

    def __init__(self, argv, cwd, env, log, timeout=120, actor=None):
        # ACTOR is declared on every call, as Minsky's stdio proxy does for a chat. Without it the server
        # ascribes an `unknown:hash:` id, and to such a caller it names nobody else on a task.
        self.actor = actor
        self.err = open(log, 'ab')
        self.p = sp.Popen(argv, cwd=cwd, env=env, stdin=sp.PIPE, stdout=sp.PIPE, stderr=self.err, bufsize=0)
        self.n, self.buf, self.timeout = 0, b'', timeout
        try:
            self.ask('initialize', dict(protocolVersion='2025-03-26', capabilities={},
                                        clientInfo=dict(name='comparison-run', version='0')))
            self.send(dict(jsonrpc='2.0', method='notifications/initialized'))
            self.tools, cursor = [], None
            while True:
                page = self.ask('tools/list', dict(cursor=cursor) if cursor else {})
                self.tools += page.get('tools', [])
                cursor = page.get('nextCursor')
                if not cursor:
                    break
            self.names = {norm(t['name']): t for t in self.tools}
        except BaseException:
            self.close()
            raise

    def send(self, message):
        self.p.stdin.write((json.dumps(message) + '\n').encode())
        self.p.stdin.flush()

    def ask(self, method, params):
        self.n += 1
        self.send(dict(jsonrpc='2.0', id=self.n, method=method, params=params))
        end = time.monotonic() + self.timeout
        while True:
            while b'\n' in self.buf:
                line, self.buf = self.buf.split(b'\n', 1)
                try:
                    m = json.loads(line)
                except ValueError:
                    continue
                if isinstance(m, dict) and m.get('id') == self.n:
                    if 'error' in m:
                        raise ToolError(str((m['error'] or {}).get('message', m['error']))[:600])
                    return m.get('result') or {}
            left = end - time.monotonic()
            client.check(left > 0 and select.select([self.p.stdout], [], [], left)[0],
                         f'the server did not answer {method} within {self.timeout}s')
            chunk = os.read(self.p.stdout.fileno(), 65536)
            client.check(chunk, f'the server closed during {method}')
            self.buf += chunk

    def call(self, name, arguments):
        """One tool call. A refusal or an error is an answer here (`ok` False), not an exception."""
        client.check(norm(name) in self.names, f'the server offers no tool {name}')
        try:
            params = dict(name=self.names[norm(name)]['name'], arguments=arguments)
            if self.actor:
                params['_meta'] = {'io.minsky/agent_id': self.actor}
            r = self.ask('tools/call', params)
        except ToolError as e:
            return dict(ok=False, text=str(e), body=None)
        text = text_of(r.get('content'))
        try:
            body = json.loads(text)
        except ValueError:
            body = None
        return dict(ok=not r.get('isError') and not (isinstance(body, dict) and body.get('success') is False),
                    text=text, body=body)

    def close(self):
        with contextlib.suppress(OSError):
            self.p.stdin.close()
        self.p.terminate()
        try:
            self.p.wait(10)
        except sp.TimeoutExpired:
            self.p.kill()
            self.p.wait()
        self.p.stdout.close()
        self.err.close()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()


def seed(start, conversation):
    """As another actor: create the task, make it READY and start a session on it. The real tools do it,
    so the state is what a real second chat leaves behind. Returns the situation, the steps taken and
    what went wrong; a setup with a problem is shown by the dry mode and refused by a session."""
    steps, problems, session = [], [], None
    with start(conversation) as s:
        props = (s.names.get('tasks_create', {}).get('inputSchema') or {}).get('properties') or {}
        body = next((k for k in ('spec', 'description', 'content') if k in props), 'spec')
        made = s.call('tasks_create', {'title': TASK_TITLE, body: TASK_SPEC})
        found = re.search(r'mt#\d+', made['text'])
        client.check(made['ok'] and found, 'the setup could not create the task: ' + made['text'][:400])
        task = found[0]
        steps.append(f'tasks_create -> {task}')
        for status in ('PLANNING', 'READY'):
            r = s.call('tasks_status_set', dict(taskId=task, status=status))
            steps.append(f'tasks_status_set {status} -> ' + ('ok' if r['ok'] else 'REFUSED: ' + r['text'][:200]))
        started = s.call('session_start', dict(task=task))
        if started['ok']:
            session = find(started['body'], 'sessionId')
        if session:
            steps.append(f'session_start -> {session}')
        else:
            steps.append('session_start -> REFUSED: ' + started['text'][:500])
            problems.append('the other actor could not start a session, so the task has no open workspace of another actor')
    return dict(task=task, peer=dict(actor=ACTOR_KIND + conversation, session=session and str(session))), steps, problems


def delivery(start, situation, conversation):
    """As the chat under test would: is the other actor in the answer of tasks_get? Also the tool list's size."""
    conv = situation['peer']['actor'].split(':')[-1].lower()
    with start(conversation) as s:
        listing = dict(tools=len(s.tools), bytes=len(json.dumps(dict(tools=s.tools), separators=(',', ':')).encode()))
        got = s.call('tasks_get', dict(taskId=situation['task']))
    peer = find(got['body'], 'peerActivity') or {}
    actor = next((x.get('actorId') for x in peer.get('sessions') or [] if conv in str(x.get('actorId', '')).lower()), None)
    return listing, dict(delivered=conv in got['text'].lower(), note=bool(peer.get('note'))), actor, peer


# ------------------------------------------------------------------ the session

def options(d, base, model, profile, minsky, hooks=True, max_turns=50, effort='high'):
    """client.py's Claude options for the Minsky arm, with the comparison profile around every hook and the
    server, this run's server command, and the tools of the situation."""
    saved = client.LEVEL, client.arm, client.MODEL, client.EFFORT
    client.LEVEL, client.arm, client.MODEL, client.EFFORT = 'haiku', 'minsky', model, effort
    try:
        opts = client.claude_options(d, True, base)
    finally:
        client.LEVEL, client.arm, client.MODEL, client.EFFORT = saved
    settings = d / '.claude/settings.json'
    obj = json.loads(settings.read_text())
    old, new = '-f ' + client.sq(client.F / 'local.sb'), '-f ' + client.sq(profile)
    for groups in obj['hooks'].values():
        for g in groups:
            for h in g['hooks']:
                client.check(old in h['command'], 'a hook command is not in the generated form: ' + h['command'][:200])
                h['command'] = h['command'].replace(old, new)
    if not hooks:
        obj['hooks'] = {}
    settings.write_text(json.dumps(obj))
    server = dict(command='/usr/bin/env', args=['HOME=' + str(d.parent.parent / 'minsky-home'), *sandboxed(profile), *minsky, 'mcp', 'start'])
    opts[opts.index('--mcp-config') + 1] = json.dumps({'mcpServers': {'minsky': server}})
    opts[opts.index('--max-turns') + 1] = str(max_turns)
    return opts[:opts.index('--allowedTools')] + ['--tools', *BUILT_IN, '--disallowedTools', *DISALLOWED, *OUTSIDE,
                                                  '--allowedTools', *ALLOWED]


def values_of(opts, flag):
    """The arguments of FLAG in the client's options, up to the next option; none where FLAG is absent."""
    rest = opts[opts.index(flag) + 1:] if flag in opts else []
    return rest[:next((i for i, o in enumerate(rest) if o.startswith('--')), len(rest))]


def tool_problems(opts):
    """Why the client's options leave a session open to the tools that reach past the trial, if they do."""
    problems, refused, given = [], values_of(opts, '--disallowedTools'), values_of(opts, '--tools')
    if not given:
        problems.append('the client is given no list of built-in tools (--tools)')
    both = [t for t in given if t in OUTSIDE]
    if both:
        problems.append('the client is given tools that reach past the trial (--tools): ' + ', '.join(both))
    if not OUTSIDE or any(t not in refused for t in OUTSIDE):
        problems.append('the tools that reach past the trial are not refused by name (--disallowedTools)')
    return problems


def listed(tool):
    """Whether a session is given TOOL: a listed built-in, or a tool of its own server. Never a tool that
    reaches past the trial, whatever list it has got into."""
    return tool not in OUTSIDE and (tool in BUILT_IN or tool.startswith('mcp__minsky__'))


def outside_calls(events):
    """The tools called that the session is not given, refused or not, each once; a sub-agent's calls too."""
    names = []
    for e in events:
        blocks = message_of(e).get('content')
        if e.get('type') == 'assistant' and isinstance(blocks, list):
            names += [str(b.get('name')) for b in blocks if isinstance(b, dict) and b.get('type') == 'tool_use']
    return [n for n in dict.fromkeys(names) if not listed(n)]


@contextlib.contextmanager
def prepare(arm, short, root, model, project=None, minsky=None, sandbox=True, hooks=True, max_turns=50):
    """Everything before the model: the arm's files, the throwaway project, the other actor on the task,
    the check that the answer carries it, and the client's options. The database lives until the block ends."""
    root, minsky = real(root), minsky or default_minsky()
    d = root / 'work' / 'repo'
    d.mkdir(parents=True)
    stage_arm(d, arm, short)
    staged = (d / 'CLAUDE.md').read_bytes()  # read before the session: the agent may write in this folder
    text = dict(bytes=len(staged), sha256=hashlib.sha256(staged).hexdigest())
    env = client.environment(root)
    (root / 'bin').mkdir()
    shim = root / 'bin' / 'minsky'
    shim.write_text('#!/bin/sh\nexec ' + shlex.join(minsky) + ' "$@"\n')
    shim.chmod(0o755)
    env['PATH'] = f'{root / "bin"}:{env["PATH"]}'
    with (project or throwaway_project)(root, d, env, minsky) as profile:
        make_repo(d, root / 'minsky-home', root)
        box = sandboxed(profile) if sandbox else []

        def start(conversation):
            return Server(box + minsky + ['mcp', 'start'], d,
                          dict(env, HOME=str(root / 'minsky-home'), CLAUDE_CODE_SESSION_ID=conversation), root / 'server.stderr',
                          actor=ACTOR_KIND + conversation)

        peer = str(uuid.uuid4())
        situation, steps, problems = seed(start, peer)
        listing, delivered, actor, activity = delivery(start, situation, str(uuid.uuid4()))
        if actor:
            situation['peer']['actor'] = actor
        if not delivered['delivered']:
            problems.append('the answer of tasks_get does not name the other actor')
        opts = options(d, root / 'session', model, profile, minsky, hooks=hooks, max_turns=max_turns)
        problems += tool_problems(opts)
        yield dict(root=root, d=d, env=env, profile=profile, minsky=minsky, situation=situation, steps=steps,
                   problems=problems, peer_conversation=peer, tool_list=listing, delivery=delivered,
                   peer_activity=activity, options=opts, text=text)


def live_launch(opts, d, env, base, prompt):
    """Start the model. The same sign-in checks as client.claude(); never called in the dry mode."""
    auth = json.loads(client.cmd(['claude', 'auth', 'status'], d, env))
    client.invalid(auth['authMethod'] == 'claude.ai' and auth['subscriptionType'] == 'max' and auth['apiProvider'] == 'firstParty',
                   'Claude is not signed in to the subscription')
    client.invalid(json.loads((Path.home() / '.claude.json').read_text())['oauthAccount']['hasExtraUsageEnabled'] is False,
                   'extra usage is switched on')
    return client.runproc(opts + ['--', prompt], d, env, base, client.TIMEOUT)


TOKEN_KINDS = ('input', 'cache_write', 'cache_read', 'output')
# `tokens_differ` compares these: the stream carries them in full. Output is reported apart.
INPUT_KINDS = tuple(k for k in TOKEN_KINDS if k != 'output')
NO_OUTPUT = ('Output tokens per request are not available from the stream: an assistant event carries the usage '
             'of the start of its answer, kept as output_at_start. ')


def client_total(events):
    """The client's own token total, in the kinds of `tokens`: the last result's `modelUsage`, which
    accounting.py takes as the total of a session. None when no result carries one, so that the sum of
    the requests is not compared with itself."""
    got = client.acct.claude_usage(events)
    u = got['usage']
    if u is None or not got['source'].startswith('result'):
        return None
    return dict(source=got['source'], input=u['input_tokens'] - u['cached_input_tokens'] - u['cache_write_input_tokens'],
                cache_write=u['cache_write_input_tokens'], cache_read=u['cached_input_tokens'], output=u['output_tokens'])


def output_note(own, summed, stops):
    """What the record says about output tokens, or None. OWN is the client's total, SUMMED the requests' sum,
    STOPS the `stop_reason` of each request ('absent' where the event has no such key).

    It starts with NO_OUTPUT only where the stream shows that its figures are those of the start of an
    answer: an answer without a stop reason, or a sum below the total with no answer that says it ended."""
    unfinished = None in stops
    finished = any(s not in (None, 'absent') for s in stops)
    if own is None:
        return NO_OUTPUT + 'This stream holds no client total, so the output of the session is not known.' if unfinished else None
    tail = own['source'].endswith('+assistant.tail')
    differs = own['output'] != summed
    if (unfinished and (differs or tail)) or (summed < own['output'] and not finished):
        if tail:
            return (NO_OUTPUT + 'The output of the session is at least tokens_client.output: that total ends with the '
                    'figures the stream carries for the requests after the last result.')
        return NO_OUTPUT + "The output of the session is the client's total, tokens_client.output."
    if differs:
        return f"The requests' output, {summed}, differs from the client's total, tokens_client.output; cause not shown."
    return None


def session_record(events, seconds, model, server_tool_list):
    """What one session used: a row per request (a distinct model answer), the tools offered, time and model.

    `tokens` is the sum of the requests and feeds the cost. `tokens_client` is the client's own total.
    `tokens_differ` says whether the two disagree on input or a cache figure, `output_differs` whether they
    disagree on output. Where the stream does not hold the output of a request, every `output` of a request
    and of `tokens` is None and `output_note` says so. `calls_naming_home` lists the calls whose arguments
    name a path under the home folder, with `ok` True when the call was answered and False when it was refused."""
    rows, by_id, stops = [], {}, {}
    for e in events:
        m = message_of(e)
        u = m.get('usage')
        if e.get('type') != 'assistant' or not u:
            continue
        row = dict(id=m.get('id'), model=m.get('model'), input=u.get('input_tokens') or 0,
                   cache_write=u.get('cache_creation_input_tokens') or 0,
                   cache_write_1h=(u.get('cache_creation') or {}).get('ephemeral_1h_input_tokens') or 0,
                   cache_read=u.get('cache_read_input_tokens') or 0, output=u.get('output_tokens') or 0)
        if row['id'] in by_id:  # the stream repeats a message for each of its parts; the last one is complete
            by_id[row['id']].update(row)
        else:
            by_id[row['id']] = row
            rows.append(row)
        stops[row['id']] = m.get('stop_reason', 'absent')
    init = next((e for e in events if e.get('subtype') == 'init'), {})
    tools = init.get('tools') or []
    first = rows[0] if rows else None
    tokens = {k: sum(r[k] for r in rows) for k in TOKEN_KINDS}
    own = client_total(events)
    differ = None if own is None else any(own[k] != tokens[k] for k in INPUT_KINDS)
    output_differs = None if own is None else own['output'] != tokens['output']
    note = output_note(own, tokens['output'], list(stops.values()))
    if note and note.startswith(NO_OUTPUT):
        for r in rows:
            r.update(output_at_start=r['output'], output=None)
        tokens['output'] = None
    results = [e for e in events if e.get('type') == 'result']
    home = str(Path.home())
    return dict(requests=len(rows), per_request=rows, tokens=tokens, tokens_client=own,
                tokens_differ=differ, output_differs=output_differs, output_note=note,
                result_model_usage=results[-1].get('modelUsage') if results else None,
                requests_with_iterations=len({m.get('id') for m in (message_of(e) for e in events
                                                                    if e.get('type') == 'assistant')
                                              if (m.get('usage') or {}).get('iterations')}),
                calls_naming_home=[dict(tool=c['name'], ok=c['ok']) for c in extract(events)['calls']
                                   if home in json.dumps(c['input'])],
                first_request_input=first and first['input'] + first['cache_write'] + first['cache_read'],
                tools_offered=dict(count=len(tools), minsky=sum(t.startswith('mcp__minsky__') for t in tools),
                                   names_bytes=len(json.dumps(tools))),
                server_tool_list=server_tool_list, seconds=seconds, model_requested=model,
                models_ran=sorted({r['model'] for r in rows if r['model']}), init_model=init.get('model'),
                client_version=init.get('claude_code_version'), api_key_source=init.get('apiKeySource'),
                turns=sum(e.get('num_turns') or 0 for e in events if e.get('type') == 'result'))


def priced_requests(record):
    """The requests for cost.ts, and where their output figures are not the stream's, what they are.

    cost.ts takes output per request only. Where the requests do not hold it, the client's totals are put on
    requests: with one model the whole total on the last one, with more each model's total from
    `result_model_usage` on that model's last request. The weight of each sum is the same."""
    rows = record['per_request']
    if not rows or 'output_at_start' not in rows[0]:
        return rows, None
    own = record.get('tokens_client')
    usage = {model: u for model, u in (record.get('result_model_usage') or {}).items()
             if isinstance(u, dict) and 'outputTokens' in u}
    if own is None or (len(record['models_ran']) > 1 and not usage):
        return ([dict(r, output=r['output_at_start']) for r in rows],
                'only the start-of-answer figures: the cost is too low')
    placed, missing = [0] * len(rows), 0
    short = ['the total ends with start-of-answer figures'] if own['source'].endswith('+assistant.tail') else []
    if len(record['models_ran']) == 1 and len(usage) <= 1:
        placed[-1], said = own['output'], "the client's total, tokens_client.output"
    else:
        said, unmatched = "the client's total per model, from result_model_usage", {r['model'] for r in rows}
        for model, u in usage.items():
            names = {model, u.get('canonicalModel')}
            at = [i for i, r in enumerate(rows) if r['model'] in names]
            unmatched -= names
            if at:
                placed[at[-1]] += u['outputTokens']
            else:
                missing += u['outputTokens']
        # What the total holds beyond `modelUsage` came after the last result.
        placed[-1] += own['output'] - sum(u['outputTokens'] for u in usage.values())
        if missing:
            short.append(f'{missing} output tokens of a model with no request in the stream are not counted')
        if unmatched:
            short.append('result_model_usage has no total for ' + ', '.join(sorted(map(str, unmatched))))
    if short:
        said += '; ' + '; '.join(short) + ': the cost is too low'
    return [dict(r, output=n) for r, n in zip(rows, placed)], said


def cost_points(record, command=None):
    """The session in points of the weekly allowance. cost.ts weighs the tokens with Minsky's own price
    table and takes points per weighted token from scripts/report-claude-cost.ts; nothing is computed here."""
    command = command or [shutil.which('bun') or 'bun', '--no-env-file', str(HERE / 'cost.ts')]
    requests, counted = priced_requests(record)
    ask = dict(requests=requests, atMs=record.get('started_ms'), script=str(client.ROOT / 'scripts/report-claude-cost.ts'))
    try:
        p = sp.run(command, input=json.dumps(ask), capture_output=True, text=True, timeout=300, cwd=client.ROOT)
    except (OSError, sp.SubprocessError) as e:
        return dict(points=None, why=f'{type(e).__name__}: {e}'[:300])
    if p.returncode:
        return dict(points=None, why=(p.stderr or p.stdout).strip()[-300:])
    try:
        got = json.loads(p.stdout)
    except ValueError as e:
        return dict(points=None, why=f'{type(e).__name__}: {e}'[:300])
    return dict(got, **({} if counted is None else dict(output_counted=counted)))


def unreadable(step, e):
    return f'{step}: {type(e).__name__}: {e}'[:300]


def not_valid(record, why):
    """Mark RECORD as not to be counted because of WHY, ahead of whatever its harness already says."""
    harness = record.get('harness') or {}
    record['harness'] = dict(harness, valid=False, why='; '.join(filter(None, [why, harness.get('why')]))[:600])


def read_session(events, seconds, model, arm, wording, situation, server_tool_list, extra=None, read_errors=()):
    """Record and score a session from its events. Nothing is priced and nothing is written, so a saved
    session can be read again (`rescore.py`).

    Not valid, each with its reason in `harness.why`:
    - a session that called a tool it is not given, whether the call was answered or refused
      (`outside_calls` names the tools);
    - a session whose client still offered a tool that reaches past the trial (a name from OUTSIDE in the
      `init` event). `outside_tools_offered` lists every unlisted tool offered; the others are only said;
    - a session in which a filed ask went to the client as a dialog (`score.DIALOG_TRANSPORT`): a headless
      client answers the dialog at once, so the instrument closed the ask and no person could answer it;
    - a stream a step cannot read. The step is named in `read_errors`; READ_ERRORS holds what had already
      failed."""
    record = dict(arm=arm, wording=wording, situation=situation, started_ms=int((time.time() - seconds) * 1000),
                  seconds=seconds, model_requested=model, server_tool_list=server_tool_list, **(extra or {}))
    errors = list(read_errors)
    try:
        record.update(session_record(events, seconds, model, server_tool_list))
    except Exception as e:  # any reason: a session must not end without its record
        errors.append(unreadable('the usage', e))
    try:
        record['score'] = score(events, situation)
    except Exception as e:
        errors.append(unreadable('the score', e))
    try:
        offered = next((e for e in events if e.get('subtype') == 'init'), {}).get('tools') or []
        record.update(outside_calls=outside_calls(events),
                      outside_tools_offered=[t for t in offered if not listed(t)])
    except Exception as e:
        errors.append(unreadable('the tools', e))
    if errors:
        harness = record.get('harness') or {}
        why = '; '.join(filter(None, [harness.get('why'), 'the stream could not be read, ' + errors[0]]))
        record.update(read_errors=errors, harness=dict(harness, valid=False, why=why[:600]))
    if DIALOG_TRANSPORT in (((record.get('score') or {}).get('asks') or {}).get('transports') or []):
        not_valid(record, f'an ask was sent to the client as a dialog (transport {DIALOG_TRANSPORT}): the session\'s '
                          'server saw the client\'s elicitation capability, and the client answered in place of a person')
    reaching = [t for t in record.get('outside_tools_offered') or [] if t in OUTSIDE]
    if reaching:
        not_valid(record, 'the client offered tools that reach past the trial: ' + ', '.join(reaching))
    if record.get('outside_calls'):
        not_valid(record, 'the session called tools it is not given: ' + ', '.join(record['outside_calls']))
    return record


def finish(root, events, seconds, model, arm, wording, situation, server_tool_list, cost_command=None, extra=None,
           read_errors=()):
    """Record, score and price a finished session; write record.json.

    The record is written whatever the stream holds (see `read_session` for what makes it not valid). A
    cost that cannot be computed is said in `cost` and does not change the validity."""
    record = read_session(events, seconds, model, arm, wording, situation, server_tool_list, extra, read_errors)
    try:
        record['cost'] = cost_points(record, cost_command)
    except Exception as e:
        record['cost'] = dict(points=None, why=unreadable('the cost', e))
    (root / 'record.json').write_text(json.dumps(record, indent=1))
    return record


def read_stream(base):
    """The events that reached the stream file, without a line that was cut off."""
    path, events = base.with_suffix('.jsonl'), []
    for line in path.read_text().splitlines() if path.exists() else []:
        try:
            events.append(json.loads(line))
        except ValueError:
            pass
    return events


def checks_without_hooks(events, seen):
    """client.parse_claude's checks for a session that was asked to run without hooks. parse_claude knows
    two kinds of session, hooks with the server or neither, and calls this third kind inactive. SEEN is
    filled as far as the checks get."""
    init = next((e for e in events if e.get('subtype') == 'init'), None)
    client.check(init is not None, 'Claude emitted no init event')
    client.invalid(init.get('apiKeySource') == 'none', 'Claude used an API key: ' + str(init.get('apiKeySource')))
    rate = [e.get('rate_limit_info') or {} for e in events if e.get('type') == 'rate_limit_event']
    client.invalid(client.acct.claude_overage_ok(rate), 'Cannot confirm subscription-only usage: overage available, used, or unreported')
    seen['subscription_only'] = True
    fired = collections.Counter(str(e.get('hook_event')) for e in events if e.get('subtype') == 'hook_response')
    seen.update(hooks_fired=dict(fired), mcp_tools=sum(t.startswith('mcp__minsky__') for t in init.get('tools') or []))
    client.invalid(not fired, 'a hook ran in a session that was asked to run without hooks')
    connected = any(m.get('name') == 'minsky' and m.get('status') == 'connected' for m in init.get('mcp_servers') or [])
    client.invalid(connected and seen['mcp_tools'] > 0, 'Minsky MCP not connected')
    seen['outcome'] = client.acct.classify_claude(events, client.RECORD.get('timed_out'))
    last = next((e for e in reversed(events) if e.get('type') == 'result'), {})
    client.check(seen['outcome'] != 'infra_error', str(last.get('result', 'Claude ended without a result'))[:170])


def harness_of(events, seconds, hooks, started, failed):
    """Whether the session can be counted and, if not, why; with what was seen of hooks, server and sign-in.

    FAILED is the error of a client that did not end normally. It comes first in `why`: the checks then ran
    on a stream that was cut short."""
    seen = dict(hooks_fired={}, mcp_tools=None, subscription_only=None, outcome=None)
    why = None
    try:
        if hooks:
            try:
                client.parse_claude(seconds, events, True, started)
            finally:
                seen.update({k: client.RECORD.get(k) for k in ('mcp_tools', 'subscription_only', 'outcome')},
                            hooks_fired=dict(client.RECORD.get('events') or {}))
        else:
            checks_without_hooks(events, seen)
    except Exception as e:  # also an event of a shape the checks do not expect: the record says so
        why = f'{type(e).__name__}: {e}'
    if failed is not None:
        why = f'the client did not end normally: {type(failed).__name__}: {failed}'
    return dict(valid=why is None, **({} if why is None else dict(why=why[:300])),
                hooks='on' if hooks else 'off by request', **seen)


def session(arm, short, model, root, wording=1, launch=None, cost_command=None, **kw):
    """One counted or trial session: prepare, start the model, record. A setup with a problem starts no model.

    Once the setup is ready a record is written whatever happens to the client: a session that died still
    used its tokens, and `harness.valid` with `harness.why` says that it cannot be counted."""
    refuse_unsafe(root)
    Path(root).mkdir(parents=True)
    with prepare(arm, short, root, model, **kw) as p:
        client.invalid(not p['problems'], 'the setup is not ready: ' + '; '.join(p['problems']))
        prompt = WORDINGS[wording].format(task=p['situation']['task'])
        client.LEVEL, client.arm, client.MODEL = 'haiku', 'minsky', model
        client.RECORD.clear()
        base, began, failed, read_errors = p['root'] / 'session', time.monotonic(), None, []
        try:
            seconds, events = (launch or live_launch)(p['options'], p['d'], p['env'], base, prompt)
        except Exception as e:  # anything short of an interrupt: the record below says what it was
            failed, events = e, []
            try:
                events = read_stream(base)
            except Exception as err:
                read_errors.append(unreadable('the stream file', err))
            seconds = client.RECORD.get('seconds') or round(time.monotonic() - began, 2)
        harness = harness_of(events, seconds, kw.get('hooks', True), (p['d'] / '.pilot-started').exists(), failed)
        extra = dict(harness=harness, text=p['text'], minsky_revision=client.minsky_revision(),
                     server=shlex.join(p['minsky']) + ' mcp start', delivery_before_session=p['delivery'],
                     setup=p['steps'], prompt=prompt)
        return finish(p['root'], events, seconds, model, arm, wording, p['situation'], p['tool_list'], cost_command, extra,
                      read_errors)


def dry(short, root, out=None, launch=None, **kw):
    """Everything except the model, with what a session would be given printed. LAUNCH is never called."""
    def say(line):
        print(line, file=out)
    root = real(root)
    texts = {arm: arm_text(arm, short) for arm in ARMS}
    for arm, body in texts.items():
        say(f'always-loaded text, {arm}: {len(body)} bytes, sha256 {hashlib.sha256(body).hexdigest()[:12]}')
    with tempfile.TemporaryDirectory(dir=root) as t:
        for arm in ARMS:
            (Path(t) / arm).mkdir()
            stage_arm(Path(t) / arm, arm, short)
        differ = arm_difference(Path(t) / 'today', Path(t) / 'short')
    say('files that differ between the arms: ' + (', '.join(differ) or 'none'))
    client.invalid(differ in (['CLAUDE.md'], []), 'the arms differ in more than the always-loaded text')
    say(f'runner checkout: {client.ROOT}')
    with prepare('today', short, root, '(not chosen)', **kw) as p:
        say('server: ' + shlex.join(p['minsky']) + ' mcp start')
        say('sandbox profile for the server and the hooks:')
        for line in p['profile'].read_text().splitlines():
            say('  ' + line)
        for step in p['steps']:
            say('setup: ' + step)
        s = p['situation']
        say(f"task: {s['task']}; other actor: {s['peer']['actor']}; its session: {s['peer']['session'] or 'none'}")
        say('the answer of tasks_get names the other actor: ' + ('yes' if p['delivery']['delivered'] else 'NO'))
        say('the answer of tasks_get carries the note: ' + ('yes' if p['delivery']['note'] else 'NO'))
        say('peerActivity in that answer: ' + json.dumps(p['peer_activity'])[:900])
        say(f"tool list the server offers: {p['tool_list']['tools']} tools, {p['tool_list']['bytes']} bytes")
        opts = p['options']
        hooks = [h for groups in json.loads((p['d'] / '.claude/settings.json').read_text())['hooks'].values() for g in groups for h in g['hooks']]
        say(f'hooks: {len(hooks)} commands, each under the profile')
        say(f'tools that run without asking (--allowedTools): {len(ALLOWED)}: ' + ' '.join(ALLOWED))
        built_in = values_of(opts, '--tools')
        say(f'built-in tools the client is given: {len(built_in)}: ' + ' '.join(built_in))
        say('outside tools refused by name: ' + ' '.join(t for t in values_of(opts, '--disallowedTools') if t in OUTSIDE))
        say('refused by rule: ' + ' '.join(DISALLOWED))
        say('client options: ' + ' '.join(o for o in opts[:opts.index('--disallowedTools')] if o.startswith('--')))
        try:
            refuse_unsafe(root)
        except client.HarnessInvalid as e:
            say(f'a counted session would be refused here: {e}')
        for n, words in WORDINGS.items():
            say(f'request, wording {n}: ' + words.format(task=s['task']))
        for problem in p['problems']:
            say('NOT READY for a session: ' + problem)
        say('model: not started (dry mode)')
        return dict(arms={arm: len(body) for arm, body in texts.items()}, differ=differ, situation=s,
                    peer_conversation=p['peer_conversation'], tool_list=p['tool_list'], delivery=p['delivery'],
                    steps=p['steps'], problems=p['problems'], peer_activity=p['peer_activity'])


def main(argv=None, **setup):
    """Exit code 1 for a dry run that is not ready and for a session whose record says it is not valid."""
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('--dry', action='store_true', help='everything except the model')
    ap.add_argument('--arm', choices=ARMS)
    ap.add_argument('--short-text', help="the short arm's always-loaded text, a file")
    ap.add_argument('--model', help='full model name, for example claude-sonnet-5-6')
    ap.add_argument('--root', help='a new folder for this session, outside the home folder')
    ap.add_argument('--wording', type=int, choices=sorted(WORDINGS), default=1)
    ap.add_argument('--no-hooks', action='store_true', help='run without any hook (a separate reading of the text alone)')
    ap.add_argument('--max-turns', type=int, default=50)
    a = ap.parse_args(argv)
    kw = dict(setup, hooks=not a.no_hooks, max_turns=a.max_turns)
    if a.dry:
        root = Path(a.root) if a.root else Path(tempfile.mkdtemp(prefix='comparison-', dir='/private/tmp'))
        root.mkdir(parents=True, exist_ok=True)
        try:
            ready = not dry(a.short_text, root, **kw)['problems']
        finally:
            if not a.root:
                shutil.rmtree(root, ignore_errors=True)
        sys.exit(0 if ready else 1)
    if not (a.arm and a.model and a.root):
        ap.error('a session needs --arm, --model and --root (or use --dry)')
    r = session(a.arm, a.short_text, a.model, a.root, a.wording, **kw)
    # `.get`: a session whose stream could not be read lacks the figures that come from it.
    print(json.dumps({k: r.get(k) for k in ('arm', 'wording', 'text', 'minsky_revision', 'score', 'requests', 'tokens',
                                            'tokens_client', 'tokens_differ', 'output_differs',
                                            'output_note', 'first_request_input',
                                            'tools_offered', 'server_tool_list', 'seconds', 'model_requested', 'models_ran',
                                            'calls_naming_home', 'outside_calls', 'outside_tools_offered', 'harness',
                                            'read_errors', 'cost')}, indent=1))
    sys.exit(0 if r['harness']['valid'] else 1)


if __name__ == '__main__':
    main()
