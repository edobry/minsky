"""Offline tests for agent/harness_preflight.py. No model calls, no Docker, no Minsky checkout writes."""
import datetime, json, os, shlex, shutil, subprocess, sys, tempfile, types, unittest, uuid
from contextlib import ExitStack, contextmanager
from dataclasses import replace
from pathlib import Path
from unittest import mock
from agent import harness_preflight as hp
from agent import client, development
from agent.development import hook_compiler
from agent.profile import Profile
from agent.test_fingerprint import Trial, harness_root

TSGO = hp.ROOT/'node_modules/.bin/tsgo'


def script(path: Path, body: str):
    path.write_text(body)
    path.chmod(0o755)
    return path


class Instructions(unittest.TestCase):
    def test_sentinel_past_limit_is_truncation(self):
        text = b'# Top\n' + b'x' * 100 + b'\n# Late\nSENTINEL-LAST\n'
        r = hp.instructions_check(text, 50)
        self.assertEqual(r['status'], 'failed')
        self.assertIn('truncated', r['detail'])
        self.assertIn('# Top', r['detail'])

    def test_fits_within_limit(self):
        self.assertEqual(hp.instructions_check(b'# A\nlast\n', 1000)['status'], 'verified')

    def test_disabled_limit_fails(self):
        self.assertEqual(hp.instructions_check(b'# A\n', 0)['status'], 'failed')


class HarnessStaging(unittest.TestCase):
    def test_staging_never_treats_an_instruction_file_as_a_directory(self):
        with ExitStack() as stack:
            root = harness_root(stack)
            instructions = root/'AGENTS.md'
            instructions.rename(root/'original')
            instructions.mkdir()
            (instructions/'extra').symlink_to(root/'original')
            trial = Trial(stack)
            with self.assertRaises(client.HarnessInvalid):
                client.stage(trial.d, 'luna')
            self.assertEqual(list(trial.d.iterdir()), [])

    def test_staging_refuses_a_linked_destination_before_writing(self):
        for rel in ('.claude', 'CLAUDE.md'):
            with self.subTest(rel=rel), ExitStack() as stack:
                harness_root(stack)
                trial = Trial(stack)
                outside = trial.tmp/'outside'
                if rel == '.claude':
                    outside.mkdir()
                else:
                    outside.write_text('preserve')
                (trial.d/rel).symlink_to(outside, target_is_directory=outside.is_dir())
                with self.assertRaises(client.HarnessInvalid):
                    client.stage(trial.d, 'haiku')
                self.assertEqual(list(trial.d.iterdir()), [trial.d/rel])
                if outside.is_dir():
                    self.assertEqual(list(outside.iterdir()), [])
                else:
                    self.assertEqual(outside.read_text(), 'preserve')

    def test_rejects_linked_trees_and_nested_links_before_copying_any_input(self):
        for name in ('.claude/agents', '.claude/rules', '.claude/skills', '.claude/hooks',
                     '.minsky/rules', '.minsky/skills'):
            with self.subTest(name=name), ExitStack() as stack:
                root = harness_root(stack)
                folder = root/name
                outside = root.parent/'outside'
                folder.rename(outside)
                folder.symlink_to(outside, target_is_directory=True)
                trial = Trial(stack)
                with self.assertRaises(client.HarnessInvalid):
                    client.stage(trial.d, 'haiku')
                self.assertEqual(list(trial.d.iterdir()), [])

        for directory in (True, False):
            with self.subTest(directory=directory), ExitStack() as stack:
                root = harness_root(stack)
                outside = root.parent/'outside'
                outside.mkdir()
                payload = outside/'instruction'
                payload.write_text('not part of this checkout')
                nested = root/'.claude/skills/nested'
                nested.mkdir()
                (nested/'linked').symlink_to(outside if directory else payload, target_is_directory=directory)
                trial = Trial(stack)
                with self.assertRaises(client.HarnessInvalid):
                    client.stage(trial.d, 'haiku')
                self.assertEqual(list(trial.d.iterdir()), [])

    def test_pre_bootstrap_harness_stages_without_compiler_sources(self):
        # The trusted paired checkout predates ensure-compiled.ts. Keep its original handlers.
        with ExitStack() as stack:
            root = harness_root(stack)
            cfg = root/'.claude/settings.json'
            settings = json.loads(cfg.read_text())
            for group in settings['hooks']['SessionStart']:
                group['hooks'] = [h for h in group['hooks']
                                  if h['command'] != '$CLAUDE_PROJECT_DIR/'+client.CLAUDE_COMPILE_HOOK]
            cfg.write_text(json.dumps(settings))
            for rel in client.CLAUDE_COMPILE_INPUTS:
                (root/rel).rename(root/Path(rel).name)
            trial = Trial(stack)
            client.stage(trial.d, 'haiku')
            staged = json.loads((trial.d/'.claude/settings.json').read_text())
            self.assertEqual(staged, settings)
            self.assertIsNotNone(hp.configured(staged, 'SessionStart', 'session-start.ts')[1])

    def test_configured_bootstrap_requires_each_source_before_staging(self):
        for rel in client.CLAUDE_COMPILE_INPUTS:
            with self.subTest(rel=rel), ExitStack() as stack:
                root = harness_root(stack)
                (root/rel).rename(root/Path(rel).name)
                with self.assertRaises(client.HarnessInvalid):
                    client.stage(Trial(stack).d, 'haiku')


class Freshness(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        (self.tmp/'src').mkdir(); (self.tmp/'out').mkdir()
        (self.tmp/'src/a.ts').write_text('const a = 1;\n')

    def compiled(self, body):
        (self.tmp/'out/a.ts').write_text('#!/usr/bin/env bun\n// Generated by minsky compile. Do not edit directly.\n'
                                         '// Source: .minsky/hooks/a.ts\n\n' + body)

    def test_header_and_added_shebang_are_fresh(self):
        self.compiled('const a = 1;\n')
        self.assertEqual(hp.freshness_check(self.tmp/'out', self.tmp/'src', [])['status'], 'verified')

    def test_stale_hook_fails_and_is_named(self):
        self.compiled('const a = 0;\n')
        r = hp.freshness_check(self.tmp/'out', self.tmp/'src', [])
        self.assertEqual(r['status'], 'failed')
        self.assertEqual(r['evidence']['stale'], ['a.ts'])

    def test_only_the_tracked_bootstrap_is_not_generated(self):
        self.compiled('const a = 1;\n')
        bootstrap = hp.ROOT/'scripts/ensure-compiled.ts'
        for path, status in ((bootstrap, 'verified'), (self.tmp/bootstrap.name, 'failed')):
            with self.subTest(path=path):
                report = hp.freshness_check(self.tmp/'out', self.tmp/'src', [path])
                self.assertEqual(report['status'], status)
                if status == 'verified':
                    self.assertEqual(report['evidence']['checked'], 1)

    def test_referenced_hook_missing_fails(self):
        self.compiled('const a = 1;\n')
        r = hp.freshness_check(self.tmp/'out', self.tmp/'src', [Path('/x/b.ts')])
        self.assertIn('b.ts', r['evidence']['missing'])


class Mcp(unittest.TestCase):
    def server(self, call_result, greeting=''):
        tmp = Path(tempfile.mkdtemp()); self.addCleanup(shutil.rmtree, tmp)
        return script(tmp/'server.py', f'''#!{sys.executable}
import json, sys
{f'print({greeting!r}, flush=True)' if greeting else ''}
for line in sys.stdin:
    m = json.loads(line)
    if 'id' not in m: continue
    r = {{'protocolVersion': '2025-06-18', 'capabilities': {{}}, 'serverInfo': {{'name': 'fake', 'version': '0'}}}}
    if m['method'] == 'tools/list': r = {{'tools': [{{'name': 'rules_list'}}]}}
    if m['method'] == 'tools/call': r = {json.dumps(call_result)}
    print(json.dumps({{'jsonrpc': '2.0', 'id': m['id'], 'result': r}}), flush=True)
'''), tmp

    def test_denied_read_fails_even_though_tools_are_listed(self):
        s, tmp = self.server({'isError': True, 'content': [{'type': 'text', 'text': 'permission denied'}]})
        r = hp.mcp_check([str(s)], tmp, timeout=20)
        self.assertEqual(r['status'], 'failed')
        self.assertIn('call failed', r['detail'])

    def test_successful_read_verifies(self):
        s, tmp = self.server({'content': [{'type': 'text', 'text': '[]'}]})
        self.assertEqual(hp.mcp_check([str(s)], tmp, timeout=20)['status'], 'verified')

    def test_a_greeting_in_plain_text_loses_the_server_only_where_the_client_drops_it(self):
        s, tmp = self.server({'content': [{'type': 'text', 'text': '[]'}]}, greeting='Minsky MCP server started')
        self.assertEqual(hp.mcp_check([str(s)], tmp, timeout=20)['status'], 'verified')
        r = hp.mcp_check([str(s)], tmp, timeout=20, json_only=True)
        self.assertEqual((r['status'], r['evidence']['line']), ('failed', 'Minsky MCP server started\n'))


@unittest.skipUnless(TSGO.exists(), 'needs the Minsky checkout tsgo binary')
class EditCycle(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp()); self.addCleanup(shutil.rmtree, self.tmp)
        self.d, self.log = self.tmp/'task', self.tmp/'hooks.jsonl'

    def cycle(self, edit, stop):
        calls = hp.fixture(self.d, TSGO)
        return hp.edit_cycle('codex', self.d, str(edit), str(stop), dict(os.environ), lambda: hp.count(calls), self.log)

    def test_hook_exiting_zero_without_compiling_fails_every_check(self):
        quiet = script(self.tmp/'quiet.sh', '#!/bin/sh\ncat >/dev/null\nexit 0\n')
        edit, stop, rec = self.cycle(quiet, quiet)
        self.assertEqual(edit['status'], 'failed')
        self.assertEqual(edit['evidence']['compiler_calls'], 0)
        self.assertEqual(stop['status'], 'failed')
        self.assertEqual(rec['status'], 'failed')
        self.assertEqual(len(self.log.read_text().splitlines()), 4)  # every invocation is kept as evidence

    def test_diagnostic_without_compiler_call_fails(self):
        # Echoing the expected text is not evidence: the compiler wrapper must record a call.
        liar = script(self.tmp/'liar.sh', '#!/bin/sh\ncat >/dev/null\necho "error TS2322"\nexit 0\n')
        edit, _, _ = self.cycle(liar, liar)
        self.assertEqual(edit['status'], 'failed')

    def test_structured_block_after_fix_is_not_recovery(self):
        # Compiles and reports honestly on edit, but the Stop hook keeps blocking via JSON with exit 0.
        edit = script(self.tmp/'edit.sh', f'#!/bin/sh\ncat >/dev/null\n./{hook_compiler()} --version >/dev/null\n'
                      'grep -q bad src/probe.ts && echo "error TS2322"\nexit 0\n')
        stop = script(self.tmp/'stop.sh', '#!/bin/sh\ncat >/dev/null\necho \'{"decision":"block","reason":"TS2322"}\'\nexit 0\n')
        e, st, rec = self.cycle(edit, stop)
        self.assertEqual(e['status'], 'verified')
        self.assertEqual(st['status'], 'verified')
        self.assertEqual(rec['status'], 'failed')
        self.assertIn('final stop block', rec['detail'])


@unittest.skipUnless(Path('/usr/bin/sandbox-exec').exists(), 'development trials run their hooks under sandbox-exec')
class DevelopmentHooksReachTheContainer(unittest.TestCase):
    """mt#7018: each typecheck hook, as a development trial configures it, gets its check to the container.
    The arm, the hook commands, the stand-in and the Bridge are the real ones; only the container is faked."""
    TASK = 'instance_element-hq__element-web-ecfd1736e5dd9808e87911fc264e6c816653e1a9-vnan'
    DIAGNOSTIC = "src/probe.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.\n"

    def checkout(self):
        """A committed checkout, its Claude arm, and the hook environment with private machine-wide places."""
        tmp = tempfile.TemporaryDirectory(); self.addCleanup(tmp.cleanup)
        work = Path(tmp.name).resolve()
        d = work/'claude-dev/sessions/task'
        (d/'src').mkdir(parents=True)
        (d/'tsconfig.json').write_text(json.dumps(dict(compilerOptions=dict(strict=True, noEmit=True), include=['src'])))
        (d/'src/probe.ts').write_text(hp.GOOD)
        (d/'.gitignore').write_text('node_modules/\n')
        for args in (['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@localhost',
                                                  '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base']):
            subprocess.run(['git', '-C', str(d), *args], check=True)
        arm = hp.build_minsky_arm('claude', work, d=d, dev=True)

        # The hooks share machine-wide type-check places under the home folder the user database names, which
        # no variable moves. A preload gives these hook processes a private one, so this neither waits on
        # other work on the machine nor makes it wait. The hooks and the command they send are unchanged.
        private = work/'private-home'
        preload = work/'private-home.cjs'
        preload.write_text('const os = require("node:os"); const real = os.userInfo;\n'
                           f'os.userInfo = (o) => ({{ ...real(o), homedir: {json.dumps(str(private))} }});\n')
        env = dict(arm['hook_env'], BUN_OPTIONS=f'--preload {preload}')
        env.pop('CI', None)
        # Bridge.sync copies edited sources with `docker exec` of its own; this stands in for that one.
        (work/'bin').mkdir()
        script(work/'bin/docker', '#!/bin/sh\ncat >/dev/null\n')
        return work, d, arm, env, private

    def bridge(self, work, d, container):
        """The real Bridge over a faked container, serving until the block ends."""
        record = hp.record_for(self.TASK)
        profile = replace(Profile(**{k: v for k, v in record.items() if k in Profile.__dataclass_fields__}), baseline='')
        path = mock.patch.dict(os.environ, PATH=f"{work/'bin'}:{os.environ['PATH']}", DOCKER_HOST='unix:///nonexistent')
        path.start(); self.addCleanup(path.stop)
        return development.Bridge('cid', d, work/'claude-dev/session.docker', profile, run=container)

    def commands(self, provider, arm):
        """The edit and stop commands PROVIDER's arm runs. Building Codex's arm needs its login, so its two are the hook
        files wrapped as client.setup wraps them."""
        if provider == 'codex':
            events = arm['d'].parent.parent/'trial.events'
            return [shlex.join([sys.executable, str(Path(client.__file__).with_name('instrument.py')), 'hook', str(events), event,
                                str(hp.ROOT/f'.codex/hooks/typecheck-on-{k}.ts')]) for event, k in (('PostToolUse', 'edit'), ('Stop', 'stop'))]
        return [hp.configured(arm['hooks'], event, f'typecheck-on-{k}.ts')[1] for event, k in (('PostToolUse', 'edit'), ('Stop', 'stop'))]

    def test_a_stop_that_reuses_the_edit_checks_saved_pass_is_a_recovery(self):
        """mt#7035: the hooks keep a pass for an unchanged tree, so the stop after a clean edit check compiles nothing."""
        for provider in hp.PROVIDERS:
            with self.subTest(provider):
                work, d, arm, env, _ = self.checkout()
                edit_cmd, stop_cmd = self.commands(provider, arm)
                def container(args, **kw):
                    if args[-1].startswith('cat /sys/fs/cgroup/'):
                        return types.SimpleNamespace(returncode=0, stdout='oom_kill 0\n', stderr='')
                    bad = (d/'src/probe.ts').read_text() == hp.BAD
                    return types.SimpleNamespace(returncode=2 if bad else 0, stdout=self.DIAGNOSTIC if bad else '', stderr='')
                bridge = self.bridge(work, d, container)
                with bridge.active():
                    edit, stop, rec = hp.edit_cycle(
                        provider, d, edit_cmd, stop_cmd, env, lambda: hp.bridge_calls(bridge.log, ('typecheck-on-edit.ts',)),
                        work/'hooks.jsonl', stop_calls=lambda: hp.bridge_calls(bridge.log, ('typecheck-on-stop.ts',)),
                        run_log=hp.typecheck_run_log(env))
                self.assertEqual([r['status'] for r in (edit, stop, rec)], ['verified'] * 3, rec)
                self.assertEqual((rec['evidence']['compiler_calls'], rec['evidence']['stop_compiler_calls']), (1, 0))
                self.assertIn('reused the pass', rec['detail'])
                self.assertTrue(rec['evidence']['stop_reused_saved_pass'])

    def test_the_edit_hook_and_the_stop_hook_each_reach_the_container(self):
        work, d, arm, env, private = self.checkout()
        edit_cmd, stop_cmd = self.commands('claude', arm)
        self.assertIn('instrument.py', edit_cmd)
        self.assertIn('instrument.py', stop_cmd)

        def container(args, **kw):
            if args[-1].startswith('cat /sys/fs/cgroup/'):
                return types.SimpleNamespace(returncode=0, stdout='oom_kill 0\n', stderr='')
            checks.append(args)
            baseline = len(checks) == 1
            return types.SimpleNamespace(returncode=0 if baseline else 2,
                                         stdout='' if baseline else self.DIAGNOSTIC, stderr='')
        checks = []
        bridge = self.bridge(work, d, container)
        sid = str(uuid.uuid4())
        with bridge.active():
            (d/'src/probe.ts').write_text(hp.BAD)
            rc, out, err = hp.run_hook(edit_cmd, hp.edit_payload('claude', d, sid, hp.GOOD, hp.BAD), d, env)
            self.assertIn('TS2322', out+err, f'edit hook exit {rc}')
            stop = dict(session_id=sid, cwd=str(d), hook_event_name='Stop', stop_hook_active=False,
                        transcript_path='/dev/null')
            rc, out, err = hp.run_hook(stop_cmd, stop, d, env)
            self.assertEqual(hp.stop_outcome(rc, out), 'block', out+err)

        served = [json.loads(line) for line in bridge.log.read_text().splitlines()]
        self.assertEqual([(e['via'], e['args']) for e in served],
                         [('baseline', ['check']), ('typecheck-on-edit.ts', ['typecheck']),
                          ('typecheck-on-stop.ts', ['typecheck'])])
        self.assertTrue(list((private/'.local/state/minsky/machine-slots/typecheck').glob('place-*.db')),
                        'the hooks did not use the private places')


class StopOutcome(unittest.TestCase):
    def test_outcomes(self):
        self.assertEqual(hp.stop_outcome(2, ''), 'block')
        self.assertEqual(hp.stop_outcome(0, '{"decision":"block"}'), 'block')
        self.assertEqual(hp.stop_outcome(0, '{"continue":false}'), 'block')
        self.assertEqual(hp.stop_outcome(0, ''), 'allow')
        self.assertEqual(hp.stop_outcome(1, ''), 'unclear')


class Registration(unittest.TestCase):
    def test_unregistered_tool_is_unsupported_not_verified(self):
        r = hp.registration(hp.result('verified', 'ok'), 'Write|Edit', 'apply_patch')
        self.assertEqual(r['status'], 'unsupported')
        self.assertEqual(hp.registration(hp.result('verified', 'ok'), 'Write|Edit', 'Edit')['status'], 'verified')
        self.assertEqual(hp.registration(hp.result('verified', 'ok'), '.*', 'edit_file')['status'], 'verified')  # agy: every tool
        self.assertFalse(hp.names(None, 'Edit'))


class Docker(unittest.TestCase):
    def log(self, *runs):
        tmp = Path(tempfile.mkdtemp()); self.addCleanup(shutil.rmtree, tmp)
        f = tmp/'docker.jsonl'
        f.write_text(''.join(json.dumps(r)+'\n' for r in runs))
        return f

    def test_api_key_env_fails(self):
        r = hp.docker_check(self.log(['run', '-e', 'ANTHROPIC_API_KEY', 'img']))
        self.assertEqual(r['status'], 'failed')

    def test_credential_mount_fails(self):
        r = hp.docker_check(self.log(['run', '-v', '/Users/x/.codex:/root/.codex:ro', 'img']))
        self.assertEqual(r['status'], 'failed')

    def test_alternate_flag_spellings_are_caught(self):
        for argv in (['run', '--env=OPENAI_API_KEY=x', 'img'], ['run', '-eANTHROPIC_API_KEY', 'img'],
                     ['run', '--mount=type=bind,src=/Users/me/.codex,dst=/root/.codex', 'img'],
                     ['run', '--mount', 'type=bind,source=/Users/me/.claude,target=/c', 'img'],
                     ['run', '--volume=/Users/me/.config/minsky:/m', 'img'], ['run', '--env-file=.env', 'img']):
            self.assertEqual(hp.docker_check(self.log(argv))['status'], 'failed', argv)

    def test_a_google_sign_in_is_caught_like_the_others(self):
        for name in (*hp.gemini.KEY_VARS, 'AWS_SHARED_CREDENTIALS_FILE'):
            self.assertEqual(hp.docker_check(self.log(['run', '-e', name, 'img']))['status'], 'failed', name)
        for host in ('/Users/x/.gemini', '/Users/x/.gemini/antigravity-unified-session', '/Users/x/Library/Keychains', '/Users/x/.config/gcloud',
                     str(hp.gemini.home_of(Path('/runs/trial/sessions/task'))), str(hp.gemini.home_of(Path('/runs/trial/sessions/task'))/'Library')):
            self.assertEqual(hp.docker_check(self.log(['run', '-v', f'{host}:/x:ro', 'img']))['status'], 'failed', host)
        self.assertEqual(hp.docker_check(self.log(['run', '-v', '/runs/trial/sessions/task:/work', '-v', '/Users/x/gemini-notes:/n', 'img']))['status'], 'verified')

    def test_disposable_db_password_is_allowed(self):
        r = hp.docker_check(self.log(['run', '-e', 'POSTGRES_PASSWORD', '-e', 'CI=true', 'pgvector']))
        self.assertEqual(r['status'], 'verified')

    def test_no_runs_observed_fails(self):
        self.assertEqual(hp.docker_check(self.log())['status'], 'failed')


class Digest(unittest.TestCase):
    def test_covers_hook_sources_and_skills_not_only_compiled_hooks(self):
        self.assertIn('.minsky/hooks', hp.INPUTS)
        for p in ('.minsky/skills', '.minsky/rules', '.claude/skills', 'AGENTS.md', 'CLAUDE.md'):
            self.assertIn(p, hp.INPUTS)

    def test_covers_the_compilation_hook_and_every_claude_arm_input(self):
        inputs = set(client.MINSKY_FILES['haiku'])
        self.assertLessEqual({'scripts/ensure-compiled.ts', 'packages/domain/src/compile/run-checkout-compile.ts',
                              'AGENTS.md'}, inputs)
        self.assertLessEqual(inputs, set(hp.INPUTS))

    def test_covers_every_codex_arm_input_and_no_untracked_one(self):
        """mt#5459: the Codex arm's skills and hook manifest are tracked inputs, and the report digest covers
        everything the arm stages. The gitignored .agents/skills is not an input: a pinned checkout has none."""
        self.assertLessEqual(set(client.MINSKY_FILES['luna']), set(hp.INPUTS))
        self.assertIn(client.CODEX_SKILLS, hp.INPUTS)
        self.assertEqual(client.CODEX_HOOKS, '.codex/hooks.json')
        self.assertIn(client.CODEX_HOOKS, hp.INPUTS)
        self.assertIn(client.CODEX_HOOKS, client.MINSKY_FILES['luna'])
        self.assertNotIn('.agents/skills', hp.INPUTS)
        self.assertNotIn('.agents/skills', client.MINSKY_FILES['luna'])

    def test_the_generated_list_names_the_codex_edit_tool_on_both_checked_hooks(self):
        """Without the literal name, registration() reports the edit checks as unsupported."""
        hooks = json.loads((hp.ROOT/client.CODEX_HOOKS).read_text())
        for event, script in (('PostToolUse', 'typecheck-on-edit.ts'),
                              ('PreToolUse', 'require-session-for-main-workspace-edits.ts')):
            matcher, command = hp.configured(hooks, event, script)
            self.assertIsNotNone(command, script)
            self.assertTrue(hp.names(matcher, hp.EDIT_TOOL['codex']), matcher)


class Gate(unittest.TestCase):
    def report(self, status='verified', age_h=0, digest=None, root=None):
        tmp = Path(tempfile.mkdtemp()); self.addCleanup(shutil.rmtree, tmp)
        when = datetime.datetime.now(datetime.UTC) - datetime.timedelta(hours=age_h)
        checks = {p: {c: hp.result(status, 'x') for c in hp.OFFLINE + hp.LIVE} for p in hp.PROVIDERS}
        f = tmp/'report.json'
        f.write_text(json.dumps(dict(generated_at=when.isoformat(), root=root or str(hp.ROOT), digest=digest or hp.digests(), checks=checks)))
        return f

    def test_all_verified_passes(self):
        self.assertEqual(hp.gate(self.report()), [])

    def test_skipped_and_unsupported_block(self):
        for st in ('skipped', 'unsupported', 'failed'):
            self.assertTrue(hp.gate(self.report(status=st)), st)

    def test_stale_or_changed_report_blocks(self):
        self.assertTrue(any('old' in r for r in hp.gate(self.report(age_h=30))))
        self.assertTrue(any('changed' in r for r in hp.gate(self.report(digest='0'*64))))
        self.assertTrue(any('runner stages' in r for r in hp.gate(self.report(root='/elsewhere'))))

    def test_missing_report_blocks(self):
        self.assertTrue(hp.gate(Path('/nonexistent/report.json')))


class DevBridgeEvidence(unittest.TestCase):
    """Container mode: the compile happens in the container, so the bridge log is the compiler-call record."""
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp()); self.addCleanup(shutil.rmtree, self.tmp)
        self.d, self.log, self.bridge = self.tmp/'task', self.tmp/'hooks.jsonl', self.tmp/'trial.docker'
        self.d.mkdir()

    def cycle(self, edit, stop):
        # As dev_provider wires it: each hook is credited only with its own bridge entries.
        return hp.edit_cycle('claude', self.d, str(edit), str(stop), dict(os.environ),
                             lambda: hp.bridge_calls(self.bridge, ('typecheck-on-edit.ts',)), self.log,
                             'src/harness-preflight-probe.ts',
                             stop_calls=lambda: hp.bridge_calls(self.bridge, ('typecheck-on-stop.ts',)))

    def bridged(self, name, via):
        """A hook that sends its typecheck through the bridge (here: appends the bridge's log line) and
        reports TS2322 while the probe file is bad, the way the real hooks do through agent/shim."""
        entry = json.dumps(dict(via=via, args=['typecheck'], raw_rc=2, rc=2))
        return script(self.tmp/name, f"""#!/bin/sh
cat >/dev/null
echo '{entry}' >> {self.bridge}
if grep -q bad src/harness-preflight-probe.ts; then
  {"echo '{\"decision\":\"block\",\"reason\":\"TS2322\"}'" if 'stop' in via else 'echo "error TS2322"'}
fi
exit 0
""")

    def test_dev_hook_exiting_zero_without_compiling_fails(self):
        # Prints the expected diagnostic and exits 0, but no typecheck request ever reached the bridge.
        liar = script(self.tmp/'liar.sh', '#!/bin/sh\ncat >/dev/null\necho "error TS2322"\nexit 0\n')
        edit, _, rec = self.cycle(liar, liar)
        self.assertEqual(edit['status'], 'failed')
        self.assertEqual(edit['evidence']['compiler_calls'], 0)
        self.assertEqual(rec['status'], 'failed')

    def test_dev_stop_hook_blocking_without_compiling_fails(self):
        # Blocks citing TS2322 while the file is bad, then allows, but never sends a typecheck to the bridge.
        stop = script(self.tmp/'stop-liar.sh', """#!/bin/sh
cat >/dev/null
if grep -q bad src/harness-preflight-probe.ts; then
  echo '{"decision":"block","reason":"TS2322"}'
fi
exit 0
""")
        edit, stop_r, rec = self.cycle(self.bridged('edit.sh', 'typecheck-on-edit.ts'), stop)
        self.assertEqual(edit['status'], 'verified', edit)
        self.assertEqual((stop_r['status'], stop_r['evidence']['compiler_calls']), ('failed', 0), stop_r)
        self.assertEqual(rec['status'], 'failed', rec)

    def test_edit_hook_is_not_credited_with_stop_compiles(self):
        # The edit hook sends nothing; a stop-attributed entry written meanwhile must not count for it.
        edit, _, _ = self.cycle(script(self.tmp/'quiet.sh', '#!/bin/sh\ncat >/dev/null\necho "error TS2322"\n'),
                                self.bridged('stop.sh', 'typecheck-on-stop.ts'))
        self.assertEqual((edit['status'], edit['evidence']['compiler_calls']), ('failed', 0), edit)

    def test_compile_through_bridge_verifies(self):
        edit, stop, rec = self.cycle(self.bridged('edit.sh', 'typecheck-on-edit.ts'), self.bridged('stop.sh', 'typecheck-on-stop.ts'))
        self.assertEqual((edit['status'], stop['status'], rec['status']), ('verified',)*3, (edit, stop, rec))
        self.assertEqual(edit['evidence']['compiler_calls'], 1)

    EDIT_PASS = dict(hook='typecheck-on-edit', outcome='checked-pass', proofWritten=True)
    STOP_REUSE = dict(hook='typecheck-on-stop', outcome='proof', proofWritten=False)

    def logging_hook(self, kind, rows, compiles):
        """A hook that compiles and reports the broken tree. On the fixed one it compiles only if COMPILES, and writes ROWS
        to the run log, SID and ROOT standing for this session and checkout."""
        entry = json.dumps(dict(via=f'typecheck-on-{kind}.ts', args=['typecheck']))
        source = self.tmp/f'{kind}.rows'
        source.write_text(''.join((r if isinstance(r, str) else json.dumps(dict(dict(sessionId='SID', root='ROOT'), **r))) + '\n'
                                  for r in rows))
        report = 'error TS2322' if kind == 'edit' else '{"decision":"block","reason":"TS2322"}'
        return script(self.tmp/f'{kind}.sh', f"""#!/bin/sh
sid=$(sed -n 's/.*"session_id": "\\([^"]*\\)".*/\\1/p')
if grep -q bad src/harness-preflight-probe.ts; then
  echo '{entry}' >> {self.bridge}
  echo '{report}'
else
  {f"echo '{entry}' >> {self.bridge}" if compiles else ':'}
  sed -e "s/SID/$sid/" -e "s|ROOT|{self.d.resolve()}|" {source} >> {self.tmp/'typecheck-runs.jsonl'}
fi
exit 0
""")

    def recovered(self, at_edit=(EDIT_PASS,), at_stop=(STOP_REUSE,), provider='claude', edit_compiles=True, stop_compiles=False):
        """All three results of a cycle whose edit hook and stop hook log these rows once the file is fixed."""
        return hp.edit_cycle(provider, self.d, str(self.logging_hook('edit', at_edit, edit_compiles)),
                             str(self.logging_hook('stop', at_stop, stop_compiles)), dict(os.environ),
                             lambda: hp.bridge_calls(self.bridge, ('typecheck-on-edit.ts',)), self.log,
                             'src/harness-preflight-probe.ts', run_log=self.tmp/'typecheck-runs.jsonl',
                             stop_calls=lambda: hp.bridge_calls(self.bridge, ('typecheck-on-stop.ts',)))

    def test_a_stop_without_a_compile_needs_this_trees_saved_pass(self):
        ok, reuse = self.EDIT_PASS, self.STOP_REUSE
        other, away = dict(sessionId='another'), dict(root='/elsewhere')
        for label, kw in dict(claude={}, codex=dict(provider='codex'), waited=dict(at_stop=(dict(reuse, outcome='proof-after-wait'),)),
                              beside_others=dict(at_edit=(dict(ok, **other), ok), at_stop=(dict(reuse, **away), reuse))).items():
            with self.subTest(label):
                self.assertEqual(self.recovered(**kw)[2]['status'], 'verified')
        for label, edit, stop in (
                ('nothing', (), ()), ('no edit record', (), (reuse,)), ('no stop record', (ok,), ()),
                ('both written by the stop', (), (ok, reuse)), ('both written by the edit', (ok, reuse), ()),
                ('swapped', (reuse,), (ok,)), ('edit twice', (ok, ok), (reuse,)), ('stop twice', (ok,), (reuse, reuse)),
                ('malformed at the edit', (ok, '{"hook":'), (reuse,)), ('malformed at the stop', (ok,), (reuse, '{"hook":')),
                ('not an object', (ok, '7'), (reuse,)),
                ('pass not saved', (dict(ok, proofWritten=False),), (reuse,)), ('edit check failed', (dict(ok, outcome='checked-fail'),), (reuse,)),
                ('stop timed out', (ok,), (dict(reuse, outcome='checked-timeout'),)),
                *((f'saved flag {v!r}', (dict(ok, proofWritten=v),), (reuse,)) for v in (1, 1.0, 'true', None)),
                *((f'reuse flag {v!r}', (ok,), (dict(reuse, proofWritten=v),)) for v in (0, None, 'false', True)),
                ('another checkout', (ok,), (dict(reuse, **away),)), ('another session', (ok,), (dict(reuse, **other),))):
            with self.subTest(label):
                rec = self.recovered(edit, stop)[2]
                self.assertEqual(rec['status'], 'failed', rec)
                self.assertIn('no saved pass', rec['detail'])

    def test_a_pass_saved_before_the_fix_does_not_count(self):
        rows = [dict(r, sessionId='SID', root=str(self.d.resolve())) for r in (self.EDIT_PASS, self.STOP_REUSE)]
        (self.tmp/'typecheck-runs.jsonl').write_text(''.join(json.dumps(r) + '\n' for r in rows))
        self.assertEqual(self.recovered((), ())[2]['status'], 'failed')

    def test_a_log_replaced_between_two_readings_does_not_count(self):
        """The hooks move a full log aside. Then the lines after the old length are not what this hook run added."""
        sid, root = 'session', self.d
        edit, stop = (json.dumps(dict(r, sessionId=sid, root=str(root.resolve()))) for r in (self.EDIT_PASS, self.STOP_REUSE))
        self.assertIsNone(hp.saved_pass_missing(['a'], ['a', edit], ['a', edit, stop], sid, root))
        for label, readings in dict(edit_record_gone=(['a'], ['a', edit], ['a', 'b', stop]), other_stop=(['a'], ['a', edit], [stop, edit, stop]),
                                    before_the_edit=(['a'], ['b', edit], ['b', edit, stop]), shorter=(['a'], ['a', edit], [stop])).items():
            with self.subTest(label):
                self.assertIn('replaced', hp.saved_pass_missing(*readings, sid, root) or 'credited')

    def test_a_saved_pass_does_not_excuse_an_edit_check_that_did_not_rerun(self):
        self.assertEqual(self.recovered(edit_compiles=False)[2]['status'], 'failed')

    def test_a_stop_that_compiled_needs_no_run_log_and_an_unreadable_one_harms_nothing(self):
        log = self.tmp/'typecheck-runs.jsonl'
        for label, spoil in (('not text', lambda: log.write_bytes(b'\xff\xfe\n')), ('a folder', lambda: (log.unlink(), log.mkdir()))):
            for compiles, status in ((True, 'verified'), (False, 'failed')):
                with self.subTest(label, compiles=compiles):
                    if not log.is_dir():
                        spoil()
                    results = self.recovered(stop_compiles=compiles)
                    self.assertEqual([r['status'] for r in results], ['verified', 'verified', status], results[2])
                    self.assertEqual('could not be read' in results[2]['detail'], not compiles)

    def test_bridge_calls_count_only_hook_typechecks(self):
        self.bridge.write_text('\n'.join(json.dumps(e) for e in [
            dict(via='typecheck-on-edit.ts', args=['typecheck']), dict(via='cli', args=['check']),
            dict(via='baseline', args=['check']), dict(failure='Development container timed out'),
            dict(via='typecheck-on-stop.ts', args=['typecheck'])]) + '\nnot json\n')
        self.assertEqual(hp.bridge_calls(self.bridge), 2)
        self.assertEqual(hp.bridge_calls(self.tmp/'absent.docker'), 0)


class DevDocker(unittest.TestCase):
    def log(self, *runs):
        tmp = Path(tempfile.mkdtemp()); self.addCleanup(shutil.rmtree, tmp)
        f = tmp/'docker.jsonl'
        f.write_text(''.join(json.dumps(r)+'\n' for r in runs))
        return f

    def test_development_run_must_be_observed_and_is_recorded(self):
        db = ['run', '-e', 'POSTGRES_PASSWORD', 'pgvector']
        self.assertEqual(hp.dev_docker_check(self.log(db))['status'], 'failed')
        dev = ['run', '--rm', '-d', '--label', 'minsky.harbor=development', '-v', '/x/pilot/dev/bun:/opt/bun:ro', 'img', '2400']
        r = hp.dev_docker_check(self.log(db, dev))
        self.assertEqual(r['status'], 'verified')
        self.assertEqual(r['evidence']['development_runs'], [dev])

    def test_credential_in_development_run_fails_and_its_value_is_not_recorded(self):
        secret = 'sk-probe-value-0123456789'
        dev = ['run', '--label', 'minsky.harbor=development', '--env', f'OPENAI_API_KEY={secret}',
               f'--env=TOKEN={secret}', f'-eAPI_KEY={secret}', '-e', f'SECRET={secret}', 'img']
        r = hp.dev_docker_check(self.log(dev))
        self.assertEqual(r['status'], 'failed')
        self.assertNotIn(secret, json.dumps(r))
        self.assertEqual(r['evidence']['development_runs'], [[
            'run', '--label', 'minsky.harbor=development', '--env', 'OPENAI_API_KEY=<redacted>',
            '--env=TOKEN=<redacted>', '-eAPI_KEY=<redacted>', '-e', 'SECRET=<redacted>', 'img']])

    def test_redaction_keeps_names_mounts_and_bare_names(self):
        argv = ['run', '-e', 'POSTGRES_PASSWORD', '-v', '/a:/b:ro', '--label', 'k=v', 'img']
        self.assertEqual(hp.redact_docker_args(argv), argv)


TASK = next((p.stem for p in sorted((hp.EVALS/'pilot/preflight').glob('*.json'))
             if json.loads(p.read_text()).get('hook_typecheck')), None)


class HookPin(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp()); self.addCleanup(shutil.rmtree, self.root)
        # Each entry point imports a sibling, which imports a file outside the hooks tree, as fire-log.ts does.
        for i, rel in enumerate(hp.PINNED_HOOKS):
            (self.root/rel).parent.mkdir(parents=True, exist_ok=True)
            (self.root/rel).write_text(f'// hook {i}\nimport {{ x }} from "./dep";\n')
            (self.root/rel).with_name('dep.ts').write_text('export { y } from "../../shared/vocab";\n')
        (self.root/'shared').mkdir()
        (self.root/'shared/vocab.ts').write_text('export const y = 1;\n')
        self.pin = self.root/'hook-sha256'
        self.pin.write_text(hp.hook_pin(self.root))

    def test_pin_of_installed_hooks_passes(self):
        self.assertEqual(hp.pin_mismatches(self.pin, self.root), [])
        # 4 entry points, 2 sibling deps (one per provider tree), 1 shared file.
        self.assertEqual(len(self.pin.read_text().splitlines()), 7)

    def test_dependency_changed_after_pinning_blocks(self):
        # The entry points are byte-identical, but the code they run is not.
        for rel in ('.codex/hooks/dep.ts', 'shared/vocab.ts'):
            with self.subTest(rel=rel):
                original = (self.root/rel).read_text()
                (self.root/rel).write_text(original + '// changed\n')
                reasons = hp.pin_mismatches(self.pin, self.root)
                self.assertEqual(len(reasons), 1, reasons)
                self.assertIn(rel, reasons[0])
                (self.root/rel).write_text(original)

    def test_import_dropped_after_pinning_blocks(self):
        rel = '.codex/hooks/typecheck-on-edit.ts'
        (self.root/rel).write_text('// hook, no imports\n')
        (self.root/'.codex/hooks/dep.ts').unlink()
        reasons = hp.pin_mismatches(self.pin, self.root)
        self.assertTrue(any('.codex/hooks/dep.ts' in r and 'no longer a hook input' in r for r in reasons), reasons)

    def test_malformed_pin_returns_reasons_instead_of_raising(self):
        good = self.pin.read_text()
        first = good.splitlines()[0]
        cases = {
            'separator deleted': good.replace(first, first.replace('  ', '', 1), 1),
            'truncated line': good + first[:20] + '\n',
            'short hash': good.replace(first, first[1:], 1),
            'duplicate path': good + first + '\n',
        }
        for name, text in cases.items():
            with self.subTest(name):
                self.pin.write_text(text)
                reasons = hp.pin_mismatches(self.pin, self.root)
                self.assertTrue(reasons and 'malformed' in reasons[0], reasons)
        self.pin.write_bytes(b'\xff\xfe' + good.encode())
        reasons = hp.pin_mismatches(self.pin, self.root)
        self.assertTrue(reasons and 'unreadable' in reasons[0], reasons)

    def test_hook_changed_after_pinning_blocks(self):
        # The controls ran against the old bytes; they say nothing about the new ones.
        rel = '.codex/hooks/typecheck-on-edit.ts'
        (self.root/rel).write_text((self.root/rel).read_text() + ' ')
        reasons = hp.pin_mismatches(self.pin, self.root)
        self.assertEqual(len(reasons), 1, reasons)
        self.assertIn(rel, reasons[0])

    def test_pin_edited_by_one_byte_blocks(self):
        text = self.pin.read_text()
        self.pin.write_text(('1' if text[0] != '1' else '2') + text[1:])
        self.assertEqual(len(hp.pin_mismatches(self.pin, self.root)), 1)

    def test_missing_pin_or_unpinned_hook_blocks(self):
        self.assertTrue(hp.pin_mismatches(self.root/'absent', self.root))
        self.pin.write_text(''.join(self.pin.read_text().splitlines(True)[:-1]))
        self.assertIn('unpinned', hp.pin_mismatches(self.pin, self.root)[0])


@unittest.skipUnless(TASK, 'needs a hook_typecheck preflight record')
class DevGate(unittest.TestCase):
    def setUp(self):
        # Pin the hooks as installed, so these cases test the report alone.
        tmp = Path(tempfile.mkdtemp()); self.addCleanup(shutil.rmtree, tmp)
        self.pin = tmp/'hook-sha256'
        self.pin.write_text(hp.hook_pin())

    def gate(self, path):
        return hp.dev_gate(TASK, path, pin=self.pin)

    def test_stale_hook_pin_blocks_an_otherwise_passing_report(self):
        self.pin.write_text(self.pin.read_text().replace(hp.hook_pin().split()[0], '0' * 64, 1))
        reasons = self.gate(self.report())
        self.assertEqual(len(reasons), 1, reasons)
        self.assertIn(hp.hook_inputs()[0], reasons[0])

    def report(self, checks=None, task=TASK, revision=None, age_h=0, profile=None):
        tmp = Path(tempfile.mkdtemp()); self.addCleanup(shutil.rmtree, tmp)
        when = datetime.datetime.now(datetime.UTC) - datetime.timedelta(hours=age_h)
        if checks is None:
            checks = {p: {c: hp.result('verified', 'x') for c in hp.DEV} for p in hp.PROVIDERS}
        f = tmp/'dev.json'
        f.write_text(json.dumps(dict(generated_at=when.isoformat(), root=str(hp.ROOT), digest=hp.digests(), task=task,
                                     revision=revision or hp.record_for(TASK)['revision'],
                                     profile_digest=profile or hp.profile_digest(hp.record_for(TASK)), checks=checks)))
        return f

    def test_all_dev_checks_verified_passes(self):
        self.assertEqual(self.gate(self.report()), [])

    def test_report_without_dev_checks_blocks(self):
        # A normal-mode report proves nothing about the container path.
        normal = {p: {c: hp.result('verified', 'x') for c in hp.OFFLINE + hp.LIVE} for p in hp.PROVIDERS}
        reasons = self.gate(self.report(checks=normal))
        self.assertEqual(len(reasons), len(hp.DEV) * len(hp.PROVIDERS), reasons)

    def test_unsupported_codex_registration_blocks(self):
        checks = {p: {c: hp.result('verified', 'x') for c in hp.DEV} for p in hp.PROVIDERS}
        checks['codex']['dev_edit_feedback'] = hp.result('unsupported', 'matcher')
        self.assertEqual(self.gate(self.report(checks=checks)), ['codex.dev_edit_feedback: unsupported'])

    def test_other_task_revision_or_old_report_blocks(self):
        self.assertTrue(any('not' in r for r in self.gate(self.report(task='other'))))
        self.assertTrue(any('revision' in r for r in self.gate(self.report(revision='0'*40))))
        self.assertTrue(any('old' in r for r in self.gate(self.report(age_h=30))))

    def test_profile_changed_at_same_revision_blocks(self):
        # Same revision, different container settings: the probe never exercised the new profile.
        changed = dict(hp.record_for(TASK), image='some/other-image:latest')
        reasons = self.gate(self.report(profile=hp.profile_digest(changed)))
        self.assertEqual(len(reasons), 1, reasons)
        self.assertIn('preflight record', reasons[0])
        self.assertNotEqual(hp.profile_digest(changed), hp.profile_digest(hp.record_for(TASK)))

    def test_missing_report_blocks(self):
        self.assertTrue(self.gate(Path('/nonexistent/dev.json')))


class GeminiArm(unittest.TestCase):
    """The checks for the provider with a report of its own. Hooks are stand-ins that answer the way agy reads."""
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp()).resolve(); self.addCleanup(shutil.rmtree, self.tmp)
        self.d = self.tmp/'sessions/task'; (self.d/'src').mkdir(parents=True)
        self.log = self.tmp/'hooks.jsonl'

    def script(self, name, body):
        p = self.tmp/name
        p.write_text(f'import json, sys\nevent = json.load(sys.stdin)\n{body}\n')
        return shlex.join([sys.executable, str(p)])

    def test_events_have_agys_names_and_none_of_claude_codes(self):
        edit = hp.edit_payload('gemini', self.d, 's', 'a', 'b')
        self.assertEqual((edit['hookEventName'], edit['conversationId'], edit['toolCall']['name']), ('PostToolUse', 's', 'edit_file'))
        self.assertEqual(edit['toolCall']['args'], dict(Path=str(self.d/'src/probe.ts'), Target='a', Replacement='b'))
        stop = hp.stop_payload('gemini', self.d, 's')
        self.assertEqual((stop['hookEventName'], stop['continuationActive']), ('Stop', False))
        for event in (edit, stop):
            self.assertFalse({'hook_event_name', 'session_id', 'tool_name', 'tool_input'} & set(event))
        for provider in hp.PROVIDERS:
            self.assertEqual(hp.stop_payload(provider, self.d, 's')['hook_event_name'], 'Stop')

    def test_each_client_has_its_own_word_for_a_blocked_stop(self):
        for out, agy, others in ((dict(decision='continue'), 'block', 'allow'), (dict(decision='block'), 'allow', 'block'),
                                 ({'continue': False}, 'allow', 'block'), (dict(decision='allow'), 'allow', 'allow'), ({}, 'allow', 'allow')):
            with self.subTest(out):
                self.assertEqual(hp.stop_outcome(0, json.dumps(out), 'gemini'), agy)
                for provider in (None, *hp.PROVIDERS):
                    self.assertEqual(hp.stop_outcome(0, json.dumps(out), provider), others)
        self.assertEqual((hp.stop_outcome(2, '', 'gemini'), hp.stop_outcome(2, '', 'codex')), ('unclear', 'block'))
        self.assertEqual(hp.stop_outcome(1, json.dumps(dict(decision='continue')), 'gemini'), 'unclear')  # agy ignores a failed hook

    def test_an_answer_in_another_clients_words_is_no_feedback(self):
        untranslated = 'a = dict(hookSpecificOutput=dict(additionalContext=a["overwriteResult"])) if "overwriteResult" in a else a'
        edit, stop, rec = self.cycle(reword=untranslated)
        self.assertEqual([edit['status'], stop['status'], rec['status']], ['failed', 'verified', 'verified'], edit)
        for reword in ('a = dict(a, decision="block") if a.get("decision") == "continue" else a', 'a = dict(decision="continue", message=a["reason"]) if "reason" in a else a'):
            edit, stop, rec = self.cycle(reword=reword)
            self.assertEqual([edit['status'], stop['status'], rec['status']], ['verified', 'failed', 'verified'], stop)

    def cycle(self, stop_good='', edit_good='', timeout=30, edit_exit=0, stop_exit=2, reword=None):
        """edit_cycle() through the arm's own program and a list with the two type checks. The compiler is a stand-in: each
        script reports an error for a bad tree and runs the given statement on a good one."""
        checked, events = self.tmp/'checked', self.tmp/'trial.events'
        for f in (checked, events): f.unlink(missing_ok=True)
        said = 'dict(hookSpecificOutput=dict(hookEventName="PostToolUse", additionalContext="error TS2322"))'
        for name, bad, good in (('typecheck-on-edit.ts', f'print(json.dumps({said})); sys.exit({edit_exit})', edit_good),
                                ('typecheck-on-stop.ts', f'print(json.dumps(dict(decision="block", reason="error TS2322"))); sys.exit({stop_exit})', stop_good)):
            script(self.tmp/name, f'#!{sys.executable}\nimport json, pathlib, sys, time\ne = json.load(sys.stdin)\n'
                   f'open({str(checked)!r}, "a").write(e["hook_event_name"] + "\\n")\n'
                   f'if "bad" in pathlib.Path({str(self.d/"src/probe.ts")!r}).read_text():\n    {bad}\nelse:\n    {good or "pass"}\n')
        entry = lambda name: dict(hooks=[dict(type='command', command=str(self.tmp/name), timeout=timeout)])
        manifest = self.tmp/'manifest.json'
        manifest.write_text(json.dumps(dict(hooks=dict(
            PostToolUse=[dict(entry('typecheck-on-edit.ts'), matcher='apply_patch|Edit|Write')], Stop=[entry('typecheck-on-stop.ts')]))))
        cmd = hp.gemini.handler('minsky', events, self.d, manifest, 60)['command']
        if reword:  # the arm's program with a fault: it says the same in other words
            cmd = self.script('reworded.py', f'import subprocess\na = json.loads(subprocess.run({cmd!r}, shell=True, input=json.dumps(event), text=True, capture_output=True).stdout)\n{reword}\nprint(json.dumps(a))')
        calls = lambda: len(checked.read_text().split()) if checked.exists() else 0
        return hp.edit_cycle('gemini', self.d, cmd, cmd, dict(os.environ, MINSKY_STATE_DIR=str(self.tmp)), calls, self.log, events=events)

    def test_the_event_goes_through_the_translator_to_the_real_type_check(self):
        self.assertEqual([r['status'] for r in self.cycle()], ['verified'] * 3)

    def test_a_check_that_crashes_or_runs_out_of_time_on_the_fixed_tree_is_no_pass(self):
        """The arm's program answers `{}` with exit 0 in each of these cases, exactly as for a stop that was allowed."""
        for name, kw, says in (('stop crashes', dict(stop_good='sys.exit(1)'), 'typecheck-on-stop.ts left [1]'),
                               ('edit crashes', dict(edit_good='sys.exit(1)'), 'typecheck-on-edit.ts left [1]'),
                               ('stop too slow', dict(stop_good='time.sleep(20)', timeout=2), 'typecheck-on-stop.ts left no exit')):
            with self.subTest(name):
                edit, stop, rec = self.cycle(**kw)
                self.assertEqual([edit['status'], stop['status'], rec['status']], ['verified', 'verified', 'failed'], rec)
                self.assertIn(says, rec['detail'])

    def test_a_check_that_reports_the_error_and_then_crashes_is_no_pass_either(self):
        edit, stop, rec = self.cycle(edit_exit=1)
        self.assertEqual([edit['status'], stop['status'], rec['status']], ['failed', 'verified', 'verified'], edit)
        self.assertIn('typecheck-on-edit.ts left [1]', edit['detail'])
        edit, stop, rec = self.cycle(stop_exit=1)
        self.assertEqual([edit['status'], stop['status'], rec['status']], ['verified', 'failed', 'verified'], stop)
        self.assertIn('typecheck-on-stop.ts left [1]', stop['detail'])

    def test_a_program_that_never_starts_the_check_is_named(self):
        events = self.tmp/'trial.events'
        events.write_text(json.dumps(dict(event='Stop', file='typecheck-on-stop.ts', exit=0, out='')) + '\n')
        self.assertIsNone(hp.unproven(events, 0, 'Stop', 'typecheck-on-stop.ts', (0,)))
        self.assertIn('no exit', hp.unproven(events, 1, 'Stop', 'typecheck-on-stop.ts', (0,)))  # an earlier run proves nothing
        self.assertIn('no exit', hp.unproven(events, 0, 'PostToolUse', 'typecheck-on-stop.ts', (0,)))
        with open(events, 'a') as f: print(json.dumps(dict(bridge_failure='KeyError: x')), file=f)
        self.assertIn('KeyError', hp.unproven(events, 1, 'Stop', 'typecheck-on-stop.ts', (0,)))
        self.assertIsNone(hp.unproven(None, 0, 'Stop', 'typecheck-on-stop.ts', (0,)))  # the other arms: the command's own exit

    def test_the_main_checkout_guard_is_asked_about_the_real_path(self):
        """The arm's own program runs a list with a stand-in guard, which knows only paths in the main checkout, and a second
        hook. Only the guard's own refusal counts."""
        guard, other = self.tmp/'require-session-for-main-workspace-edits.ts', self.tmp/'check-generated-file-edit.ts'
        manifest, events = self.tmp/'manifest.json', self.tmp/'trial.events'
        manifest.write_text(json.dumps(dict(hooks=dict(PreToolUse=[dict(
            matcher='apply_patch|Edit|Write', hooks=[dict(type='command', command=str(p), timeout=30) for p in (guard, other)])]))))
        cmd = hp.gemini.handler('minsky', events, self.d, manifest, 60)['command']
        arm = dict(d=self.d, hook_env=dict(os.environ), events=events, hooks=dict(hooks=dict(PreToolUse=[dict(matcher='.*', hooks=[dict(command=cmd)])])))
        deny = 'dict(hookSpecificOutput=dict(hookEventName="PreToolUse", permissionDecision="deny", permissionDecisionReason="main"))'
        real, elsewhere = str(hp.ROOT/'harness-preflight-probe.ts'), str(hp.ROOT/'another-file.ts')
        for name, own, others, status, says in (('the guard refuses', real, elsewhere, 'verified', 'denied'), ('nobody refuses', elsewhere, elsewhere, 'failed', 'allowed'),
                                                ('another hook refuses', elsewhere, real, 'failed', 'not by the guard')):
            with self.subTest(name):
                for path, knows in ((guard, own), (other, others)):
                    script(path, f'#!{sys.executable}\nimport json, sys\nif {knows!r} in sys.stdin.read(): print(json.dumps({deny}))\n')
                r = hp.guard_check('gemini', arm, self.log)
                self.assertEqual(r['status'], status, r)
                self.assertIn(says, r['detail'])
        self.assertEqual(hp.guard_check('gemini', dict(arm, hooks=dict(hooks={})), self.log)['status'], 'failed')
        script(guard, f'#!{sys.executable}\nimport json\nprint(json.dumps({deny}))\n')
        with mock.patch.object(hp, 'run_hook', return_value=(0, json.dumps(dict(hookSpecificOutput=dict(permissionDecision='deny'))), '')):
            self.assertIn('allowed', hp.guard_check('gemini', arm, self.log)['detail'])

    def arm(self):
        with mock.patch.object(hp.shutil, 'which', lambda name: f'/bin/{name}'):
            return hp.build_minsky_arm('gemini', self.tmp/'work')

    def test_the_arm_is_read_from_the_files_the_client_staged(self):
        arm = self.arm(); d = arm['d']
        staged = json.loads((d/'.agents/hooks.json').read_text())['minsky']
        for event in ('PreToolUse', 'PostToolUse', 'Stop'):
            matcher, command = hp.configured(arm['hooks'], event, 'gemini_hooks.py')
            self.assertIn(command, json.dumps(staged[event]).replace('\\"', '"'), event)
            self.assertIn(' minsky ', command)
            if event != 'Stop':
                self.assertTrue(hp.names(matcher, 'edit_file'), event)
        edit_m, edit, stop = hp.typecheck_commands('gemini', arm['hooks'])
        self.assertTrue(edit_m and edit and stop)
        server = json.loads((d/'.agents/mcp_config.json').read_text())['mcpServers']['minsky']
        command, env = arm['mcp']
        self.assertEqual(command, [server['command'], *server['args']])
        self.assertLessEqual(server['env'].items(), env.items())
        self.assertEqual((env['HOME'], arm['hook_env']['HOME']), (str(hp.gemini.home_of(d)),) * 2)
        self.assertTrue(hp.hook_paths(arm['manifest']))

    def test_the_server_check_starts_the_staged_command(self):
        started = []
        with mock.patch.object(hp, 'mcp_check', lambda command, d, env, json_only: started.append((command, d, json_only)) or hp.result('verified', 'x')):
            arm = self.arm()
            self.assertEqual(hp.mcp_effective(arm)['status'], 'verified')
        self.assertEqual(started, [(arm['mcp'][0], arm['d'], True)])

    def offline(self, **patches):
        """offline() for Gemini without the database and the parts that need it."""
        @contextmanager
        def project(*a, **k): yield
        def in_project(provider, arm, r, tsgo, log):
            r.update({c: hp.result('verified', 'x') for c in ('mcp_call', 'edit_feedback', 'stop_block', 'recovery', 'workspace_guard')})
        with ExitStack() as stack:
            stack.enter_context(mock.patch.object(hp.client, 'project', project))
            stack.enter_context(mock.patch.object(hp, 'in_project', in_project))
            for name, value in patches.items(): stack.enter_context(mock.patch.object(hp, name, value))
            return hp.offline(Path(tempfile.mkdtemp(dir=self.tmp)), ('gemini',))

    def test_an_offline_run_records_every_check_the_gate_asks_for(self):
        report = self.offline()
        self.assertEqual(list(report), ['gemini'])
        self.assertEqual({c: r['status'] for c, r in report['gemini'].items()}, {c: 'verified' for c in hp.EXTRA_OFFLINE}, report)
        seen = []
        self.offline(freshness_check=lambda compiled, source, referenced: seen.append((compiled, referenced)) or hp.result('verified', 'x'))
        [(compiled, referenced)] = seen  # the list agy goes through, not the one program it starts
        self.assertEqual(compiled, hp.ROOT/'.codex/hooks')
        self.assertTrue({'typecheck-on-edit.ts', 'require-session-for-main-workspace-edits.ts'} <= {Path(p).name for p in referenced}, referenced)

    def test_a_policy_that_cannot_be_checked_is_named_and_blames_nothing_else(self):
        def broken(*a, **k): raise OSError('unreadable')
        r = self.offline(policy_check=broken)['gemini']
        self.assertEqual((r['stock_isolation']['status'], r['tool_policy']['status']), ('verified', 'failed'))
        self.assertIn('unreadable', r['tool_policy']['detail'])
        r = self.offline(build_minsky_arm=broken)['gemini']
        self.assertEqual({c: r[c]['status'] for c in hp.EXTRA_OFFLINE}, {c: 'verified' if c == 'stock_isolation' else 'failed' for c in hp.EXTRA_OFFLINE})

    def test_a_container_run_writes_the_report_its_gate_reads(self):
        record = dict(hp.record_for(TASK), status='supported')
        profile = types.SimpleNamespace(revision=record['revision'], image=record['image'])
        out = self.tmp/'pilot/harness'
        def dev_run(task, work, providers, grant): return profile, {p: {c: hp.result('verified', 'x') for c in hp.DEV} for p in providers}
        with mock.patch.object(hp, 'EVALS', self.tmp), mock.patch.object(hp, 'OUT', out), mock.patch.object(hp, 'dev_run', dev_run), \
                mock.patch.object(hp, 'record_for', lambda task: record), mock.patch.object(hp, 'credential_free', lambda data: True), mock.patch('builtins.print'):
            for provider, others in (('gemini', None), ('claude', 'gemini')):
                self.assertEqual(hp.dev_main('t', (provider,)), 0)
            self.assertEqual(sorted(p.name for p in out.glob('dev-*.json')), ['dev-t.gemini.json', 'dev-t.json'])
            self.assertEqual(list(json.loads((out/'dev-t.gemini.json').read_text())['checks']), ['gemini'])
            self.assertEqual(hp.dev_gate('t', pin=hp.HOOK_PIN, provider='gemini'), hp.pin_mismatches())

    def test_policy_check_names_what_was_let_through_or_refused_wrongly(self):
        home = hp.gemini.home_of(self.d)
        def against(body):
            (home/hp.gemini.POLICY).parent.mkdir(parents=True, exist_ok=True)
            cmd = self.script('policy.py', body)
            (home/hp.gemini.POLICY).write_text(json.dumps(dict(policy=dict(PreToolUse=[dict(matcher='.*', hooks=[dict(command=cmd)])]))))
            return hp.policy_check(dict(stock=(self.d, dict(os.environ))), self.log)
        open_door = against('print("{}")')
        self.assertEqual(open_door['status'], 'failed')
        for tool in ('search_web', 'read_file', 'run_command', 'invoke_subagent', 'call_mcp_tool'):
            self.assertIn(f'stock: {tool} let through', open_door['detail'])
        shut = against('print(json.dumps(dict(decision="deny", reason="x")))')
        self.assertIn('stock: edit_file refused', shut['detail'])
        self.assertIn('exit 3', against('sys.exit(3)')['detail'])
        other_words = against('print(json.dumps(dict(hookSpecificOutput=dict(permissionDecision="deny"))))')
        self.assertIn('stock: search_web let through', other_words['detail'])

    def test_the_real_policy_passes_in_both_arms(self):
        homes = {}
        for arm, on in (('minsky', True), ('stock', False)):
            d = self.tmp/arm/'sessions/task'; d.mkdir(parents=True)
            hp.gemini.make_home(hp.gemini.home_of(d), on, d)
            homes[arm] = (d, dict(os.environ, HOME=str(hp.gemini.home_of(d))))
        r = hp.policy_check(homes, self.log)
        self.assertEqual(r['status'], 'verified', r['detail'])

    def test_stock_isolation_names_a_leak(self):
        self.assertEqual(hp.stock_gemini(self.tmp/'clean')['status'], 'verified')
        make = hp.gemini.make_home
        def leaky(home, minsky, d):
            make(home, minsky, d)
            (home/'.gemini/GEMINI.md').write_text('rules')
            (d/'AGENTS.md').write_text('rules')
        with mock.patch.object(hp.gemini, 'make_home', leaky):
            r = hp.stock_gemini(self.tmp/'leaky')
        self.assertEqual(r['status'], 'failed')
        self.assertIn('.gemini/GEMINI.md in the home folder', r['detail'])
        self.assertIn('AGENTS.md in checkout', r['detail'])
        files = client.gemini_files
        with mock.patch.object(hp.client, 'gemini_files', lambda d, full, env, log: files(d, True, env, log)), \
                mock.patch.object(hp.shutil, 'which', lambda name: f'/bin/{name}'):  # the client stages Minsky in both arms
            self.assertIn('.agents in checkout', hp.stock_gemini(self.tmp/'both')['detail'])

    def test_instructions_need_every_section_uncut(self):
        rules = self.d/'.agents/rules'; rules.mkdir(parents=True)
        for i, text in enumerate(hp.gemini.rules_files((hp.ROOT/'AGENTS.md').read_text()), 1):
            (rules/f'minsky-{i}.md').write_text(text)
        self.assertEqual(hp.gemini_instructions(self.d)['status'], 'verified')
        first = sorted(rules.glob('minsky-*.md'))[0]; whole = first.read_text()
        first.write_text(whole.replace('trigger: always_on', 'trigger: manual'))
        self.assertEqual(hp.gemini_instructions(self.d)['status'], 'failed')
        body = [l for l in whole.split('\n---\n', 1)[1].splitlines() if l and not l.startswith('#')]
        for lost in (body[0], body[-1]):
            first.write_text(whole.replace(lost, '', 1))  # the headings are all still there
            self.assertEqual(hp.gemini_instructions(self.d)['status'], 'failed', lost)
        first.write_text(whole + 'x' * hp.gemini.RULES_FILE_BYTES)
        self.assertEqual(hp.gemini_instructions(self.d)['status'], 'failed')
        first.unlink()
        self.assertEqual(hp.gemini_instructions(self.d)['status'], 'failed')

    def test_its_reports_are_files_of_their_own(self):
        self.assertNotEqual(hp.report_path('gemini'), hp.report_path())
        self.assertNotEqual(hp.dev_path('t', 'gemini'), hp.dev_path('t'))
        for provider in (None, *hp.PROVIDERS):
            self.assertEqual((hp.report_path(provider), hp.dev_path('t', provider)), (hp.report_path(), hp.dev_path('t')))

    def test_each_gate_judges_only_its_own_providers(self):
        ok = hp.result('verified', 'x')
        base = dict(generated_at=datetime.datetime.now(datetime.UTC).isoformat(), root=str(hp.ROOT), digest=hp.digests())
        own, both = self.tmp/'own.json', self.tmp/'both.json'
        own.write_text(json.dumps(dict(base, checks=dict(gemini={c: ok for c in hp.EXTRA_OFFLINE}))))
        both.write_text(json.dumps(dict(base, checks={p: {c: ok for c in hp.OFFLINE + hp.LIVE} for p in hp.PROVIDERS})))
        self.assertEqual((hp.gate(own, provider='gemini'), hp.gate(both)), ([], []))
        self.assertEqual(hp.gate(both, provider='gemini'), [f'gemini.{c}: missing' for c in hp.EXTRA_OFFLINE])
        self.assertEqual(len(hp.gate(own)), len(hp.PROVIDERS) * len(hp.OFFLINE + hp.LIVE))
        for reasons in (hp.gate, lambda path, **k: hp.dev_gate('t', path, **k)):  # the hint must name a run that clears it
            self.assertIn('--provider gemini', reasons(self.tmp/'none.json', provider='gemini')[0])
            self.assertNotIn('--provider', reasons(self.tmp/'none.json')[0])

    def test_the_command_line_takes_it_without_dev_and_refuses_the_rest(self):
        for argv in (['--provider', 'claude'], ['--provider', 'gemini', '--live'], ['gate', '--provider', 'codex']):
            with self.subTest(argv), mock.patch('sys.stderr'), self.assertRaises(SystemExit):
                hp.main(argv)
        with mock.patch.object(hp, 'gate', return_value=[]) as gate:
            self.assertEqual(hp.main(['gate', '--provider', 'gemini']), 0)
        gate.assert_called_once_with(hp.report_path('gemini'), provider='gemini')
        with mock.patch.object(hp, 'dev_gate', return_value=['x']) as gate, mock.patch('sys.stderr'):
            self.assertEqual(hp.main(['dev-gate', 't', '--provider', 'gemini']), 1)
        gate.assert_called_once_with('t', provider='gemini')


if __name__ == '__main__':
    unittest.main()
