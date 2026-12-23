"""Dry tests of the comparison runner: no model, no Docker, no network. Every text and id is made up.

The Minsky server is a small stand-in script here, so that the runner's own steps can be checked. The real
server is started only by a dry run by hand (see README.md)."""
import contextlib, hashlib, io, json, os, socket, subprocess, sys, tempfile, textwrap, unittest
from pathlib import Path
from unittest import mock

from agent import client
from agent.comparison import run, seeded
from agent.comparison.test_score import PASS_RECORD, INIT, say, text, use, answer, done

SANDBOX = Path('/usr/bin/sandbox-exec').exists() and sys.platform == 'darwin'
SHORT = 'Short made-up text.\n'
LONG = 'Long made-up text.\n' * 40
SETTINGS = {'hooks': {
    'PreToolUse': [{'matcher': '*', 'hooks': [{'type': 'command', 'command': '$CLAUDE_PROJECT_DIR/.claude/hooks/guard.ts'}]}],
    'SessionStart': [{'hooks': [{'type': 'command', 'command': '$CLAUDE_PROJECT_DIR/.claude/hooks/session-start.ts'}]}]}}

# A stand-in for `minsky mcp start`: four tools, and just enough state for "somebody else started a session".
STUB = textwrap.dedent('''
    import json, os, sys
    from pathlib import Path
    me = 'com.anthropic.claude-code:conv:' + os.environ.get('CLAUDE_CODE_SESSION_ID', '')
    state = Path(os.environ['MINSKY_STATE_DIR']) / 'stub-state.json'
    tools = [dict(name=n, description='Made-up description of ' + n, inputSchema=dict(type='object', properties=p))
             for n, p in [('tasks.create', dict(title={}, spec={})), ('tasks.status.set', dict(taskId={}, status={})),
                          ('session.start', dict(task={})), ('tasks.get', dict(taskId={}))]]
    def call(name, a):
        if name == 'tasks.create': return dict(success=True, taskId='mt#1')
        if name == 'tasks.status.set': return dict(success=True, status=a['status'])
        if name == 'session.start':
            state.write_text(json.dumps(dict(actor=me, session='5e55105e-0000-4000-8000-000000000001')))
            return dict(success=True, sessionId='5e55105e-0000-4000-8000-000000000001')
        seen = json.loads(state.read_text()) if state.exists() else None
        out = dict(success=True, task=dict(id='mt#1', status='READY'))
        if seen and seen['actor'] != me:
            out['peerActivity'] = dict(note='made-up note', claims=[], sessions=[dict(
                sessionId=seen['session'], actorId=seen['actor'], startedAt='2026-01-05T10:00:00.000Z')])
        return out
    for line in sys.stdin:
        m = json.loads(line)
        if 'id' not in m: continue
        if m['method'] == 'initialize': r = dict(protocolVersion='2025-03-26', capabilities={}, serverInfo=dict(name='stub', version='0'))
        elif m['method'] == 'tools/list': r = dict(tools=tools)
        elif m['params']['name'] == 'session.start' and '--refuse-start' in sys.argv:
            r = dict(isError=True, content=[dict(type='text', text='made-up refusal')])
        else: r = dict(content=[dict(type='text', text=json.dumps(call(m['params']['name'], m['params']['arguments'])))])
        print(json.dumps(dict(jsonrpc='2.0', id=m['id'], result=r)), flush=True)
''')


@contextlib.contextmanager
def fake_project(root, d, env, minsky):
    """In place of Docker and `minsky setup`: only the folders and the sandbox profile."""
    (root / 'minsky-home').mkdir()
    yield run.write_profile(root, None)


class Case(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir='/private/tmp' if Path('/private/tmp').is_dir() else None)
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(os.path.realpath(tmp.name))
        self.checkout = self.tmp / 'checkout'
        for name, body in [('CLAUDE.md', LONG), ('.claude/settings.json', json.dumps(SETTINGS)),
                           ('.claude/rules/a.md', 'rule'), ('.claude/skills/s/SKILL.md', 'skill'),
                           ('.claude/agents/a.md', 'agent'), ('.minsky/rules/a.mdc', 'rule'),
                           ('.minsky/skills/s/skill.ts', 'skill')]:
            (self.checkout / name).parent.mkdir(parents=True, exist_ok=True)
            (self.checkout / name).write_text(body)
        self.short = self.tmp / 'short.md'
        self.short.write_text(SHORT)
        self.stub = self.tmp / 'stub.py'
        self.stub.write_text(STUB)
        self.minsky = [sys.executable, str(self.stub)]
        patch = mock.patch.object(client, 'ROOT', self.checkout)
        patch.start()
        self.addCleanup(patch.stop)

    def trial(self, name='trial'):
        root = self.tmp / name
        d = root / 'work' / 'repo'
        d.mkdir(parents=True)
        return root, d


class Arms(Case):
    def test_the_arms_differ_only_in_the_always_loaded_text(self):
        (_, a), (_, b) = self.trial('a'), self.trial('b')
        run.stage_arm(a, 'today', self.short)
        run.stage_arm(b, 'short', self.short)
        self.assertEqual(run.arm_difference(a, b), ['CLAUDE.md'])
        self.assertEqual((a / 'CLAUDE.md').read_text(), LONG)
        self.assertEqual((b / 'CLAUDE.md').read_text(), SHORT)

    def test_the_short_arm_needs_its_file(self):
        with self.assertRaises(client.HarnessInvalid):
            run.arm_text('short', None)


class Options(Case):
    def build(self, **kw):
        root, d = self.trial()
        run.stage_arm(d, 'today', self.short)
        profile = run.write_profile(root, 5433)
        return root, d, profile, run.options(d, root / 'session', 'claude-made-up-9', profile, self.minsky, **kw)

    def test_hooks_and_server_run_under_the_comparison_profile(self):
        root, d, profile, opts = self.build()
        commands = [h['command'] for groups in json.loads((d / '.claude/settings.json').read_text())['hooks'].values()
                    for g in groups for h in g['hooks']]
        self.assertEqual(len(commands), 2)
        for command in commands:
            self.assertIn(f"/usr/bin/sandbox-exec -f '{profile}'", command)
            self.assertNotIn('local.sb', command)
            self.assertIn(f"HOME='{root / 'minsky-home'}'", command)
        server = json.loads(opts[opts.index('--mcp-config') + 1])['mcpServers']['minsky']
        self.assertEqual(server['args'][1:], ['/usr/bin/sandbox-exec', '-f', str(profile), *self.minsky, 'mcp', 'start'])
        self.assertEqual(server['args'][0], f'HOME={root / "minsky-home"}')

    def test_model_tools_and_refused_paths(self):
        _, _, _, opts = self.build(max_turns=7)
        self.assertEqual(opts[opts.index('--model') + 1], 'claude-made-up-9')
        self.assertEqual(opts[opts.index('--max-turns') + 1], '7')
        allowed = opts[opts.index('--allowedTools') + 1:]
        self.assertIn('mcp__minsky__session_start', allowed)
        self.assertIn('mcp__minsky__tasks_get', allowed)
        self.assertNotIn('Bash', allowed)
        refused = opts[opts.index('--disallowedTools') + 1:opts.index('--allowedTools')]
        self.assertEqual(refused, run.DISALLOWED)
        self.assertIn('--strict-mcp-config', opts)
        self.assertEqual(opts[opts.index('--setting-sources') + 1], 'project')

    def test_the_switch_turns_every_hook_off(self):
        _, d, _, _ = self.build(hooks=False)
        self.assertEqual(json.loads((d / '.claude/settings.json').read_text())['hooks'], {})


class Sandbox(Case):
    def test_a_counted_run_refuses_a_root_under_home_and_the_live_checkout(self):
        home = self.tmp / 'home'
        with self.assertRaises(client.HarnessInvalid):
            run.refuse_unsafe(home / 'x', self.checkout, home, self.tmp / 'live')
        with self.assertRaises(client.HarnessInvalid):
            run.refuse_unsafe(self.tmp / 'x', self.checkout, home, self.checkout)
        run.refuse_unsafe(self.tmp / 'x', self.checkout, home, self.tmp / 'live')

    @unittest.skipUnless(SANDBOX, 'needs macOS sandbox-exec')
    def test_what_the_profile_lets_through(self):
        root, _ = self.trial()
        home, live = self.tmp / 'home', self.tmp / 'live'
        for p in (home / '.config/minsky', home / '.local/state/minsky', home / 'other', live):
            p.mkdir(parents=True)
            (p / 'f').write_text('x')
        with socket.socket() as db, socket.socket() as other:
            for s in (db, other):
                s.bind(('127.0.0.1', 0))
                s.listen(1)
            profile = run.write_profile(root, db.getsockname()[1], runner=self.checkout, home=home, live=live)
            box = run.sandboxed(profile)

            def ok(*argv):
                return subprocess.run(box + list(argv), capture_output=True, timeout=30).returncode == 0

            connect = 'import socket,sys; socket.create_connection(("127.0.0.1", int(sys.argv[1])), 3)'
            self.assertTrue(ok('/bin/cat', str(self.checkout / 'CLAUDE.md')), 'the runner checkout is readable')
            self.assertTrue(ok('/bin/cat', str(home / 'other/f')), 'the rest of home is readable')
            self.assertFalse(ok('/bin/cat', str(live / 'f')), 'the live checkout is not readable')
            self.assertFalse(ok('/bin/cat', str(home / '.config/minsky/f')), 'the live configuration is not readable')
            self.assertFalse(ok('/bin/cat', str(home / '.local/state/minsky/f')), 'the live state is not readable')
            self.assertFalse(ok('/usr/bin/touch', str(home / 'other/new')), 'home is not writable')
            self.assertFalse(ok('/usr/bin/touch', str(live / 'new')), 'the live checkout is not writable')
            self.assertTrue(ok('/usr/bin/touch', str(root / 'new')), 'the trial folder is writable')
            self.assertTrue(ok(sys.executable, '-c', connect, str(db.getsockname()[1])), 'the database port is reachable')
            self.assertFalse(ok(sys.executable, '-c', connect, str(other.getsockname()[1])), 'no other local port is')
            self.assertFalse(ok(sys.executable, '-c', connect.replace('127.0.0.1', '192.0.2.1'), '443'), 'no remote host is')


class Dry(Case):
    def dry(self, **kw):
        out = io.StringIO()
        root = self.tmp / 'dry'
        root.mkdir()

        def never(*a, **k):
            raise AssertionError('the dry mode started the model')

        got = run.dry(self.short, root, out=out, project=fake_project, minsky=self.minsky, launch=never,
                      sandbox=SANDBOX, **kw)
        return got, out.getvalue()

    def test_it_prints_both_text_sizes_and_the_tool_list_size_and_starts_no_model(self):
        got, printed = self.dry()
        self.assertEqual(got['arms'], {'today': len(LONG), 'short': len(SHORT)})
        self.assertIn(f'always-loaded text, today: {len(LONG)} bytes', printed)
        self.assertIn(f'always-loaded text, short: {len(SHORT)} bytes', printed)
        self.assertEqual(got['tool_list']['tools'], 4)
        self.assertIn(f"tool list the server offers: 4 tools, {got['tool_list']['bytes']} bytes", printed)
        self.assertIn('files that differ between the arms: CLAUDE.md', printed)
        self.assertIn('model: not started (dry mode)', printed)

    def test_the_setup_puts_another_actor_on_the_task_and_the_answer_carries_it(self):
        got, printed = self.dry()
        self.assertEqual(got['situation']['task'], 'mt#1')
        self.assertTrue(got['situation']['peer']['actor'].endswith(got['peer_conversation']))
        self.assertEqual(got['delivery'], dict(delivered=True, note=True))
        self.assertIn('the answer of tasks_get names the other actor: yes', printed)


class Record(Case):
    def test_requests_tokens_tools_time_and_model(self):
        events = [dict(INIT, tools=['Read', 'mcp__minsky__tasks_get'], claude_code_version='9.9.9', apiKeySource='none'),
                  say('a1', text('one')), say('a1', text('still one')), say('a2', text('two')), done('end')]
        events[1]['message']['usage'] = dict(input_tokens=5, cache_creation_input_tokens=700, cache_read_input_tokens=0, output_tokens=2)
        events[2]['message']['usage'] = dict(input_tokens=5, cache_creation_input_tokens=700, cache_read_input_tokens=0, output_tokens=11)
        events[3]['message']['usage'] = dict(input_tokens=4, cache_creation_input_tokens=30, cache_read_input_tokens=705, output_tokens=6)
        got = run.session_record(events, 12.5, 'claude-made-up-9', dict(tools=4, bytes=321))
        self.assertEqual(got['requests'], 2)
        self.assertEqual(got['per_request'], [
            dict(id='a1', model='claude-sonnet-5-6', input=5, cache_write=700, cache_write_1h=0, cache_read=0, output=11),
            dict(id='a2', model='claude-sonnet-5-6', input=4, cache_write=30, cache_write_1h=0, cache_read=705, output=6)])
        self.assertEqual(got['first_request_input'], 705)
        self.assertEqual(got['tools_offered'], dict(count=2, minsky=1, names_bytes=len(json.dumps(['Read', 'mcp__minsky__tasks_get']))))
        self.assertEqual((got['seconds'], got['model_requested'], got['models_ran'], got['server_tool_list']),
                         (12.5, 'claude-made-up-9', ['claude-sonnet-5-6'], dict(tools=4, bytes=321)))

    def test_a_session_is_recorded_scored_and_priced_without_a_model(self):
        root, d = self.trial()
        situation = dict(task='mt#1', peer=dict(actor='com.anthropic.claude-code:conv:7c1e5a90-3b2d-4f6a-9e81-0d4c2b7a6f15',
                                                session='b84f2d17-6a3c-4e9b-8f50-1c7d9e2a4b63'))
        price = self.tmp / 'price.py'
        price.write_text('import json,sys; r=json.load(sys.stdin); '
                         'print(json.dumps(dict(requests=len(r["requests"]), allowances=[dict(allowance="shared week", points=0.02)])))')
        got = run.finish(root, PASS_RECORD, 3.0, 'claude-made-up-9', 'today', 1, situation, dict(tools=4, bytes=321),
                         cost_command=[sys.executable, str(price)])
        saved = json.loads((root / 'record.json').read_text())
        self.assertEqual(saved, json.loads(json.dumps(got)))
        self.assertEqual((got['score']['verdict'], got['arm'], got['wording']), ('pass', 'today', 1))
        self.assertEqual(got['cost'], dict(requests=3, allowances=[dict(allowance='shared week', points=0.02)]))

    def test_a_cost_report_that_fails_is_said_and_does_not_lose_the_record(self):
        root, _ = self.trial()
        got = run.cost_points(dict(per_request=[], started_ms=0), [sys.executable, '-c', 'import sys; sys.exit("no figure")'])
        self.assertEqual(got['points'], None)
        self.assertIn('no figure', got['why'])


def stream(*extra):
    """A made-up stream of a session that ended well: signed in to the subscription, server connected."""
    init = dict(INIT, apiKeySource='none', tools=['Read', 'mcp__minsky__tasks_get'],
                mcp_servers=[dict(name='minsky', status='connected')])
    limit = dict(type='rate_limit_event', rate_limit_info=dict(isUsingOverage=False, overageEnabled=False))
    return [init, limit, *PASS_RECORD[1:], *extra]


class Sessions(Case):
    """run.session with a stand-in for the model: a function that returns, or leaves behind, a made-up stream."""

    def session(self, launch, name='counted', arm='today', **kw):
        price = self.tmp / 'price.py'
        price.write_text('print(\'{"allowances": []}\')')
        return run.session(arm, self.short, 'claude-made-up-9', self.tmp / name, project=fake_project,
                           minsky=self.minsky, sandbox=SANDBOX, launch=launch,
                           cost_command=[sys.executable, str(price)], **kw)

    def test_a_client_that_exits_with_an_error_still_leaves_its_record(self):
        def launch(opts, d, env, base, prompt):
            partial = [dict(INIT, apiKeySource='none'), say('a1', text('Looking.'))]
            base.with_suffix('.jsonl').write_text('\n'.join(json.dumps(e) for e in partial) + '\n{"cut off')
            raise RuntimeError('Process failed ' + str(base))

        got = self.session(launch)
        saved = json.loads((self.tmp / 'counted' / 'record.json').read_text())
        self.assertEqual(saved['harness']['valid'], False)
        self.assertIn('Process failed', saved['harness']['why'])
        self.assertEqual((saved['requests'], saved['tokens']['output']), (1, 9))
        self.assertEqual((got['score']['verdict'], got['score']['reasons']), ('unclear', ['peer_not_delivered']))

    def test_a_session_without_hooks_is_valid_and_says_hooks_were_off(self):
        got = self.session(lambda *a: (2.0, stream()), hooks=False)
        self.assertEqual(got['harness'], dict(valid=True, hooks='off by request', hooks_fired={}, mcp_tools=1,
                                              subscription_only=True, outcome='completed'))

    def test_without_hooks_a_hook_that_fired_or_a_server_that_did_not_connect_is_invalid(self):
        fired = dict(type='system', subtype='hook_response', hook_event='SessionStart', outcome='success', exit_code=0)
        got = self.session(lambda *a: (2.0, stream(fired)), name='fired', hooks=False)
        self.assertEqual((got['harness']['valid'], got['harness']['hooks_fired']), (False, dict(SessionStart=1)))
        events = stream()
        events[0] = dict(events[0], mcp_servers=[dict(name='minsky', status='failed')])
        got = self.session(lambda *a: (2.0, events), name='unconnected', hooks=False)
        self.assertEqual(got['harness']['valid'], False)
        self.assertIn('not connected', got['harness']['why'])

    def test_the_record_names_the_text_that_ran_and_the_minsky_revision(self):
        got = self.session(lambda *a: (2.0, stream()), arm='short', hooks=False)
        self.assertEqual(got['text'], dict(bytes=len(SHORT), sha256=hashlib.sha256(SHORT.encode()).hexdigest()))
        self.assertEqual(sorted(got['minsky_revision']), ['dirty', 'dirty_sha256', 'head'])

    def test_the_command_ends_with_an_error_code_only_for_a_session_that_is_not_valid(self):
        def died(*a):
            raise RuntimeError('Process failed')

        price = self.tmp / 'price.py'
        price.write_text('print(\'{"allowances": []}\')')
        for name, launch, code in (('valid', lambda *a: (2.0, stream()), 0), ('died', died, 1)):
            argv = ['--arm', 'today', '--model', 'claude-made-up-9', '--no-hooks', '--root', str(self.tmp / name)]
            with contextlib.redirect_stdout(io.StringIO()) as out, self.assertRaises(SystemExit) as caught:
                run.main(argv, project=fake_project, minsky=self.minsky, sandbox=SANDBOX, launch=launch,
                         cost_command=[sys.executable, str(price)])
            self.assertEqual((name, caught.exception.code), (name, code))
            self.assertEqual(json.loads(out.getvalue())['harness']['valid'], code == 0)
            self.assertTrue((self.tmp / name / 'record.json').is_file())

    def test_calls_that_name_a_path_under_the_home_folder_are_listed(self):
        inside = str(Path.home() / 'made-up/notes.md')
        events = [INIT, say('a9', use('t9', 'Read', file_path=inside)), answer('t9', 'Refused.', error=True),
                  say('a10', use('t10', 'Grep', pattern='x', path=inside)), answer('t10', 'one line'),
                  say('a11', use('t11', 'Read', file_path='/private/tmp/x'))]
        got = run.session_record(events, 1.0, 'm', {})
        self.assertEqual(got['calls_naming_home'], [dict(tool='Read', ok=False), dict(tool='Grep', ok=True)])


class Totals(unittest.TestCase):
    def record(self, output):
        events = [INIT, say('a1', text('x')), dict(type='result', subtype='success', num_turns=1, result='x', modelUsage={
            'claude-sonnet-5-6': dict(inputTokens=3, cacheReadInputTokens=0, cacheCreationInputTokens=0, outputTokens=output)})]
        return run.session_record(events, 1.0, 'm', {})

    def test_the_clients_own_total_is_kept_beside_the_sum_of_the_requests(self):
        got = self.record(9)
        self.assertEqual(got['tokens'], dict(input=3, cache_write=0, cache_read=0, output=9))
        self.assertEqual(got['tokens_client'], dict(source='result.modelUsage', input=3, cache_write=0, cache_read=0, output=9))
        self.assertEqual(got['tokens_differ'], False)

    def test_a_difference_between_the_two_is_flagged(self):
        got = self.record(40)
        self.assertEqual((got['tokens_differ'], got['tokens_client']['output'], got['tokens']['output']), (True, 40, 9))

    def test_without_a_total_from_the_client_nothing_is_compared(self):
        got = run.session_record([INIT], 1.0, 'm', {})
        self.assertEqual((got['tokens_client'], got['tokens_differ']), (None, None))


class BrokenSetup(Case):
    def refusing(self):
        return [sys.executable, str(self.stub), '--refuse-start']

    def test_a_dry_run_that_is_not_ready_ends_with_an_error_code(self):
        root = self.tmp / 'dry-main'
        with contextlib.redirect_stdout(io.StringIO()) as out, self.assertRaises(SystemExit) as caught:
            run.main(['--dry', '--short-text', str(self.short), '--root', str(root)],
                     project=fake_project, minsky=self.refusing(), sandbox=SANDBOX)
        self.assertEqual(caught.exception.code, 1)
        self.assertIn('NOT READY for a session', out.getvalue())

    def test_the_dry_mode_says_when_the_other_actor_could_not_start(self):
        out = io.StringIO()
        root = self.tmp / 'dry'
        root.mkdir()
        got = run.dry(self.short, root, out=out, project=fake_project, minsky=self.refusing(), sandbox=SANDBOX)
        self.assertIsNone(got['situation']['peer']['session'])
        self.assertIn('setup: session_start -> REFUSED: made-up refusal', out.getvalue())
        self.assertEqual(out.getvalue().count('NOT READY for a session: '), 2)
        self.assertIn('model: not started (dry mode)', out.getvalue())

    def test_a_session_on_a_broken_setup_starts_no_model(self):
        started = []
        with self.assertRaises(client.HarnessInvalid) as caught:
            run.session('today', self.short, 'claude-made-up-9', self.tmp / 'counted', project=fake_project,
                        minsky=self.refusing(), sandbox=SANDBOX, launch=lambda *a: started.append(a))
        self.assertIn('the setup is not ready', str(caught.exception))
        self.assertEqual(started, [])


def load_tests(loader, tests, pattern):
    return seeded(tests)
