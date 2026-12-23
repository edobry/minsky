"""Regression tests for the mt#5487 probe. Offline: real Codex exec-server and real CLIs, no model, no network.

Run from evals/: `uv run --locked --offline python -m unittest feasibility.native.test_native`.
Needs macOS sandbox-exec and the codex CLI; the CLI class also needs claude. Each class skips when its tools are
missing. The CLI class takes about 70 seconds, most of it Claude Code waiting out its blocked network at start-up.
"""
import base64, copy, gc, json, os, shutil, signal, socket, subprocess, sys, tempfile, threading, time, unittest
import warnings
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
    """Revocation of raw exec-server sessions: admission races, running commands, uncooperative servers."""

    def lease(self, td, **options):
        return probe.Lease(hx.FIXTURES/'python-src', Path(td).resolve(), **options)

    @staticmethod
    def count(pattern):
        out = subprocess.run(['pgrep', '-f', pattern], capture_output=True, text=True).stdout
        return len(out.split())

    @staticmethod
    def raw_client(lease):
        c = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        c.settimeout(30)
        c.connect(str(lease.socket))
        c.sendall(b'{"op": "exec_server"}\n')
        return c

    @staticmethod
    def rpc(c, rfile, rid, method, params):
        c.sendall((json.dumps({'id': rid, 'method': method, 'params': params}) + '\n').encode())
        while True:
            msg = json.loads(rfile.readline())
            if msg.get('id') == rid:return msg

    def test_revoke_waits_for_an_admission_in_progress(self):
        entered = threading.Event()

        def slow_launcher(*a, **k):
            entered.set()
            time.sleep(0.5)  # revoke() is called inside this window
            return subprocess.Popen(*a, **k)
        with tempfile.TemporaryDirectory(prefix='mt5487-') as td:
            lease = self.lease(td, launcher=slow_launcher)
            client = self.raw_client(lease)
            try:
                self.assertTrue(entered.wait(10))
                result = lease.broker.revoke()
                # Once revoke() returns, no backend admitted before the cutoff may still be running.
                self.assertEqual(result['raw_sessions_killed'], 1)
                self.assertEqual([p for p in lease.broker.raw_sessions if p.poll() is None], [])
            finally:
                client.close()
                lease.close()

    def test_revoke_stops_a_command_running_on_a_raw_session(self):
        marker = f'mt5487-raw-{os.getpid()}-{time.monotonic_ns()}'
        with tempfile.TemporaryDirectory(prefix='mt5487-') as td:
            lease = self.lease(td)
            client = self.raw_client(lease)
            rfile = client.makefile('rb')
            try:
                init = self.rpc(client, rfile, 1, 'initialize', {'clientName': 'mt5487-test'})
                self.assertIn('result', init)
                client.sendall(b'{"method": "initialized", "params": {}}\n')
                started = self.rpc(client, rfile, 2, 'process/start', {
                    'processId': 'long', 'argv': ['/bin/sh', '-c', f'sleep 300; echo {marker}'],
                    'cwd': (lease.root/'app').as_uri(), 'env': {'PATH': '/usr/bin:/bin'}, 'tty': False,
                    'pipeStdin': False, 'arg0': None})
                self.assertIn('result', started, started)
                time.sleep(0.5)
                self.assertEqual(self.count(marker), 1)
                result = lease.broker.revoke()
                time.sleep(0.3)
                self.assertEqual(self.count(marker), 0)
                self.assertEqual(len(result['raw_sessions']), 1)
            finally:
                rfile.close()
                client.close()
                lease.close()

    def test_fallback_kills_what_an_uncooperative_session_left_behind(self):
        # A "server" that ignores stdin EOF and leaves a child: only the lease-owned fallback can stop it.
        seconds = str(40000 + os.getpid() % 9999)

        def stubborn(argv, **k):
            return subprocess.Popen(['/bin/sh', '-c', f'sleep {seconds} & wait'], stdin=subprocess.PIPE,
                                    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        with tempfile.TemporaryDirectory(prefix='mt5487-') as td:
            lease = self.lease(td, launcher=stubborn, grace=0.5)
            client = self.raw_client(lease)
            try:
                deadline = time.monotonic() + 10
                while not lease.broker.raw_sessions and time.monotonic() < deadline:time.sleep(0.05)
                time.sleep(0.3)
                self.assertEqual(self.count(f'^sleep {seconds}$'), 1)
                ended = lease.broker.revoke()['raw_sessions'][0]
                time.sleep(0.3)
                self.assertFalse(ended['orderly'])
                self.assertGreaterEqual(ended['survivors_killed'], 1)
                self.assertEqual(self.count(f'^sleep {seconds}$'), 0)
            finally:
                client.close()
                lease.close()

    def test_grace_bounds_shutdown_when_stdin_is_blocked(self):
        # A server that never reads stdin, with the proxy thread stuck writing into its full pipe: closing stdin
        # would wait on that writer forever. Revocation must still return within the grace period plus the kill.
        def deaf(argv, **k):
            return subprocess.Popen(['/bin/sh', '-c', 'exec sleep 120'], stdin=subprocess.PIPE,
                                    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        with tempfile.TemporaryDirectory(prefix='mt5487-') as td:
            lease = self.lease(td, launcher=deaf, grace=0.5)
            client = self.raw_client(lease)
            try:
                deadline = time.monotonic() + 10
                while not lease.broker.raw_sessions and time.monotonic() < deadline:time.sleep(0.05)
                def flood():  # far more than a pipe holds: the proxy's write blocks, and so does this send
                    try:
                        client.sendall(b'x' * (1 << 20))
                    except OSError:
                        pass  # intentional-swallow: the socket is closed when the test ends
                threading.Thread(target=flood, daemon=True).start()
                time.sleep(1.0)
                done, out = threading.Event(), {}

                def run():
                    out['r'] = lease.broker.revoke()
                    done.set()
                started = time.monotonic()
                threading.Thread(target=run, daemon=True).start()
                self.assertTrue(done.wait(10), 'revoke() did not return: stdin close is unbounded')
                self.assertLess(time.monotonic() - started, 5)
                self.assertFalse(out['r']['raw_sessions'][0]['orderly'])
                self.assertEqual([p for p in lease.broker.raw_sessions if p.poll() is None], [])
            finally:
                client.close()
                lease.close()

    def test_no_admission_after_revoke(self):
        with tempfile.TemporaryDirectory(prefix='mt5487-') as td:
            lease = self.lease(td)
            try:
                lease.broker.revoke()
                with self.raw_client(lease) as c:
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


class RpcClose(unittest.TestCase):
    """close() releases both pipes, stops the reader and reaps the child. Dummy Python children only."""

    ECHO = 'import sys\nfor line in sys.stdin: print(line, end="", flush=True)'

    def setUp(self):
        self.thread_errors = []
        previous = threading.excepthook
        threading.excepthook = self.thread_errors.append
        self.addCleanup(setattr, threading, 'excepthook', previous)

    def start(self, code):
        rpc = clis.Rpc([sys.executable, '-c', code], {'PATH': '/usr/bin:/bin'}, Path.cwd())
        self.addCleanup(self.reap, rpc.p)
        return rpc

    @staticmethod
    def reap(p):
        try:
            os.killpg(p.pid, signal.SIGKILL)  # the child's own group, so anything it left behind goes too
        except (ProcessLookupError, PermissionError):
            pass  # intentional-swallow: nothing of the group is left
        p.wait(10)
        for pipe in (p.stdin, p.stdout):pipe.close()

    def close(self, rpc, **options):
        result = []
        closer = threading.Thread(target=lambda: result.append(rpc.close(**options)), daemon=True)
        closer.start()
        closer.join(30)  # joined, not signalled: a finished thread no longer holds the client
        self.assertFalse(closer.is_alive(), 'close() did not return')
        self.assertEqual(self.thread_errors, [])
        return result[0]

    def assert_released(self, rpc):
        self.assertIsNotNone(rpc.p.returncode)
        self.assertEqual((rpc.p.stdin.closed, rpc.p.stdout.closed), (True, True))
        self.assertFalse(rpc.reader.is_alive())
        self.assertEqual(self.thread_errors, [])

    def test_child_that_exits_on_eof(self):
        rpc = self.start(self.ECHO)
        self.assertEqual(rpc.call('ping', {})['method'], 'ping')
        self.assertIs(self.close(rpc), True)
        self.assertEqual(rpc.p.returncode, 0)
        self.assert_released(rpc)
        self.assertIs(self.close(rpc), True)  # a second close stays harmless

    def test_no_resource_warning_when_the_client_is_dropped(self):
        rpc = clis.Rpc([sys.executable, '-c', self.ECHO], {'PATH': '/usr/bin:/bin'}, Path.cwd())
        try:  # not addCleanup: holding the Popen would keep its pipes from being collected, and so from warning
            rpc.call('ping', {})
        except BaseException:
            self.reap(rpc.p)
            raise
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter('always')
            self.close(rpc)
            del rpc
            gc.collect()
        self.assertEqual([str(w.message) for w in caught if issubclass(w.category, ResourceWarning)], [])

    def test_output_written_during_shutdown_does_not_block_the_child(self):
        rpc = self.start('import sys\nsys.stdin.read()\nsys.stdout.write("x\\n" * 200000)')
        self.assertIs(self.close(rpc), True)  # far more than a pipe holds: it is still being drained
        self.assertEqual(rpc.p.returncode, 0)
        self.assert_released(rpc)

    def test_unsent_input_to_a_dead_child(self):
        rpc = self.start('pass')
        rpc.p.wait(30)
        rpc.p.stdin.write('unsent')  # buffered: closing flushes it into a pipe nobody reads
        self.assertIs(self.close(rpc), True)
        self.assert_released(rpc)

    def test_child_that_ignores_eof_is_killed(self):
        rpc = self.start('import time\nprint("{}", flush=True)\ntime.sleep(120)')
        self.assertEqual(json.loads(rpc.q.get(timeout=30)), {})
        self.assertIs(self.close(rpc, grace_s=0.5), False)
        self.assertEqual(rpc.p.returncode, -signal.SIGKILL)
        self.assert_released(rpc)

    def test_close_returns_while_a_leftover_process_holds_stdout(self):
        rpc = self.start('import subprocess, sys\n'
                         'subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"], '
                         'stdin=subprocess.DEVNULL)\n'
                         'print("{}", flush=True)\nsys.stdin.read()')
        rpc.q.get(timeout=30)
        self.assertIs(self.close(rpc), True)
        self.assert_released(rpc)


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
