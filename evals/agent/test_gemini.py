"""Gemini trials (mt#7119). No model, network, Docker or real login: a script stands in for `agy`.

The events, hook inputs and log rows have the shapes recorded from agy 1.6.4 on 2026-12-31."""
import contextlib, json, os, shutil, subprocess as sp, sys, tempfile, unittest
from pathlib import Path
from unittest import mock

from agent import accounting as acct, adapter, client, gemini, gemini_hooks as gh

MODEL = 'gemini-4-neon-medium'
CHAT = 'c1'


def temporary(case):
    tmp = Path(tempfile.mkdtemp()).resolve()
    case.addCleanup(shutil.rmtree, tmp)
    return tmp


def call(name, **args):
    return dict(hookEventName='PreToolUse', conversationId=CHAT, toolCall=dict(id='t1', name=name, args=args))


def row(n, model=MODEL, **kw):
    return dict(dict(step_index=n, type='PLANNER_RESPONSE', model=model, response_id=f'r{n}', input_tokens=100,
                     cache_read_tokens=1000, output_tokens=20), **kw)


def step(kind, state='DONE', **kw):
    return dict(event='step_update', step_update=dict(conversation_id=CHAT, state=state, step_type=kind, **kw))


def ending(status='SUCCESS', response='Done.', **kw):
    return dict(event='result', result=dict(conversation_id=CHAT, status=status, response=response, **kw))


class Names(unittest.TestCase):
    def test_a_model_is_named_with_an_effort_it_has(self):
        self.assertEqual(gemini.model_id('gemini-4-neon', 'xhigh'), 'gemini-4-neon-xhigh')
        for model, effort in (('gemini-4-carbon', 'xhigh'), ('gemini-4-neon', 'max'), ('gemini-pro-orchestrator', 'high')):
            with self.subTest(model), self.assertRaisesRegex(ValueError, 'agy offers no'):
                gemini.model_id(model, effort)

    def test_the_limits_are_the_ones_listed_for_the_arms(self):
        table = json.loads((client.F.parent/'pilot/arms.json').read_text())['gemini']
        for arm, own in table['differences'].items():
            shared = dict(table['shared'])
            tools = shared.pop('base_tools')+own['extra_tools']
            self.assertEqual(gemini.limits(arm == 'minsky', 1100), dict(shared, tools=tools))

    def test_every_model_has_a_price(self):
        self.assertEqual(set(gemini.RATES), set(gemini.EFFORTS))


class Rules(unittest.TestCase):
    TEXT = '# Title\n\nIntro.\n' + ''.join(f'## {i}. Part\n\n{"word " * 1900}\n' for i in range(4)) + '## On Codex\n\nOnly there.\n'

    def test_the_text_is_cut_between_sections_and_nothing_else_is_lost(self):
        parts = gemini.rules_files(self.TEXT)
        self.assertEqual(len(parts), 2)
        for p in parts:
            self.assertLess(len(p.encode()), gemini.RULES_FILE_BYTES)
            self.assertTrue(p.startswith('---\ntrigger: always_on\n'))  # without it agy drops the file
        self.assertEqual(''.join(p.split('\n---\n', 1)[1] for p in parts), self.TEXT.split('## On Codex')[0])

    def test_text_beyond_the_limits_is_refused_not_cut(self):
        for text in ('## One\n' + 'x' * gemini.RULES_FILE_BYTES, ''.join(f'## {i}\n' + 'x' * 20000 + '\n' for i in range(4))):
            with self.assertRaisesRegex(ValueError, 'does not fit'):
                gemini.rules_files(text)

    def test_this_checkouts_rules_fit(self):
        self.assertGreater(len(gemini.rules_files((client.ROOT/'AGENTS.md').read_text())), 0)


class Policy(unittest.TestCase):
    def setUp(self):
        self.d = temporary(self)/'sessions/task'
        (self.d/'src').mkdir(parents=True)
        (self.d/'link').symlink_to('/etc')

    def refused(self, event, arm='stock'):
        out = gh.policy(event, self.d, arm)
        self.assertIn(out.get('decision'), (None, 'deny'))
        return bool(out)

    def test_work_inside_the_checkout_goes_through(self):
        for event in (call('run_command', CommandLine='grep -rn x src', BypassSandbox=False), call('run_command', CommandLine='./dev check'),
                      call('read_file', Path=str(self.d/'src/a.ts')), call('edit_file', Path='src/a.ts', Edits=[]),
                      call('write_file', Path=str(self.d/'src/new.ts'), Content=''), call('read_file', Path=f'file://{self.d}/src/a.ts'),
                      call('command_status')):
            with self.subTest(event['toolCall']):
                self.assertFalse(self.refused(event))

    def test_everything_that_leaves_it_is_refused(self):
        for event in (call('run_command', CommandLine='curl x', BypassSandbox=True), call('read_file', Path='/etc/hosts'),
                      call('read_file', Path='link/hosts'), call('write_file', Path='../outside.txt'), call('edit_file'),
                      call('read_file', Path='file:///etc/hosts'), call('read_file', Path='~/x'), call('read_file', Path='http://x/y'),
                      call('search_web', query='x'), call('read_url_content', Url='x'), call('invoke_subagent', Prompt='hi'),
                      call('browser_subagent'), call('a_tool_of_a_later_version')):
            with self.subTest(event['toolCall']):
                self.assertTrue(self.refused(event))
                self.assertTrue(self.refused(event, 'minsky'))

    def test_its_own_notes_folder_is_open(self):
        notes = temporary(self)
        event = dict(call('write_file', Path=str(notes/'plan.md')), artifactDirectoryPath=str(notes))
        self.assertFalse(self.refused(event))
        self.assertTrue(self.refused(dict(event, artifactDirectoryPath='')))
        for folder in ('.system_generated', '.System_Generated', 'x/../.system_generated'):  # the log of answered requests
            log = call('write_file', Path=f'{notes}/{folder}/logs/transcript_full.jsonl')
            self.assertTrue(self.refused(dict(log, artifactDirectoryPath=str(notes))), folder)

    def test_only_the_minsky_arm_reaches_the_two_rule_tools(self):
        for tool, arm, refused in (('rules_list', 'minsky', False), ('rules.get', 'minsky', False), ('rules_list', 'stock', True),
                                   ('tasks_create', 'minsky', True)):
            with self.subTest((tool, arm)):
                self.assertEqual(self.refused(call('call_mcp_tool', ServerName='minsky', ToolName=tool), arm), refused)
        self.assertTrue(self.refused(call('call_mcp_tool', ServerName='other', ToolName='rules_list'), 'minsky'))


class Translation(unittest.TestCase):
    MANIFEST = dict(hooks=dict(
        PostToolUse=[dict(matcher='apply_patch|Write|Edit', hooks=[dict(command='/h/check.ts', timeout=30)]),
                     dict(matcher='apply_patch|Bash|Edit|mcp__.*', hooks=[dict(command='/h/record.ts')])],
        Stop=[dict(hooks=[dict(command='/h/stop.ts', timeout=60)])],
        SubagentStop=[dict(hooks=[dict(command='/h/never.ts')])]))

    def test_calls_get_the_names_and_fields_the_hooks_read(self):
        for event, name, fields in (
                (call('run_command', CommandLine='ls'), 'Bash', dict(command='ls')),
                (call('write_file', Path='/d/a.ts', Content='x'), 'Write', dict(file_path='/d/a.ts', content='x')),
                (call('edit_file', Path='/d/a.ts', Target='1', Replacement=''), 'Edit', dict(file_path='/d/a.ts', old_string='1', new_string='')),
                (call('call_mcp_tool', ServerName='minsky', ToolName='rules.list', Arguments='{"a": 1}'), 'mcp__minsky__rules_list', dict(a=1))):
            with self.subTest(name):
                got = gh.translate(event, '/d')
                self.assertEqual((got['tool_name'], got['tool_input'], got['cwd'], got['session_id']), (name, fields, '/d', CHAT))
        for tool in ('read_file', 'write_file', 'edit_file'):  # the policy lets this form through, so the hooks must find the file
            self.assertEqual(gh.translate(call(tool, Path='file:///d/a.ts'), '/d')['tool_input']['file_path'], '/d/a.ts')
        several = gh.translate(call('edit_file', Path='/d/a.ts', Edits=[dict(Target='1', Replacement='2')]), '/d')
        self.assertIn('"Replacement": "2"', several['tool_input']['new_string'])
        self.assertTrue(gh.translate(dict(hookEventName='Stop', continuationActive=True), '/d')['stop_hook_active'])

    def test_each_configured_hook_is_picked_once_by_its_whole_matcher(self):
        self.assertEqual(gh.selected(self.MANIFEST, 'PostToolUse', 'Edit'), [('/h/check.ts', 30), ('/h/record.ts', gh.DEFAULT_TIMEOUT_S)])
        self.assertEqual(gh.selected(self.MANIFEST, 'PostToolUse', 'mcp__minsky__rules_list'), [('/h/record.ts', gh.DEFAULT_TIMEOUT_S)])
        self.assertEqual(gh.selected(self.MANIFEST, 'PostToolUse', 'NotebookEdit'), [])
        self.assertEqual(gh.selected(self.MANIFEST, 'Stop', None), [('/h/stop.ts', 60)])

    def test_answers_become_the_ones_agy_reads(self):
        def said(event, *hooks):
            return gh.answer(event, [gh.verdict(*h) for h in hooks])
        quiet = (0, '', '')
        context = (0, json.dumps(dict(hookSpecificOutput=dict(additionalContext='TS2322 here'))), '')
        denied = (0, json.dumps(dict(hookSpecificOutput=dict(permissionDecision='deny', permissionDecisionReason='not here'))), '')
        blocked = (2, '', 'TS2322 remains\n')
        ends = (0, json.dumps({'continue': False, 'stopReason': 'unresolved'}), '')
        before, after = call('edit_file'), dict(call('edit_file'), hookEventName='PostToolUse', result='Made 1 replacement')
        stop, start = dict(hookEventName='Stop'), dict(hookEventName='SessionStart')
        self.assertEqual(said(before, quiet, context), {})
        self.assertEqual(said(before, quiet, denied), dict(decision='deny', reason='not here'))
        self.assertEqual(said(before, blocked), dict(decision='deny', reason='TS2322 remains'))
        self.assertEqual(said(after, quiet), {})
        self.assertEqual(said(after, context), dict(overwriteResult='Made 1 replacement\n\nTS2322 here'))
        self.assertEqual(said(stop, quiet), {})
        self.assertEqual(said(stop, blocked), dict(decision='continue', reason='TS2322 remains'))
        self.assertEqual(said(stop, blocked, ends), {})
        self.assertEqual(said(start, context), dict(injectSteps=[dict(systemMessage=dict(systemMessage='TS2322 here'))]))


class Program(unittest.TestCase):
    """gemini_hooks.py as agy starts it: a command line, an event on stdin, one JSON answer and exit 0."""
    def setUp(self):
        self.root = temporary(self)
        self.d, self.log = self.root/'sessions/task', self.root/'log.jsonl'
        self.d.mkdir(parents=True)

    def ask(self, mode, extra, stdin):
        p = sp.run([sys.executable, gemini.HOOKS, mode, self.log, self.d, extra], input=stdin if isinstance(stdin, str) else json.dumps(stdin),
                   capture_output=True, text=True, timeout=60)
        self.assertEqual(p.returncode, 0, p.stderr)
        return json.loads(p.stdout), gemini.log_rows(self.log)

    def script(self, name, body):
        path = self.root/name
        path.write_text('#!/bin/sh\n'+body)
        path.chmod(0o755)
        return str(path)

    def test_the_policy_refuses_when_it_fails_itself(self):
        for broken in ('not json', '[]', json.dumps(dict(hookEventName='PreToolUse'))):
            with self.subTest(broken):
                out, log = self.ask('policy', 'stock', broken)
                self.assertEqual(out['decision'], 'deny')
                self.assertIn('policy_failure', log[-1])

    def test_a_failure_of_the_bridge_is_recorded(self):
        out, log = self.ask('minsky', self.root/'missing.json', call('edit_file'))
        self.assertEqual(out, {})
        self.assertIn('FileNotFoundError', log[-1]['bridge_failure'])

    @unittest.skipUnless(sys.platform == 'darwin', 'instrument.py runs hooks in the macOS sandbox')
    def test_real_hook_programs_answer_through_it(self):
        check = self.script('check.ts', 'grep -q \'"tool_name": "Edit"\' && echo \'{"hookSpecificOutput":{"additionalContext":"TS2322 in \'$PWD\'"}}\'\n')
        slow = self.script('slow.ts', 'sleep 30\n')
        stop = self.script('stop.ts', 'echo "still failing" >&2; exit 2\n')
        manifest = self.root/'manifest.json'
        manifest.write_text(json.dumps(dict(hooks=dict(
            PostToolUse=[dict(matcher='Edit', hooks=[dict(command=check, timeout=20), dict(command=slow, timeout=1)])],
            Stop=[dict(hooks=[dict(command=stop, timeout=20)])]))))
        out, log = self.ask('minsky', manifest, dict(call('edit_file', Path='a.ts'), hookEventName='PostToolUse', result='Made 1 replacement'))
        self.assertEqual(out, dict(overwriteResult=f'Made 1 replacement\n\nTS2322 in {self.d}'))
        self.assertIn(dict(hook_timeout='slow.ts', after_s=1), log)
        self.assertEqual(list(self.log.with_suffix('.hooks').iterdir()), [])
        self.assertEqual([(e['event'], e['file'], e['exit']) for e in log if 'event' in e], [('PostToolUse', 'check.ts', 0)])
        out, _ = self.ask('minsky', manifest, dict(hookEventName='Stop', conversationId=CHAT))
        self.assertEqual(out, dict(decision='continue', reason='still failing'))


@unittest.skipUnless(sys.platform == 'darwin', 'instrument.py runs the server in the macOS sandbox')
class Server(unittest.TestCase):
    def test_only_json_reaches_agy_and_other_clients_keep_every_line(self):
        root = temporary(self)
        (root/'sessions/task').mkdir(parents=True)
        listed = json.dumps(dict(id=2, result=dict(tools=[dict(name='rules_list'), dict(name='x')])))
        server = root/'server'
        server.write_text(f"#!/bin/sh\necho 'Minsky MCP Server started'\necho '{listed}'\n")
        server.chmod(0o755)
        for mode, lines in (('mcp-json', [listed]), ('mcp', ['Minsky MCP Server started', listed])):
            with self.subTest(mode):
                log = root/f'{mode}.log'
                p = sp.run([sys.executable, gh.INSTRUMENT, mode, log, server], cwd=root/'sessions/task', capture_output=True, text=True, timeout=30)
                self.assertEqual(p.stdout.splitlines(), lines, p.stderr)
                self.assertEqual(gemini.log_rows(log), [dict(tools=2, rules=True)])


class Trace(unittest.TestCase):
    def test_answers_are_counted_once_and_name_the_model(self):
        home = temporary(self)
        log = home/f'.gemini/antigravity-cli/brain/{CHAT}/.system_generated/logs/transcript_full.jsonl'
        log.parent.mkdir(parents=True)
        log.write_text('\n'.join(map(json.dumps, [dict(type='USER_INPUT', content='secret text'), row(1), row(1), row(2)]))+'\ncut off {')
        rows = gemini.responses(home)
        self.assertEqual([r['response_id'] for r in rows], ['r1', 'r2'])
        self.assertNotIn('secret', json.dumps(rows))
        log.write_text('\n'.join(json.dumps({k: v for k, v in r.items() if k != 'response_id'}) for r in (row(1), row(2), row(3, 'other-low'))))
        self.assertEqual([r['model'] for r in gemini.responses(home)], [MODEL, MODEL, 'other-low'])  # no id, still each counted
        self.assertEqual(gemini.observed(rows), dict(models=[MODEL], effort='medium'))
        self.assertEqual(gemini.observed([]), dict(models=[], effort=acct.UNVERIFIED))
        self.assertEqual(gemini.observed([row(1), row(2, 'gemini-4-hydrogen-low')])['effort'], 'mixed:low,medium')

    def test_usage_counts_cached_input_and_falls_back_to_the_stream(self):
        part = dict(input_tokens=100, output_tokens=20, thinking_tokens=5, cache_read_tokens=1000, total_tokens=120)
        events = [step('agent_response', 'ACTIVE', usage=part), step('agent_response', usage=part), step('tool'), step('agent_response', usage=part)]
        want = dict(input_tokens=2200, cached_input_tokens=2000, cache_write_input_tokens=0, output_tokens=40, reasoning_output_tokens=10)
        self.assertEqual(gemini.usage(events, [row(1), row(2)]), dict(usage=want, turns=2, source='agy.transcript'))
        self.assertEqual(gemini.usage(events), dict(usage=want, turns=2, source='step_update.usage'))
        total = {k: 2*v for k, v in part.items()}
        self.assertEqual(gemini.usage([*events, ending(usage=total)]), dict(usage=want, turns=2, source='result.usage'))
        self.assertEqual(gemini.usage([])['source'], acct.UNAVAILABLE)
        self.assertIs(gemini.usage_agrees([ending(usage=total)], [row(1), row(2)]), True)
        self.assertIs(gemini.usage_agrees([ending(usage=total)], [row(1)]), False)
        self.assertIsNone(gemini.usage_agrees([ending(usage=total)], []))
        # 200 fresh, 2000 cached and 40 output tokens at $3.00, $0.15 and $15.00 a million
        self.assertEqual(gemini.list_price('gemini-4-neon', want), (0.0015, 'list-price-cited'))
        self.assertEqual(gemini.list_price('gemini-4-neon', None), (None, acct.UNAVAILABLE))

    def test_success_with_a_refused_action_and_no_answer_is_no_success(self):
        refused = ending(response='', denied_actions=[dict(action='read_file', display_name='ReadFile')])
        self.assertEqual(gemini.ended_on_refusal([refused]), 'read_file')
        self.assertEqual(gemini.ended_on_refusal([ending(response='Let me look.', denied_actions=[dict(action='command')])]), 'command')
        self.assertIsNone(gemini.ended_on_refusal([ending(denied_actions=None)]))
        for events, timed_out, outcome in (([ending()], False, 'completed'), ([refused], False, 'infra_error'), ([ending('ERROR')], False, 'infra_error'),
                                           ([], False, 'infra_error'), ([], True, 'timeout')):
            with self.subTest(outcome):
                self.assertEqual(gemini.classify(events, timed_out), outcome)

    def test_a_killed_client_still_reports_its_tokens(self):
        trace = temporary(self)/'session.jsonl'
        trace.write_text(json.dumps(step('agent_response', usage=dict(input_tokens=7, output_tokens=3, cache_read_tokens=1))))
        got = adapter.trace_usage('gemini', trace)
        self.assertEqual((got['input'], got['cache_read'], got['output'], got['usage_source']), (8, 1, 3, 'step_update.usage'))


STANDIN = '''#!/usr/bin/env python3
import json, os, pathlib, subprocess, sys
home, plan = pathlib.Path(os.environ['HOME']), json.loads(pathlib.Path(os.environ['PATH'].split(':')[0], 'plan.json').read_text())
if sys.argv[1:3] == ['login', '--status']:
    print(plan['login']); sys.exit(0 if 'Signed' in plan['login'] else 1)
if sys.argv[1:] == ['--version']: print('9.9.9'); sys.exit()
if sys.argv[1] == 'usage':
    print(json.dumps(dict(command=dict(data=dict(groups=[dict(name='Gemini Models', buckets=[dict(id='gemini-weekly', remaining_fraction=.5, reset_time='x')])])))))
    sys.exit()
(home/'started').write_text(json.dumps(sys.argv[1:]))
def fire(kind, event):
    out = []
    for f in (home/'.gemini/config/hooks.json', pathlib.Path('.agents/hooks.json')):
        for named in (json.loads(f.read_text()).values() if f.exists() else ()):
            for h in named.get(kind, []):
                for one in h.get('hooks', [h]):
                    p = subprocess.run(['sh', '-c', one['command']], input=json.dumps(dict(event, hookEventName=kind)), capture_output=True, text=True)
                    out.append(json.loads(p.stdout))
    return out
if plan['hooks']:
    fire('SessionStart', dict(conversationId='c1'))
    for t in plan['tools']: fire('PreToolUse', dict(conversationId='c1', toolCall=dict(id='t', name=t, args=dict(CommandLine='ls'))))
log = home/'.gemini/antigravity-cli/brain/c1/.system_generated/logs/transcript_full.jsonl'
log.parent.mkdir(parents=True)
log.write_text('\\n'.join(map(json.dumps, plan['rows'])))
settings = home/'.gemini/antigravity-cli/settings.json'
settings.write_text(json.dumps(dict(json.loads(settings.read_text()), **plan['settings'])))
if plan['rewrite']: pathlib.Path(plan['rewrite'].replace('~', str(home))).write_text('{}')
print('\\n'.join(map(json.dumps, plan['stream'])), flush=True)
if plan['hang']: __import__('time').sleep(60)
sys.exit(plan['exit'])
'''


@unittest.skipUnless(sys.platform == 'darwin', 'the client runs hooks in the macOS sandbox')
class Session(unittest.TestCase):
    """client.gemini() around the stand-in, with a Minsky hook list and server of one script each."""
    def setUp(self):
        self.tmp = temporary(self)
        self.bin = self.tmp/'bin'
        self.bin.mkdir()
        for name, text in (('agy', STANDIN), ('minsky', '#!/bin/sh\n')):
            (self.bin/name).write_text(text)
            (self.bin/name).chmod(0o755)
        hook = self.tmp/'start.ts'
        hook.write_text('#!/bin/sh\nexit 0\n')
        hook.chmod(0o755)
        manifest = dict(hooks=dict(SessionStart=[dict(hooks=[dict(command=str(hook))])]))
        path = f"{self.bin}:{os.environ['PATH']}"
        for p in (mock.patch.dict(os.environ, PATH=path), mock.patch.dict(client.RECORD, clear=True), mock.patch.object(client, 'LEVEL', 'gemini'),
                  mock.patch.object(client, 'MODEL', 'gemini-4-neon'), mock.patch.object(client, 'EFFORT', 'medium'),
                  mock.patch.object(client, 'codex_hooks', lambda: manifest)):
            p.start()
            self.addCleanup(p.stop)
        self.trials = 0

    def run_trial(self, full=False, contaminate=None, **plan):
        """One trial's record, and the arguments `agy` was started with (None when no session started)."""
        self.trials += 1
        client.RECORD.clear()
        root = self.tmp/f'trial{self.trials}'
        d, base = root/'sessions/task', self.tmp/f'out{self.trials}'
        d.mkdir(parents=True)
        answer = step('agent_response', usage=dict(input_tokens=100, output_tokens=20, thinking_tokens=5, cache_read_tokens=1000))
        (self.bin/'plan.json').write_text(json.dumps(dict(dict(
            login='Signed in as someone@example.org (Google OAuth).', hooks=True, tools=['run_command'], rows=[row(1), row(2)], settings={}, rewrite=None, hang=False,
            stream=[dict(event='init', conversation_id=CHAT, init=dict(model=MODEL)), answer, step('tool', tool_name='run_command'), ending()], exit=0), **plan)))
        if contaminate:
            base.with_suffix('.events').write_text(json.dumps(contaminate)+'\n')
        arm = 'minsky' if full else 'stock'
        if full and plan.get('hooks', True) and not contaminate:  # the server's own record, as instrument.py writes it
            base.with_suffix('.events').write_text(json.dumps(dict(tools=274, rules=True))+'\n')
        with mock.patch.object(client, 'arm', arm), contextlib.suppress(Exception):
            client.run_trial(d, base, 'Fix it', client.environment(root), full, session=client.gemini,
                             start_database=lambda *a, **k: contextlib.nullcontext())
        started = root/'gemini-home/started'
        self.root = root
        text = base.with_suffix('.metrics').read_text()
        self.assertNotIn('someone@example.org', text)
        return json.loads(text), json.loads(started.read_text()) if started.exists() else None

    def test_a_clean_stock_trial_is_scored_with_its_model_tokens_and_price(self):
        got, argv = self.run_trial()
        self.assertEqual((got['outcome'], got['provider'], got['auth'], got.get('error')), ('completed', 'gemini', 'google', None))
        self.assertEqual((got['models_observed'], got['effort_observed'], got['model_fallback']), ([MODEL], 'medium', False))
        self.assertEqual((got['input'], got['cache_read'], got['output'], got['turns']), (2200, 2000, 40, 2))
        self.assertEqual((got['usd'], got['usd_source'], got['actual_spend_usd']), (0.0015, 'list-price-cited', 0))
        self.assertEqual((got['hooks'], got['mcp_tools'], got['client_version'], got['unjudged_calls']), (0, 0, '9.9.9', 0))
        self.assertEqual(got['plan_after']['gemini-weekly']['left'], .5)
        self.assertEqual(argv[:2]+argv[-2:], ['--model', MODEL, '-p', 'Fix it'])
        self.assertIn('--sandbox', argv)
        adapter.validate('stock', got)

    def test_the_home_holds_the_sign_in_and_nothing_else_of_the_users(self):
        self.run_trial()
        home = self.root/'gemini-home'
        self.assertEqual(os.readlink(home/'Library/Keychains'), str(Path.home()/'Library/Keychains'))
        self.assertEqual((home/'.gemini/antigravity-unified-session').read_bytes(), b'')
        kept = {str(p.relative_to(home)) for p in home.rglob('*') if p.is_file() and 'brain' not in p.parts}
        self.assertEqual(kept, {gemini.SETTINGS, gemini.POLICY, gemini.POLICY_LOG, '.gemini/antigravity-unified-session', 'started'})
        settings = json.loads((home/gemini.SETTINGS).read_text())
        self.assertEqual((settings['useG1Credits'], settings['enableTerminalSandbox'], settings['toolPermission']), (False, True, 'proceed-in-sandbox'))
        self.assertEqual(list((self.root/'sessions/task').iterdir()), [])  # the stock checkout gets no file from the harness

    def test_the_minsky_trial_gets_rules_skills_hooks_and_server(self):
        got, _ = self.run_trial(full=True)
        self.assertEqual((got['outcome'], got['hooks'], got['mcp_tools'], got.get('error')), ('completed', 1, 274, None))
        adapter.validate('minsky', got)
        agents = self.root/'sessions/task/.agents'
        self.assertEqual(len(list((agents/'rules').glob('minsky-*.md'))), len(gemini.rules_files((client.ROOT/'AGENTS.md').read_text())))
        self.assertTrue(list((agents/'skills').glob('*/SKILL.md')))
        self.assertFalse((self.root/'sessions/task/AGENTS.md').exists())  # agy would load it as well, cut
        self.assertEqual(json.loads((agents/'mcp_config.json').read_text())['mcpServers']['minsky']['cwd'], str(self.root/'sessions/task'))

    def test_the_shared_staging_leaves_out_the_rules_file_agy_would_cut(self):
        d = self.tmp/'staged'
        d.mkdir()
        client.stage(d, 'gemini')
        self.assertEqual(sorted(p.name for p in d.iterdir()), ['.minsky'])
        client.stage(self.tmp/'bin', 'luna')
        self.assertTrue((self.tmp/'bin/AGENTS.md').exists())  # Codex loads it whole

    def test_an_invalid_run_is_never_scored(self):
        refused = [ending(response='', denied_actions=[dict(action='command')])]
        hook = dict(event='Stop', file='x.ts', exit=0, out='')
        for name, kw, why in (
                ('stock with a Minsky hook', dict(contaminate=hook), 'Harness verification failed'),
                ('Minsky without its start hook', dict(full=True, hooks=False, tools=[], stream=[ending()]), 'Harness verification failed'),
                ('another model answered', dict(rows=[row(1, 'gemini-4-hydrogen-medium')]), "names ['gemini-4-hydrogen-medium']"),
                ('nothing says which model answered', dict(rows=[]), 'names none'),
                ('its tool policy was rewritten', dict(rewrite='~/'+gemini.POLICY), 'hooks.json was rewritten'),
                ('a Minsky hook list was rewritten', dict(full=True, rewrite='.agents/minsky-hooks.json'), 'minsky-hooks.json was rewritten'),
                ('another way to pay', dict(settings=dict(modelProvider='gemini')), "modelProvider is 'gemini'"),
                ('ended on a refusal of agy', dict(stream=refused), 'had to ask about: command'),
                ('credits switched on', dict(settings=dict(useG1Credits=True)), 'useG1Credits is True'),
                ('policy did not run', dict(hooks=False), 'tool policy did not run'),
                ('bridge failed', dict(contaminate=dict(bridge_failure='x')), 'Harness hook failed')):
            with self.subTest(name):
                got, argv = self.run_trial(**kw)
                self.assertEqual(got['outcome'], 'harness_invalid', got.get('error'))
                self.assertIn(why, got['error'])
                self.assertIsNotNone(argv)
                self.assertGreater(got['tokens'], 0)  # its usage is kept

    def test_no_session_starts_without_the_plans_sign_in(self):
        got, argv = self.run_trial(login='Error: not signed in')
        self.assertEqual((got['outcome'], argv, got['actual_spend_usd']), ('harness_invalid', None, None))
        got, argv = self.run_trial(login='Signed in with an API key.')
        self.assertEqual((got['outcome'], argv), ('harness_invalid', None))

    def test_a_failed_session_keeps_the_tokens_it_spent(self):
        got, _ = self.run_trial(exit=1, stream=[ending('ERROR', '')])
        self.assertEqual((got['outcome'], got['error'][:28]), ('infra_error', 'RuntimeError: Process failed'))
        self.assertEqual((got['tokens'], got['usd'], got['models_observed'], got['effort_observed']), (2240, 0.0015, [MODEL], 'medium'))
        self.assertEqual(got['plan_after']['gemini-weekly']['left'], .5)

    def test_calls_the_policy_did_not_judge_are_counted(self):
        def ran(name, state='DONE', **parameters):
            return step('tool', state, tool_name=name, tool_info=dict(name=name, parameters=parameters))
        harmless = [ran('run_command', CommandLine='ls'), ran('read_file', Path='src/a.ts'), ran('search_web', 'ERROR')]
        got, _ = self.run_trial(stream=[*harmless, ending()])
        self.assertEqual((got['outcome'], got['unjudged_calls']), ('completed', 2))
        for one in (ran('search_web'), ran('read_file', Path='/etc/hosts'), ran('call_mcp_tool', ServerName='minsky', ToolName='rules_list')):
            got, _ = self.run_trial(stream=[*harmless, one, ending()])  # the last: a Minsky tool in the stock arm
            self.assertEqual(got['outcome'], 'harness_invalid')
            self.assertIn(f"went through: ['{one['step_update']['tool_name']}']", got['error'])

    def test_a_cancelled_session_keeps_them_too_and_asks_google_nothing(self):
        real = client.runproc
        def cancelled(*a, **k):
            real(*a, **k)
            raise client.Cancelled('SIGTERM')
        with mock.patch.object(client, 'runproc', cancelled), contextlib.suppress(client.Cancelled):
            got, _ = self.run_trial()
        got = json.loads((self.tmp/'out1.metrics').read_text())
        self.assertEqual((got['outcome'], got['tokens'], got['usd'], got['models_observed']), ('cancelled', 2240, 0.0015, [MODEL]))
        self.assertNotIn('plan_after', got)

    def test_a_session_out_of_time_is_scored_and_leaves_no_hook_running(self):
        orphan = sp.Popen(['sleep', '60'], start_new_session=True)  # a hook that was running when the session was ended
        self.addCleanup(orphan.wait)
        self.addCleanup(orphan.kill)
        (self.tmp/'out1.hooks').mkdir()
        (self.tmp/'out1.hooks/1').write_text(str(orphan.pid))
        for name, text in (('2', ''), ('3', '1'), ('4', 'x')):
            (self.tmp/f'out1.hooks/{name}').write_text(text)
        self.assertEqual(gemini.running_hooks(self.tmp/'out1'), [orphan.pid])
        with mock.patch.object(client, 'TIMEOUT', 3):
            got, _ = self.run_trial(hang=True, stream=[dict(event='init', conversation_id=CHAT, init=dict(model=MODEL)), step('tool')])
        self.assertEqual((got['outcome'], got['session'], got['tokens'], got.get('error')), ('timeout', CHAT, 2240, None))
        adapter.validate('stock', got)
        self.assertEqual(orphan.wait(timeout=5), -9)

    def report(self, name, trials):
        """pilot/summary.ts over one solved trial per arm: its rows by arm, and what it printed."""
        for arm, (meta, trace) in trials.items():
            trial = self.tmp/name/f'jobs/dev-x/{arm}'
            (trial/'verifier').mkdir(parents=True)
            (trial/'agent').mkdir()
            (trial/'agent/model.patch').write_bytes(b'')
            shutil.copy(trace, trial/'agent/session.jsonl')
            (trial/'verifier/output.json').write_text(json.dumps(dict(tests=[dict(status='PASSED')])))
            (trial/'verifier/test-stdout.txt').write_text('Required tests: 1\nRequired tests that passed: 1\nRESULT: PASSED\n')
            span = dict(started_at='2026-12-31T00:00:00Z', finished_at='2026-12-31T00:01:00Z')
            meta = dict(meta, source_revision='r', patch_sha256=acct.digest(b''))
            (trial/'result.json').write_text(json.dumps(dict(span, agent_info=dict(name=f'x-{arm}'), agent_result=dict(metadata=meta), task_name='x/t',
                                                             reward_valid=True, verifier=span, verifier_result=dict(rewards=dict(reward=1)))))
        p = sp.run(['bun', client.F.parent/'pilot/summary.ts'], cwd=self.tmp/name, env=dict(os.environ, HARBOR_DEV='1'), capture_output=True, text=True, timeout=60)
        self.assertEqual(p.returncode, 0, p.stderr)
        head, *lines = [json.loads(f'[{l}]') for l in (self.tmp/name/'pilot/dev/all-attempts.csv').read_text().splitlines()]
        return {r['arm']: r for r in (dict(zip(head, l)) for l in lines)}, p.stdout

    @unittest.skipUnless(shutil.which('bun'), 'the report is a Bun script')
    def test_the_report_takes_gemini_trials_and_pairs_the_arms(self):
        called = step('tool', tool_name='call_mcp_tool', tool_info=dict(parameters=dict(ServerName='minsky', ToolName='rules_list')))
        ended = [dict(event='init', conversation_id=CHAT, init=dict(model=MODEL)), called, ending()]
        stock, minsky = self.run_trial()[0], self.run_trial(full=True, stream=ended)[0]
        minsky.update(session='c2', plan_before={'gemini-weekly': dict(left=.52, renews='x')}, usage_agrees=False)
        trials = dict(stock=(stock, self.tmp/'out1.jsonl'), minsky=(minsky, self.tmp/'out2.jsonl'))
        got, said = self.report('gemini', trials)
        self.assertEqual({a: (r['provider'], r['solved'], r['mcp_calls'], r['weekly_estimate_pct'], r['weekly_estimate_basis']) for a, r in got.items()},
                         dict(stock=('gemini', 1, 0, '0.000000', 'plan-meter'), minsky=('gemini', 1, 1, '2.000000', 'plan-meter')))
        self.assertEqual((got['stock']['usage_agrees'], got['minsky']['usage_agrees'], got['stock']['unjudged_calls']), ('', 'false', 0))
        self.assertIn('1 paired comparison keys', said)
        for name, before in (('renewed', dict(left=.6, renews='earlier')), ('rose', dict(left=.4, renews='x')), ('missing', dict(renews='x'))):
            stock.update(plan_before={'gemini-weekly': before})
            self.assertEqual(self.report(name, trials)[0]['stock']['weekly_estimate_pct'], '', name)
        for arm, (meta, _) in trials.items():  # the same two as Codex trials, with the limits that client records
            meta.update(provider='codex', auth='chatgpt')
            meta['harness_fingerprint']['parts']['limits'] = client.codex_limits(arm == 'minsky')
        self.assertIn('1 paired comparison keys', self.report('codex', trials)[1])

    def test_no_key_reaches_a_trial(self):
        with mock.patch.dict(os.environ, {k: 'x' for k in gemini.KEY_VARS}):
            self.assertEqual(set(gemini.KEY_VARS) & set(client.environment(self.tmp)), set())

    def test_two_trials_of_one_setup_share_a_fingerprint(self):
        prints = {self.run_trial(full=full)[0]['harness_fingerprint']['sha256'] for full in (False, False)}
        self.assertEqual(len(prints), 1)
        full = [self.run_trial(full=True)[0]['harness_fingerprint'] for _ in range(2)]
        self.assertEqual(full[0]['sha256'], full[1]['sha256'])
        self.assertNotIn(full[0]['sha256'], prints)


if __name__ == '__main__':
    unittest.main()
