"""Regression tests for the mt#5487 probe. Offline: real Codex exec-server and real CLIs, no model, no network.

Run from evals/: `uv run --locked --offline python -m unittest feasibility.native.test_native`.
Needs macOS sandbox-exec and the codex CLI; the CLI class also needs claude. Each class skips when its tools are
missing. The CLI class takes about 70 seconds, most of it Claude Code waiting out its blocked network at start-up.
"""
import base64, copy, json, os, shutil, socket, subprocess, sys, tempfile, threading, time, unittest
from pathlib import Path
from feasibility import host_exec as hx
from feasibility.native import clis, probe
from feasibility.native.broker import request
from feasibility.native.route_hook import decide
from feasibility.native.summary import CHECKOUT, leaks, sanitize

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

    def test_contract_parity_through_both_edges(self):
        # Bytes, env and timeout mean the same thing whichever provider edge carries them.
        for r in self.trials:
            self.assertEqual([k for k, v in r['contract'].items() if not v], [], r['provider'])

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


@unittest.skipUnless(HAVE_CODEX, 'needs macOS sandbox-exec and the codex CLI')
class Lifecycle(unittest.TestCase):
    """Revocation against a raw exec-server session that is being admitted at the same moment."""

    def test_revoke_waits_for_an_admission_in_progress(self):
        with tempfile.TemporaryDirectory(prefix='mt5487-') as td:
            lease = probe.Lease(hx.FIXTURES/'python-src', Path(td).resolve())
            broker, real = lease.broker, lease.broker.popen
            entered = threading.Event()

            def slow_popen(*a, **k):
                entered.set()
                time.sleep(0.5)  # revoke() is called inside this window
                return real(*a, **k)
            broker.popen = slow_popen
            client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                client.connect(str(lease.socket))
                client.sendall(b'{"op": "exec_server"}\n')
                self.assertTrue(entered.wait(10))
                result = broker.revoke()
                # Once revoke() returns, no backend admitted before the cutoff may still be running.
                self.assertEqual(result['raw_sessions_killed'], 1)
                self.assertEqual([p for p in broker.raw_sessions if p.poll() is None], [])
            finally:
                client.close()
                lease.close()

    def test_no_admission_after_revoke(self):
        with tempfile.TemporaryDirectory(prefix='mt5487-') as td:
            lease = probe.Lease(hx.FIXTURES/'python-src', Path(td).resolve())
            try:
                lease.broker.revoke()
                with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as c:
                    c.settimeout(10)
                    c.connect(str(lease.socket))
                    c.sendall(b'{"op": "exec_server"}\n')
                    self.assertEqual(c.recv(10), b'')  # closed with nothing behind it
                self.assertEqual(lease.broker.raw_sessions, [])
            finally:
                lease.close()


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

    def test_checkout_path_is_a_leak(self):
        self.assertIn('checkout path', leaks(json.dumps({'x': f'{CHECKOUT}/evals/x.py'})))
        self.assertIn('checkout path', leaks('~/.local/state/minsky/sessions/ad4894de-5c5e-4b74/evals'))
        self.assertEqual(leaks(json.dumps(sanitize({'x': f'{CHECKOUT}/evals/x.py'}))), [])

    def test_cli_checks_require_positive_evidence(self):
        good = json.loads((HERE/'summary.json').read_text())['clis']
        self.assertEqual(clis.clis_failures(good), [])
        cases = {
            'codex.lease.host_fs_refused': lambda c: c['codex']['lease'].update(host_fs_read='error: timeout'),
            'codex.lease.host_exec_refused': lambda c: c['codex']['lease'].update(command_exec='error: timeout'),
            'claude.routed.mcp_status': lambda c: c['claude']['routed']['mcp_servers'].pop('lease_unlisted'),
            'claude.routed.hooks_in_lease': lambda c: c['claude']['routed'].update(hooks_ran_in_lease=False),
            'claude.routed.tools': lambda c: c['claude']['routed']['tools'].remove('mcp__lease__exec'),
            'claude.routed.init_seen': lambda c: c['claude']['routed'].update(init_s=None),
            'claude.control.hooks_on_host': lambda c: c['claude']['control'].update(hooks_ran_on_host=False),
            'codex.lease.environment_ready': lambda c: c['codex']['lease'].update(environment_status=None),
        }
        for name, mutate in cases.items():
            bad = copy.deepcopy(good)
            mutate(bad)
            self.assertIn(name, clis.clis_failures(bad), name)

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
        # A host script is unreadable from inside the lease.
        self.assertEqual(r['hook_host_script'], ['Operation not permitted', 'rc=2'])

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
