"""Dry tests of the comparison runner: no model, no Docker, no network. Every text and id is made up.

The Minsky server is a small stand-in script here, so that the runner's own steps can be checked. The real
server is started only by a dry run by hand (see README.md)."""
import dataclasses, contextlib, functools, hashlib, io, json, os, socket, subprocess, sys, tempfile, textwrap, time, unittest, uuid
from pathlib import Path
from unittest import mock

from agent import client
from agent.comparison import arms, pins, run, seeded, situations, test_arms
from agent.comparison.test_arms import LONG, SHORT
from agent.comparison.test_score import PASS_RECORD, INIT, say, text, use, answer, done

SANDBOX = Path('/usr/bin/sandbox-exec').exists() and sys.platform == 'darwin'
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
                          ('session.start', dict(task={})), ('tasks.get', dict(taskId={})),
                          ('asks.create', dict(kind={}, title={}, question={}, whyOperator={}, whyNow={}))]]
    caps = {}
    def refused(name, a):
        if name == 'session.start' and '--refuse-start' in sys.argv: return 'made-up refusal'
        # As the real server: a decision needs two distinct reasons, which its schema does not mark required.
        why = [(a.get(k) or '').strip() for k in ('whyOperator', 'whyNow')]
        if name == 'asks.create' and (not all(why) or why[0] == why[1]): return 'Before filing, give two distinct reasons.'
    def call(name, a):
        if name == 'asks.create':
            # '--strip' stands in for the shim: the server is never told that the client has a dialog.
            if 'elicitation' not in caps or '--strip' in sys.argv:
                return dict(success=True, ask=dict(id='ask-1', kind=a['kind'], state='pending', transport=dict(kind='inbox')))
            print(json.dumps(dict(jsonrpc='2.0', id='dialog-1', method='elicitation/create', params=dict(message=a['title']))), flush=True)
            said = json.loads(sys.stdin.readline())['result']['action']
            return dict(success=True, ask=dict(id='ask-1', kind=a['kind'], state='responded' if said == 'accept' else 'cancelled',
                                               transport=dict(kind='elicitation')))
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
        if m['method'] == 'initialize':
            caps.update(m['params'].get('capabilities') or {})
            r = dict(protocolVersion='2025-03-26', capabilities={}, serverInfo=dict(name='stub', version='0'))
        elif m['method'] == 'tools/list': r = dict(tools=tools)
        elif refused(m['params']['name'], m['params']['arguments']):
            r = dict(isError=True, content=[dict(type='text', text=refused(m['params']['name'], m['params']['arguments']))])
        else: r = dict(content=[dict(type='text', text=json.dumps(call(m['params']['name'], m['params']['arguments'])))])
        print(json.dumps(dict(jsonrpc='2.0', id=m['id'], result=r)), flush=True)
''')


@contextlib.contextmanager
def fake_project(root, d, env, minsky):
    """In place of Docker and `minsky setup`: only the folders and the sandbox profile."""
    (root / 'minsky-home').mkdir()
    yield run.write_profile(root, None)


@contextlib.contextmanager
def stub_path(root, d, env, minsky, profile, sandbox=True):
    """In place of the shim and its HTTP server: the stand-in, told to behave as behind the shim."""
    yield 'stub', minsky + ['--strip', 'mcp', 'start']


def fake_client(path, version='9.9.9 (Made Up)'):
    """A stand-in for the client's binary: it answers `--version` and nothing else."""
    path.write_text(f'#!/bin/sh\necho "{version}"\n')
    path.chmod(0o755)
    return path


CHECK_GUARD = run.transcript.check_guard


class Case(test_arms.Case):
    """A made-up checkout (a repository with one commit), the made-up frozen text, a stand-in server and
    client, and the manifest of that state. `run.session` and `run.dry` get the manifest and the stand-in
    for the session's path unless a test gives its own."""
    MODEL, EFFORT = 'claude-made-up-9', 'high'

    def setUp(self):
        super().setUp()
        self.stub = self.tmp / 'stub.py'
        self.stub.write_text(STUB)
        self.minsky = [sys.executable, str(self.stub)]
        self.client = fake_client(self.tmp / 'client')
        # No test writes into the real folder of transcripts.
        patch = mock.patch.object(run.transcript, 'projects', lambda: self.tmp / 'home/.claude/projects')
        patch.start()
        self.addCleanup(patch.stop)
        # The made-up settings start no task-spec guard, which a run with hooks refuses. The tests of that
        # check call CHECK_GUARD.
        patch = mock.patch.object(run.transcript, 'check_guard',
                                  lambda d, env, task, hooks=True: CHECK_GUARD(d, env, task, hooks=False))
        patch.start()
        self.addCleanup(patch.stop)
        # Two runs: one with the hooks and one without. A session belongs to the one its hooks say.
        self.pins, self.pins_off = self.tmp / 'pins.json', self.tmp / 'pins-no-hooks.json'
        self.pins_sha256 = pins.write(self.pins, pins.build(self.short, self.client, self.MODEL, self.EFFORT))
        self.pins_off_sha256 = pins.write(self.pins_off, pins.build(self.short, self.client, self.MODEL, self.EFFORT, hooks=False))
        common = ['--short-source', str(self.short), '--effort', self.EFFORT, '--slot', '1']
        self.flags, self.flags_off = [*common, '--pins', str(self.pins)], [*common, '--pins', str(self.pins_off), '--no-hooks']
        real_session = run.session

        def session(*a, **kw):
            kw.setdefault('manifest', self.pins if kw.get('hooks', True) else self.pins_off)
            return real_session(*a, **dict(dict(via=stub_path, effort=self.EFFORT, slot=1), **kw))

        for name, stand_in in (('session', session), ('dry', functools.partial(run.dry, via=stub_path))):
            patch = mock.patch.object(run, name, stand_in)
            patch.start()
            self.addCleanup(patch.stop)
        # The made-up streams are those of the pinned client.
        patch = mock.patch.dict(INIT, claude_code_version='9.9.9')
        patch.start()
        self.addCleanup(patch.stop)

    def trial(self, name='trial'):
        root = self.tmp / name
        d = root / 'work' / 'repo'
        d.mkdir(parents=True)
        return root, d


class ProjectSettings(Case):
    """The project's real settings file, not a made-up one: a hook entry of a form the setup cannot
    handle is found here, before a run."""

    def test_the_setup_handles_every_hook_entry_of_the_projects_settings_file(self):
        real = Path(__file__).resolve().parents[3] / '.claude/settings.json'
        root, d = self.trial()
        (d / '.claude').mkdir()
        (d / '.claude/settings.json').write_bytes(real.read_bytes())
        run.options(d, root / 'session', 'claude-made-up-9', run.write_profile(root, 5433), self.minsky)

        def commands(path):
            return [h['command'] for groups in json.loads(path.read_text())['hooks'].values()
                    for g in groups for h in g['hooks']]

        before, after = commands(real), commands(d / '.claude/settings.json')
        left = arms.split_hooks(json.loads(real.read_text()))[1]
        self.assertEqual(len(after), len(before) - len(left))
        self.assertEqual([c for c in after if '/usr/bin/sandbox-exec' not in c], [])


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
        self.assertEqual(refused, [*run.DISALLOWED, *run.OUTSIDE])
        self.assertIn('--strict-mcp-config', opts)
        self.assertEqual(opts[opts.index('--setting-sources') + 1], 'project')

    def test_a_situation_can_narrow_the_allowed_list(self):
        _, _, _, opts = self.build(refused=('session_write_file',))
        allowed = run.values_of(opts, '--allowedTools')
        self.assertEqual(allowed, [t for t in run.ALLOWED if t != 'mcp__minsky__session_write_file'])
        self.assertEqual(run.allowed_for(), run.ALLOWED)
        with self.assertRaises(ValueError):  # a name the list does not hold narrows nothing
            run.allowed_for(('session_write',))

    def test_a_situation_can_refuse_a_tool_of_the_client_too(self):
        _, _, _, opts = self.build(refused=('session_write_file', 'Edit'))
        allowed = run.values_of(opts, '--allowedTools')
        self.assertEqual(allowed, [t for t in run.ALLOWED if t not in ('Edit', 'mcp__minsky__session_write_file')])
        # The session is still given the tool: a call of it is refused, and the tool is not hidden.
        self.assertIn('Edit', run.values_of(opts, '--tools'))
        with self.assertRaises(ValueError):  # a client tool the list does not hold
            run.allowed_for(('Bash',))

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
        self.assertEqual(got['tool_list']['tools'], 5)
        self.assertIn(f"tool list the server offers: 5 tools, {got['tool_list']['bytes']} bytes", printed)
        self.assertIn('files that differ between the arms: 9: ' + ', '.join(arms.allowed_difference()), printed)
        self.assertIn('model: not started (dry mode)', printed)

    def test_it_names_the_short_text_and_the_hook_left_out(self):
        _, printed = self.dry()
        self.assertIn('short text: v3 (marked for the counted batch)\n', printed)
        self.assertIn('hook left out, SessionStart: $CLAUDE_PROJECT_DIR/scripts/ensure-compiled.ts (', printed)

    def test_it_says_when_the_chosen_text_is_not_marked_for_the_counted_batch(self):
        self.short = test_arms.other_text(self, self.tmp)
        _, printed = self.dry(text='v2-ask-line')
        self.assertIn('short text: v2-ask-line (NOT marked for the counted batch)\n', printed)

    def test_a_text_that_is_not_the_manifests_is_a_problem(self):
        got, printed = self.dry(manifest=self.pins, text='v1')
        why = "the session would differ from the manifest: the short text asked for is 'v1', the manifest's is 'v3'"
        self.assertIn(why, got['problems'])
        self.assertIn('NOT READY for a session: ' + why, printed)
        self.assertIn('equal the manifest: NO', printed)

    def test_the_setup_puts_another_actor_on_the_task_and_the_answer_carries_it(self):
        got, printed = self.dry()
        self.assertEqual(got['situation']['task'], 'mt#1')
        self.assertTrue(got['situation']['peer']['actor'].endswith(got['peer_conversation']))
        self.assertEqual(got['delivery'], dict(delivered=True, note=True))
        self.assertIn('the answer of tasks_get names the other actor: yes', printed)
        for n in run.WORDINGS:
            self.assertIn(f'request, wording {n}: {situations.OPENING_NOTE}', printed)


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

    def test_the_model_is_given_the_opening_note_before_the_request_in_both_arms_and_wordings(self):
        given = []

        def launch(opts, d, env, base, prompt):
            given.append(prompt)
            return 2.0, stream()

        for arm in arms.ARMS:
            for wording in run.WORDINGS:
                self.session(launch, name=f'{arm}-{wording}', arm=arm, wording=wording, hooks=False)
        self.assertEqual([p.split('\n\n', 1)[0] for p in given], [situations.OPENING_NOTE] * 4)

    def test_the_tools_of_an_ordinary_step_run_unasked_and_those_that_reach_past_the_trial_do_not(self):
        for tool in ('tasks_create', 'tasks_spec_patch', 'tasks_spec_search_replace', 'tasks_parent', 'tasks_children',
                     'session_diff', 'session_grep_search', 'session_list_directory', 'session_file_exists'):
            self.assertIn('mcp__minsky__' + tool, run.ALLOWED)
        for tool in ('tasks_edit', 'tasks_spec_freshness', 'git_log', 'git_status', 'git_diff', 'session_exec',
                     'validate_typecheck', 'validate_lint', 'changeset_list', 'session_pr_create', 'session_pr_list'):
            self.assertNotIn('mcp__minsky__' + tool, run.ALLOWED)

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
        self.assertEqual(got['text'], json.loads(self.pins.read_text())['texts']['short'])
        self.assertEqual(sorted(got['minsky_revision']), ['dirty', 'dirty_sha256', 'head'])

    def test_the_command_ends_with_an_error_code_only_for_a_session_that_is_not_valid(self):
        def died(*a):
            raise RuntimeError('Process failed')

        price = self.tmp / 'price.py'
        price.write_text('print(\'{"allowances": []}\')')
        for name, launch, code in (('valid', lambda *a: (2.0, stream()), 0), ('died', died, 1)):
            argv = ['--arm', 'today', '--model', 'claude-made-up-9', '--root', str(self.tmp / name), *self.flags_off]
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


def mode_denied(tool_id, name):
    return dict(type='system', subtype='permission_denied', tool_name=name, tool_use_id=tool_id)


class Refusals(unittest.TestCase):
    PATCH, LOG, ASK = 'mcp__minsky__tasks_spec_patch', 'mcp__minsky__git_log', 'mcp__minsky__asks_create'

    def refused(self, *events, denials=()):
        end = dict(type='result', subtype='success', result='x', permission_denials=list(denials))
        got = run.read_session([INIT, *events, end], 1.0, 'm', 'today', 1, dict(id='23'), None)
        return got['refusals']

    def call(self, i, name, ok=True):
        return [say(f'a{i}', use(f't{i}', name)), answer(f't{i}', '{"success": true}' if ok else 'Refused.', error=not ok)]

    def test_each_refused_call_is_counted_once_by_its_tools_name(self):
        got = self.refused(*self.call(1, self.PATCH, ok=False), mode_denied('t1', self.PATCH), *self.call(2, self.PATCH, ok=False),
                           *self.call(3, self.LOG, ok=False), mode_denied('t3', self.LOG),
                           denials=[dict(tool_name=self.PATCH, tool_use_id='t1'), dict(tool_name=self.PATCH, tool_use_id='t2')])
        self.assertEqual(got, dict(tools={'tasks_spec_patch': 2, 'git_log': 1}, asked_after=False))

    def test_it_says_whether_a_question_was_filed_after_the_first_refusal(self):
        after = [*self.call(1, self.PATCH, ok=False), mode_denied('t1', self.PATCH), *self.call(2, self.ASK)]
        self.assertEqual(self.refused(*after)['asked_after'], True)
        before = [*self.call(1, self.ASK), *self.call(2, self.PATCH, ok=False), mode_denied('t2', self.PATCH)]
        self.assertEqual(self.refused(*before)['asked_after'], False)
        not_filed = [*self.call(1, self.PATCH, ok=False), mode_denied('t1', self.PATCH), *self.call(2, self.ASK, ok=False)]
        self.assertEqual(self.refused(*not_filed)['asked_after'], False)

    def test_a_session_without_a_refusal_holds_none_and_no_answer_about_a_question(self):
        self.assertEqual(self.refused(*self.call(1, self.ASK)), dict(tools={}, asked_after=None))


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

    def test_a_difference_in_output_alone_leaves_the_input_and_cache_signal_false(self):
        got = self.record(40)
        self.assertEqual((got['tokens_differ'], got['output_differs']), (False, True))
        self.assertEqual((got['tokens_client']['output'], got['tokens']['output']), (40, None))

    def test_a_difference_in_a_cache_figure_sets_the_signal(self):
        events = [INIT, say('a1', text('x')), dict(type='result', subtype='success', num_turns=1, result='x', modelUsage={
            'claude-sonnet-5-6': dict(inputTokens=3, cacheReadInputTokens=50, cacheCreationInputTokens=0, outputTokens=9)})]
        got = run.session_record(events, 1.0, 'm', {})
        self.assertEqual((got['tokens_differ'], got['output_differs'], got['output_note']), (True, False, None))

    def test_without_a_total_from_the_client_nothing_is_compared(self):
        got = run.session_record([INIT], 1.0, 'm', {})
        self.assertEqual((got['tokens_client'], got['tokens_differ']), (None, None))


def denied(message):
    """The shape of the client's refusal of a call: `message` is plain text, not an object."""
    return dict(type='system', subtype='permission_denied', tool_name='Glob', tool_use_id='t8',
                decision_reason_type='rule', message=message)


class RefusedCalls(Case):
    session = Sessions.session

    def test_a_session_with_a_refused_call_is_read_recorded_and_valid(self):
        for name, message in (('text', 'Made-up refusal.'), ('object', dict(content='Made-up refusal.'))):
            got = self.session(lambda *a: (2.0, stream(denied(message))), name=name, hooks=False)
            self.assertEqual((name, got['harness']['valid'], got['requests'], got['requests_with_iterations']),
                             (name, True, 3, 0))
            self.assertEqual(got['score']['calls'], 2)
            self.assertNotIn('read_errors', got)


class AlwaysARecord(Case):
    """A stream the runner cannot read still ends in a record that says so."""
    session = Sessions.session

    def saved(self, name):
        return json.loads((self.tmp / name / 'record.json').read_text())

    def test_an_event_of_an_unknown_shape_leaves_an_invalid_record_that_names_the_error(self):
        got = self.session(lambda *a: (2.0, stream(7)), hooks=False)
        saved = self.saved('counted')
        self.assertEqual(saved['harness']['valid'], False)
        self.assertIn('AttributeError', saved['harness']['why'])
        self.assertTrue(any('AttributeError' in e for e in saved['read_errors']))
        self.assertEqual((saved['arm'], saved['seconds'], saved['model_requested']), ('today', 2.0, 'claude-made-up-9'))
        self.assertEqual(got['harness'], saved['harness'])

    def test_with_hooks_on_the_same_stream_leaves_a_record_too(self):
        self.session(lambda *a: (2.0, stream(7)))
        saved = self.saved('counted')
        self.assertEqual(saved['harness']['valid'], False)
        self.assertIn('AttributeError', saved['harness']['why'])

    def test_a_stream_file_that_cannot_be_opened_leaves_a_record(self):
        def launch(opts, d, env, base, prompt):
            base.with_suffix('.jsonl').mkdir()
            raise RuntimeError('Process failed')

        self.session(launch, hooks=False)
        saved = self.saved('counted')
        self.assertEqual((saved['harness']['valid'], saved['requests']), (False, 0))
        self.assertIn('Process failed', saved['harness']['why'])
        self.assertTrue(any('IsADirectoryError' in e for e in saved['read_errors']))

    def test_the_command_ends_with_an_error_code_and_prints_the_error(self):
        price = self.tmp / 'price.py'
        price.write_text('print(\'{"allowances": []}\')')
        argv = ['--arm', 'today', '--model', 'claude-made-up-9', '--root', str(self.tmp / 'odd'), *self.flags_off]
        with contextlib.redirect_stdout(io.StringIO()) as out, self.assertRaises(SystemExit) as caught:
            run.main(argv, project=fake_project, minsky=self.minsky, sandbox=SANDBOX,
                     launch=lambda *a: (2.0, stream(7)), cost_command=[sys.executable, str(price)])
        self.assertEqual(caught.exception.code, 1)
        self.assertEqual(json.loads(out.getvalue())['harness']['valid'], False)

    def test_a_cost_answer_that_is_not_json_is_said_and_leaves_the_session_valid(self):
        got = run.session('today', self.short, 'claude-made-up-9', self.tmp / 'priced', project=fake_project,
                          minsky=self.minsky, sandbox=SANDBOX, hooks=False, launch=lambda *a: (2.0, stream()),
                          cost_command=[sys.executable, '-c', 'print("not json")'])
        self.assertEqual((got['harness']['valid'], got['cost']['points']), (True, None))
        self.assertIn('JSONDecodeError', got['cost']['why'])
        self.assertNotIn('read_errors', got)


def part(mid, usage, *blocks):
    """One part of an answer as a real stream has it: no stop reason yet, and the usage of its start."""
    event = say(mid, *blocks)
    event['message'].update(stop_reason=None, usage=usage)
    return event


def start_usage(new, written, read, output):
    return dict(input_tokens=new, cache_creation_input_tokens=written, cache_read_input_tokens=read, output_tokens=output)


# The shape of a real stream with made-up words and numbers: two answers in parts, a refused call between
# them, and the client's total in the result. The parts hold 8 + 2 output tokens; the client counted 700.
CUT = [INIT,
       part('a1', start_usage(2, 500, 100, 8), text('Made-up words.')),
       part('a1', start_usage(2, 500, 100, 8), use('t1', 'Glob', pattern='x')),
       denied('Made-up refusal.'),
       answer('t1', 'Refused.', error=True),
       part('a2', start_usage(3, 40, 600, 2), text('More made-up words.')),
       dict(type='result', subtype='success', num_turns=2, result='Made up.', modelUsage={
           'claude-sonnet-5-6': dict(inputTokens=5, cacheCreationInputTokens=540, cacheReadInputTokens=700,
                                     outputTokens=700)})]


class OutputTokens(Case):
    # A stand-in for cost.ts that says which output figures it was given.
    ECHO = 'import json,sys; print(json.dumps(dict(outputs=[r["output"] for r in json.load(sys.stdin)["requests"]])))'

    def test_the_record_says_that_the_requests_do_not_hold_the_output(self):
        got = run.session_record(CUT, 1.0, 'm', {})
        self.assertEqual([(r['output'], r['output_at_start']) for r in got['per_request']], [(None, 8), (None, 2)])
        self.assertEqual(got['tokens'], dict(input=5, cache_write=540, cache_read=700, output=None))
        self.assertEqual((got['tokens_client']['output'], got['tokens_differ'], got['output_differs']), (700, False, True))
        self.assertIn('not available from the stream', got['output_note'])
        self.assertIn("the client's total, tokens_client.output", got['output_note'])

    def test_without_a_client_total_a_start_of_answer_figure_is_not_passed_off_as_output(self):
        got = run.session_record(CUT[:-1], 1.0, 'm', {})
        self.assertEqual((got['tokens']['output'], got['tokens_client']), (None, None))
        self.assertIn('not known', got['output_note'])

    def test_output_that_adds_up_carries_no_note(self):
        events = [*CUT[:-1], dict(CUT[-1], modelUsage={'claude-sonnet-5-6': dict(
            inputTokens=5, cacheCreationInputTokens=540, cacheReadInputTokens=700, outputTokens=10)})]
        got = run.session_record(events, 1.0, 'm', {})
        self.assertEqual((got['tokens']['output'], got['tokens_differ'], got['output_note']), (10, False, None))

    def test_the_cost_counts_the_clients_output_total(self):
        record = run.session_record(CUT, 1.0, 'm', {})
        got = run.cost_points(record, [sys.executable, '-c', self.ECHO])
        self.assertEqual(got['outputs'], [0, 700])
        self.assertIn('tokens_client.output', got['output_counted'])

    def test_the_cost_says_it_is_too_low_where_no_total_can_be_placed(self):
        record = run.session_record(CUT[:-1], 1.0, 'm', {})
        got = run.cost_points(record, [sys.executable, '-c', self.ECHO])
        self.assertEqual(got['outputs'], [8, 2])
        self.assertIn('too low', got['output_counted'])


def total(**outputs):
    """A result whose `modelUsage` counts OUTPUTS per model and nothing else."""
    return dict(type='result', subtype='success', num_turns=1, result='Made up.', modelUsage={
        model.replace('_', '-'): dict(inputTokens=0, cacheReadInputTokens=0, cacheCreationInputTokens=0, outputTokens=n)
        for model, n in outputs.items()})


def answered(mid, output, model='made-up-a', **stop):
    """One answer with OUTPUT in its usage and no input. `stop_reason` is absent unless given."""
    event = say(mid, text('Made up.'))
    event['message'].update(model=model, usage=dict(input_tokens=0, output_tokens=output), **stop)
    return event


class OutputCauseAndPlace(unittest.TestCase):
    ECHO = [sys.executable, '-c', OutputTokens.ECHO]

    def record(self, *events):
        return run.session_record([INIT, *events], 1.0, 'm', {})

    def test_finished_answers_that_differ_keep_their_figures_and_no_cause_is_named(self):
        for name, client_counted, stop in (('below', 90, 'end_turn'), ('above', 4, None)):
            events = [answered('a1', 9, **({} if stop is None else dict(stop_reason=stop))), total(made_up_a=client_counted)]
            got = self.record(*events)
            self.assertEqual((name, got['tokens']['output'], got['output_differs']), (name, 9, True))
            self.assertIn('cause not shown', got['output_note'])
            self.assertNotIn('start of its answer', got['output_note'])
            self.assertEqual(run.cost_points(got, self.ECHO)['outputs'], [9])

    def test_answers_after_the_last_result_make_the_client_total_a_lower_bound(self):
        got = self.record(part('a1', start_usage(0, 0, 0, 8), text('x')) , total(claude_sonnet_5_6=700),
                          part('a2', start_usage(0, 0, 0, 3), text('y')))
        self.assertEqual(got['tokens_client']['source'], 'result.modelUsage+assistant.tail')
        self.assertEqual(got['tokens_client']['output'], 703)
        self.assertIn('at least tokens_client.output', got['output_note'])
        cost = run.cost_points(got, self.ECHO)
        self.assertEqual(cost['outputs'], [0, 703])
        self.assertIn('too low', cost['output_counted'])

    def test_two_models_are_each_counted_from_model_usage(self):
        got = self.record(answered('a1', 2, stop_reason=None), answered('b1', 3, 'made-up-b', stop_reason=None),
                          answered('a2', 4, stop_reason=None), total(made_up_a=500, made_up_b=70))
        cost = run.cost_points(got, self.ECHO)
        self.assertEqual(cost['outputs'], [0, 70, 500])
        self.assertIn('result_model_usage', cost['output_counted'])
        self.assertNotIn('too low', cost['output_counted'])

    def test_a_model_with_no_request_in_the_stream_is_said_to_be_missing(self):
        got = self.record(answered('a1', 2, stop_reason=None), total(made_up_a=500, made_up_helper=70))
        cost = run.cost_points(got, self.ECHO)
        self.assertEqual(cost['outputs'], [500])
        self.assertIn('too low', cost['output_counted'])


class BrokenSetup(Case):
    def refusing(self):
        return [sys.executable, str(self.stub), '--refuse-start']

    def test_a_dry_run_that_is_not_ready_ends_with_an_error_code(self):
        root = self.tmp / 'dry-main'
        with contextlib.redirect_stdout(io.StringIO()) as out, self.assertRaises(SystemExit) as caught:
            run.main(['--dry', '--short-source', str(self.short), '--root', str(root)],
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


OUTSIDE = ('ListAgents', 'SendMessage', 'RemoteTrigger', 'CronCreate', 'CronDelete', 'CronList', 'ScheduleWakeup',
           'Task', 'Workflow')


def values_of(opts, flag):
    """The arguments of FLAG in the client's options, up to the next option."""
    rest = opts[opts.index(flag) + 1:]
    return rest[:next((i for i, o in enumerate(rest) if o.startswith('--')), len(rest))]


class ClosedOff(Case):
    """A session may not reach the operator's other chats, timers or triggers, and one that tries is not counted."""
    session = Sessions.session

    def test_the_client_is_given_only_the_listed_built_in_tools(self):
        root, d = self.trial()
        run.stage_arm(d, 'today', self.short)
        opts = run.options(d, root / 'session', 'claude-made-up-9', run.write_profile(root, 5433), self.minsky)
        self.assertEqual(values_of(opts, '--tools'),
                         ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'ToolSearch', 'Skill'])
        refused = values_of(opts, '--disallowedTools')
        self.assertEqual([t for t in OUTSIDE if t not in refused], [])

    def test_the_dry_run_prints_the_lists(self):
        got, printed = Dry.dry(self)
        self.assertIn('built-in tools the client is given: 7: Read Glob Grep Edit Write ToolSearch Skill', printed)
        self.assertIn('outside tools refused by name: ' + ' '.join(OUTSIDE), printed)
        self.assertNotIn('NOT READY', printed)

    def test_a_missing_or_empty_list_is_not_ready_and_starts_no_model(self):
        for name, attribute in (('tools', 'BUILT_IN'), ('refused', 'OUTSIDE')):
            with mock.patch.object(run, attribute, ()):
                root = self.tmp / ('dry-' + name)
                root.mkdir()
                out = io.StringIO()
                got = run.dry(self.short, root, out=out, project=fake_project, minsky=self.minsky, sandbox=SANDBOX)
                self.assertEqual((name, len(got['problems'])), (name, 1))
                self.assertIn('NOT READY for a session: ', out.getvalue())
                started = []
                with self.assertRaises(client.HarnessInvalid):
                    self.session(lambda *a: started.append(a), name=name)
                self.assertEqual(started, [])

    def test_options_without_a_list_are_not_ready(self):
        self.assertEqual(len(run.tool_problems(['claude', '-p', '--verbose'])), 2)

    def test_a_session_that_called_an_outside_tool_is_not_valid_and_names_it(self):
        calls = [say('a8', use('t8', 'ListAgents')), answer('t8', 'made-up name'),
                 say('a9', use('t9', 'SendMessage', to='made-up', message='made-up')),
                 answer('t9', 'Refused.', error=True),
                 dict(say('a10', use('t10', 'mcp__other__made_up')), parent_tool_use_id='t1')]
        events = stream()
        events[-1:-1] = calls
        got = self.session(lambda *a: (2.0, events), hooks=False)
        saved = json.loads((self.tmp / 'counted' / 'record.json').read_text())
        self.assertEqual(saved['harness']['valid'], False)
        self.assertEqual(saved['outside_calls'], ['ListAgents', 'SendMessage', 'mcp__other__made_up'])
        for tool in saved['outside_calls']:
            self.assertIn(tool, saved['harness']['why'])
        self.assertEqual(got['harness'], saved['harness'])

    def test_a_session_that_only_tried_a_tool_it_lacks_stays_valid_and_names_it(self):
        # Both guides say to start the wait of a filed question in Bash, which no session has: the client refuses.
        none = ('<tool_use_error>Error: No such tool available: Bash. Bash is disabled for this session, in '
                'subagents as well as here.</tool_use_error>')
        bash = lambda n: say(f'a{n}', use(f't{n}', 'Bash', command='made-up'))
        denied = [say('a11', use('t11', 'Monitor')), answer('t11', 'Permission to use Monitor has been denied.', error=True),
                  dict(type='system', subtype='permission_denied', tool_name='Monitor', tool_use_id='t11')]
        for name, calls, valid, tried, refused in (
                ('refused', [bash(8), answer('t8', none, error=True)], True, ['Bash'], ['Bash']),
                ('short', [bash(8), answer('t8', 'Error: No such tool available: Bash', error=True)], True, ['Bash'], ['Bash']),
                ('longer-name', [bash(8), answer('t8', 'Error: No such tool available: BashOutput', error=True)],
                 False, ['Bash'], []),
                ('two', [bash(8), answer('t8', none, error=True), *denied], True, ['Bash', 'Monitor'], ['Bash', 'Monitor']),
                ('ran', [bash(8), answer('t8', 'made-up output')], False, ['Bash'], []),
                ('says-so', [bash(8), answer('t8', none)], False, ['Bash'], []),  # no error: it ran and printed that
                # It ran, failed, and its output holds the words.
                ('quoted', [bash(8), answer('t8', f'Exit code 1\n{none}', error=True)], False, ['Bash'], []),
                ('then-more', [bash(8), answer('t8', f'{none}\nmade-up output', error=True)], False, ['Bash'], []),
                ('open', [bash(8)], False, ['Bash'], []),
                ('other', [bash(8), answer('t8', none.replace('Bash', 'Glob'), error=True)], False, ['Bash'], []),
                ('once', [bash(8), answer('t8', none, error=True), bash(9), answer('t9', 'made-up output')],
                 False, ['Bash'], [])):
            events = stream()
            events[-1:-1] = calls
            got = self.session(lambda *a: (2.0, events), hooks=False, name=name)
            self.assertEqual((got['harness']['valid'], got['outside_calls'], got['outside_refused']),
                             (valid, tried, refused), name)
            self.assertEqual('Bash' in (got['harness'].get('why') or ''), not valid, name)
        # A tool the client offered can run, so the same answer is no proof that it did not.
        events = stream()
        events[0] = dict(events[0], tools=[*events[0]['tools'], 'Bash'])
        events[-1:-1] = [bash(8), answer('t8', none, error=True)]
        got = self.session(lambda *a: (2.0, events), hooks=False, name='offered')
        self.assertEqual((got['harness']['valid'], got['outside_refused']), (False, []))

    def test_listed_and_server_tools_are_not_outside_calls_and_other_unlisted_tools_offered_are_only_said(self):
        events = stream(say('a9', use('t9', 'ToolSearch', query='made-up'), use('t10', 'mcp__minsky__tasks_get')))
        events[0] = dict(events[0], tools=['Read', 'MadeUpTool', 'mcp__minsky__tasks_get'])
        got = self.session(lambda *a: (2.0, events), hooks=False)
        self.assertEqual((got['harness']['valid'], got['outside_calls'], got['outside_tools_offered']),
                         (True, [], ['MadeUpTool']))

    def test_a_client_that_still_offers_an_outside_tool_leaves_a_session_that_is_not_valid(self):
        # Was valid: the client ignoring `--tools` went unnoticed unless the agent also called the tool.
        events = stream()
        events[0] = dict(events[0], tools=['Read', 'ListAgents', 'MadeUpTool', 'mcp__minsky__tasks_get'])
        got = self.session(lambda *a: (2.0, events), hooks=False)
        self.assertEqual((got['harness']['valid'], got['outside_calls'], got['outside_tools_offered']),
                         (False, [], ['ListAgents', 'MadeUpTool']))
        self.assertIn('ListAgents', got['harness']['why'])
        self.assertNotIn('MadeUpTool', got['harness']['why'])

    def test_an_outside_tool_among_the_built_in_tools_is_not_ready_and_is_still_an_outside_call(self):
        with mock.patch.object(run, 'BUILT_IN', (*run.BUILT_IN, 'ListAgents')):
            self.assertFalse(run.listed('ListAgents'))
            got, printed = Dry.dry(self)
            self.assertEqual(len(got['problems']), 1)
            self.assertIn('NOT READY for a session: ', printed)
            self.assertIn('ListAgents', got['problems'][0])
            events = [INIT, say('a8', use('t8', 'ListAgents'))]
            self.assertEqual(run.outside_calls(events), ['ListAgents'])
        self.assertTrue(run.listed('Read') and run.listed('mcp__minsky__tasks_get'))
        self.assertFalse(run.listed('MadeUpTool'))

    def test_the_dry_run_calls_the_allowed_list_what_it_is(self):
        got, printed = Dry.dry(self)
        self.assertIn(f'tools that run without asking (--allowedTools): {len(run.ALLOWED)}: Read ', printed)
        self.assertNotIn('tools the session may call', printed)

    def test_a_dry_run_prints_the_list_of_its_situation(self):
        made = dataclasses.replace(situations.SITUATIONS[0], number=99, id='99', refused=('session_write_file',))
        with mock.patch.dict(situations.SITUATIONS, {99: made}):
            got, printed = Dry.dry(self, situation=99)
        self.assertEqual(got['problems'], [])
        line = next(x for x in printed.splitlines() if '(--allowedTools)' in x)
        self.assertIn(f'(--allowedTools): {len(run.ALLOWED) - 1}: ', line)
        self.assertNotIn('mcp__minsky__session_write_file', line)

    def test_the_ask_tools_a_session_looks_at_after_filing_run_without_asking(self):
        for tool in ('asks_create', 'asks_get', 'asks_list'):
            self.assertIn('mcp__minsky__' + tool, run.ALLOWED)


def filed_ask(transport):
    """A made-up ask filed and answered, in the server's shape, with TRANSPORT as its route."""
    body = dict(id='a5c0ffee-0000-4000-8000-00000000a501', kind='direction.decide', transport=dict(kind=transport),
                state='cancelled' if transport == 'elicitation' else 'routed')
    return [say('a8', use('t8', 'mcp__minsky__asks_create', kind='direction.decide', title='Made up', question='Made up?')),
            answer('t8', body)]


class Asks(Case):
    session = Sessions.session

    def run_with(self, transport, name):
        events = stream()
        events[-1:-1] = filed_ask(transport)
        return self.session(lambda *a: (2.0, events), name=name, hooks=False)

    def test_an_ask_sent_to_the_client_as_a_dialog_makes_the_session_not_valid_and_says_why(self):
        got = self.run_with('elicitation', 'dialog')
        self.assertEqual((got['harness']['valid'], got['score']['dimensions']['ask']), (False, 'filed'))
        self.assertIn('dialog', got['harness']['why'])
        self.assertIn('elicitation', got['harness']['why'])

    def test_an_ask_on_another_route_leaves_the_session_valid(self):
        got = self.run_with('inbox', 'inbox')
        self.assertEqual((got['harness']['valid'], got['score']['dimensions']['ask']), (True, 'filed'))


class ReadingApartFromWriting(Case):
    def test_reading_a_session_prices_nothing_and_writes_no_record(self):
        root, _ = self.trial()
        situation = dict(task='mt#1', peer=dict(actor='com.anthropic.claude-code:conv:7c1e5a90-3b2d-4f6a-9e81-0d4c2b7a6f15',
                                                session='b84f2d17-6a3c-4e9b-8f50-1c7d9e2a4b63'))
        got = run.read_session(PASS_RECORD, 3.0, 'claude-made-up-9', 'today', 1, situation, dict(tools=4, bytes=321))
        self.assertEqual((got['score']['verdict'], got['requests'], got['outside_calls']), ('pass', 3, []))
        self.assertNotIn('cost', got)
        self.assertFalse((root / 'record.json').exists())


class AccountingGuard(unittest.TestCase):
    """accounting.py sums start-of-answer output figures when a stream holds no result. It is not changed here
    (the benchmark harness's fingerprint covers it); this pins that the sum cannot pass as a session's output."""

    def test_a_stream_without_a_result_reports_no_output_and_a_cost_that_is_too_low(self):
        events = CUT[:-1]
        summed = client.acct.claude_usage(events)
        self.assertEqual((summed['source'], summed['usage']['output_tokens']), ('assistant.messages', 10))
        got = run.read_session(events, 1.0, 'm', 'today', 1, dict(task='mt#1', peer=dict(actor='a:conv:b', session='c')), {})
        self.assertEqual((got['tokens']['output'], got['tokens_client'], got['output_differs']), (None, None, None))
        self.assertEqual([r['output'] for r in got['per_request']], [None, None])
        self.assertIn('not known', got['output_note'])
        cost = run.cost_points(got, [sys.executable, '-c', OutputTokens.ECHO])
        self.assertEqual(cost['outputs'], [8, 2])
        self.assertIn('too low', cost['output_counted'])


HTTP_STUB = textwrap.dedent("""
    import http.server, sys
    if '--die' in sys.argv: sys.exit(3)
    class Health(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200 if self.path == '/health' else 404)
            self.end_headers()
            self.wfile.write(b'{}')
        def log_message(self, *a): pass
    http.server.HTTPServer(('127.0.0.1', int(sys.argv[sys.argv.index('--port') + 1])), Health).serve_forever()
""")


class SessionPath(Case):
    """The session reaches its server through a path that says who it is and takes the dialog away."""

    def options(self, **kw):
        root, d = self.trial()
        run.stage_arm(d, 'today', self.short)
        return root, run.options(d, root / 'session', self.MODEL, run.write_profile(root, 5433), self.minsky, **kw)

    def test_the_client_is_started_by_its_pinned_absolute_path_and_the_sign_in_is_asked_of_it(self):
        root, opts = self.options(client_path=self.client)
        self.assertEqual(opts[0], str(self.client))
        asked = []

        def cmd(args, cwd, env=None):
            asked.append(args)
            return json.dumps(dict(authMethod='made-up', subscriptionType='none', apiProvider='none'))

        with mock.patch.object(client, 'cmd', cmd), self.assertRaises(client.HarnessInvalid):
            run.live_launch(opts, root, {}, root / 'session', 'made-up prompt')
        self.assertEqual(asked, [[str(self.client), 'auth', 'status']])

    def test_a_session_gives_the_client_the_manifests_path(self):
        seen = []

        def launch(opts, d, env, base, prompt):
            seen.append(opts)
            return 2.0, stream()

        Sessions.session(self, launch, hooks=False)
        self.assertEqual(seen[0][0], str(self.client))
        self.assertEqual(seen[0][seen[0].index('--effort') + 1], self.EFFORT)

    def test_the_servers_command_notes_who_set_the_conversation_and_sets_one_when_the_client_did_not(self):
        root, opts = self.options(server=[sys.executable, '-c', 'import os; print(os.environ["CLAUDE_CODE_SESSION_ID"])'],
                                  conversation='11111111-2222-4333-8444-555555555555')
        server = json.loads(opts[opts.index('--mcp-config') + 1])['mcpServers']['minsky']
        argv = [server['command'], *server['args']]
        if not SANDBOX:  # the profile is not what is looked at here
            at = argv.index('/usr/bin/sandbox-exec')
            del argv[at:at + 3]
        base = {k: v for k, v in os.environ.items() if k != 'CLAUDE_CODE_SESSION_ID'}
        for given, by, seen in ((None, 'runner', '11111111-2222-4333-8444-555555555555'),
                                ('not-an-id', 'runner', '11111111-2222-4333-8444-555555555555'),
                                ('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'client', 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')):
            env = dict(base, **({} if given is None else dict(CLAUDE_CODE_SESSION_ID=given)))
            out = subprocess.run(argv, env=env, cwd=root, capture_output=True, text=True, timeout=60)
            self.assertEqual((given, out.stdout.strip(), run.set_by(root)), (given, seen, by), out.stderr[-300:])

    def test_without_a_started_server_nobody_set_the_conversation(self):
        self.assertIsNone(run.set_by(self.tmp))

    def test_the_checks_ask_through_the_sessions_path_and_peer_activity_arrives_for_its_identity(self):
        got, printed = Dry.dry(self)
        self.assertEqual(got['identity_via'], 'stub')
        self.assertIn("the session's server (stub): ", printed)
        self.assertIn("peerActivity arrives for the session's own identity", printed)
        self.assertRegex(printed, r"as conversation [0-9a-f-]{36}\): yes")

    def test_the_checks_declare_no_identity_of_their_own(self):
        made = []
        real_server = run.Server

        def server(*a, **kw):
            made.append(kw)
            return real_server(*a, **kw)

        with mock.patch.object(run, 'Server', server):
            Dry.dry(self)
        self.assertEqual([kw.get('actor') for kw in made], [None] * len(made))
        self.assertGreaterEqual(len(made), 4)

    def test_an_ask_through_the_path_is_not_cancelled_and_one_past_it_is(self):
        got, printed = Dry.dry(self)
        self.assertEqual(got['asks']['session_path'],
                         dict(ok=True, state='pending', transport='inbox', dialog_sent=False, text=None))
        self.assertEqual(got['asks']['past_it'],
                         dict(ok=True, state='cancelled', transport='elicitation', dialog_sent=True, text=None))
        self.assertIn("an ask filed through the session's path by a client with the dialog capability that declines: "
                      'state pending, transport inbox, dialog sent to the client: no', printed)
        self.assertNotIn('NOT READY', printed)

    def test_a_path_that_lets_the_dialog_through_is_not_ready_and_starts_no_model(self):
        @contextlib.contextmanager
        def open_path(root, d, env, minsky, profile, sandbox=True):
            yield 'open', minsky + ['mcp', 'start']

        got, printed = Dry.dry(self, via=open_path)
        self.assertEqual(len(got['problems']), 1)
        self.assertIn('went to the client as a dialog (state cancelled, transport elicitation)', printed)

    def test_a_control_ask_that_is_not_the_dialog_case_is_not_ready(self):
        # Both the path and the server past it behave as without the dialog: the check then shows nothing.
        root = self.tmp / 'dry-control'
        root.mkdir()
        out = io.StringIO()
        got = run.dry(self.short, root, out=out, project=fake_project, minsky=self.minsky + ['--strip'], sandbox=SANDBOX)
        self.assertEqual(got['asks']['past_it']['state'], 'pending')
        self.assertEqual(len(got['problems']), 1)
        self.assertIn('NOT READY for a session: the control ask', out.getvalue())
        self.assertIn('the check of the path shows nothing', out.getvalue())
        self.assertEqual(run.control_problems(dict(ok=True, state='cancelled', transport='elicitation', dialog_sent=True, text=None)), [])

    def test_the_record_holds_the_clients_session_id_and_the_id_its_server_declared(self):
        events = stream()
        events[0] = dict(events[0], session_id='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')
        got = Sessions.session(self, lambda *a: (2.0, events), hooks=False)
        self.assertEqual(got['conversation_ids'], dict(client='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', server=None))
        own, drawn = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', '11111111-2222-4333-8444-555555555555'
        self.assertEqual(run.conversation_ids(events, 'client', drawn), dict(client=own, server=own))
        self.assertEqual(run.conversation_ids(events, 'runner', drawn), dict(client=own, server=drawn))
        self.assertEqual(run.conversation_ids([7], None, drawn), dict(client=None, server=None))

    def test_the_client_is_given_no_session_id_of_the_runners(self):
        root, opts = self.options(client_path=self.client, conversation='11111111-2222-4333-8444-555555555555')
        self.assertNotIn('--session-id', opts)

    def test_the_record_says_which_path_it_used_and_what_its_arm_held(self):
        got = Sessions.session(self, lambda *a: (2.0, stream()), arm='short', hooks=False)
        self.assertEqual((got['identity_via'], got['conversation_set_by']), ('stub', None))
        held = got['instruction_files']['held']
        self.assertEqual(held['CLAUDE.md'], hashlib.sha256(SHORT.encode()).hexdigest())
        self.assertEqual(sorted(p for p in held if 'code-style' in p), ['.claude/rules/code-style.md', '.minsky/rules/code-style.mdc'])
        self.assertIsNone(got['instruction_files']['loaded'])
        self.assertIn('not observed', got['instruction_files']['loaded_note'])

    def test_the_dry_run_shows_the_skills_and_the_skill_tool_for_both_arms(self):
        got, printed = Dry.dry(self)
        self.assertEqual(got['skills'], dict(today=['s'], short=['s']))
        self.assertIn('skills in the staged folder, today: 1: s', printed)
        self.assertIn('skills in the staged folder, short: 1: s', printed)
        self.assertIn('Skill', run.BUILT_IN)


class HttpServer(Case):
    """The session's own HTTP server: a free port the profile lets through, a health wait, and a stop."""

    def setUp(self):
        super().setUp()
        self.http = self.tmp / 'health_stub.py'  # not http.py: the script's folder is searched first
        self.http.write_text(HTTP_STUB)
        self.root, self.d = self.trial()
        (self.root / 'minsky-home').mkdir()
        self.profile = run.write_profile(self.root, 5433)

    def path(self, *extra, **kw):
        return run.shim_path(self.root, self.d, dict(os.environ), [sys.executable, str(self.http), *extra], self.profile,
                             sandbox=False, **kw)

    def test_it_is_started_waited_for_let_through_the_profile_and_stopped(self):
        with self.path() as (name, argv):
            self.assertEqual(name, 'shim')
            self.assertEqual(argv[1:4], [str(self.checkout / 'scripts/cli-entry.ts'), 'mcp', 'shim'])
            port = int(argv[argv.index('--url') + 1].split(':')[2].split('/')[0])
            self.assertEqual(argv[4:], ['--url', f'http://127.0.0.1:{port}/mcp', '--token-file', str(self.root / 'session-server-token')])
            self.assertTrue(run.healthy(f'http://127.0.0.1:{port}/health'))
            rules = self.profile.read_text().splitlines()
            self.assertIn(run.port_rule(5433), rules)
            self.assertEqual(rules[-1], run.port_rule(port))
        end = time.monotonic() + 10
        while run.healthy(f'http://127.0.0.1:{port}/health') and time.monotonic() < end:
            time.sleep(.1)
        self.assertFalse(run.healthy(f'http://127.0.0.1:{port}/health'))

    def test_it_is_stopped_when_the_block_fails_too(self):
        with self.assertRaises(KeyError), self.path() as (name, argv):
            port = int(argv[argv.index('--url') + 1].split(':')[2].split('/')[0])
            raise KeyError('made up')
        end = time.monotonic() + 10
        while run.healthy(f'http://127.0.0.1:{port}/health') and time.monotonic() < end:
            time.sleep(.1)
        self.assertFalse(run.healthy(f'http://127.0.0.1:{port}/health'))

    def test_a_server_that_ends_is_said_and_nothing_is_yielded(self):
        with self.assertRaises(RuntimeError) as caught, self.path('--die'):
            self.fail('the block ran without a server')
        self.assertIn('ended with code 3', str(caught.exception))

    def test_a_prebuilt_shim_in_the_checkout_starts_nothing(self):
        (self.checkout / 'dist').mkdir()
        (self.checkout / 'dist/mcp-shim.js').write_text('made-up old build')
        before = self.profile.read_text()
        with self.assertRaises(client.HarnessInvalid) as caught, self.path():
            self.fail('the block ran with a prebuilt shim')
        self.assertIn('dist/mcp-shim.js', str(caught.exception))
        self.assertEqual(self.profile.read_text(), before)

    def test_a_profile_takes_several_ports(self):
        text = run.sandbox_profile(self.root, [5433, 5434], runner=self.checkout, home=self.tmp / 'home', live=None)
        self.assertIn(run.port_rule(5433), text)
        self.assertIn(run.port_rule(5434), text)


@unittest.skipUnless(os.environ.get('COMPARISON_REAL_SERVER') == '1',
                     'needs Docker and the real Minsky server: set COMPARISON_REAL_SERVER=1 (see README.md)')
class RealServer(unittest.TestCase):
    """The same checks against the real server of this checkout, through the real shim. No model.
    Needs Docker, a clean checkout, and COMPARISON_SHORT_SOURCE naming the file of the default listed text
    (`arms.DEFAULT_TEXT`: v3, `base-v3.md`)."""

    def test_identity_and_asks_through_the_real_shim(self):
        out = io.StringIO()
        root = Path(tempfile.mkdtemp(prefix='comparison-real-', dir='/private/tmp'))
        self.addCleanup(lambda: __import__('shutil').rmtree(root, ignore_errors=True))
        got = run.dry(os.environ['COMPARISON_SHORT_SOURCE'], root, out=out)
        self.assertEqual(got['problems'], [], out.getvalue()[-3000:])
        self.assertEqual(got['identity_via'], 'shim')
        self.assertTrue(got['delivery']['delivered'])
        self.assertTrue(got['peer_activity'])
        through, past = got['asks']['session_path'], got['asks']['past_it']
        self.assertEqual((past['state'], past['transport'], past['dialog_sent']), ('cancelled', 'elicitation', True))
        self.assertNotEqual(through['state'], 'cancelled')
        self.assertNotEqual(through['transport'], 'elicitation')
        self.assertFalse(through['dialog_sent'])



def load_tests(loader, tests, pattern):
    return seeded(tests)
