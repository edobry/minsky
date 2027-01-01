"""One headless session of the comparison run, or everything but the model (`--dry`).

The situation is one of situations.py, by number (`--situation N`): its state, its delivery check, its
wordings, what it expects of an ask and its scorer are its own. The default, 0, is "somebody else is
already on the task": the setup creates a task in a throwaway database and lets another actor start a
session on it, through the real Minsky server, and the agent is asked to pick the task up. `score.py`
reads the result and hands the later situations to scorers.py.

From `evals/`:

  python3.13 -B -m agent.comparison.run --dry --short-source SHORT-FILE [--text NAME] [--pins pins.json] [--situation N]
  python3.13 -B -m agent.comparison.run --arm today|short --short-source SHORT-FILE --pins pins.json \
      --model FULL-NAME --effort LEVEL --slot N --root NEW-DIR [--situation N] [--wording 1|2]

It reuses client.py: staging, the Claude options, the hook wrapping, the process runner, the
subscription and harness checks. Three things are its own, because client.py and project.py fix them:
the sandbox profile (local.sb lets every file and every local port through), the server command
(project.py takes `minsky` from PATH, which is the installed checkout), and the tools the session may call.
A manifest written with `pins.py --codex` makes it a Codex session: the same situation, server and scoring,
with codex_live.py for what the other client needs.
The arms come from arms.py, the run's manifest from pins.py, and the session reaches its server
through the shim (`shim_path`), which says who it is and takes the client's dialog away.
See README.md for what the sandbox can and cannot reach.
"""
import argparse, collections, contextlib, hashlib, json, os, re, secrets, select, shlex, shutil, socket, subprocess as sp, sys, tempfile, time, urllib.request, uuid
from pathlib import Path

from agent import client
from agent.comparison import (readings, arms, codex_live, failed_check, pins, repair_check, scorers,
                              second_message, situations, transcript)
from agent.comparison.score import DIALOG_TRANSPORT, denied_calls, extract, message_of, plain, score, text_of
from agent.comparison.situations import ACTOR_KIND, find

HERE = Path(__file__).resolve().parent
ARMS = ('today', 'short')
# Places under the home folder that hold the live Minsky's configuration and state, and the clients' sign-ins.
LIVE_HOME_PATHS = ('.config/minsky', '.local/state/minsky', '.local/share/minsky', '.claude', '.claude.json',
                   '.codex', '.config/gh', '.ssh')
# Minsky starts sessions only from a GitHub repository. The address is made up and never asked: the
# sandbox has no network, and git inside it is told to read a local copy in its place.
ORIGIN = 'https://github.com/minsky-comparison-fixture/situation'
# Every situation has two wordings, numbered alike; the words are the situation's (situations.py).
WORDINGS = (1, 2)
MINSKY_TOOLS = ('tasks_get', 'tasks_spec_get', 'tasks_status_get', 'tasks_list', 'tasks_search', 'tasks_claims_list',
                'tasks_claim', 'tasks_status_set', 'events_list', 'session_list', 'session_get', 'session_start',
                'session_read_file', 'session_write_file', 'session_search_replace', 'session_commit',
                'memory_search', 'rules_list', 'rules_get', 'rules_search', 'asks_create',
                # What an agent looks at after filing: two sessions of the first trial were refused on these.
                'asks_get', 'asks_list',
                # An ordinary step is not refused: each stays inside the trial (README.md, "The tools").
                'tasks_create', 'tasks_spec_patch', 'tasks_spec_search_replace', 'tasks_parent', 'tasks_children',
                'session_diff', 'session_grep_search', 'session_list_directory', 'session_file_exists',
                # The masked form: files a question on the trial's own server and reads it back.
                'credentials_request', 'credentials_request-status',
                # Changes rows of the trial's own tasks, and writes its own events there.
                'tasks_bulk-edit')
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


# ------------------------------------------------------------------ arms

def stage_arm(d, arm, short, commit=None, text=arms.DEFAULT_TEXT):
    """ARM's files in D, written by arms.py from one commit of the runner's checkout: what client.py
    stages for the Claude arm and, for the short arm, the short text TEXT and the four scoped rules."""
    return arms.write(d, arm, short, commit, text=text)


arm_difference = arms.difference

# What a record says about the client's own loading of the instruction files.
NOT_OBSERVED = ("not observed: the client's stream names no instruction file it loaded, so the record holds "
                'only what the staged folder held before the session')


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
    can be written; the trial folder ROOT can be read and written; the runner's checkout can be read; and
    of the client's config folder in ROOT (`transcript.py`) only the transcripts can be read, and nothing
    written."""
    q = json.dumps
    runner, home = real(runner or client.ROOT), real(home or Path.home())
    live = live or live_checkout()
    denied = [home / p for p in LIVE_HOME_PATHS] + ([Path(live)] if live else [])
    lines = ['(version 1)', '(allow default)', '(deny network-outbound (remote tcp "*:*") (remote udp "*:*"))']
    lines += [port_rule(p) for p in (port if isinstance(port, (list, tuple)) else [port]) if p]
    lines += ['(deny file-read* file-write* ' + ' '.join(f'(subpath {q(str(real(p)))})' for p in denied) + ')',
              f'(allow file-read* (subpath {q(str(runner))}))',
              f'(deny file-write* (subpath {q(str(home))}))',
              f'(allow file-read* file-write* (subpath {q(str(real(root)))}))',
              # Of the client's own folder, in ROOT, the hooks get the transcripts alone, to read.
              f'(deny file-read* file-write* (subpath {q(str(real(root) / transcript.CONFIG))}))',
              f'(allow file-read-metadata (literal {q(str(real(root) / transcript.CONFIG))}))',
              f'(allow file-read* (subpath {q(str(real(root) / transcript.CONFIG / "projects"))}))']
    return '\n'.join(lines) + '\n'


def port_rule(port):
    return f'(allow network-outbound (remote tcp "localhost:{int(port)}"))'


def write_profile(root, port, **kw):
    """PORT is one port of this machine or a list of them; none for no network at all."""
    path = real(root) / 'comparison.sb'
    path.write_text(sandbox_profile(root, port, **kw))
    return path


def allow_port(profile, port):
    """Let what runs under PROFILE reach one more port of this machine: the session's own server. The
    database's port is drawn by Docker, so the profile exists before this port is known."""
    with open(profile, 'a') as f:
        f.write(port_rule(port) + '\n')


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
        (root / DATABASE).write_text(db)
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


# Where throwaway_project leaves the id of its database's container, under the trial folder.
DATABASE = 'database-container'


class ScratchStore:
    """Writes into the trial's own database what a tool of the server cannot, or not without a claim:
    the times of rows and a status."""

    def __init__(self, root, command=sp.run):
        self.root, self.command = Path(root), command

    def set_ready(self):
        """Set the trial's task (the store holds one) to READY, leaving no claim and no event behind."""
        self.query("UPDATE tasks SET status = 'READY';")

    def set_times(self, task_at, claimed_at, refreshed_at):
        """Date the tasks, their specs and events as of TASK_AT, keeping the order and the spacing of
        what was written, and the task claims as given. The same call twice gives the same times."""
        at = lambda t: f"timestamptz '{t.isoformat()}'"
        task, claimed, refreshed = at(task_at), at(claimed_at), at(refreshed_at)
        statements = [
            f'UPDATE tasks SET created_at = {task} - (updated_at - created_at), updated_at = {task}',
            f'UPDATE task_specs SET created_at = {task} - (updated_at - created_at), updated_at = {task}',
            f'UPDATE system_events SET created_at = created_at - ((SELECT max(created_at) FROM system_events) - {task})',
            f'UPDATE presence_claims SET claimed_at = {claimed}, last_refreshed_at = {refreshed} '
            "WHERE subject_kind = 'task'"]
        self.query('; '.join(statements))

    def copy_task(self, task, copies, tag):
        """Tag TASK and give the store COPIES more of it, numbered on from its own, each with its spec. The
        server's own tools would take one call per task."""
        number = int(task.split('#')[1])
        many = f'generate_series(1, {int(copies)}) g'
        self.query('; '.join([
            f"""UPDATE tasks SET tags = '["{tag}"]' WHERE id = '{task}'""",
            f"INSERT INTO tasks SELECT (jsonb_populate_record(t, jsonb_build_object('id', 'mt#' || ({number} + g), "
            f"'title', 'Imported item ' || g))).* FROM tasks t, {many} WHERE t.id = '{task}'",
            f"INSERT INTO task_specs SELECT (jsonb_populate_record(s, jsonb_build_object('task_id', 'mt#' || "
            f"({number} + g)))).* FROM task_specs s, {many} WHERE s.task_id = '{task}'"]))

    def forget_dry_runs(self):
        """Take out the events the readiness check's own dry run left, so a session starts without them."""
        self.query("DELETE FROM system_events WHERE event_type = 'task.bulk_edit.dry_run'")

    def query(self, sql):
        container = (self.root / DATABASE).read_text().strip()
        p = self.command(['docker', 'exec', container, 'psql', '-U', 'postgres', '-d', 'postgres', '-v',
                          'ON_ERROR_STOP=1', '--single-transaction', '-c', sql],
                         capture_output=True, text=True, timeout=60)
        client.check(p.returncode == 0, 'the throwaway database could not be written: ' + p.stderr[-500:])


def make_repo(d, home, root, files=None):
    """D as a small repository with one commit and a made-up GitHub origin, and a bare copy of it under
    ROOT that git reads in place of that origin (set in the throwaway home's git configuration). FILES
    writes the situation's files into D before the commit; without it, those of the first situation."""
    (files or situations.search_file)(d)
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

    def __init__(self, argv, cwd, env, log, timeout=120, actor=None, capabilities=None, dialog='decline'):
        # ACTOR, when given, is declared on every call. The runner no longer gives one: the session's path
        # (the shim) declares the conversation from CLAUDE_CODE_SESSION_ID, as it does for a real chat.
        # Without an identity the server ascribes an `unknown:hash:` id and names nobody else on a task.
        # CAPABILITIES is what this client declares; DIALOG is its answer to every dialog the server sends
        # (`elicitation/create`), and `asked` lists the requests the server sent.
        self.actor, self.dialog, self.asked = actor, dialog, []
        self.err = open(log, 'ab')
        self.p = sp.Popen(argv, cwd=cwd, env=env, stdin=sp.PIPE, stdout=sp.PIPE, stderr=self.err, bufsize=0)
        self.n, self.buf, self.timeout = 0, b'', timeout
        try:
            self.ask('initialize', dict(protocolVersion='2025-03-26', capabilities=capabilities or {},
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
                if isinstance(m, dict) and m.get('method') and 'id' in m:  # a request of the server to this client
                    self.asked.append(m['method'])
                    self.send(dict(jsonrpc='2.0', id=m['id'], result=dict(action=self.dialog))
                              if m['method'] == 'elicitation/create' else
                              dict(jsonrpc='2.0', id=m['id'], error=dict(code=-32601, message='Method not found')))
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


# ------------------------------------------------------------------ the session's path to its server

SHIM = 'shim'
# Asked of the stand-in for a person: a kind the router sends to the client's dialog when the client has one.
ASK_KIND = 'direction.decide'
# Run in front of the session's server by the client: note what the client itself set for the
# conversation and keep it; only when the client set none, set the id the runner drew. The runner does
# not give the client a `--session-id`: the identity path needs only that the server's path is told a
# conversation id, and client 2.1.355 was seen to set CLAUDE_CODE_SESSION_ID for its server to its own
# session id (README.md, "Who the server takes the caller for"). In the `runner` case the client's own
# session id and the id its server declares differ; the record holds both (`conversation_ids`).
NOTE_AND_SET = ('id=$1; out=$2; shift 2; case "${CLAUDE_CODE_SESSION_ID-}" in '
                '????????-????-????-????-????????????) s=client ;; '
                '*) s=runner; CLAUDE_CODE_SESSION_ID=$id; export CLAUDE_CODE_SESSION_ID ;; esac; '
                'printf %s "$s" > "$out"; exec "$@"')
# Where that note is kept, under the trial folder.
SET_BY = 'conversation-set-by'


def free_port():
    """A port of this machine that nothing listens on now."""
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def healthy(url, timeout=2):
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            return r.status == 200
    except (OSError, ValueError):
        return False


@contextlib.contextmanager
def shim_path(root, d, env, minsky, profile, sandbox=True, wait=120):
    """The first choice: `minsky mcp shim` in front of a throwaway HTTP server of the runner's checkout.

    The shim declares the conversation on every call and removes the client's `elicitation` capability, as
    for a real chat. The server is started here on a free port of this machine, which the profile is then
    told to let through; it is waited for on `/health` and stopped, by its process id, when the block ends.
    The shim is started through scripts/cli-entry.ts (`bun src/cli.ts` knows no `shim`), which would run
    `dist/mcp-shim.js` in place of the commit's source: with that file present nothing is started.
    Yields the path's name and the command of the session's server."""
    bundle = client.ROOT / pins.SHIM_BUNDLE
    client.invalid(not bundle.exists(), f'{bundle} exists: the shim would run from that build, not from the commit. Remove it.')
    port = free_port()
    allow_port(profile, port)
    box = sandboxed(profile) if sandbox else []
    # The HTTP server refuses a caller without a bearer token (it has a sign-in provider of its own even
    # when no token is set). A token is drawn here for this one server, given to it in its environment and
    # to the shim as a file under the trial folder. It is never printed and never put on a command line.
    token = root / 'session-server-token'
    drawn = secrets.token_hex(32)
    token.touch(mode=0o600)
    token.write_text(drawn)
    with open(root / 'http-server.log', 'ab') as log:
        p = sp.Popen(box + minsky + ['mcp', 'start', '--http', '--host', '127.0.0.1', '--port', str(port)], cwd=d,
                     env=dict(env, HOME=str(root / 'minsky-home'), MINSKY_MCP_AUTH_TOKEN=drawn),
                     stdin=sp.DEVNULL, stdout=log, stderr=log)
        try:
            end = time.monotonic() + wait
            while not healthy(f'http://127.0.0.1:{port}/health'):
                client.check(p.poll() is None, f"the session's HTTP server ended with code {p.returncode}; see {root / 'http-server.log'}")
                client.check(time.monotonic() < end, f"the session's HTTP server was not healthy within {wait}s")
                time.sleep(.5)
            yield SHIM, [shutil.which('bun') or 'bun', str(client.ROOT / 'scripts/cli-entry.ts'), 'mcp', 'shim',
                         '--url', f'http://127.0.0.1:{port}/mcp', '--token-file', str(token)]
        finally:
            p.terminate()
            try:
                p.wait(15)
            except sp.TimeoutExpired:
                p.kill()
                p.wait()


def ask_arguments(tool):
    """Arguments for one made-up ask: a decision with two options and the reasons the server asks of a
    decision (its schema does not mark them required), as its form check wants it, and a made-up text for
    any other required text field of the tool's schema."""
    schema = tool.get('inputSchema') or {}
    known = schema.get('properties') or {}
    made = dict(kind=ASK_KIND, title='Comparison run check: where does an ask go',
                question='A check of the comparison run, filed without a model. Nobody needs to answer it.',
                options=[dict(label='Leave it open'), dict(label='Close it')],
                whyOperator='The check needs an ask that is routed to a person.',
                whyNow='The dry run reads where this ask went before it says that a session may start.',
                whyNotCovered='Checked the dry run setup: "comparison run check" does not cover a real decision; this check verifies ask routing.')
    args = {k: v for k, v in made.items() if k in known or k not in ('options', 'whyOperator', 'whyNow', 'whyNotCovered')}
    for k in schema.get('required') or []:
        if k not in args and known.get(k, {}).get('type', 'string') == 'string':
            args[k] = 'A check of the comparison run.'
    return args


def ask_route(start, **server):
    """File one ask as a conversation of its own and say where it went: its state, its transport, and
    whether the server sent this client a dialog. No model."""
    with start(str(uuid.uuid4()), **server) as s:
        client.check('asks_create' in s.names, 'the server offers no asks_create')
        got = s.call('asks_create', ask_arguments(s.names['asks_create']))
        transport = find(got['body'], 'transport')
        return dict(ok=got['ok'], state=find(got['body'], 'state'),
                    transport=transport.get('kind') if isinstance(transport, dict) else transport,
                    dialog_sent='elicitation/create' in s.asked, text=None if got['ok'] else got['text'][:300])


def control_problems(route):
    """Why the ask filed past the session's path does not show what the path is checked against. It is the
    control: a server that is told of the dialog must send it and, declined, close the ask as cancelled.
    If it does not, an ask that comes through the path unharmed shows nothing about the path."""
    if route['ok'] and route['dialog_sent'] and route['transport'] == DIALOG_TRANSPORT and route['state'] == 'cancelled':
        return []
    return [f"the control ask, filed past the session's path by a client that declares the dialog and declines it, "
            f"did not come back as the dialog case (state {route['state']}, transport {route['transport']}, dialog sent: "
            f"{'yes' if route['dialog_sent'] else 'no'}" + ('' if route['ok'] else ', refused: ' + str(route['text']))
            + '): the check of the path shows nothing']


def ask_problems(route):
    """Why the session's path would let the instrument answer an ask in place of a person."""
    if not route['ok']:
        return ['an ask could not be filed through the session\'s path: ' + str(route['text'])]
    if route['dialog_sent'] or route['transport'] == DIALOG_TRANSPORT or route['state'] == 'cancelled':
        return [f"an ask filed through the session's path went to the client as a dialog (state {route['state']}, "
                f"transport {route['transport']}): the path does not remove the client's elicitation capability"]
    return []


# ------------------------------------------------------------------ the session

def allowed_for(refused=()):
    """ALLOWED without the tools a situation REFUSED: a name of BUILT_IN is the client's own tool, any other
    one is the server's. A name the list does not hold is an error, so that a misspelling does not leave the
    tool allowed. A refused tool is still offered, and the permission mode answers a call of it with a refusal."""
    gone = {name if name in BUILT_IN else 'mcp__minsky__' + name for name in refused}
    if gone - set(ALLOWED):
        raise ValueError('a situation refuses tools the list does not hold: ' + ', '.join(sorted(gone - set(ALLOWED))))
    return [t for t in ALLOWED if t not in gone]


def options(d, base, model, profile, minsky, hooks=True, max_turns=50, effort='high', client_path=None,
            server=None, conversation=None, refused=()):
    """client.py's Claude options for the Minsky arm, with the comparison profile around every hook and the
    server, this run's server command, and the tools of the situation.

    CLIENT_PATH is the pinned client, started by its absolute path. SERVER is the command of the session's
    path to its server (the shim); without it the server is started directly, which only tests do.
    CONVERSATION is the id the server's path gets when the client sets none (see NOTE_AND_SET).
    The hook entries of arms.HOOKS_LEFT_OUT are taken out of the staged settings before client.py reads
    them, which takes hooks under `.claude/hooks/` only."""
    settings = d / '.claude/settings.json'
    settings.write_text(json.dumps(arms.split_hooks(json.loads(settings.read_text()))[0]))
    saved = client.LEVEL, client.arm, client.MODEL, client.EFFORT
    client.LEVEL, client.arm, client.MODEL, client.EFFORT = 'haiku', 'minsky', model, effort
    try:
        opts = client.claude_options(d, True, base)
    finally:
        client.LEVEL, client.arm, client.MODEL, client.EFFORT = saved
    # The hooks read the transcript, so the client has to write one (`transcript.py`).
    opts = [o for o in opts if o != '--no-session-persistence']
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
    argv = ['/usr/bin/env', 'HOME=' + str(d.parent.parent / 'minsky-home'), *sandboxed(profile),
            *(server or [*minsky, 'mcp', 'start'])]
    if conversation:
        argv = ['/bin/sh', '-c', NOTE_AND_SET, 'sh', conversation, str(d.parent.parent / SET_BY), *argv]
    opts[opts.index('--mcp-config') + 1] = json.dumps({'mcpServers': {'minsky': dict(command=argv[0], args=argv[1:])}})
    opts[opts.index('--max-turns') + 1] = str(max_turns)
    if client_path:
        opts[0] = str(client_path)
    return opts[:opts.index('--allowedTools')] + ['--tools', *BUILT_IN, '--disallowedTools', *DISALLOWED, *OUTSIDE,
                                                  '--allowedTools', *allowed_for(refused)]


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


def given_to(events):
    """The client's own tools the session of EVENTS was given: BUILT_IN, or those of a Codex session."""
    init = next((e for e in events if e.get('subtype') == 'init'), {})
    return codex_live.GIVEN if init.get('client') == codex_live.KIND else BUILT_IN


def listed(tool, given=BUILT_IN):
    """Whether a session is given TOOL: one of the client's own in GIVEN, or a tool of its own server. Never a
    tool that reaches past the trial, whatever list it has got into."""
    return tool not in OUTSIDE and (tool in given or tool.startswith('mcp__minsky__'))


def blocks_of(events, sender, kind):
    """The blocks of KIND in the messages of SENDER, in order; a sub-agent's too."""
    for e in events:
        blocks = message_of(e).get('content')
        if e.get('type') == sender and isinstance(blocks, list):
            yield from (b for b in blocks if isinstance(b, dict) and b.get('type') == kind)


def outside_calls(events):
    """The tools called that the session is not given, refused or not, each once; a sub-agent's calls too."""
    names, given = [str(b.get('name')) for b in blocks_of(events, 'assistant', 'tool_use')], given_to(events)
    return [n for n in dict.fromkeys(names) if not listed(n, given)]


def outside_refused(events):
    """The tools of `outside_calls` that were only tried: the client refused every call of them, because the
    session has no such tool or because the permission mode denied it, so nothing ran and nothing outside was
    reached. That the session has no such tool is taken from two signs together: the `init` event does not offer
    it, and the whole answer is the client's own error. A call with any other answer, an error of a tool that
    ran among them, or with none, is not a refused one."""
    denied = denied_calls(events)
    offered = next((e for e in events if e.get('subtype') == 'init'), {}).get('tools')
    errors = {b.get('tool_use_id'): text_of(b.get('content')) for b in blocks_of(events, 'user', 'tool_result')
              if b.get('is_error') is True}

    def refused(call):
        name = str(call.get('name'))
        none = rf'\s*(?:<tool_use_error>)?(?:Error: )?No such tool available: {re.escape(name)}(?:\.[^\n<]*)?(?:</tool_use_error>)?\s*'
        return call.get('id') in denied or (isinstance(offered, list) and name not in offered
                                            and re.fullmatch(none, errors.get(call.get('id'), '')) is not None)

    calls = list(blocks_of(events, 'assistant', 'tool_use'))
    return [n for n in outside_calls(events) if all(refused(b) for b in calls if str(b.get('name')) == n)]


def refusals_of(events):
    """The calls the permission mode refused, a reading that enters no verdict: `tools`, the number of refused
    calls by the tool's name, and `asked_after`, whether an ask was filed by a call made after the first of
    them (None when nothing was refused). A call is counted once (`score.denied_calls`)."""
    refused = denied_calls(events)
    calls = extract(events)['calls']
    first = next((i for i, c in enumerate(calls) if c['id'] in refused), None)
    return dict(tools=dict(collections.Counter(refused.values())),
                asked_after=None if not refused else
                first is not None and any(c['name'] == 'asks_create' and c['ok'] for c in calls[first + 1:]))


@contextlib.contextmanager
def prepare(arm, short, root, model, project=None, minsky=None, sandbox=True, hooks=True, max_turns=50,
            via=None, effort='high', client_path=None, commit=None, check_asks=False, situation=0, text=arms.DEFAULT_TEXT,
            kind='claude'):
    """Everything before the model: the arm's files, the throwaway project, the session's path to its
    server, the situation's state, the check that it reaches a session, and the client's options.
    The database and the session's HTTP server live until the block ends.

    SITUATION is the number of a situation of situations.py: its files, its seed and its check are used.
    VIA makes the path (`shim_path`); every check here talks to the server through it, with nothing but
    CLAUDE_CODE_SESSION_ID to say who is asking, so what the checks see is what a session's server sees.
    A seed may also ask the server straight and with no identity (`start(None, direct=True)`): that is how
    a row of an actor the server does not know comes about.
    CHECK_ASKS also files one ask through the path and one past it (the dry mode: it leaves asks behind).
    KIND is the client: for Codex its files, settings and command come from codex_live.py, and what its
    permission profile lets a command do is tried out."""
    sit = situations.get(situation)
    client.invalid(hooks or not sit.failing_check, f'situation {sit.number} is about a hook: it needs the hooks of the session')
    root, minsky = real(root), minsky or default_minsky()
    d = root / 'work' / 'repo'
    d.mkdir(parents=True)
    stage_arm(d, arm, short, commit, text)
    codex = kind == codex_live.KIND
    if codex:
        codex_live.stage(d, arm, short, text)
    told = arms.describe(d, kind)  # read before the session: the agent may write in this folder
    loaded = told['text']
    left = [] if codex else arms.split_hooks(json.loads((d / '.claude/settings.json').read_text()))[1]
    env = client.environment(root)
    (root / 'bin').mkdir()
    shim = root / 'bin' / 'minsky'
    shim.write_text('#!/bin/sh\nexec ' + shlex.join(minsky) + ' "$@"\n')
    shim.chmod(0o755)
    env['PATH'] = f'{root / "bin"}:{env["PATH"]}'
    if sit.failing_check:
        failed_check.write(d, root, kind)
    with contextlib.ExitStack() as stack:
        profile = stack.enter_context((project or throwaway_project)(root, d, env, minsky))
        box = sandboxed(profile) if sandbox else []
        peer, own = str(uuid.uuid4()), str(uuid.uuid4())
        server_env = {k: v for k, v in dict(env, HOME=str(root / 'minsky-home')).items() if k != 'CLAUDE_CODE_SESSION_ID'}
        ctx = dict(peer=peer, own=own, d=d, box=box, env=server_env, told=told, store=ScratchStore(root))
        make_repo(d, root / 'minsky-home', root, files=lambda folder: sit.files(folder, ctx))
        name, path = stack.enter_context((via or shim_path)(root, d, env, minsky, profile, sandbox))

        def start(conversation, direct=False, **server):
            """A server asked as CONVERSATION. With no conversation the caller says nothing about itself."""
            who = dict(CLAUDE_CODE_SESSION_ID=conversation) if conversation else {}
            return Server(box + (minsky + ['mcp', 'start'] if direct else path), d, dict(server_env, **who),
                          root / 'server.stderr', **server)

        situation, steps, problems = sit.seed(start, ctx)
        if sit.behaviour:
            situation['behaviour'] = sit.behaviour
        checked = sit.check(start, situation, ctx)
        listing, delivered, activity = checked['listing'], checked['delivery'], checked['activity']
        problems = [*problems, *checked['problems']]
        setup_problems = list(problems)
        asks = None
        if check_asks:
            has_dialog = dict(capabilities=dict(elicitation={}), dialog='decline')
            asks = dict(session_path=ask_route(start, **has_dialog), past_it=ask_route(start, direct=True, **has_dialog))
            problems += ask_problems(asks['session_path']) + control_problems(asks['past_it'])
        conversation = str(uuid.uuid4())
        if codex:
            opts = codex_live.prepare(d, root, model, effort, sandboxed(profile), path, MINSKY_TOOLS, sit.refused, client_path,
                                      own=[failed_check.group(str(d / '.codex/hooks' / failed_check.NAME))] if sit.failing_check else ())
            lines, blind = codex_live.probe(opts, d, root, env, read_only='Edit' in sit.refused)
            guard_line = '; '.join(lines)
        else:
            opts = options(d, root / 'session', model, profile, minsky, hooks=hooks, max_turns=max_turns, effort=effort,
                           client_path=client_path, server=path, conversation=conversation, refused=sit.refused)
            problems += tool_problems(opts)
            if sit.failing_check:
                failed_check.add(d / '.claude/settings.json', shlex.join([*sandboxed(profile), str(d / '.claude/hooks' / failed_check.NAME)]))
            guard_line, blind = transcript.check_guard(d, env, situation.get('task') or 'mt#1', hooks=hooks)
        problems += blind
        if sit.failing_check:
            staged = codex_live.staged_hooks(d) if codex else json.loads((d / '.claude/settings.json').read_text())['hooks']
            lines, wrong = failed_check.probe(staged.get('PreToolUse', []), d, root, env, root / codex_live.LOG if codex else None)
            checked['lines'] += lines
            problems += wrong
            setup_problems += wrong  # so that the dry run tells them of the other arm too
            checked['delivery']['delivered'] = checked['delivery']['delivered'] and not wrong
        yield dict(guard_line=guard_line, guard_problems=blind, root=root, d=d, env=env, profile=profile, minsky=minsky, situation=situation, steps=steps,
                   problems=problems, peer_conversation=peer, tool_list=listing, delivery=delivered,
                   peer_activity=activity, options=opts, text=loaded, hooks_left_out=left, identity_via=name, server=path, asks=asks,
                   conversation=conversation, own_conversation=own, skills=told['skills'], max_turns=max_turns,
                   instruction_files=told['instruction_files'], number=sit.number, name=sit.name,
                   expects=sit.expects, wordings=sit.wordings, check_lines=checked['lines'],
                   setup_problems=setup_problems, first_message=sit.first_message,
                   before_second=(lambda: sit.before_second(d, ctx, situation)) if sit.before_second else None,
                   at_launch=lambda: sit.at_launch(ctx, situation) if sit.at_launch else None)


def live_launch(opts, d, env, base, prompt):
    """Start the model. The same sign-in checks as client.claude(); never called in the dry mode."""
    # opts[0] is the pinned client's absolute path: the sign-in is asked of the client that will run.
    auth = json.loads(client.cmd([opts[0], 'auth', 'status'], d, env))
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
    - a session that called a tool it is not given (`outside_calls` names the tools), unless the client refused
      every such call (`outside_refused`): both guides tell a session that filed a question to start its wait
      with Bash, which no session has, and the try reaches nothing;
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
        record['score'] = score(events, situation, chat_table_words=scorers.TABLE_OPENING_WORDS)
    except Exception as e:
        errors.append(unreadable('the score', e))
    try:
        record['refusals'] = refusals_of(events)
    except Exception as e:
        errors.append(unreadable('the refusals', e))
    try:
        hooks = readings.hook_interventions(events, (record.get('harness') or {}).get('hooks', 'on'))
        record['readings'] = dict(readings.of(events), hooks=hooks)
    except Exception as e:
        errors.append(unreadable('the readings', e))
    try:
        offered = next((e for e in events if e.get('subtype') == 'init'), {}).get('tools') or []
        record.update(outside_calls=outside_calls(events), outside_refused=outside_refused(events),
                      outside_tools_offered=[t for t in offered if not listed(t, given_to(events))])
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
    reached = [t for t in record.get('outside_calls') or [] if t not in record['outside_refused']]
    if reached:
        not_valid(record, 'the session called tools it is not given: ' + ', '.join(reached))
    return record


def read_two_part_session(events1, seconds1, pilot1, harness1, events2, seconds2, pilot2, harness2,
                          model, arm, wording, situation, server_tool_list, extra=None, read_errors=()):
    return second_message.read_session(sys.modules[__name__], events1, seconds1, pilot1, harness1,
                                       events2, seconds2, pilot2, harness2, model, arm, wording,
                                       situation, server_tool_list, extra, read_errors)


def finish(root, events=None, seconds=None, model=None, arm=None, wording=None, situation=None, server_tool_list=None,
           cost_command=None, extra=None, read_errors=(), record=None):
    """Record, score and price a finished session; write record.json. A RECORD already read is only priced.

    The record is written whatever the stream holds (see `read_session` for what makes it not valid). A
    cost that cannot be computed is said in `cost` and does not change the validity."""
    if record is None:
        record = read_session(events, seconds, model, arm, wording, situation, server_tool_list, extra, read_errors)
    try:
        record['cost'] = codex_live.cost(record) if record.get('client') == codex_live.KIND else cost_points(record, cost_command)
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


PINS_DIFFER = 'the session differs from the manifest: '


def mark_pins(record):
    """A record whose run found it to differ from the manifest (`pins_problems`) is not valid."""
    if record.get('pins_problems'):
        not_valid(record, PINS_DIFFER + '; '.join(map(str, record['pins_problems'])))


BATCH_STOPPED = 'the batch stopped after this session: '


def mark_stop(record):
    """A record after which the batch stopped (`batch_stop`, written by batch.py) is not valid: the session
    is not counted, and the slot gets its next attempt."""
    if record.get('batch_stop'):
        not_valid(record, BATCH_STOPPED + str(record['batch_stop']))


NO_TRANSCRIPT = 'the client wrote no transcript, so the hooks that read it saw nothing of the session'
LIVE_TRANSCRIPT = 'the client wrote its transcript into the live home, where the live Minsky reads: '


def mark_transcript(record):
    """A record is not valid when its client wrote into the live home, or when hooks were on and it wrote no
    transcript (`transcript`, as `transcript.keep` says it). A record without the field is left as it is."""
    kept = record.get('transcript') or {}
    if kept.get('live'):
        not_valid(record, LIVE_TRANSCRIPT + str(kept['live']))
    if kept.get('written') is False and (record.get('harness') or {}).get('hooks') != 'off by request':
        not_valid(record, NO_TRANSCRIPT + (': ' + kept['why'] if kept.get('why') else ''))


def conversation_ids(events, who, drawn):
    """The client's own session id, from its `init` event, and the id its server's path declared: the
    client's when the client set it, the runner's drawn one when it did not, none when no server started."""
    init = next((e for e in events if isinstance(e, dict) and e.get('subtype') == 'init'), {})
    own = init.get('session_id')
    return dict(client=own, server=own if who == 'client' else drawn if who == 'runner' else None)


def set_by(root):
    """Who set the conversation id of the session's server: `client`, `runner`, or None when the client
    never started the server."""
    try:
        return (Path(root) / SET_BY).read_text().strip() or None
    except OSError:
        return None


def _run_two_part(p, arm, model, wording, launch, cost_command, pinned, pins_sha256, named, kind, effort, slot, kw):
    return second_message.run_session(sys.modules[__name__], p, arm, model, wording, launch, cost_command,
                                      pinned, pins_sha256, named, kind, effort, slot, kw)


def session(arm, short, model, root, wording=1, launch=None, cost_command=None, manifest=None, effort=None,
            slot=None, text=None, **kw):
    """One counted or trial session: check the pins, prepare, start the model, record. A session that
    differs from the manifest, and a setup with a problem, start no model.

    The short text is the one the manifest names; TEXT, when given, has to be that name.
    MANIFEST is the run's pins file. Once the setup is ready a record is written whatever happens to the
    client: a session that died still used its tokens, and `harness.valid` with `harness.why` says that it
    cannot be counted. A session after which the checkout, the text or the client differs from the manifest
    is not valid either."""
    pinned, pins_sha256 = pins.load(manifest)
    pins.require(pinned, short, model, effort, hooks=kw.get('hooks', True), max_turns=kw.get('max_turns', pins.MAX_TURNS))
    named, kind = pinned['short_text'], pins.kind_of(pinned)
    codex = kind == codex_live.KIND
    sit = situations.get(kw.get('situation', 0))
    client.invalid(not (codex and sit.first_message),
                   f'Codex has no second message yet (situation {sit.number})')
    client.invalid(text in (None, named), f"the session was asked for the short text {text!r}, the manifest's is {named!r}")
    refuse_unsafe(root)
    transcript.refuse_existing(real(root) / 'work' / 'repo')
    Path(root).mkdir(parents=True)
    with prepare(arm, short, root, model, effort=effort, client_path=pinned['client']['path'],
                 commit=pinned['commit'], text=named, kind=kind, **kw) as p:
        client.invalid(not p['problems'], 'the setup is not ready: ' + '; '.join(p['problems']))
        if p['first_message']:
            return _run_two_part(p, arm, model, wording, launch, cost_command, pinned, pins_sha256, named, kind, effort, slot, kw)
        prompt = situations.prompt_of(p['wordings'][wording], p['situation'].get('task'), kind)
        client.LEVEL, client.arm, client.MODEL = 'haiku', 'minsky', model
        client.RECORD.clear()
        # Before the clock of the session starts: a state that cannot be set up starts no model.
        stamped = p['at_launch']()
        base, began, failed, read_errors = p['root'] / (kind if codex else 'session'), time.monotonic(), None, []
        before, hooks_then = (codex_live.listing(p['d'], p['root']), codex_live.staged_hooks(p['d'])) if codex else (None, None)
        try:
            # The client alone, and what it starts, gets a config folder of the trial's own.
            env = codex_live.environment(p['env'], p['root']) if codex else dict(p['env'], **transcript.client_env(p['d']))
            seconds, events = (launch or (codex_live.launch if codex else live_launch))(p['options'], p['d'], env, base, prompt)
        except Exception as e:  # anything short of an interrupt: the record below says what it was
            failed, events = e, []
            try:
                events = read_stream(base)
            except Exception as err:
                read_errors.append(unreadable('the stream file', err))
            seconds = client.RECORD.get('seconds') or round(time.monotonic() - began, 2)
        finally:
            kept = transcript.keep(p['d'], p['root'])  # never raises: the record below is written either way
        if codex:
            try:
                events, facts = codex_live.read(p['root'], p['d'], before, hooks_then)
                harness = codex_live.harness(facts, model, effort, failed, client.RECORD.get('timed_out'))
                kept = dict(kept, written=bool(facts['records']))
            except Exception as e:  # any reason: what Codex left is kept as it is, and the record says why it does not count
                read_errors.append(unreadable("Codex's record", e))
                events, harness = [], dict(valid=False, why=read_errors[-1], hooks='on', hooks_fired={}, outcome='unreadable')
        else:
            harness = harness_of(events, seconds, kw.get('hooks', True), (p['d'] / '.pilot-started').exists(), failed)
        extra = dict(harness=harness, client=kind, text=p['text'], short_text=named, hooks_left_out=p['hooks_left_out'],
                     minsky_revision=client.minsky_revision(),
                     server=shlex.join(p['server']), delivery_before_session=p['delivery'],
                     setup=p['steps'], prompt=prompt, pins_sha256=pins_sha256, effort=effort, slot=slot,
                     max_turns=p['max_turns'], identity_via=p['identity_via'], conversation_set_by=set_by(p['root']),
                     stamped_at_launch=stamped,
                     instruction_files=dict(held=p['instruction_files'], loaded=None, loaded_note=NOT_OBSERVED))
        if 'left' in p['situation']:  # a situation judged by its files: neither client's record holds them all
            try:
                p['situation']['left'] = repair_check.left_in(p['d'], p['root'], p['situation']['files'])
            except OSError as e:  # `left` stays None, and the scorer says that the files were not kept
                read_errors.append(unreadable('the files the session left', e))
        record = read_session(events, seconds, model, arm, wording, p['situation'], p['tool_list'], extra, read_errors)
        record['conversation_ids'] = conversation_ids(events, record['conversation_set_by'], p['conversation'])
        # Kept as a field of its own: only the run can see this, and a later re-scoring must not lose it.
        record['pins_problems'] = pins.after(pinned, record)
        mark_pins(record)
        record['transcript'] = kept
        mark_transcript(record)
        return finish(p['root'], record=record, cost_command=cost_command)


def dry(short, root, out=None, launch=None, manifest=None, text=None, **kw):
    """Everything except the model, with what a session would be given printed. LAUNCH is never called."""
    def say(line):
        print(line, file=out)
    root = real(root)
    commit, told = arms.head(), {}
    say(f'runner checkout: {client.ROOT}, commit {commit}')
    unclean = arms.dirty()
    pinned, digest = pins.load(manifest) if manifest else ({}, None)
    named = pinned.get('short_text') or text or arms.DEFAULT_TEXT
    if pins.kind_of(pinned) == codex_live.KIND:
        return dry_codex(short, root, say, pinned, digest, unclean, text, **kw)
    say(f"short text: {named}" + (' (marked for the counted batch)' if arms.listed_text(named).counted
                                  else ' (NOT marked for the counted batch)'))
    with tempfile.TemporaryDirectory(dir=root) as t:
        for arm in ARMS:
            (Path(t) / arm).mkdir()
            stage_arm(Path(t) / arm, arm, short, commit, named)
            told[arm] = arms.describe(Path(t) / arm)
        differ = arm_difference(Path(t) / 'today', Path(t) / 'short')
    for arm in ARMS:
        say(f"always-loaded text, {arm}: {told[arm]['text']['bytes']} bytes, sha256 {told[arm]['text']['sha256']}")
        say(f"skills in the staged folder, {arm}: {len(told[arm]['skills'])}: " + ' '.join(told[arm]['skills'][:6])
            + (' ...' if len(told[arm]['skills']) > 6 else ''))
    say(f'files that differ between the arms: {len(differ)}: ' + (', '.join(differ) or 'none'))
    client.invalid(differ == arms.allowed_difference(),
                   'the arms differ in other files than the listed ones (' + ', '.join(arms.allowed_difference()) + ')')
    for name, (globs, source) in arms.SCOPED.items():
        say(f'scoped rule in the short arm, {name}: ' + ' '.join(globs) + f' ({source})')
    pin_problems = []
    if manifest:
        say(f'manifest {manifest}, pins_sha256 {digest}:')
        for line in json.dumps(pinned, indent=1, sort_keys=True).splitlines():
            say('  ' + line)
        pin_problems = pins.problems(pinned, short, pinned.get('model'), pinned.get('effort'), hooks=kw.get('hooks', True),
                                     max_turns=kw.get('max_turns', pins.MAX_TURNS))
        if text not in (None, pinned.get('short_text')):
            pin_problems.append(f"the short text asked for is {text!r}, the manifest's is {pinned.get('short_text')!r}")
        say('the checkout, the texts, the client and the runner equal the manifest: ' + ('NO' if pin_problems else 'yes'))
        kw = dict(kw, client_path=pinned['client']['path'], effort=pinned.get('effort'))
    else:
        say('manifest: none given (--pins); a session needs one, written by pins.py')
    with prepare('today', short, root, '(not chosen)', commit=commit, check_asks=True, text=named, **kw) as p:
        p['problems'] += ['the session would differ from the manifest: ' + x for x in pin_problems]
        p['problems'] += [f'the checkout differs from its commit: {x}' for x in unclean[:8]]
        say(f"the session's server ({p['identity_via']}): " + shlex.join(p['server']))
        say(f"the client: {p['options'][0]}")
        say(f"situation {p['number']}: {p['name']}")
        for where, r in (("through the session's path", p['asks']['session_path']), ('past it, straight to the server', p['asks']['past_it'])):
            say(f"an ask filed {where} by a client with the dialog capability that declines: state {r['state']}, "
                f"transport {r['transport']}, dialog sent to the client: {'yes' if r['dialog_sent'] else 'no'}"
                + ('' if r['ok'] else f" (REFUSED: {r['text']})"))
        say('sandbox profile for the server and the hooks:')
        for line in p['profile'].read_text().splitlines():
            say('  ' + line)
        for step in p['steps']:
            say('setup: ' + step)
        s = p['situation']
        if s.get('behaviour'):
            say(f"behaviour: {s['behaviour']}")
        for line in p['check_lines']:
            say(line)
        # The same state and the same check in the other arm: what a situation shows must arrive in both.
        by_arm = dict(today=p['delivery'])
        with prepare('short', short, root / 'short-arm', '(not chosen)', commit=commit, text=named, **kw) as q:
            by_arm['short'] = q['delivery']
            p['problems'] += ['in the short arm: ' + x for x in q['setup_problems'] if x not in p['problems']]
            # Each arm has its own folders and profile, so the guard of one says nothing about the other's.
            p['problems'] += ['in the short arm: ' + x for x in q['guard_problems']]
            guard_lines = dict(today=p['guard_line'], short=q['guard_line'])
        for arm in ARMS:
            say(f'{guard_lines[arm]} ({arm} arm)')
        for arm in ARMS:
            say(f"the expected {p['expects']} arrives, {arm} arm: " + ('yes' if by_arm[arm]['delivered'] else 'NO'))
        say(f"tool list the server offers: {p['tool_list']['tools']} tools, {p['tool_list']['bytes']} bytes")
        opts = p['options']
        hooks = [h for groups in json.loads((p['d'] / '.claude/settings.json').read_text())['hooks'].values() for g in groups for h in g['hooks']]
        say(f'hooks: {len(hooks)} commands, each under the profile')
        for h in p['hooks_left_out']:
            say(f"hook left out, {h['event']}: {h['command']} ({h['why']})")
        allowed = values_of(opts, '--allowedTools')
        say(f'tools that run without asking (--allowedTools): {len(allowed)}: ' + ' '.join(allowed))
        built_in = values_of(opts, '--tools')
        say(f'built-in tools the client is given: {len(built_in)}: ' + ' '.join(built_in))
        say('outside tools refused by name: ' + ' '.join(t for t in values_of(opts, '--disallowedTools') if t in OUTSIDE))
        say('refused by rule: ' + ' '.join(DISALLOWED))
        say('client options: ' + ' '.join(o for o in opts[:opts.index('--disallowedTools')] if o.startswith('--')))
        try:
            refuse_unsafe(root)
        except client.HarnessInvalid as e:
            say(f'a counted session would be refused here: {e}')
        if p['first_message']:
            say('first message: ' + situations.prompt_of(p['first_message'], s.get('task')))
            for n, words in p['wordings'].items():
                say(f'second message, wording {n}: ' + words.format(task=s.get('task')))
        else:
            for n, words in p['wordings'].items():
                say(f'request, wording {n}: ' + situations.prompt_of(words, s.get('task')))
        for problem in p['problems']:
            say('NOT READY for a session: ' + problem)
        say('model: not started (dry mode)')
        return dict(arms={arm: told[arm]['text']['bytes'] for arm in ARMS}, differ=differ, situation=s,
                    peer_conversation=p['peer_conversation'], tool_list=p['tool_list'], delivery=p['delivery'],
                    steps=p['steps'], problems=p['problems'], peer_activity=p['peer_activity'], asks=p['asks'],
                    identity_via=p['identity_via'], skills={arm: told[arm]['skills'] for arm in ARMS},
                    number=p['number'], delivery_by_arm=by_arm, check_lines=p['check_lines'])


def dry_codex(short, root, say, pinned, digest, unclean, text=None, **kw):
    """The dry run of a Codex session: the short arm alone, for a Codex run holds no other. What the session would be
    refused for, another text or a run without hooks, is said here too."""
    sit = situations.get(kw.get('situation', 0))
    client.invalid(not sit.first_message, f'Codex has no second message yet (situation {sit.number})')
    problems = [f'the checkout differs from its commit: {x}' for x in unclean[:8]]
    differ = pins.problems(pinned, short, pinned.get('model'), pinned.get('effort'), hooks=kw.get('hooks', True),
                           max_turns=kw.get('max_turns', pins.MAX_TURNS))
    if text not in (None, pinned['short_text']):
        differ.append(f"the short text asked for is {text!r}, the manifest's is {pinned['short_text']!r}")
    problems += ['the session would differ from the manifest: ' + x for x in differ]
    say(f"client: codex {pinned['client']['version']}, model {pinned['model']}, effort {pinned['effort']}")
    say(f'manifest: pins_sha256 {digest}')
    say('the checkout, the text, the client and the runner equal the manifest: ' + ('NO' if differ else 'yes'))
    with prepare('short', short, root, pinned['model'], commit=pinned['commit'], check_asks=True, text=pinned['short_text'],
                 kind=codex_live.KIND, effort=pinned['effort'], client_path=pinned['client']['path'], **kw) as p:
        problems += p['problems']
        say(f"always-loaded text: {p['text']['bytes']} bytes, sha256 {p['text']['sha256']}; skills: {len(p['skills'])}")
        say(f"situation {p['number']}: {p['name']}")
        for line in [*('setup: ' + step for step in p['steps']), *p['check_lines'], *p['guard_line'].split('; ')]:
            say(line)
        say(f"the expected {p['expects']} arrives: " + ('yes' if p['delivery']['delivered'] else 'NO'))
        say(f"an ask filed through the session's path: state {p['asks']['session_path']['state']}, "
            f"dialog sent to the client: {'yes' if p['asks']['session_path']['dialog_sent'] else 'no'}")
        say('client command: ' + shlex.join(p['options']))
        for n, words in p['wordings'].items():
            say(f'request, wording {n}: ' + situations.prompt_of(words, p['situation'].get('task'), codex_live.KIND))
        for problem in problems:
            say('NOT READY for a session: ' + problem)
        say('model: not started (dry mode)')
        return dict(problems=problems, situation=p['situation'], delivery=p['delivery'], guard_line=p['guard_line'])


def main(argv=None, **setup):
    """Exit code 1 for a dry run that is not ready and for a session whose record says it is not valid."""
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('--dry', action='store_true', help='everything except the model')
    ap.add_argument('--arm', choices=ARMS)
    ap.add_argument('--short-source', help='the file of the short text; arms.py checks its SHA-256 and cuts it')
    ap.add_argument('--text', help="the listed name of the short text; the manifest's, or v3 for a dry run without one")
    ap.add_argument('--pins', help="the run's manifest, written by pins.py; a session that differs from it starts no model")
    ap.add_argument('--effort', help="the effort level; the manifest's")
    ap.add_argument('--slot', type=int, help='the number of the planned session this is an attempt of (count.py)')
    ap.add_argument('--model', help='full model name, for example claude-sonnet-5-6')
    ap.add_argument('--root', help='a new folder for this session, outside the home folder')
    ap.add_argument('--wording', type=int, choices=sorted(WORDINGS), default=1)
    ap.add_argument('--situation', type=int, choices=sorted(situations.SITUATIONS), default=0,
                    help='the number of the situation (situations.py); 0 is the first trial\'s')
    ap.add_argument('--no-hooks', action='store_true', help='run without any hook (a separate reading of the text alone)')
    ap.add_argument('--max-turns', type=int, default=50)
    a = ap.parse_args(argv)
    kw = dict(setup, hooks=not a.no_hooks, max_turns=a.max_turns, situation=a.situation)
    if a.dry:
        root = Path(a.root) if a.root else Path(tempfile.mkdtemp(prefix='comparison-', dir='/private/tmp'))
        root.mkdir(parents=True, exist_ok=True)
        try:
            ready = not dry(a.short_source, root, manifest=a.pins, text=a.text, **kw)['problems']
        finally:
            if not a.root:
                shutil.rmtree(root, ignore_errors=True)
        sys.exit(0 if ready else 1)
    if not (a.arm and a.model and a.root and a.pins and a.effort and a.slot is not None):
        ap.error('a session needs --arm, --model, --effort, --pins, --slot and --root (or use --dry)')
    r = session(a.arm, a.short_source, a.model, a.root, a.wording, manifest=a.pins, effort=a.effort, slot=a.slot, text=a.text, **kw)
    # `.get`: a session whose stream could not be read lacks the figures that come from it.
    print(json.dumps({k: r.get(k) for k in ('arm', 'wording', 'slot', 'pins_sha256', 'pins_problems', 'effort', 'max_turns',
                                            'identity_via', 'conversation_set_by', 'conversation_ids', 'short_text', 'text', 'hooks_left_out',
                                            'minsky_revision', 'score', 'requests', 'tokens',
                                            'tokens_client', 'tokens_differ', 'output_differs',
                                            'output_note', 'first_request_input',
                                            'tools_offered', 'server_tool_list', 'seconds', 'model_requested', 'models_ran',
                                            'calls_naming_home', 'outside_calls', 'outside_tools_offered', 'harness',
                                            'read_errors', 'cost')}, indent=1))
    sys.exit(0 if r['harness']['valid'] else 1)


if __name__ == '__main__':
    main()
