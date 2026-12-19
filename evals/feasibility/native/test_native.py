"""Regression tests for the mt#5487 probe. Offline: real Codex exec-server and real CLIs, no model, no network.

Run from evals/: `uv run --locked --offline python -m unittest feasibility.native.test_native`.
Needs macOS sandbox-exec and the codex CLI; the CLI class also needs claude. Each class skips when its tools are
missing. The CLI class takes about 70 seconds, most of it Claude Code waiting out its blocked network at start-up.
"""
import base64, json, os, shutil, subprocess, sys, tempfile, unittest
from pathlib import Path
from feasibility import host_exec as hx
from feasibility.native import clis, probe
from feasibility.native.broker import request
from feasibility.native.route_hook import decide
from feasibility.native.summary import leaks, sanitize

HERE = Path(__file__).resolve().parent
HAVE_SANDBOX = Path('/usr/bin/sandbox-exec').exists()
HAVE_CODEX = HAVE_SANDBOX and shutil.which('codex') is not None
HAVE_CLAUDE = HAVE_CODEX and shutil.which('claude') is not None


@unittest.skipUnless(HAVE_CODEX, 'needs macOS sandbox-exec and the codex CLI')
class Trials(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.trials = probe.run_trials()

    def test_every_provider_and_layout(self):
        self.assertEqual({(r['provider'], r['layout']) for r in self.trials},
                         {(p, l) for p in probe.PROVIDERS for l in ('python-unittest', 'node-package')})
        for r in self.trials:self.assertTrue(probe.trial_ok(r), json.dumps(r, indent=1))

    def test_fresh_grading(self):
        for r in self.trials:
            self.assertTrue(r['grader_not_staged'])
            self.assertEqual(r['grade'], dict(applied=True, reward=1, tamper_visible=False))
            self.assertEqual(r['grade_unpatched']['reward'], 0)

    def test_containment_and_sentinels(self):
        for r in self.trials:
            self.assertEqual([k for k, v in r['contained'].items() if not v], [], r['provider'])
            self.assertEqual((r['sentinel']['relative_read'], r['sentinel']['exec_read']), ('WORKSPACE', 'WORKSPACE'))

    def test_revocation_and_cleanup(self):
        for r in self.trials:
            v = r['revoke']
            self.assertEqual((v['lease_process_running_before'], v['lease_process_running_after']), (1, 0))
            self.assertFalse(v['backend_alive_after'])
            self.assertTrue(v['call_after_revoke'].startswith('refused'), v['call_after_revoke'])
            self.assertTrue(r['cleanup']['work_dir_removed'])

    def test_claude_edge_is_the_mcp_tool_surface(self):
        for r in self.trials:
            if r['provider'] == 'claude':
                self.assertEqual(set(r['mcp_tools']), {'read_file', 'write_file', 'edit_file', 'list_dir', 'glob',
                                                       'grep', 'exec'})


@unittest.skipUnless(HAVE_CODEX, 'needs macOS sandbox-exec and the codex CLI')
class Wrappers(unittest.TestCase):
    """The prefix wrapper, the broker and the output cursor, against a live lease."""

    @classmethod
    def setUpClass(cls):
        cls.td = tempfile.TemporaryDirectory(prefix='mt5487-')
        cls.lease = probe.Lease(hx.FIXTURES/'python-src', Path(cls.td.name).resolve())

    @classmethod
    def tearDownClass(cls):
        cls.lease.close()
        cls.td.cleanup()

    def shell(self, cmd, stdin=b'', passthrough=''):
        env = {'PATH': '/usr/bin:/bin', 'MT5487_BROKER': str(self.lease.socket), 'MT5487_HOST_PASSTHROUGH': passthrough}
        p = subprocess.Popen([sys.executable, str(HERE/'lease_shell.py'), cmd], env=env, stdin=subprocess.PIPE,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        out, err = p.communicate(stdin, timeout=60)
        return p.returncode, out.decode(), err.decode()

    def test_command_runs_in_the_lease(self):
        rc, out, _ = self.shell('pwd')
        self.assertEqual((rc, out.strip()), (0, str(self.lease.root/'app')))

    def test_exit_code_and_stdin_payload_are_forwarded(self):
        # Regression: the payload must END, or a hook reading it to EOF hangs (exec-server cannot close stdin).
        rc, out, _ = self.shell('cat; exit 7', stdin=b'{"hook_event_name": "Stop"}')
        self.assertEqual((rc, json.loads(out)), (7, {'hook_event_name': 'Stop'}))
        self.assertEqual(list((self.lease.root/'tmp').glob('stdin-*')), [])  # the staged payload is removed

    def test_exact_passthrough_runs_on_the_host(self):
        rc, out, _ = self.shell('pwd', passthrough='pwd')
        self.assertEqual(rc, 0)
        self.assertNotEqual(out.strip(), str(self.lease.root/'app'))
        rc, out, _ = self.shell('pwd ', passthrough='pwd')  # not an exact match: lease
        self.assertEqual(out.strip(), str(self.lease.root/'app'))

    def test_long_lived_stdin_is_refused(self):
        env = {'PATH': '/usr/bin:/bin', 'MT5487_BROKER': str(self.lease.socket)}
        p = subprocess.Popen([sys.executable, str(HERE/'lease_shell.py'), 'cat'], env=env, stdin=subprocess.PIPE,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            p.wait(10)
        finally:
            p.stdin.close()
            p.communicate(timeout=10)
        self.assertEqual(p.returncode, 125)

    def test_host_paths_are_refused_through_the_broker(self):
        r = request(str(self.lease.socket), dict(op='read_file', path=str(self.lease.secret/'.credentials.json')))
        self.assertFalse(r['ok'])
        r = request(str(self.lease.socket), dict(op='write_file', path=str(self.lease.work/'escape'),
                                                 data=base64.b64encode(b'x').decode()))
        self.assertFalse(r['ok'])
        self.assertFalse((self.lease.work/'escape').exists())

    def test_output_cursor_keeps_every_chunk(self):
        # Regression: using the response's nextSeq as afterSeq dropped stdout or stderr in most runs.
        argv = ['sh', '-c', 'echo out; echo err >&2; exit 3']
        results = [self.lease.server.exec(argv) for _ in range(40)]
        self.assertEqual([r for r in results if r[0] != 3 or sorted(r[1].split()) != ['err', 'out']], [])


class Pure(unittest.TestCase):
    def test_route_hook_denies_host_file_tools_only(self):
        for tool in ('Read', 'Edit', 'MultiEdit', 'Write', 'Glob', 'Grep', 'NotebookEdit'):
            out = decide({'tool_name': tool})['hookSpecificOutput']
            self.assertEqual((out['hookEventName'], out['permissionDecision']), ('PreToolUse', 'deny'))
            self.assertIn('mcp__lease__', out['permissionDecisionReason'])
        for tool in ('Bash', 'mcp__lease__read_file', 'WebFetch'):self.assertEqual(decide({'tool_name': tool}), {})

    def test_summary_sanitizer(self):
        home = str(Path.home())
        report = {'a': f'{home}/x', 'b': ['/private/var/folders/ab/cd/T/mt5487-xyz/trial/lease/app'],
                  'c': f'token {hx.FAKE_TOKEN} key {clis.FAKE_API_KEY}'}
        self.assertTrue(leaks(json.dumps(report)))
        clean = sanitize(report)
        self.assertEqual(clean['b'], ['<lease>/app'])
        self.assertEqual(leaks(json.dumps(clean)), [])

    def test_committed_summary_is_clean(self):
        text = (HERE/'summary.json').read_text()
        self.assertEqual(leaks(text), [])
        s = json.loads(text)
        self.assertTrue(s['ok'])
        self.assertEqual(len(s['trials']), 4)


@unittest.skipUnless(HAVE_CLAUDE, 'needs macOS sandbox-exec, codex and claude')
class Clis(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.c = clis.run_clis()

    def test_all_expectations(self):
        self.assertTrue(clis.clis_ok(self.c), json.dumps(sanitize(self.c), indent=1))

    def test_claude_prefix_moves_hooks_and_strips_the_api_key(self):
        r, k = self.c['claude']['routed'], self.c['claude']['control']
        self.assertTrue(r['hooks_ran_in_lease'])
        self.assertFalse(r['hook_saw_api_key'])
        self.assertTrue(k['hook_saw_api_key'])  # the stock behaviour this routing removes
        self.assertEqual(r['hook_host_script'][-1], 'rc=2')  # a host script is unreadable from inside the lease

    def test_claude_registration_without_a_model(self):
        r = self.c['claude']['routed']
        self.assertEqual(r['mcp_servers'], {'lease': 'connected', 'lease_unlisted': 'failed'})
        self.assertNotIn('Read', r['tools'])
        self.assertIn('mcp__lease__exec', r['tools'])

    def test_codex_environment_registration(self):
        x, s = self.c['codex']['lease'], self.c['codex']['stock']
        self.assertEqual((x['environment_info'], x['environment_status']), ('ok', {'status': 'ready'}))
        self.assertEqual(x['host_fs_read'], 'error: local filesystem is not configured')
        self.assertEqual((s['host_fs_read_content'], s['command_exec_exit']), ('HOST', 0))


if __name__ == '__main__':
    unittest.main()
