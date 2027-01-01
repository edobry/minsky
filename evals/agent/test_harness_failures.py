"""Credential and tool failures of the harness (mt#5815). No model, Docker, network or real login.

The outside is replaced by shell scripts in a temporary PATH and by a temporary HOME, and the rest of
the operator's environment is cleared, so nothing here reads the operator's own credentials or writes
where an exported setting points. The settings that `client` takes from the environment at import
(HARBOR_DEV, HARBOR_EFFORT, HARBOR_CLIENT_TIMEOUT) are put back to its defaults for each test. A stand-in
for a client writes a line to `sessions` when a model session would have started, which is how a test
shows that a bad login stops before the model does.
"""
import json, os, shutil, subprocess as sp, tempfile, unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from agent import client, harness_preflight as hp, task_preflight as tp

GOOD_AUTH = dict(authMethod='claude.ai', subscriptionType='max', apiProvider='firstParty')
INIT = dict(type='system', subtype='init', session_id='s1', model='claude-haiku', apiKeySource='none',
            tools=['Read'], mcp_servers=[])
METER = dict(type='rate_limit_event', rate_limit_info=dict(isUsingOverage=False, overageEnabled=False))
RESULT = dict(type='result', subtype='success', is_error=False, num_turns=2, result='done')


class Sandbox(unittest.TestCase):
    """A temporary HOME and a PATH that holds only the stand-ins a test writes. They call /bin tools by full path."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp()).resolve()
        self.addCleanup(shutil.rmtree, self.tmp)
        self.bin, self.home = self.tmp/'bin', self.tmp/'home'
        self.bin.mkdir()
        self.home.mkdir()
        self.sessions = self.tmp/'sessions.log'
        self.env = dict(HOME=str(self.home), PATH=str(self.bin))
        # client read these three from the environment when it was imported, before anything here could clear it,
        # so each is put back to client's default. The classes that start a trial set LEVEL and MODEL themselves.
        settings = [mock.patch.object(client, name, value)
                    for name, value in (('DEV', False), ('EFFORT', 'high'), ('TIMEOUT', 1100))]
        for patch in (mock.patch.dict(os.environ, self.env, clear=True), mock.patch.dict(client.RECORD, clear=True),
                      *settings):
            patch.start()
            self.addCleanup(patch.stop)

    def tool(self, name, body):
        path = self.bin/name
        path.write_text('#!/bin/sh\n' + body)
        path.chmod(0o755)
        return path

    def says(self, name, text='', code=0, extra=''):
        (self.tmp/f'{name}.out').write_text(text)
        return self.tool(name, f'{extra}/bin/cat "{self.tmp}/{name}.out"\nexit {code}\n')


class ClaudeCredentials(Sandbox):
    def setUp(self):
        super().setUp()
        self.d = self.tmp/'trial/sessions/task'
        self.d.mkdir(parents=True)
        self.base = self.tmp/'trial/agent'
        self.account()
        for name, value in (('LEVEL', 'haiku'), ('MODEL', 'haiku')):
            patch = mock.patch.object(client, name, value)
            patch.start()
            self.addCleanup(patch.stop)

    def account(self, extra_usage=False):
        (self.home/'.claude.json').write_text(json.dumps(dict(oauthAccount=dict(hasExtraUsageEnabled=extra_usage))))

    def claude(self, auth=json.dumps(GOOD_AUTH), code=0):
        (self.tmp/'auth.json').write_text(auth)
        stream = ''.join(json.dumps(e)+'\n' for e in (INIT, METER, RESULT))
        (self.tmp/'stream').write_text(stream)
        self.tool('claude', f'''case "$1" in
  auth) /bin/cat "{self.tmp}/auth.json"; exit {code};;
  --version) echo "claude 9.9.9";;
  *) echo "$1" >> "{self.sessions}"; /bin/cat "{self.tmp}/stream";;
esac
''')

    def launch(self):
        return client.claude(self.d, False, self.env, self.base, 'prompt')

    def refuses(self, error):
        with self.assertRaises(error):
            self.launch()
        self.assertFalse(self.sessions.exists(), 'a model session was started')

    def test_good_login_starts_one_session_and_scores_it(self):
        self.claude()
        self.assertEqual(self.launch()['status'], 'success')
        self.assertEqual(self.sessions.read_text(), '-p\n')
        self.assertIs(client.RECORD['subscription_only'], True)

    def test_expired_login_stops_before_the_model(self):
        self.claude(auth='Not logged in', code=1)
        self.refuses(sp.CalledProcessError)

    def test_unreadable_login_status_stops_before_the_model(self):
        self.claude(auth='Not logged in')
        self.refuses(ValueError)

    def test_any_login_but_a_first_party_max_subscription_is_refused(self):
        for field, value in (('authMethod', 'api_key'), ('subscriptionType', 'pro'), ('apiProvider', 'bedrock')):
            with self.subTest(field):
                self.claude(auth=json.dumps(dict(GOOD_AUTH, **{field: value})))
                self.refuses(AssertionError)

    def test_extra_usage_enabled_is_refused(self):
        self.claude()
        self.account(extra_usage=True)
        self.refuses(AssertionError)

    def test_missing_account_file_is_refused(self):
        self.claude()
        (self.home/'.claude.json').unlink()
        self.refuses(FileNotFoundError)

    def test_absent_client_is_refused(self):
        self.refuses(FileNotFoundError)

    def test_a_refused_login_still_leaves_a_metrics_record(self):
        for auth, code, outcome in ((json.dumps(dict(GOOD_AUTH, authMethod='api_key')), 0, 'harness_invalid'),
                                    ('Not logged in', 1, 'infra_error')):
            with self.subTest(outcome):
                client.RECORD.clear()
                self.claude(auth=auth, code=code)
                with self.assertRaises((AssertionError, sp.CalledProcessError)):
                    client.run_trial(self.d, self.base, 'prompt', self.env, False, session=client.claude)
                row = json.loads(self.base.with_suffix('.metrics').read_text())
                self.assertEqual(row['outcome'], outcome)
                self.assertIsNone(row['actual_spend_usd'])  # nothing confirmed, so no zero is claimed


class CodexCredentials(Sandbox):
    def setUp(self):
        super().setUp()
        self.codex = self.home/'.codex'
        self.codex.mkdir()
        (self.codex/'hooks.json').write_text('{}')
        self.auth(json.dumps(dict(auth_mode='chatgpt')))
        self.says('codex', 'Logged in using ChatGPT\n')
        self.runs = 0

    def auth(self, text):
        (self.codex/'auth.json').write_text(text)

    def setup_codex(self):
        self.runs += 1
        d = self.tmp/f'trial{self.runs}/sessions/task'
        d.mkdir(parents=True)
        client.setup(d, False, dict(self.env), d/'events')

    def test_good_login_passes(self):
        self.setup_codex()

    def test_missing_credential_file_is_refused(self):
        (self.codex/'auth.json').unlink()
        with self.assertRaises(FileNotFoundError):
            self.setup_codex()

    def test_api_key_login_file_is_refused(self):
        self.auth(json.dumps(dict(auth_mode='apikey')))
        with self.assertRaises(AssertionError):
            self.setup_codex()

    def test_malformed_credential_file_is_refused(self):
        self.auth('{"auth_mode": ')
        with self.assertRaises(ValueError):
            self.setup_codex()

    def test_expired_login_is_refused(self):
        for text, code in (('Not logged in\n', 1), ('Logged in using an API key\n', 0),
                           ('Logged in using ChatGPT\n', 1)):
            with self.subTest(text=text, code=code):
                self.says('codex', text, code)
                with self.assertRaises(AssertionError):
                    self.setup_codex()

    def test_absent_client_is_refused(self):
        (self.bin/'codex').unlink()
        with self.assertRaises(FileNotFoundError):
            self.setup_codex()


class CodexTrial(Sandbox):
    """client.codex() is the path that would launch the model, so a bad login is tried through it too."""

    def setUp(self):
        super().setUp()
        (self.home/'.codex').mkdir()
        (self.home/'.codex/hooks.json').write_text('{}')
        (self.home/'.codex/auth.json').write_text(json.dumps(dict(auth_mode='chatgpt')))
        for name, value in (('LEVEL', 'luna'), ('MODEL', 'gpt-6-luna')):
            patch = mock.patch.object(client, name, value)
            patch.start()
            self.addCleanup(patch.stop)
        self.d = self.tmp/'trial/sessions/task'
        self.d.mkdir(parents=True)

    def codex(self, login_code):
        self.tool('codex', f'''case "$1" in
  login) echo "Logged in using ChatGPT"; exit {login_code};;
  --version) echo "codex 9.9.9";;
  *) echo "$1" >> "{self.sessions}";;
esac
''')
        return client.codex(self.d, False, dict(self.env), self.tmp/'trial/agent', 'prompt')

    def test_good_login_launches_and_an_unmetered_session_is_not_scored(self):
        with self.assertRaisesRegex(client.HarnessInvalid, 'subscription-only'):
            self.codex(0)
        self.assertEqual(self.sessions.read_text(), 'exec\n')

    def test_expired_login_stops_before_the_model(self):
        with self.assertRaises(AssertionError):
            self.codex(1)
        self.assertFalse(self.sessions.exists(), 'a model session was started')


class AbsentOrFailingTools(Sandbox):
    def test_client_version_is_unavailable_not_empty(self):
        self.assertEqual(client.version(['claude', '--version']), client.acct.UNAVAILABLE)
        self.says('claude', '', 1)
        self.assertEqual(client.version(['claude', '--version']), client.acct.UNAVAILABLE)

    def test_revision_without_git_is_unavailable_and_not_called_clean(self):
        rev = client.minsky_revision()
        self.assertEqual(rev['head'], client.acct.UNAVAILABLE)
        self.assertIsNone(rev['dirty'])

    def test_credential_scan_passes_only_on_exit_zero(self):
        self.assertFalse(hp.credential_free(b'x'), 'no scanner installed')
        for code, clean in ((0, True), (1, False), (2, False), (127, False)):
            with self.subTest(code=code):
                self.tool('minsky', f'exit {code}\n')
                self.assertIs(hp.credential_free(b'x'), clean)

    def test_evidence_is_dropped_when_the_scan_finds_or_fails(self):
        self.tool('minsky', 'if /usr/bin/grep -q FLAGGED; then exit 1; fi\nexit 0\n')
        work, dest = self.tmp/'work', self.tmp/'evidence'
        (work/'minsky-home').mkdir(parents=True)
        (work/'clean.jsonl').write_text('{}\n')
        (work/'flagged.jsonl').write_text('FLAGGED\n')
        (work/'auth.json').write_text('{}')
        (work/'minsky-home/inner.jsonl').write_text('{}\n')
        (work/'link.jsonl').symlink_to(work/'clean.jsonl')
        self.assertEqual(hp.save_evidence(work, dest), (['clean.jsonl'], ['flagged.jsonl']))
        self.assertEqual([p.name for p in dest.iterdir()], ['clean.jsonl'])

    def test_server_that_exits_with_an_error_is_a_failed_check(self):
        # It reads all four requests before it exits, so the check is never still writing to a closed pipe.
        s = self.tool('server', 'for n in 1 2 3 4; do read -r line; done\necho "cannot open database" >&2\nexit 3\n')
        r = hp.mcp_check([str(s)], self.tmp, timeout=2)
        self.assertEqual(r['status'], 'failed')
        self.assertIn('no tools listed', r['detail'])
        self.assertIn('cannot open database', r['evidence']['stderr'])

    def test_arm_without_a_server_fails(self):
        self.assertEqual(hp.mcp_effective(dict(mcp=None))['status'], 'failed')

    def guard(self, command):
        hooks = {} if command is None else dict(hooks=dict(PreToolUse=[dict(matcher='Edit', hooks=[dict(command=command)])]))
        return hp.guard_check('claude', dict(hooks=hooks, d=self.tmp, hook_env=self.env), self.tmp/'hooks.jsonl')

    def test_guard_must_exist_run_and_deny(self):
        name = 'require-session-for-main-workspace-edits.ts'
        self.assertIn('configures no', self.guard(None)['detail'])
        absent = self.guard(f'{self.tmp}/nowhere/{name}')
        self.assertEqual((absent['status'], absent['evidence']['exit']), ('failed', 127))
        allows = self.tool(name, 'exit 0\n')
        self.assertEqual(self.guard(str(allows))['status'], 'failed')
        denies = self.tool(name, 'echo \'{"permissionDecision": "deny"}\'\n')
        self.assertEqual(self.guard(str(denies))['status'], 'verified')

    def test_hook_that_cannot_be_started_is_not_a_block(self):
        rc, out, err = hp.run_hook('true', {}, self.tmp/'absent-dir', self.env)
        self.assertEqual(rc, -1)
        self.assertTrue(err)
        self.assertNotEqual(hp.stop_outcome(rc, out), 'block')

    PROFILE = SimpleNamespace(check=['check'], test=['test'], runner='jest')
    NO_DAEMON = 'Cannot connect to the Docker daemon\n'

    def test_failing_docker_is_not_a_passing_test_run(self):
        self.says('docker', self.NO_DAEMON, 1)
        with self.assertRaisesRegex(tp.Failed, 'Empty or unreadable'):
            tp.run_tests('c', self.PROFILE, [], 'unchanged')

    def test_a_check_command_that_cannot_start_is_a_crash(self):
        self.says('docker', 'exec: tsc: not found\n', 127)
        with self.assertRaisesRegex(tp.Failed, 'crashed'):
            tp.check_diagnostics('c', self.PROFILE, 'baseline')

    def test_known_gap_a_docker_failure_with_exit_1_reads_as_checker_output(self):
        # A recorded fault, pinned and not repaired here: exit codes 0, 1 and 2 are all taken as the checker's own,
        # so Docker's own failure with exit 1 comes back as diagnostics. When the harness tells them apart, this
        # test is the one to change.
        self.says('docker', self.NO_DAEMON, 1)
        self.assertEqual(tp.check_diagnostics('c', self.PROFILE, 'baseline'), (1, self.NO_DAEMON))

    def test_unreadable_suite_checkout_is_named(self):
        self.tool('git', 'echo "fatal: not a git repository" >&2\nexit 128\n')
        (self.tmp/'suite').mkdir()  # the real checkout is not committed, so a fresh clone has none
        with mock.patch.object(tp, 'SUITE', self.tmp/'suite/v2/tasks'), \
                self.assertRaisesRegex(tp.Failed, 'Cannot read the pinned suite .*not a git repository'):
            tp.pinned('ls-tree')


if __name__ == '__main__':
    unittest.main()
